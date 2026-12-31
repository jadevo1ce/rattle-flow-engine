# Building and checking the engine

The Git tree contains source, contracts, proofs, tool scripts and checksums. The [release](https://github.com/jadevo1ce/rattle-flow-engine/releases/tag/v0.6.3) provides a ready-to-use npm-compatible tarball. Its embedded WebAssembly runs without a compiler or network connection. The project does not install a compiler in an npm hook.

## Build the TypeScript host

Use Node 24.12.0, pnpm 11.5.3 and tar. Start in the repository root. The second command fetches the pinned release from GitHub. To use an existing download, pass its path to the same command.

```sh
pnpm install --frozen-lockfile
node scripts/restore-wasm.mjs
pnpm build
pnpm test
node scripts/check-accelerators.mjs
node kernel/tools/check-engine-wasm.mjs .
node kernel/tools/search-oracle.mjs .
```

For an offline build with a warm pnpm store, use `pnpm install --offline --frozen-lockfile` and `node scripts/restore-wasm.mjs /path/to/rattle-flow-engine-0.6.3.tgz`. The script verifies the archive against [release.json](release.json), reads only the runtime modules and checks them against [wasm.lock](kernel/tools/wasm.lock) before installing them. Handwritten source files stay untouched. Downloads use curl 7.71 or later with up to two retries and a two-minute limit. The local archive option also works without curl.

## Build everything from source

This route does not need an engine release. Use Linux x86-64 with AVX2, Bash, GNU coreutils, GNU tar, zstd, Git, Node and pnpm. Use trusted toolchain inputs. The following versions are for 0.6.3.

| Component | Source |
| --- | --- |
| Rattle source and AnTT | [anthropics/rattle at 3237c1496](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56) |
| Rattle toolchain | [Community Linux build for the same revision](https://github.com/mikamika06/rattleup/releases/tag/rattle-3237c1496) |
| WebAssembly backend | [mikamika06/rattle-wasm at eddf4828](https://github.com/mikamika06/rattle-wasm/tree/eddf482896cb6552ec5566c951a60f856d181f8c) |

Choose a fresh directory outside the repository. The examples use the same shell throughout. If the sources and compiler are already available, set the two directory variables to those locations.

```sh
tools="$HOME/.cache/flow-tools-0.6.3"
mkdir -p "$tools"
export RATTLE_UPSTREAM="$tools/rattle"
export RATTLE_HOME="$tools/rattle-x86_64-linux"
git init -q "$RATTLE_UPSTREAM"
git -C "$RATTLE_UPSTREAM" fetch --depth=1 https://github.com/anthropics/rattle.git 3237c1496bb7566637d2bacf51c67d8c984d4e56
git -C "$RATTLE_UPSTREAM" checkout --detach FETCH_HEAD
(
  set -eu
  cd "$tools"
  curl -fL -o rattle.tar.zst https://github.com/mikamika06/rattleup/releases/download/rattle-3237c1496/rattle-x86_64-linux.tar.zst
  echo '71fce15c5c67b74e81a5236d9e5d1a3018adb6ad7244cd82bafa6cd810b3d78f  rattle.tar.zst' | sha256sum -c -
  tar --zstd -xf rattle.tar.zst
)
```

To recheck the mathematical statements, provide `antt` and `antt-core` from the pinned source on PATH. The example uses rustup and Cargo with the toolchain specified by the upstream AnTT workspace.

```sh
(cd "$RATTLE_UPSTREAM/antt" && cargo build --locked --release -p antt -p antt-core)
export PATH="$RATTLE_UPSTREAM/antt/target/release:$PATH"
bash kernel/verify.sh
```

To generate the embedded modules, run these commands from the engine root. Bootstrap expects a new output directory. Give it the path of a local upstream rattle-wasm Git repository as a second argument to work offline. It reads the pinned commit without modifying that checkout.

```sh
export RATTLE_WASM_HOME="$tools/rattle-wasm"
bash kernel/tools/bootstrap-wasm.sh "$RATTLE_WASM_HOME"
bash kernel/tools/check-embedding.sh --install
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

Omit `--install` for a read-only audit. Set `RATTLE_WASM_JOBS=2` to build two extension modules at once if memory permits. Separate processes use separate scratch directories. The toolchain remains outside the repository.

## Verify the release

With a fresh build, use Linux, GNU tar, npm and Node 24.12.0. The packaging step checks a fixed release and will fail if the code or bundled notices have changed.

```sh
node kernel/tools/search-oracle.mjs .
node scripts/pack.mjs
bash kernel/tools/check-packed-engine.sh artifacts/rattle-flow-engine-0.6.3.tgz
```

The package has 124 generated TypeScript modules and 123 WebAssembly programs in the public entry point. The standalone bounds helper stays outside the entry point. Other programs in the source tree support specifications, independent checks and additional algorithms.

## What each check establishes

1. [verify.sh](kernel/verify.sh) checks the AnTT library and named conclusions, including their axiom reports, then builds the native Rattle programs with contract checks and runs their tests. Each theorem applies under its stated hypotheses. The checks allow the upstream native extension for natural numbers.
2. [check-embedding.sh](kernel/tools/check-embedding.sh) rebuilds 209 programs. The compiler, library files, native verdict, per-crate MIR, backend output, public export table and embedded source have separate checks. Unsupported statements compiled to traps cause the build to stop.
3. The [release lock](kernel/tools/wasm.lock) records a module name and five SHA-256 hashes per line, in order for whole-program verdict MIR, crate MIR, raw Wasm, exported Wasm and the TypeScript wrapper. For 0.6.2, we compared the pinned backend's per-crate output with the whole-program input mode at [the original PR head](https://github.com/mikamika06/rattle-wasm/commit/4d14d69d61895386b4bee18cbd0f469046034a9b). All 209 raw modules matched byte for byte.
4. [Accelerator tests](scripts/check-accelerators.mjs) check price ties, retained integer choices, sparse rank, width and budget boundaries in the source checkout. The public tests exercise the host, exact quantities, budgets, properties and worker protocol. The backend, export changes, host and callers remain outside the scope of the mathematical proofs. Agreement of the two compilation routes is evidence for these pinned inputs only.

### Reproducing 0.6.2 after the upstream merge

Upstream merged [#36](https://github.com/mikamika06/rattle-wasm/pull/36) at [f95a6f01](https://github.com/mikamika06/rattle-wasm/commit/f95a6f01d54891301b55f56020343a4d5b3ec087). That commit also includes other compiler and runtime changes. At that revision the two input modes agreed on all 209 modules in a separate build. Each raw module differed from its 0.6.2 counterpart. Use the pinned upstream revision above to reproduce the release. Treat a compiler update as a separate release change.

### Changing a Rattle program

Run the native checks on the change first. A changed program may intentionally fail release reproduction. For a new release, review both MIR inputs for each changed program and compare the raw output of both compilation modes before replacing any digest. Review the exported ABI, run the module smoke tests and regenerate the wrapper. Inventory changes also need a review of [runtime-sources.txt](kernel/runtime-sources.txt), [modules.txt](kernel/tools/modules.txt) and the expected public module set. Keep existing release archives immutable. For adjustments to the TypeScript host alone, use the restored modules and run `pnpm build` and `pnpm test`.

See the [Chinese proof guide](PROOFS.zh-CN.md) for the individual statements and limitations.
