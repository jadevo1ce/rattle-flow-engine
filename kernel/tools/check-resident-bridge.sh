#!/usr/bin/env bash
# Linux, antt and antt-core on PATH. Override RATTLE_HOME and RATTLE_UPSTREAM
# to point at the pinned release and its matching source tree.
# Run with --all-specs for an additional check of the copied sibling specs.
set -euo pipefail
cd "$(dirname "$0")/.."
# The main check only needs native naturals. Some sibling specifications
# import the generated language semantics with characters and strings.
# Keep that broader dependency graph in a separate, cold run.
case "$#:${1:-}" in
    0:) entry=src/Lib.antt; extensions=nat ;;
    1:--all-specs) entry=src; extensions=nat,char,string ;;
    *) echo "usage: $0 [--all-specs]" >&2; exit 2 ;;
esac
release=$(realpath "${RATTLE_HOME:-/tools/rt}")
upstream=$(realpath "${RATTLE_UPSTREAM:-/tools/upstream}")
if ! grep -Fxq 3237c1496bb7566637d2bacf51c67d8c984d4e56 "$release/UPSTREAM_COMMIT"; then
    echo "unexpected Rattle revision" >&2
    exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
tmp=$(realpath "$tmp")
export ANTT_CACHE_DIR=$tmp/antt XDG_CACHE_HOME=$tmp/cache
ln -s "$upstream" "$tmp/upstream"
source tools/proof-mounts.sh
prepare_antt_mounts "$tmp/projects" "$upstream"
ln -s "$tmp/projects/proofs" "$tmp/flow"
ln -s "$tmp/projects/limbdiv" "$tmp/limbdiv"
ln -s "$tmp/projects/phaseplan" "$tmp/phaseplan"
project=$tmp/project
mkdir -p "$project/src"
cat >"$project/antt-project.json" <<JSON
{
  "name": "Rattle",
  "mounts": {
    "std": "../upstream/antt/lib",
    "native": "../upstream/antt/lib/native",
    "Flow": "../flow",
    "LimbDivSpec": "../limbdiv",
    "PhasePlanSpec": "../phaseplan",
    "RattleIntegers": "../upstream/rattle/logic/semantics/integers",
    "RattleIeee": "../upstream/rattle/logic/semantics/ieee",
    "RattleGenerated": "../upstream/rattle/logic/generated",
    "RattleFloats": "../upstream/rattle/logic/floats",
    "RattleTriples": "../upstream/rattle/logic/triples",
    "RattleSep": "../upstream/rattle/logic/sep",
    "reals": "../upstream/rattle/antt/lib/reals"
  },
  "native-extensions": ["${extensions//,/\",\"}"]
}
JSON

# Import the specification trees unchanged, in the same namespace that
# rattle-run uses. Only the optional directory check includes other siblings.
for crate in pivots refactor tableau lpphase locks spill branching frontier limbmul priority amounts reduction lpcontrol; do
    mkdir "$project/src/$crate"
    cp -R "$crate/specs" "$project/src/$crate/"
    echo 'pub mod specs' >"$project/src/$crate/Lib.antt"
done
cp bridge/{Bridge,Resident,PhaseOne,PhaseTwo,Support,Preparation,Terminal,StageCommit}.antt "$project/src/"
cp bridge/{RestartTrial,Restart}.antt "$project/src/"
cp bridge/{FirstReplay,BranchDirection,StrictScan,FrontierReceipt}.antt "$project/src/"
cp bridge/{FinalPlan,FinalConflict,FinalAudit}.antt "$project/src/"
cp bridge/{PhaseReceipt,PriceReplay}.antt "$project/src/"
cp bridge/ReductionReplay.antt "$project/src/"
cp bridge/TableauExitReceipt.antt "$project/src/"
# The multiplication spec uses the signed ring lemmas. Import that
# unchanged upstream leaf without loading the unrelated core library.
ring="$project/src/core"
mkdir "$ring"
for part in specs Lemmas Numbers Integers; do
    echo "pub mod $part" >"$ring/Lib.antt"
    ring="$ring/$part"
    mkdir "$ring"
