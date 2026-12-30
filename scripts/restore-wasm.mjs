// Node 24 and tar. There are no install hooks. Authenticate the archive
// against this checkout before reading selected files from it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRuntime, runtime } from '../kernel/tools/verify-modules.mjs';
import { release, url, verify } from './release.mjs';

async function download() {
  const response = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error('Download returned HTTP ' + response.status + ' for ' + url);
  return Buffer.from(await response.arrayBuffer());
}
const [file, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('Usage: node scripts/restore-wasm.mjs [path/to/' + release.archive + ']');
const bytes = file ? readFileSync(file) : await download();
verify(bytes, release.sha256, release.archive);
const dir = mkdtempSync(join(tmpdir(), 'flow-wasm-'));
try {
  execFileSync('tar', ['-xzf', '-', ...runtime.map(name => 'package/src/' + name)],
    { cwd: dir, env: { ...process.env, TAR_OPTIONS: '' }, input: bytes });
  installRuntime(join(dir, 'package/src'));
} finally {
  rmSync(dir, { force: true, recursive: true });
}
