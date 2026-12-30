// Node 24, no npm dependencies. Check extracted packages as plain data.
// Check both the generated source and the Wasm literals that survived bundling.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyWrapper } from './verify-modules.mjs';

const root = fileURLToPath(new URL('../../src/solver/', import.meta.url));
const pkg = resolve(process.argv[2]);
const read = file => readFileSync(file, 'utf8');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function checked(encoded) {
  const bytes = Buffer.from(encoded, 'base64');
  assert.equal(bytes.toString('base64'), encoded);
  assert.ok(WebAssembly.validate(bytes), 'Invalid Wasm');
  return digest(bytes);
}

const expected = new Map();
const paths = globSync('**/*.generated.ts', {cwd:resolve(pkg, 'src')}).sort();
for (const file of paths) {
  assert.match(file, /^(?:rt\/)?[a-z]+\.generated\.ts$/);
  const source = read(resolve(pkg, 'src', file));
  verifyWrapper(file, Buffer.from(source));
  if (existsSync(root)) assert.ok(source === read(resolve(root, file)), 'Different generated source in ' + file);
  const encoded = [...source.matchAll(/^  '([A-Za-z0-9+/=]+)'/gm)].map(m => m[1]).join('');
  const hash = checked(encoded);
  assert.ok(source.includes('// SHA-256 ' + hash + '\n'), 'Incorrect digest in ' + file);
  // Bounds helpers remain outside the public solve and property protocol.
  if (file === 'bounds.generated.ts') continue;
  assert.ok(!expected.has(hash), 'Duplicate Wasm in ' + file);
  expected.set(hash, file);
}

const js = read(resolve(pkg, 'dist/engine.js'));
const hashes = [...js.matchAll(/['"](AGFzbQ[A-Za-z0-9+/=]+)['"]/g)].map(m => checked(m[1]));
// Relative paths, sorted, LF terminated. In 0.5 the affine reducer,
// temperature coordinates, grouped projection and leaf checker enter the public graph. The
// old Euclidean schedule is now reachable only by comparison builds.
// A substitution must fail even if it preserves the module count.
assert.equal(paths.length, 124, 'Review new or removed source modules');
assert.equal(digest(paths.join('\n') + '\n'),
  '9b2a5b14b78ec373b8f579b5ee52b11a246628841f71302e97166692c85255dd',
  'Review the exact generated module list');
assert.equal(hashes.length, 123, 'Review the shipped Wasm set');
for (const hash of hashes) assert.ok(expected.delete(hash), 'Unmatched or repeated Wasm ' + hash);
assert.deepEqual([...expected.values()], [], 'Missing Wasm');
console.log('Verified package Wasm', {sources:paths.length, shipped:hashes.length});
