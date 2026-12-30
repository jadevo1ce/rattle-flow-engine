// Internal step of emit-wasm.sh. Replace only the export section of the
// pinned backend's module, leaving function indices and bodies untouched.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [directory, input, output, ...names] = process.argv.slice(2);
const crate = basename(directory);
const raw = readFileSync(input);
const mod = new WebAssembly.Module(raw);
const imports = WebAssembly.Module.imports(mod);
function fail() { throw new Error('unexpected Rattle runtime call'); }
const host = { rattle: { abort: fail, trap: fail, remainder: fail } };
for (const { module, name, kind } of imports) {
  assert(module === 'rattle' && kind === 'function' && Object.hasOwn(host.rattle, name),
    `unsupported Wasm import ${module}.${name}`);
}
assert.equal(new WebAssembly.Instance(mod, host).exports._start(), 0, 'Wasm main failed');
if (output === '--probe-main' && !names.length) {
  console.error(`${crate}: Wasm main passed`);
  process.exit(0);
}

assert(names.length && names.every(name => /^[A-Za-z_]\w*$/.test(name) && name !== 'main'),
  'expected top-level entry point names');
assert.equal(new Set(names).size, names.length, 'duplicate export');
const finite = crate === 'finite';
if (finite) assert.deepEqual(names, ['optimize', 'optimize_receipt', 'review_receipt', 'read_choice', 'confirm_choice'], 'unexpected finite export list');