done
echo 'pub mod Ring' >"$ring/Lib.antt"
cp "$upstream/rattle/library/core/specs/Lemmas/Numbers/Integers/Ring.antt" "$ring/"
cp bridge/SourceBatch.antt "$project/src/"
cp bridge/DeliveryReceipt.antt "$project/src/"
cp bridge/PriorityReceipt.antt "$project/src/"
cp bridge/FirstFail.antt "$project/src/"
cp bridge/{PhaseReuse,PhaseCache,Repolish,FineScan,ResidentFinish,CurrentFinish}.antt "$project/src/"
cp -R bridge/Extension "$project/src/"
cat >"$project/src/Lib.antt" <<'ANTT'
pub mod core
pub mod limbmul
pub mod SourceBatch
pub from Rattle.SourceBatch use complete as source-batch
pub mod amounts
pub mod DeliveryReceipt
pub from Rattle.DeliveryReceipt use finite as delivery-finite, verified as delivery-verified, pinned as delivery-pinned
pub mod pivots
pub mod refactor
pub mod tableau
pub mod Bridge
pub mod Resident
pub mod PhaseOne
pub mod PhaseTwo
pub mod Support
pub mod lpphase
pub mod Preparation
pub mod Terminal
pub from Rattle.Terminal use terminal, finished
pub mod locks
pub mod spill
pub mod branching
pub mod frontier
pub mod StageCommit
pub mod Extension
pub mod PhaseReuse
pub mod PhaseCache
pub from Rattle.PhaseCache use session as phase-cache
pub mod Repolish
pub mod FineScan
pub mod ResidentFinish
pub mod CurrentFinish
pub mod RestartTrial
pub mod Restart
pub from Rattle.Restart use restart as strict-restart
pub mod priority
pub mod PriorityReceipt
pub from Rattle.PriorityReceipt use eleven as priority-cut, release as priority-value
pub mod FirstFail
pub mod FinalPlan
pub mod FinalConflict
pub mod FinalAudit
pub mod PhaseReceipt
pub mod PriceReplay
pub from Rattle.PriceReplay use projected as price-replay
pub mod reduction
pub mod lpcontrol
pub mod ReductionReplay
pub from Rattle.ReductionReplay use verified as reduction-verified
pub mod TableauExitReceipt
pub from Rattle.TableauExitReceipt use verified as exit-verified
pub mod FirstReplay
pub mod BranchDirection
pub mod FrontierReceipt
pub from Rattle.FrontierReceipt use coverage as frontier-coverage
pub mod StrictScan
pub from Rattle.StrictScan use identical as strict-scan
pub from Rattle.FirstReplay use replay as first-replay
pub from Rattle.BranchDirection use equivalent as branch-direction
pub from Rattle.FinalPlan use dispatch as final-plan
pub from Rattle.FinalConflict use safe as original-system
pub from Rattle.FinalAudit use release as final-audit
pub from Rattle.PhaseReceipt use stages as strict-stages, publish as strict-publication
pub from Rattle.FirstFail use identical as first-fail
pub from Rattle.PhaseReuse use reused as phase-reused, omit as phase-omitted
pub from Rattle.ResidentFinish use ordinary as resident-finish
pub from Rattle.CurrentFinish use downstream as current-finish
pub from Rattle.Extension.Complete use automatic as extension
pub from Rattle.Extension.Unique use report as uniqueness
pub from Rattle.Extension.Running use state as extension-running
pub from Rattle.Extension.Forced use forced as extension-forced
pub from Rattle.Extension.Common use cut as extension-common
pub from Rattle.Extension.Total use automatic as extension-total
pub from Rattle.StageCommit use commit as stage-commit, identical as stage-identical, strict-pins
pub from Rattle.Preparation use commit as prepared, same-scan, initial-guard
pub from Rattle.Support use complete as support, physical as support-physical
pub from Rattle.Bridge use exact
pub from Rattle.Resident use completed, adapter
pub from Rattle.PhaseOne use actual, equivalent, fallback, verified, checkpoint
pub from Rattle.PhaseTwo use completed as phase-two, refused, identical, blocked, repeated, former, accepted
pub from Rattle.PhaseTwo use settled, resume, recheck, retried, journal, infinity, threshold
ANTT

