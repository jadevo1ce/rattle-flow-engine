#!/usr/bin/env bash
# Usage: bash kernel/tools/build-wasm.sh src/solver
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:-src/solver}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
build() {
    local name=$1
    shift
    bash kernel/tools/emit-wasm.sh "kernel/$name" "$tmp/$name.wasm" "$@"
    node kernel/tools/embed.mjs "$tmp/$name.wasm" "$tmp/$name.generated.ts" "$name"
}
build bridge decide excess delivered admit_lower admit_upper confirm_branch confirm_settlement
build bounds min_count max_count preferred_count capacity_count
build finite optimize optimize_receipt review_receipt read_choice confirm_choice
mkdir -p "$out"
cp "$tmp/"*.generated.ts "$out/"
bash kernel/tools/build-extra.sh "$out/rt"
