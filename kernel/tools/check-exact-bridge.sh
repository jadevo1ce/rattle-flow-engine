#!/usr/bin/env bash
# Independent type checking of the arithmetic and certification lemmas.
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
  "name": "ExactStage",
  "mounts": { "Flow": "../projects/proofs" },
  "native-extensions": ["nat"]
}
EOF
# Load proofs as dependencies so the core replay sees their compiled
# declarations, even when no application module consumes their results.
cat > src/Lib.antt <<'EOF'
use Flow.FullCheckReceipt as W
use Flow.OrderedCredit as G
use Flow.FractionPlanReceipt as F
use Flow.BasisBudgetReceipt as B
use Flow.OrdinaryBasis as O
EOF
antt check -j 1 src/Lib.antt
goals=(Flow.FullCheckReceipt.{batch,corrupted} Flow.OrderedCredit.{checked,factor}
       Flow.FractionPlanReceipt.{add,multiply,compose} Flow.BasisBudgetReceipt.{replay,partial-audit}
       Flow.OrdinaryBasis.{scheduled,short,invoice,rank,cross,checked} LimbDivSpec.final)
flags=()
for goal in "${goals[@]}"; do flags+=(--show "$goal"); done
if ! antt-core --kernel both --allow-native-ext nat -j 1 "${flags[@]}" "$ANTT_CACHE_DIR" >"$temp/results"; then
  tail -n 12 "$temp/results" >&2
  exit 1
fi
grep -E '^kernel:|modules checked|^checked:|^passed|axioms:' "$temp/results"
grep -Fxq 'passed' "$temp/results"
[[ $(grep -c 'axioms: none' "$temp/results") == "${#goals[@]}" ]]