cd "$project"
antt check -j 1 "$entry" | tee "$tmp/elab"
if grep -Eq '[1-9][0-9]* (rejected|with holes)' "$tmp/elab"; then exit 1; fi
goals=(Rattle.Bridge.exact Rattle.Resident.completed Rattle.Resident.adapter
       Rattle.Support.strict Rattle.Support.listed Rattle.Support.complete
       Rattle.Support.unique Rattle.Support.physical
       Rattle.PhaseOne.reset Rattle.PhaseOne.restart Rattle.PhaseOne.refuse-again
       Rattle.PhaseOne.choice Rattle.PhaseOne.solvent Rattle.PhaseOne.deterministic
       Rattle.PhaseOne.incompatible Rattle.PhaseOne.history Rattle.PhaseOne.journal
       Rattle.PhaseOne.fine-exit Rattle.PhaseOne.paired Rattle.PhaseOne.checkpoint
       Rattle.PhaseOne.identical Rattle.PhaseOne.blocked Rattle.PhaseOne.equivalent
       Rattle.PhaseOne.fallback Rattle.PhaseOne.verified Rattle.PhaseOne.actual
       Rattle.PhaseOne.acceptance Rattle.PhaseOne.rebuild Rattle.PhaseOne.range
       Rattle.PhaseOne.artificial Rattle.PhaseOne.adapter Rattle.PhaseOne.ledger
       Rattle.PhaseTwo.bypass Rattle.PhaseTwo.sweep Rattle.PhaseTwo.completed
       Rattle.PhaseTwo.refused Rattle.PhaseTwo.identical
       Rattle.PhaseTwo.blocked Rattle.PhaseTwo.repeated Rattle.PhaseTwo.former
       Rattle.PhaseTwo.accepted Rattle.PhaseTwo.settled Rattle.PhaseTwo.resume
       Rattle.PhaseTwo.recheck Rattle.PhaseTwo.retried Rattle.PhaseTwo.journal
       Rattle.PhaseTwo.infinity Rattle.PhaseTwo.threshold)
