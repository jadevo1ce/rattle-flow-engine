import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const release = JSON.parse(readFileSync(new URL('../release.json', import.meta.url)));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
assert.equal(pkg.license, 'MIT');
assert.equal(pkg.name, 'rattle-flow-engine');
assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
assert.equal(release.archive, pkg.name + '-' + pkg.version + '.tgz');
export const url = 'https://github.com/jadevo1ce/rattle-flow-engine/releases/download/v' +
  pkg.version + '/' + release.archive;
export function verify(bytes, expected, name) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash, expected, 'SHA-256 mismatch for ' + name);
  return hash;
}
