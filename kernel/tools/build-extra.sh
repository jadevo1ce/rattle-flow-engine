#!/usr/bin/env bash
# Usage: bash kernel/tools/build-extra.sh src/solver/rt [module ...]
set -euo pipefail
cd "$(dirname "$0")/../.."
out=${1:-src/solver/rt}
if (( $# )); then shift; fi
if (( ! $# )); then
  mapfile -t modules < kernel/tools/modules.txt
  set -- "${modules[@]}"
fi
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
jobs=${RATTLE_WASM_JOBS:-1}
[[ $jobs =~ ^[1-9][0-9]*$ ]] || { echo 'expected a positive RATTLE_WASM_JOBS' >&2; exit 2; }
for name in "$@"; do
  [[ $name =~ ^[a-z]+$ ]]
  grep -Fqx -- "$name" kernel/tools/modules.txt
done
# Keep the output unpublished until all child builds have passed.
printf '%s\n' "$@" | xargs -r -P "$jobs" -n 1 bash -euo pipefail -c '
  tmp=$1
  name=$2
  echo "Checking $name"
  bash kernel/tools/emit-extra.sh "kernel/$name" "$tmp/$name.wasm"
  node kernel/tools/embed.mjs "$tmp/$name.wasm" "$tmp/$name.generated.ts" "$name" extra
' build-one "$tmp"
mkdir -p "$out"
cp "$tmp/"*.generated.ts "$out/"