goals+=(Rattle.PhaseReuse.ready Rattle.PhaseReuse.succeeds Rattle.PhaseReuse.visible)
goals+=(Rattle.PhaseReuse.hint Rattle.PhaseReuse.same Rattle.PhaseReuse.accept)
goals+=(Rattle.PhaseReuse.forced Rattle.PhaseReuse.unique Rattle.PhaseReuse.accounting)
goals+=(Rattle.PhaseReuse.replay Rattle.PhaseReuse.restart Rattle.PhaseReuse.receipt)
goals+=(Rattle.PhaseReuse.available Rattle.PhaseReuse.tail Rattle.PhaseReuse.tape)
goals+=(Rattle.PhaseReuse.guards Rattle.PhaseReuse.reused Rattle.PhaseReuse.omit)
goals+=(Rattle.PhaseReuse.resume)
goals+=(Rattle.PhaseCache.exact Rattle.PhaseCache.distinguish Rattle.PhaseCache.snapshot-eq)
goals+=(Rattle.PhaseCache.payload Rattle.PhaseCache.skipped Rattle.PhaseCache.ledger)
goals+=(Rattle.PhaseCache.fifo Rattle.PhaseCache.refused Rattle.PhaseCache.isolated)
goals+=(Rattle.PhaseCache.session Rattle.PhaseCache.resume)
goals+=(Rattle.Repolish.project Rattle.Repolish.reuse Rattle.Repolish.ready)
goals+=(Rattle.Repolish.workspace Rattle.Repolish.height Rattle.Repolish.visible)
goals+=(Rattle.FineScan.constant Rattle.FineScan.price Rattle.FineScan.automatic)
goals+=(Rattle.FineScan.unneeded)
goals+=(Rattle.ResidentFinish.unprepared Rattle.ResidentFinish.polished Rattle.ResidentFinish.steps)
goals+=(Rattle.ResidentFinish.checked Rattle.ResidentFinish.enabled Rattle.ResidentFinish.blocked)
goals+=(Rattle.ResidentFinish.gate Rattle.ResidentFinish.downstream Rattle.ResidentFinish.identical)
goals+=(Rattle.ResidentFinish.visible Rattle.ResidentFinish.finish Rattle.ResidentFinish.ordinary)
goals+=(Rattle.ResidentFinish.tracked Rattle.ResidentFinish.retained Rattle.ResidentFinish.extended)
goals+=(Rattle.CurrentFinish.ordinary Rattle.CurrentFinish.tracked Rattle.CurrentFinish.extended)
goals+=(Rattle.CurrentFinish.storage Rattle.CurrentFinish.mirror Rattle.CurrentFinish.copied)
goals+=(Rattle.CurrentFinish.fine Rattle.CurrentFinish.invalidated Rattle.CurrentFinish.attempted)
goals+=(Rattle.CurrentFinish.guarded Rattle.CurrentFinish.verified Rattle.CurrentFinish.inspected)
goals+=(Rattle.CurrentFinish.identical Rattle.CurrentFinish.residual Rattle.CurrentFinish.downstream)
goals+=(Rattle.FirstFail.weight Rattle.FirstFail.decision Rattle.FirstFail.canonical)
goals+=(Rattle.FirstFail.rejected Rattle.FirstFail.exact Rattle.FirstFail.forced)
goals+=(Rattle.FirstFail.retry Rattle.FirstFail.no-retry Rattle.FirstFail.certificate)
goals+=(Rattle.FirstFail.observed Rattle.FirstFail.exit Rattle.FirstFail.requires)
goals+=(Rattle.FirstFail.authorized Rattle.FirstFail.unchanged Rattle.FirstFail.triggered)
goals+=(Rattle.FirstFail.equivalent Rattle.FirstFail.identical)
goals+=(Rattle.ReductionReplay.{winner,exchanged,eliminated,transition,exact,compatible,receipt,source})
goals+=(Rattle.ReductionReplay.{solution,free,vector,absent,missing-status,missing-vector,active,valid,verified})
goals+=(Rattle.PriceReplay.{equal,projected,exact,nearby})
goals+=(Rattle.PhaseReceipt.dispatch Rattle.PhaseReceipt.missing Rattle.PhaseReceipt.refused)
goals+=(Rattle.PhaseReceipt.activated Rattle.PhaseReceipt.prefix Rattle.PhaseReceipt.once)
goals+=(Rattle.PhaseReceipt.required Rattle.PhaseReceipt.charged Rattle.PhaseReceipt.stages)
goals+=(Rattle.PhaseReceipt.final-receipt Rattle.PhaseReceipt.decision Rattle.PhaseReceipt.no-query)
goals+=(Rattle.PhaseReceipt.original-query Rattle.PhaseReceipt.conflicting Rattle.PhaseReceipt.release)
goals+=(Rattle.PhaseReceipt.publish Rattle.PhaseReceipt.charged-once Rattle.PhaseReceipt.optimal)
goals+=(Rattle.FinalPlan.dead Rattle.FinalPlan.conflict Rattle.FinalPlan.iis)
goals+=(Rattle.FinalPlan.missing Rattle.FinalPlan.locked Rattle.FinalPlan.host)
goals+=(Rattle.FinalPlan.selected Rattle.FinalPlan.resolved Rattle.FinalPlan.validated)
goals+=(Rattle.FinalPlan.equivalent Rattle.FinalPlan.old Rattle.FinalPlan.success)
goals+=(Rattle.FinalPlan.once Rattle.FinalPlan.dispatch Rattle.FinalPlan.query)
goals+=(Rattle.FinalPlan.failed-lock-call Rattle.FinalPlan.priority Rattle.FinalPlan.retry-route)
goals+=(Rattle.FinalPlan.terminates)
goals+=(Rattle.FinalConflict.packed Rattle.FinalConflict.recovered Rattle.FinalConflict.orient)
goals+=(Rattle.FinalConflict.objective Rattle.FinalConflict.original Rattle.FinalConflict.safe)
goals+=(Rattle.FinalConflict.checked Rattle.FinalConflict.complement Rattle.FinalConflict.incomplete)
goals+=(Rattle.FinalConflict.rechecked Rattle.FinalConflict.lock-only Rattle.FinalConflict.boundary)
goals+=(Rattle.FinalAudit.request Rattle.FinalAudit.independent Rattle.FinalAudit.unchanged Rattle.FinalAudit.cases)
goals+=(Rattle.FinalAudit.authorized Rattle.FinalAudit.refuse Rattle.FinalAudit.total Rattle.FinalAudit.indexed)
goals+=(Rattle.FinalAudit.decoded Rattle.FinalAudit.checked Rattle.FinalAudit.certified Rattle.FinalAudit.local-only)
goals+=(Rattle.FinalAudit.restricted Rattle.FinalAudit.candidate-probe Rattle.FinalAudit.matches-iff Rattle.FinalAudit.validator)
goals+=(Rattle.FinalAudit.kernel Rattle.FinalAudit.same Rattle.FinalAudit.scalar Rattle.FinalAudit.listed)
goals+=(Rattle.FinalAudit.callback Rattle.FinalAudit.fresh-call Rattle.FinalAudit.outcome Rattle.FinalAudit.belongs)
goals+=(Rattle.FinalAudit.empty Rattle.FinalAudit.erase Rattle.FinalAudit.rollback Rattle.FinalAudit.exact-rows)
goals+=(Rattle.FinalAudit.retained-order Rattle.FinalAudit.linked Rattle.FinalAudit.replay Rattle.FinalAudit.reduce)
goals+=(Rattle.FinalAudit.backing Rattle.FinalAudit.rejected Rattle.FinalAudit.protect Rattle.FinalAudit.release)
goals+=(Rattle.FinalAudit.boundary Rattle.FinalAudit.temporary)
goals+=(Rattle.PriorityReceipt.nonnegative Rattle.PriorityReceipt.margins Rattle.PriorityReceipt.threshold)
goals+=(Rattle.PriorityReceipt.scalar Rattle.PriorityReceipt.folded Rattle.PriorityReceipt.expected)
goals+=(Rattle.PriorityReceipt.receipt Rattle.PriorityReceipt.agreed Rattle.PriorityReceipt.no-receipt)
goals+=(Rattle.PriorityReceipt.cut Rattle.PriorityReceipt.counted Rattle.PriorityReceipt.tie)
goals+=(Rattle.PriorityReceipt.queued Rattle.PriorityReceipt.queued-at Rattle.PriorityReceipt.preserve)
goals+=(Rattle.PriorityReceipt.no-loss Rattle.PriorityReceipt.eleven Rattle.PriorityReceipt.dot)
goals+=(Rattle.PriorityReceipt.rounded Rattle.PriorityReceipt.veto Rattle.PriorityReceipt.sentinel)
goals+=(Rattle.PriorityReceipt.goal-receipt Rattle.PriorityReceipt.native-goal Rattle.PriorityReceipt.authorize)
goals+=(Rattle.PriorityReceipt.missing Rattle.PriorityReceipt.release Rattle.PriorityReceipt.original)
goals+=(Rattle.StrictScan.cleanup Rattle.StrictScan.step Rattle.StrictScan.original)
goals+=(Rattle.StrictScan.identical Rattle.StrictScan.ray Rattle.StrictScan.diagnostic)
goals+=(Rattle.StrictScan.inspect Rattle.StrictScan.refine Rattle.StrictScan.mask)
goals+=(Rattle.StrictScan.suffix Rattle.StrictScan.receipt Rattle.StrictScan.verified)
goals+=(Rattle.StrictScan.retry Rattle.StrictScan.edges Rattle.StrictScan.terminal)
goals+=(Rattle.StrictScan.resume)
goals+=(Rattle.FirstReplay.shared Rattle.FirstReplay.store Rattle.FirstReplay.hit)
goals+=(Rattle.FirstReplay.saved Rattle.FirstReplay.prefix Rattle.FirstReplay.cells)
goals+=(Rattle.FirstReplay.staged Rattle.FirstReplay.issue Rattle.FirstReplay.authorized)
goals+=(Rattle.FirstReplay.unique Rattle.FirstReplay.forced Rattle.FirstReplay.direct)
goals+=(Rattle.FirstReplay.stable Rattle.FirstReplay.tested Rattle.FirstReplay.replay)
goals+=(Rattle.FirstReplay.equivalent Rattle.FirstReplay.identical)
goals+=(Rattle.BranchDirection.dispatch Rattle.BranchDirection.split Rattle.BranchDirection.fields)
goals+=(Rattle.BranchDirection.scalar Rattle.BranchDirection.decode Rattle.BranchDirection.aggregate)
goals+=(Rattle.BranchDirection.ordered Rattle.BranchDirection.compact Rattle.BranchDirection.host)
goals+=(Rattle.BranchDirection.compatible Rattle.BranchDirection.successful Rattle.BranchDirection.rejected)
goals+=(Rattle.BranchDirection.validated Rattle.BranchDirection.resolved Rattle.BranchDirection.layout)
goals+=(Rattle.BranchDirection.status Rattle.BranchDirection.kernel Rattle.BranchDirection.checked)
goals+=(Rattle.BranchDirection.retained Rattle.BranchDirection.graph Rattle.BranchDirection.equivalent)
goals+=(Rattle.BranchDirection.replay Rattle.BranchDirection.reuse Rattle.BranchDirection.absent)
goals+=(Rattle.BranchDirection.threshold Rattle.BranchDirection.prune Rattle.BranchDirection.queue)
goals+=(Rattle.RestartTrial.exact Rattle.RestartTrial.equivalent Rattle.RestartTrial.scan)
goals+=(Rattle.RestartTrial.price Rattle.RestartTrial.exchange Rattle.RestartTrial.pivot)
goals+=(Rattle.RestartTrial.separation)
goals+=(Rattle.Restart.equal-block Rattle.Restart.fresh Rattle.Restart.view)
goals+=(Rattle.Restart.physical Rattle.Restart.forced Rattle.Restart.replay)
goals+=(Rattle.Restart.stop Rattle.Restart.completed Rattle.Restart.packed)
goals+=(Rattle.Restart.pricing Rattle.Restart.visited Rattle.Restart.legacy)
goals+=(Rattle.Restart.stopped Rattle.Restart.materialized Rattle.Restart.adapter)
goals+=(Rattle.Restart.eligible Rattle.Restart.fallback Rattle.Restart.first)
goals+=(Rattle.Restart.aligned Rattle.Restart.agree Rattle.Restart.no-more)
goals+=(Rattle.Restart.unique Rattle.Restart.restart Rattle.Restart.continuation)
goals+=(Rattle.Terminal.criterion Rattle.Terminal.nearby Rattle.Terminal.factor)
goals+=(Rattle.Terminal.forced Rattle.Terminal.actions Rattle.Terminal.replay)
goals+=(Rattle.Terminal.identical Rattle.Terminal.terminal Rattle.Terminal.ready)
goals+=(Rattle.Terminal.observed Rattle.Terminal.retried Rattle.Terminal.two-ready)
goals+=(Rattle.Terminal.finished)
goals+=(Rattle.Preparation.finish Rattle.Preparation.selected Rattle.Preparation.nonbasic
        Rattle.Preparation.available Rattle.Preparation.scan Rattle.Preparation.unique
        Rattle.Preparation.begin Rattle.Preparation.missed Rattle.Preparation.retain
        Rattle.Preparation.exchange Rattle.Preparation.physical Rattle.Preparation.rebuild
        Rattle.Preparation.transition Rattle.Preparation.replay Rattle.Preparation.completed
        Rattle.Preparation.layout Rattle.Preparation.factor-prefix Rattle.Preparation.factor
        Rattle.Preparation.rows Rattle.Preparation.improve Rattle.Preparation.trace
        Rattle.Preparation.row-eq Rattle.Preparation.view Rattle.Preparation.deterministic
        Rattle.Preparation.next Rattle.Preparation.first-passing Rattle.Preparation.ordinary
        Rattle.Preparation.same-scan Rattle.Preparation.identical Rattle.Preparation.later
        Rattle.Preparation.initial-guard Rattle.Preparation.separate Rattle.Preparation.fallback
        Rattle.Preparation.commit Rattle.Preparation.forced Rattle.Preparation.refactor)
