#!/usr/bin/env bash
# Linux x86-64. Usage: emit-extra.sh kernel/NAME /out/NAME.wasm
# NAME/exports.txt lists relative function paths, one per line. For programs
# with a nonzero return code, declare it on its own line, e.g. "# main-exit: 3".
set -euo pipefail
if (( $# != 2 )); then
    echo "usage: $0 CRATE_DIR OUTPUT.wasm" >&2
    exit 2
fi
here=$(dirname "$(realpath "$0")")
source_dir=$(realpath "$1")
name=$(basename "$source_dir")
output=${2:?expected Wasm output path}
if [[ ! $name =~ ^[A-Za-z_][A-Za-z_0-9]*$ || ! -f $source_dir/src/main.rt || ! -s $source_dir/exports.txt ]]; then
    echo "expected a crate named after its directory with src/main.rt and exports.txt" >&2
    exit 2
fi

release=$(realpath "${RATTLE_HOME:-/tools/rt}")
source "$here/upstream-wasm.sh"
check_backend "$release"

work=$(mktemp -d)
pending=''
cleanup() {
    rm -rf -- "$work"
    if [[ -n $pending ]]; then rm -f -- "$pending"; fi
}
trap cleanup EXIT
export XDG_CACHE_HOME=$work
exe=$("$release/bin/rattle-run" --proved --build-only --threads 3 --name "$name" "$source_dir")
stem=${exe%.bin}
if [[ -s $stem.verdict.axioms ]]; then
    cat "$stem.verdict.axioms" >&2
    exit 1
fi

# Reuse exactly the .rtb and .theorem pair from the native verdict.
args=()
previous=''
while IFS= read -r word; do
    case "$word" in
        @NAME@) word=$name ;;
        @OUT@.verdict) word=$stem.mir ;;
        @OUT@.*) word=$stem${word#@OUT@} ;;
    esac
    if [[ $previous == --threads ]]; then word=3; fi
    args+=("$word")
    previous=$word
done <"$release/toolchain/steps/verdict.args"
(cd "$release/toolchain/root" && "$release/bin/rattle" "${args[@]}" --mir)
if [[ -s $stem.mir.axioms ]]; then
    cat "$stem.mir.axioms" >&2
    exit 1
fi
compile_checked "$name" "$source_dir" "$release" "$stem.mir" "$work"

# Run both mains and validate the public ABI before replacing any output.
pending=$(mktemp -- "$output.XXXXXXXX")
node "$here/emit-extra.mjs" "$source_dir" "$exe" "$work/raw.wasm" "$pending" >&2
check_wasm_digest "$published_wasm" "$pending" 'exported Wasm'
mv -fT -- "$pending" "$output"
pending=''
sha256sum -- "$output" >&2
