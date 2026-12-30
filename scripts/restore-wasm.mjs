// The local path works offline with Node 24 and tar. For GitHub downloads,
// use curl so the same proxy and CA settings work as in a shell download.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installRuntime, runtime } from '../kernel/tools/verify-modules.mjs';
import { release, url, verify } from './release.mjs';

function download(path) {
  try {
    execFileSync('curl', [
      '-q', '--fail', '--location', '--silent', '--show-error',
      '--proto', '=https', '--proto-redir', '=https',
      '--connect-timeout', '20', '--max-time', '90',
      '--retry', '2', '--retry-all-errors', '--retry-max-time', '100',
      '--output', path, url,
    ], { stdio: ['ignore', 'ignore', 'inherit'], timeout: 120000 });
  } catch (cause) {
    throw new Error('Download failed. Save ' + url + ' and run node scripts/restore-wasm.mjs ' +
      release.archive, { cause });
  }
  return path;
}

const [file, ...extra] = process.argv.slice(2);
if (extra.length) throw new Error('Usage: node scripts/restore-wasm.mjs [path/to/' + release.archive + ']');
const dir = mkdtempSync(join(tmpdir(), 'flow-wasm-'));
try {
  const bytes = readFileSync(file ?? download(join(dir, release.archive)));
  verify(bytes, release.sha256, release.archive);
  execFileSync('tar', ['-xzf', '-', ...runtime.map(name => 'package/src/' + name)],
    { cwd: dir, env: { ...process.env, TAR_OPTIONS: '' }, input: bytes });
  installRuntime(join(dir, 'package/src'));
} finally {
  rmSync(dir, { force: true, recursive: true });
}