goals+=(Rattle.StageCommit.room Rattle.StageCommit.bounded Rattle.StageCommit.capacity
        Rattle.StageCommit.visit Rattle.StageCommit.membership Rattle.StageCommit.distinct
        Rattle.StageCommit.legal Rattle.StageCommit.authorized Rattle.StageCommit.fresh-valid
        Rattle.StageCommit.update Rattle.StageCommit.stamp-size Rattle.StageCommit.slice
        Rattle.StageCommit.spare Rattle.StageCommit.stamp Rattle.StageCommit.units
        Rattle.StageCommit.batch Rattle.StageCommit.replay-pins Rattle.StageCommit.unit-row
        Rattle.StageCommit.pin-coordinate Rattle.StageCommit.canonical Rattle.StageCommit.normalize
        Rattle.StageCommit.replay-lock Rattle.StageCommit.numeric Rattle.StageCommit.unpack
        Rattle.StageCommit.actions Rattle.StageCommit.locks Rattle.StageCommit.priority
        Rattle.StageCommit.replay Rattle.StageCommit.packed Rattle.StageCommit.commit
        Rattle.StageCommit.same-action Rattle.StageCommit.identical Rattle.StageCommit.witness
        Rattle.StageCommit.storage Rattle.StageCommit.strict-pins)
