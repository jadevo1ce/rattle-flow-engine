#!/usr/bin/env bash
# Default to a read-only audit. --install is for the independent source checkout.
set -euo pipefail
cd "$(dirname "$0")/../.."
if (( $# > 1 )) || { (( $# )) && [[ $1 != --install || ! -f src/public.ts ]]; }; then
    echo "usage: $0 [--install (standalone source checkout only)]" >&2
    exit 2
fi
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
bash kernel/tools/build-wasm.sh "$out"
node kernel/tools/verify-modules.mjs "$out" "$@"
