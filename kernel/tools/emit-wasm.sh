#!/usr/bin/env bash
# Linux x86-64. Usage: emit-wasm.sh CRATE_DIR OUTPUT.wasm PUBLIC_FN [PUBLIC_FN ...]
# Run both main functions without publishing: emit-wasm.sh --probe-main CRATE_DIR
# Only list total top-level entry points with no preconditions. JS must enforce
# u32/i32 input ranges and convert unsigned results with >>> 0. finite::optimize
# takes a mapped pointer, a count of u16 elements and a u32 budget.
# finite::optimize_receipt also takes a mapped pointer and a count of three u32s.
# Its review takes an extra code and an immutable receipt. read_choice and
# confirm_choice take a code and a separate mutable / immutable u16 vector.
set -euo pipefail

if [[ $# == 2 && $1 == --probe-main ]]; then
    source_dir=$(realpath "$2")
    output=''
elif (( $# >= 3 )); then
    source_dir=$(realpath "$1")
    output=${2:?expected Wasm output path}
    shift 2
else
    echo "usage: $0 CRATE_DIR OUTPUT.wasm PUBLIC_FN [PUBLIC_FN ...] | --probe-main CRATE_DIR" >&2
    exit 2
fi
here=$(dirname "$(realpath "$0")")
name=$(basename "$source_dir")
if [[ ! $name =~ ^[A-Za-z_][A-Za-z_0-9]*$ || ! -f $source_dir/src/main.rt ]]; then
    echo "expected a Rattle crate directory named after the crate with src/main.rt" >&2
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
# A fresh cache gives this invocation its own .rtb and .theorem pair. Run the
# native executable as well as its Wasm counterpart, both with main returning 0.
export XDG_CACHE_HOME=$work
exe=$("$release/bin/rattle-run" --proved --build-only --threads 3 --name "$name" "$source_dir")
stem=${exe%.bin}
if [[ -s $stem.verdict.axioms ]]; then
    cat "$stem.verdict.axioms" >&2
    exit 1
fi
"$exe"

# Reuse the verified inputs of the native build. Only the verdict step needs
# repeating to write MIR, using the pinned release's own library and logic args.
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

# Source verification does not prove this backend. Check the ABI and run
# the Wasm smoke assertions before publishing the module.
if [[ -z $output ]]; then
    node "$here/emit-wasm.mjs" "$source_dir" "$work/raw.wasm" --probe-main
    exit 0
fi
pending=$(mktemp -- "$output.XXXXXXXX")
node "$here/emit-wasm.mjs" "$source_dir" "$work/raw.wasm" "$pending" "$@"
check_wasm_digest "$published_wasm" "$pending" 'exported Wasm'
mv -fT -- "$pending" "$output"
pending=''
sha256sum -- "$output" >&2
