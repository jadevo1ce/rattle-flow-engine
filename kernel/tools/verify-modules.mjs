// Compare the generated wrappers and actual exported Wasm with the audit.
// A source-only checkout has no reference copies. A proof archive has all
// modules, including programs outside the public runtime dependency graph.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const lines = path => readFileSync(join(root, 'kernel', path), 'utf8').trimEnd().split('\n');
const digest = value => createHash('sha256').update(value).digest('hex');
const expected = ['bridge', 'bounds', 'finite', ...lines('tools/modules.txt')];
const entries = new Map();
for (const [index, row] of lines('tools/wasm.lock').entries()) {
  assert.match(row, /^[a-z]+(?: [0-9a-f]{64}){5}$/);
  const [name, , , , wasm, wrapper] = row.split(' ');
  assert.equal(name, expected[index], 'wasm.lock order');
  const path = (index < 3 ? '' : 'rt/') + name + '.generated.ts';
  assert(!entries.has(path), 'Duplicate module ' + path);
  entries.set(path, { wasm, wrapper });
}
assert.equal(entries.size, expected.length);
export const runtime = lines('runtime-sources.txt').filter(file => file.endsWith('.generated.ts'));
assert.equal(new Set(runtime).size, runtime.length);
for (const file of runtime) assert(entries.has(file), 'Unknown runtime module ' + file);

export function verifyWrapper(file, bytes) {
  const record = entries.get(file);
  assert(record, 'Unknown module ' + file);
  assert.equal(digest(bytes), record.wrapper, 'Unexpected module source ' + file);
  const encoded = [...bytes.toString('utf8').matchAll(/^  '([A-Za-z0-9+/=]+)'/gm)].map(m => m[1]).join('');
  const module = Buffer.from(encoded, 'base64');
  assert.equal(digest(module), record.wasm, 'Unexpected Wasm ' + file);
  assert(WebAssembly.validate(module), 'Invalid Wasm ' + file);
}

// Validate the entire batch before changing any generated file.
export function installRuntime(source) {
  assert(existsSync(join(root, 'src/public.ts')), 'Expected a standalone checkout');
  const batch = runtime.map(file => {
    const bytes = readFileSync(join(source, file));
    verifyWrapper(file, bytes);
    return [join(root, 'src', file), bytes];
  });
  for (const [path, bytes] of batch) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  }
  console.log('Installed verified runtime modules:', batch.length);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [source, flag, ...more] = process.argv.slice(2);
  assert(source && (!flag || flag === '--install') && !more.length, 'Expected OUTPUT_DIR [--install]');
  const standalone = existsSync(join(root, 'src/public.ts'));
  for (const file of entries.keys()) {
    const bytes = readFileSync(join(source, file));
    verifyWrapper(file, bytes);
    if (!standalone) assert(bytes.equals(readFileSync(join(root, 'src/solver', file))), 'Different source ' + file);
    console.log('Reproduced ' + file.split('/').pop().split('.')[0]);
  }
  if (flag) installRuntime(source);
}