goals+=(Rattle.Extension.Vector.ids Rattle.Extension.Vector.tab Rattle.Extension.Vector.table
        Rattle.Extension.Vector.tableau Rattle.Extension.Vector.exchanged Rattle.Extension.Vector.swap
        Rattle.Extension.Float.word-add Rattle.Extension.Float.word-sub Rattle.Extension.Float.word-div
        Rattle.Extension.Float.nonzero Rattle.Extension.Float.div-one Rattle.Extension.Float.sub-plus
        Rattle.Extension.Float.add-zero Rattle.Extension.Float.zero-mul Rattle.Extension.Float.mul-zero
        Rattle.Extension.Float.zeros-sub Rattle.Extension.Board.initial Rattle.Extension.Board.source
        Rattle.Extension.Board.seed Rattle.Extension.Board.guard Rattle.Extension.Board.seeds
        Rattle.Extension.Board.canonical Rattle.Extension.Finite.usable Rattle.Extension.Finite.prior
        Rattle.Extension.Finite.normalized Rattle.Extension.Finite.progress Rattle.Extension.Finite.polished
        Rattle.Extension.Rank.initial Rattle.Extension.Rank.propagate Rattle.Extension.Rank.strong
        Rattle.Extension.Rank.no-underflow Rattle.Extension.Rank.protected Rattle.Extension.Rank.best
        Rattle.Extension.Rank.last Rattle.Extension.Pivot.exchanged Rattle.Extension.Pivot.eliminated
        Rattle.Extension.Pivot.finish Rattle.Extension.Pivot.step Rattle.Extension.Pivot.progress
        Rattle.Extension.Pivot.factored Rattle.Extension.Layout.legal Rattle.Extension.Layout.layout
        Rattle.Extension.Layout.extend Rattle.Extension.Layout.project Rattle.Extension.Layout.unique
        Rattle.Extension.Layout.round-trip Rattle.Extension.Layout.reconstruct Rattle.Extension.Stage.load
        Rattle.Extension.Stage.recover Rattle.Extension.Stage.rows-finite Rattle.Extension.Stage.inverted
        Rattle.Extension.Stage.solved Rattle.Extension.Stage.frozen Rattle.Extension.Dot.prefix-finite
        Rattle.Extension.Dot.overflow Rattle.Extension.Dot.appended Rattle.Extension.Dot.units
        Rattle.Extension.Dot.zeros Rattle.Extension.Dot.persists Rattle.Extension.Dot.example
        Rattle.Extension.Dot.exceptional Rattle.Extension.ImproveScore.preserved Rattle.Extension.ImproveScore.zero-ratio
        Rattle.Extension.ImproveScore.valid Rattle.Extension.ImproveScore.last Rattle.Extension.Refine.residual-finite
        Rattle.Extension.Refine.candidate Rattle.Extension.Refine.score Rattle.Extension.Refine.residual
        Rattle.Extension.Refine.prefix Rattle.Extension.Improve.physical Rattle.Extension.Improve.steps
        Rattle.Extension.Improve.stopped Rattle.Extension.Improve.nonfinite Rattle.Extension.Improve.complete
        Rattle.Extension.Polish.board Rattle.Extension.Polish.replay-counted Rattle.Extension.Polish.replay
        Rattle.Extension.Polish.extend Rattle.Extension.Polish.complete Rattle.Extension.Trial.ratios
        Rattle.Extension.Trial.leaving Rattle.Extension.Trial.price Rattle.Extension.Trial.word
        Rattle.Extension.Trial.step Rattle.Extension.Trial.same Rattle.Extension.Trial.exact
        Rattle.Extension.Trial.identity Rattle.Extension.Price.exact Rattle.Extension.Price.check
        Rattle.Extension.Price.empty Rattle.Extension.Price.terminal Rattle.Extension.Price.encoded
        Rattle.Extension.Price.host Rattle.Extension.Price.accepted Rattle.Extension.Price.publish
        Rattle.Extension.History.cold Rattle.Extension.History.recorded Rattle.Extension.History.identify
        Rattle.Extension.History.narrow Rattle.Extension.History.exchange Rattle.Extension.History.loaded
        Rattle.Extension.History.preserved Rattle.Extension.History.unique-extension Rattle.Extension.History.commute
        Rattle.Extension.History.capture Rattle.Extension.Prefix.prefix Rattle.Extension.Suffix.join
        Rattle.Extension.Suffix.complete Rattle.Extension.Suffix.resume Rattle.Extension.Suffix.audit
        Rattle.Extension.Suffix.room Rattle.Extension.Events.completed Rattle.Extension.Events.restored
        Rattle.Extension.Events.audit Rattle.Extension.Events.replayed Rattle.Extension.Events.equivalent
        Rattle.Extension.Events.changed Rattle.Extension.Events.verify Rattle.Extension.Events.cold-audit
        Rattle.Extension.Events.warm-verify Rattle.Extension.Complete.checked Rattle.Extension.Complete.prefix
        Rattle.Extension.Complete.complete Rattle.Extension.Complete.blank Rattle.Extension.Complete.unpack
        Rattle.Extension.Complete.audit Rattle.Extension.Complete.run Rattle.Extension.Complete.scanned
        Rattle.Extension.Complete.prepare Rattle.Extension.Complete.automatic Rattle.Extension.Unique.steps
        Rattle.Extension.Unique.aligned Rattle.Extension.Unique.stopped Rattle.Extension.Unique.same
        Rattle.Extension.Unique.report Rattle.Extension.Unique.copy Rattle.Extension.Scan.selected
        Rattle.Extension.Scan.longest Rattle.Extension.Scan.exact-prefix Rattle.Extension.Scan.cold-safety
        Rattle.Extension.Scan.complexity Rattle.Extension.Scan.from-packed Rattle.Extension.Scan.maximal
        Rattle.Extension.Running.state Rattle.Extension.Running.full Rattle.Extension.Running.leave
        Rattle.Extension.Running.bounds Rattle.Extension.Running.ready Rattle.Extension.Forced.forced
        Rattle.Extension.Forced.contract Rattle.Extension.Common.cut Rattle.Extension.Common.fresh
        Rattle.Extension.Total.automatic Rattle.Extension.Total.order Rattle.Extension.Total.reached
        Rattle.Extension.Total.unblocked Rattle.Extension.Total.progress Rattle.Extension.Total.excludes
        Rattle.Extension.Total.admissible Rattle.Extension.Total.total Rattle.Extension.Total.threshold
        Rattle.Extension.Total.warm Rattle.Extension.Total.supply)
