// The explicit allowlist is the FFI boundary. Adapters must check Rattle's
// input contracts, including slice lengths, alignment and disjoint regions.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [directory, executable, input, output] = process.argv.slice(2);
const crate = basename(directory);
const entries = new Map();
let expected;
for (const line of readFileSync(join(directory, 'exports.txt'), 'utf8').split(/\r?\n/)) {
  if (/^\s*#\s*main-exit\b/.test(line)) {
    const match = /^\s*#\s*main-exit:\s*(0|[1-9]\d{0,2})\s*$/.exec(line);
    assert(match && Number(match[1]) <= 255 && expected === undefined, 'invalid or duplicate main-exit');
    expected = Number(match[1]);
  }
  const path = line.split('#', 1)[0].trim();
  if (!path) continue;
  assert(/^[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*$/.test(path), `invalid export path: ${path}`);
  const name = path.split('::').at(-1);
  assert(!['main', '_start', 'memory', 'rattle_map'].includes(name), `reserved export: ${name}`);
  assert(!entries.has(name), `duplicate export: ${name}`);
  entries.set(name, `${crate}::${path}`);
}
assert(entries.size, 'no exported functions in exports.txt');
expected ??= 0;
const native = spawnSync(executable, [], { stdio: 'inherit' });
assert.ifError(native.error);
assert.equal(native.signal, null, 'native main terminated by signal');
assert.equal(native.status, expected, 'native main exit code differs from exports.txt');

const raw = readFileSync(input);
const mod = new WebAssembly.Module(raw);
function fail() { throw new Error('unexpected Rattle runtime call'); }
const host = { rattle: { abort: fail, trap: fail, remainder: fail } };
const imports = WebAssembly.Module.imports(mod);
for (const { module, name, kind } of imports) {
  assert(module === 'rattle' && kind === 'function' && Object.hasOwn(host.rattle, name),
    `unsupported Wasm import ${module}.${name}`);
}
assert.equal(new WebAssembly.Instance(mod, host).exports._start(), expected,
  'Wasm main exit code differs from exports.txt');

// The engine validates standard sections. The custom name section is also
// read here, so check every size and LEB128 field before resolving a symbol.
class Reader {
  offset = 0;
  constructor(bytes) { this.bytes = bytes; }
  get done() { return this.offset === this.bytes.length; }
  byte() {
    assert(this.offset < this.bytes.length, 'truncated Wasm section');
    return this.bytes[this.offset++];
  }
  u32() {
    let n = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const b = this.byte();
      n += (b & 127) * 2 ** shift;
      if (b < 128 && n < 2 ** 32) return n;
    }
    throw new Error('invalid Wasm u32');
  }
  blob() {
    const size = this.u32();
    const start = this.offset;
    this.offset += size;
    assert(this.offset <= this.bytes.length, 'truncated Wasm payload');
    return this.bytes.subarray(start, this.offset);
  }
}

const names = WebAssembly.Module.customSections(mod, 'name');
assert.equal(names.length, 1, 'expected one name section');
const metadata = new Reader(Buffer.from(names[0]));
const symbols = new Map();
while (!metadata.done) {
  const id = metadata.byte();
  const table = new Reader(metadata.blob());
  if (id !== 1) continue;
  for (let n = table.u32(); n > 0; n--) {
    const index = table.u32();
    const name = table.blob().toString('utf8');
    symbols.set(name, symbols.has(name) ? null : index);
  }
  assert(table.done, 'trailing function names');
}

const types = [], functions = [], runtime = new Map();
const wasm = new Reader(raw);
wasm.offset = 8;
let start, end;
while (!wasm.done) {
  const offset = wasm.offset;
  const id = wasm.byte();
  const section = new Reader(wasm.blob());
  if (id === 1) {
    for (let n = section.u32(); n > 0; n--) {
      assert.equal(section.byte(), 0x60, 'expected function type');
      types.push({ params: section.blob(), results: section.blob() });
    }
  } else if (id === 3) {
    for (let n = section.u32(); n > 0; n--) functions.push(section.u32());
  } else if (id === 7) {
    start = offset;
    end = wasm.offset;
    for (let n = section.u32(); n > 0; n--) {
      runtime.set(section.blob().toString('utf8'), { kind: section.byte(), index: section.u32() });
    }
  }
}
assert(start !== undefined, 'missing Wasm export section');

function encode(n) {
  return n < 128 ? [n] : [128 | (n & 127), ...encode(n >>> 7)];
}
function entry(name, kind, index) {
  return Buffer.from([...encode(name.length), ...Buffer.from(name), kind, ...encode(index)]);
}
const scalar = { 127: 'i32', 126: 'i64', 125: 'f32', 124: 'f64' };
function signature(bytes) {
  return [...bytes].map(code => {
    assert(Object.hasOwn(scalar, code), 'unsupported Wasm parameter or result');
    return scalar[code];
  }).join(',');
}
function resolve(symbol) {
  const index = symbols.get(symbol);
  assert(Number.isInteger(index), `missing or ambiguous function ${symbol}`);
  const type = types[functions[index - imports.length]];
  assert(type, `missing function body for ${symbol}`);
  const abi = `(${signature(type.params)})->(${signature(type.results)})`;
  console.error(symbol, abi);
  return { index, abi };
}

// Replace only section 7. Wasm pointers and usize use i64 in this backend.
const fields = [];
for (const [name, symbol] of entries) fields.push(entry(name, 0, resolve(symbol).index));
const map = resolve('rt.map_pages');
assert.equal(map.abi, '(i64)->(i64)');
assert.deepEqual(runtime.get('memory'), { kind: 2, index: 0 });
assert.deepEqual(runtime.get('rattle_map'), { kind: 0, index: map.index });
fields.push(entry('memory', 2, 0), entry('rattle_map', 0, map.index));
const payload = Buffer.concat([Buffer.from(encode(fields.length)), ...fields]);
const bytes = Buffer.concat([
  raw.subarray(0, start), Buffer.from([7, ...encode(payload.length)]), payload, raw.subarray(end),
]);
const { exports: api } = new WebAssembly.Instance(new WebAssembly.Module(bytes), host);
assert.deepEqual(Object.keys(api), [...entries.keys(), 'memory', 'rattle_map']);
const ptr = api.rattle_map(16n);
assert(ptr > 0n && ptr % 8n === 0n && ptr + 16n <= BigInt(api.memory.buffer.byteLength));
writeFileSync(output, bytes);
