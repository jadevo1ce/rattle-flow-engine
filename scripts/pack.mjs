// Linux, Node 24.12.0 and GNU tar. Build and test before packing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { release, root, verify } from './release.mjs';

const dir = mkdtempSync(join(tmpdir(), 'flow-package-'));
const target = join(dir, 'package');
const archive = join(root, 'artifacts', release.archive);
function copy(from, to = from) {
  const path = join(root, from);
  assert(lstatSync(path).isFile(), from);
  mkdirSync(dirname(join(target, to)), { recursive: true });
  copyFileSync(path, join(target, to));
}
try {
  execFileSync(process.execPath, ['kernel/tools/check-engine-wasm.mjs', '.'], { cwd: root, stdio: 'inherit' });
  verify(readFileSync(join(root, 'dist/engine.js')), release.entry, 'dist/engine.js');
  verify(readFileSync(join(root, 'dist/NOTICE.txt')), release.notice, 'dist/NOTICE.txt');
  for (const file of ['LICENSE', 'NOTICE.md', 'package.json', 'build.mjs', 'test.mjs']) copy(file);
  copy('API.zh-CN.md', 'README.md');
  for (const file of ['Apache-2.0.txt', 'rattle-wasm.txt', 'rattle-project.txt', 'rattle.txt', 'rattle-library.txt']) {
    copy('notices/' + file);
  }
  for (const file of readFileSync(join(root, 'kernel/runtime-sources.txt'), 'utf8').trimEnd().split('\n')) {
    assert.match(file, /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.ts$/);
    copy('src/' + file);
  }
  for (const file of readdirSync(join(root, 'dist'), { recursive: true })) {
    const path = 'dist/' + file;
    if (lstatSync(join(root, path)).isDirectory()) continue;
    assert(file.endsWith('.d.ts') || file === 'NOTICE.txt' || file === 'engine.js', path);
    copy(path);
  }
  const tar = execFileSync('tar', [
    '--format=gnu', '--sort=name', '--mtime=@0', '--owner=0', '--group=0', '--numeric-owner',
    '--mode=u+rwX,go+rX,go-w', '-cf', '-', 'package',
  ], { cwd: dir, maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: 'C', TAR_OPTIONS: '' } });
  const bytes = gzipSync(tar, { level: 9 });
  verify(bytes, release.sha256, release.archive);
  mkdirSync(dirname(archive), { recursive: true });
  writeFileSync(archive, bytes);
  console.log(release.sha256 + '  artifacts/' + release.archive);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