goals+=(Rattle.FrontierReceipt.choose Rattle.FrontierReceipt.split-required Rattle.FrontierReceipt.cut
        Rattle.FrontierReceipt.bound Rattle.FrontierReceipt.split Rattle.FrontierReceipt.span
        Rattle.FrontierReceipt.neighbor Rattle.FrontierReceipt.order Rattle.FrontierReceipt.magnitude-test
        Rattle.FrontierReceipt.coverage Rattle.FrontierReceipt.early-leaf Rattle.FrontierReceipt.empty-prefix
        Rattle.FrontierReceipt.unsafe-leaf Rattle.FrontierReceipt.padding Rattle.FrontierReceipt.nonempty
        Rattle.FrontierReceipt.fast Rattle.FrontierReceipt.fast-fork Rattle.FrontierReceipt.fork
        Rattle.FrontierReceipt.install Rattle.FrontierReceipt.incumbent Rattle.FrontierReceipt.divided
        Rattle.FrontierReceipt.skipped-neighbor Rattle.FrontierReceipt.rounded Rattle.FrontierReceipt.gate)
goals+=(Rattle.DeliveryReceipt.unsigned Rattle.DeliveryReceipt.unique Rattle.DeliveryReceipt.represent
        Rattle.DeliveryReceipt.closest-rounded Rattle.DeliveryReceipt.bucket Rattle.DeliveryReceipt.monotone
        Rattle.DeliveryReceipt.exact Rattle.DeliveryReceipt.positive Rattle.DeliveryReceipt.bound
        Rattle.DeliveryReceipt.convert Rattle.DeliveryReceipt.scaled Rattle.DeliveryReceipt.singleton
        Rattle.DeliveryReceipt.decision Rattle.DeliveryReceipt.floating Rattle.DeliveryReceipt.accounting
        Rattle.DeliveryReceipt.finite Rattle.DeliveryReceipt.unsigned-add Rattle.DeliveryReceipt.verified
        Rattle.DeliveryReceipt.agree Rattle.DeliveryReceipt.stale Rattle.DeliveryReceipt.pinned
        Rattle.DeliveryReceipt.subnormal Rattle.DeliveryReceipt.half-way)