// The backend erases visibility and flattens several types to i32. Check
// simple public wrapper declarations as well as the actual Wasm signatures.
const source = readFileSync(join(directory, 'src/main.rt'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
const i32 = 0x7f, i64 = 0x7e;
const wrappers = new Map();
for (const [, name, params, result] of source.matchAll(/^pub\s+fn\s+(\w+)\s*\(([^()]*)\)\s*->\s*(i32|u32|bool)\b/gm)) {
  const args = params.split(',').map(s => s.trim()).filter(Boolean);
  if (finite) {
    if (result !== 'u32' || !/^\w+\s*:\s*&\s*\[\s*u16\s*\]$/.test(args[0])
        || !/^\w+\s*:\s*u32$/.test(args[1])) continue;
    if (name === 'optimize' && args.length === 2) wrappers.set(name, [i64, i64, i32]);
    if (name === 'optimize_receipt' && args.length === 3 &&
        /^\w+\s*:\s*&\s*mut\s*\[\s*u32\s*\]$/.test(args[2])) {
      wrappers.set(name, [i64, i64, i32, i64, i64]);
    }
    if (args.length === 4 && /^\w+\s*:\s*u32$/.test(args[2]) && (
        (name === 'review_receipt' && /^\w+\s*:\s*&\s*\[\s*u32\s*\]$/.test(args[3])) ||
        (name === 'read_choice' && /^\w+\s*:\s*&\s*mut\s*\[\s*u16\s*\]$/.test(args[3])) ||
        (name === 'confirm_choice' && /^\w+\s*:\s*&\s*\[\s*u16\s*\]$/.test(args[3])))) {
      wrappers.set(name, [i64, i64, i32, i32, i64, i64]);
    }
  } else if (args.every(s => /^(?:mut\s+)?\w+\s*:\s*[ui]32$/.test(s))) {
    wrappers.set(name, args.map(() => i32));
  }
}

// The engine validates the module. Bound the reads of custom name metadata too.
class Reader {
  offset = 0;
  constructor(bytes) { this.bytes = bytes; }

  get done() { return this.offset === this.bytes.length; }

  byte() {
    assert(!this.done, 'truncated Wasm section');
    return this.bytes[this.offset++];
  }

  u32() {
    let n = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.byte();
      n += (b & 127) * 2 ** (7 * i);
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

function encode(n) {
  return n < 128 ? [n] : [128 | (n & 127), ...encode(n >>> 7)];
}

const sections = WebAssembly.Module.customSections(mod, 'name');
assert.equal(sections.length, 1, 'expected one Wasm name section');
const metadata = new Reader(Buffer.from(sections[0]));
const symbols = new Map();
while (!metadata.done) {
  const id = metadata.byte();
  const table = new Reader(metadata.blob());
  if (id !== 1) continue;
  for (let count = table.u32(); count > 0; count--) {
    const index = table.u32();
    const name = table.blob().toString('utf8');
    symbols.set(name, symbols.has(name) ? null : index);
  }
  assert(table.done, 'trailing function names');
}

const types = [], functions = [], runtime = new Map();
const wasm = new Reader(raw);
wasm.offset = 8; // Magic and version.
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

function functionIndex(symbol, params, result) {
  const index = symbols.get(symbol);
  assert(Number.isInteger(index), `missing or ambiguous function ${symbol}`);
  const type = types[functions[index - imports.length]];
  assert(type && type.params.equals(Buffer.from(params)) && type.results.equals(Buffer.from([result])),
    `unexpected Wasm signature for ${symbol}`);
  return index;
}

function entry(name, kind, index) {
  return Buffer.from([...encode(name.length), ...Buffer.from(name), kind, ...encode(index)]);
}

const entries = names.map(name => {
  assert(wrappers.has(name), `missing or unsupported pub fn ${name}`);
  return entry(name, 0, functionIndex(`${crate}::${name}`, wrappers.get(name), i32));
});
if (finite) {
  const map = functionIndex('rt.map_pages', [i64], i64);
  assert.deepEqual(runtime.get('memory'), { kind: 2, index: 0 });
  assert.deepEqual(runtime.get('rattle_map'), { kind: 0, index: map });
  entries.push(entry('memory', 2, 0), entry('rattle_map', 0, map));
}
const payload = Buffer.concat([Buffer.from(encode(entries.length)), ...entries]);
const bytes = Buffer.concat([
  raw.subarray(0, start), Buffer.from([7, ...encode(payload.length)]), payload, raw.subarray(end),
]);
const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), host);
assert.deepEqual(Object.keys(instance.exports), finite ? [...names, 'memory', 'rattle_map'] : names);
if (finite) {
  // Exercise the published ABI without invoking _start or exposing it to JS.
  // 256 <= 256*x <= 512, maximize x over {0,1,2}. Rank 2 encodes as 5.
  const { memory, rattle_map, optimize, optimize_receipt, review_receipt, read_choice, confirm_choice } = instance.exports;
  const data = [1, 1, 1, 2, 256, 0, 0, 256, 512, 0, 1];
  const len = BigInt(data.length);
  const offset = 2n * (len + len % 2n);
  const ptr = rattle_map(offset + 14n);
  const winner = ptr + offset + 12n;
  assert(ptr > 0n && ptr % 4n === 0n);
  // Allocations in optimize may grow memory and invalidate previous views.
  const words = () => new Uint16Array(memory.buffer, Number(ptr), data.length);
  const receipt = () => new Uint32Array(memory.buffer, Number(ptr + offset), 3);
  words().set(data);
  receipt().fill(0xffffffff);
  assert.equal(optimize_receipt(ptr, len, 3, ptr + offset, 2n), 0, 'accepted a short receipt');
  assert.deepEqual([...receipt()], Array(3).fill(0xffffffff));
  assert.equal(optimize_receipt(ptr, len, 2, ptr + offset, 3n), 1);
  assert.deepEqual([...receipt()], [1, 0, 2]);
  assert.equal(optimize_receipt(ptr, len, 4, ptr + offset, 3n), 5);
  assert.deepEqual([...receipt()], [3, 2, 3]);
  assert.equal(review_receipt(ptr, len, 4, 5, ptr + offset, 3n), 3);
  assert.equal(review_receipt(ptr, len, 4, 4, ptr + offset, 3n), 0);
  assert.equal(read_choice(ptr, len, 4, 5, winner, 1n), 1);
  assert.equal(new DataView(memory.buffer).getUint16(Number(winner), true), 2);
  assert.equal(confirm_choice(ptr, len, 4, 5, winner, 1n), 1);
  assert.equal(confirm_choice(ptr, len, 4, 4, winner, 1n), 0);
  assert.equal(optimize(ptr, len - 1n, 3), 0, 'accepted a truncated problem');
  assert.equal(optimize(ptr, len, 2), 1, 'expected budget exhaustion');
  assert.equal(optimize(ptr, len, 3), 5, 'wrong optimum');
  assert.deepEqual([...words()], data, 'modified the input slice');
  words()[7] = 257;
  words()[8] = 511;
  assert.equal(optimize(ptr, len, 3), 2, 'expected an infeasible problem');
  assert.equal(optimize_receipt(ptr, len, 3, ptr + offset, 3n), 2);
  assert.deepEqual([...receipt()], [2, 0, 3]);
}
writeFileSync(output, bytes);
