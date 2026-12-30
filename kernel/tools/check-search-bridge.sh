#!/usr/bin/env bash
# Independent type checking of the resource bound, queue coverage and group ordering.
# Each module build separately verifies its Rattle function contracts.
set -euo pipefail
cd "$(dirname "$0")/.."
source tools/proof-mounts.sh
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
temp=$(realpath "$temp")
prepare_antt_mounts "$temp/projects" "$(realpath "${RATTLE_UPSTREAM:-/tools/upstream}")"
mkdir -p "$temp/check/src"
cd "$temp/check"
export ANTT_CACHE_DIR="$temp/objects"
cat > antt-project.json <<'EOF'
{
  "name": "SearchStage",
  "mounts": { "Flow": "../projects/proofs" },
  "native-extensions": ["nat"]
}
EOF
# Load proofs as dependencies so the core replay sees their compiled
# declarations, even when no application module consumes their results.
cat > src/Lib.antt <<'EOF'
use Flow.ResidualBound as B
use Flow.GroupOrder as O
use Flow.RepeatedCut as R
EOF
antt check -j 1 src/Lib.antt
goals=(Flow.ResidualBound.{extra,aggregate,separate,terminal,margin,wins,ticket,discard,unavailable}
       Flow.RepeatedCut.{written,charge,exact,emptyLeft,emptyRight,compose,optimal}
       Flow.GroupOrder.{bound,before,range,stable,distinct,fill,onto,written,placed,every,integral,optimal})
flags=()
for goal in "${goals[@]}"; do flags+=(--show "$goal"); done
if ! antt-core --kernel both --allow-native-ext nat -j 1 "${flags[@]}" "$ANTT_CACHE_DIR" >"$temp/results"; then
  tail -n 12 "$temp/results" >&2
  exit 1
fi
grep -E '^kernel:|modules checked|^checked:|^passed|axioms:' "$temp/results"
grep -Fxq 'passed' "$temp/results"
[[ $(grep -c 'axioms: none' "$temp/results") == "${#goals[@]}" ]]