goals+=(Rattle.SourceBatch.word Rattle.SourceBatch.placed Rattle.SourceBatch.scale
        Rattle.SourceBatch.factors Rattle.SourceBatch.products Rattle.SourceBatch.receipt
        Rattle.SourceBatch.lifted Rattle.SourceBatch.independent Rattle.SourceBatch.divided
        Rattle.SourceBatch.prepared Rattle.SourceBatch.workspace Rattle.SourceBatch.status
        Rattle.SourceBatch.complete Rattle.SourceBatch.accepted Rattle.SourceBatch.valid
        Rattle.SourceBatch.equivalent Rattle.SourceBatch.hit Rattle.SourceBatch.observed
        Rattle.SourceBatch.unchanged Rattle.SourceBatch.equation)
goals+=(Rattle.TableauExitReceipt.{price,signs,ineligible,scanned,no-leave,indicated,proposal,detection})
goals+=(Rattle.TableauExitReceipt.{ordered,cleared,measured,observed,absent,optimal,unbounded,missing,finish-only})
goals+=(Rattle.TableauExitReceipt.{reject-optimal,reject-ray,verified,first,allowed,explained,honest,run-tableau,run-distinct,terminal})
goals+=(Rattle.TableauExitReceipt.{tiny,endpoint,overflow,scope})
[[ $(printf '%s\n' "${goals[@]}" | LC_ALL=C sort -u | wc -l) -eq "${#goals[@]}" ]] || { echo "duplicate bridge goal" >&2; exit 1; }
show=()
for name in "${goals[@]}"; do show+=(--show "$name"); done
if ! antt-core --kernel both --allow-native-ext "$extensions" -j 1 "${show[@]}" "$ANTT_CACHE_DIR" >"$tmp/core"; then
    tail -n 10 "$tmp/core" >&2
    exit 1
fi
grep -E '^kernel:|modules checked|^checked:|^passed|axioms:' "$tmp/core"
grep -Fxq 'passed' "$tmp/core"
[[ $(grep -c 'axioms: none' "$tmp/core") == "${#goals[@]}" ]]
