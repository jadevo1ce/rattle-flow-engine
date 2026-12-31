import type { NativeIntegerFrame } from '../nativeIntegerBackend';
import { finiteProposal } from '../finite-proposal';
import { exceedsFiniteColumns } from './frontier';
import { bindRattleFrame, isCanvasTrial } from '../nativeIntegerBackend';
import { mixedProposal, mixedCanvasProposal, mixedCanvasSession } from './mixed';
import { hasMixedLock } from './mixedLocks';
import { feasibleAmounts } from './amounts';
import { nativeStart, nativeCommit } from './mixedgrid';

export const feasible = feasibleAmounts;

/** Both proposal routes are optional. Only a completed, checked search can
 * supply a point. The caller still fixes driver counts and verifies the plan. */
export function rattleProposal(A: number[][], b: number[], c: number[], groups: number[][], budget: number) {
  return propose(A, b, c, groups, budget, 0, mixedCanvasProposal)?.point;
}

function propose(A: number[][], b: number[], c: number[], groups: number[][], budget: number, spent: number,
  canvas: typeof mixedCanvasProposal, lockOnly = false) {
  const plan = nativeStart(!!groups.length, hasMixedLock(A), isCanvasTrial(), lockOnly, budget, spent);
  if (!plan) return;
  let route = plan.first;
  let point;
  if (route === 1) {
    point = finiteProposal(A, b, c, groups, plan.left);
    if (!point) route = plan.next;
  }
  if (route === 2) point = mixedProposal(A, b, c, groups, plan.left);
  if (route === 3 || route === 4) point = canvas(A, b, c, groups, plan.left, route === 4);
  // A surviving price tie can certify an equality but cannot choose the
  // public count vector. Keep the original ordered tree in charge of ties.
  if (!point || ('tiedPrice' in point && point.tiedPrice)) return;
  const verified = feasible(A, b, point.x, c.length, groups);
  const commit = nativeCommit(route, budget, spent, point.spent, verified);
  if (!commit) return;
  return { point: { ...point, finite: commit.kind === 1 }, keep: commit.kind === 3, total: commit.total };
}

// A frame may be registered only during its own construction. This check
// has no reference to the solver factory when the Worker is not bundled.
type Issuance = { frame: NativeIntegerFrame; budget: number; create: typeof beginRattleFrame };
let issuing: Issuance | undefined;
export function issuingRattleFrame(frame: NativeIntegerFrame, budget: number, create: typeof beginRattleFrame) {
  return issuing?.frame === frame && issuing.budget === budget && issuing.create === create;
}

export function beginRattleFrame(budget: number): NativeIntegerFrame {
  let canvas = mixedCanvasSession();
  let wide = true;
  let used = 0;
  const frame: NativeIntegerFrame = {
    get spent() { return used; },
    get wide() { return wide && used > 0; },
    solve(A, b, c, groups, _relaxation, lockOnly = false) {
      const stage = canvas, spent = used;
      canvas = mixedCanvasSession();
      const result = propose(A, b, c, groups, budget, spent, stage, lockOnly);
      // Escape the entire speculative sequence. Returning a fractional LP
      // instead would silently relax an earlier integer objective lock.
      if (!result || used !== spent) throw new Error('Unproved Rattle integer stage');
      wide = wide && result.keep && exceedsFiniteColumns(c.length);
      if (result.keep) canvas = stage;
      used = result.total;
      return { status: 'optimal', value: result.point.value, x: result.point.x };
    },
  };
  return issue(frame, budget, beginRattleFrame);
}

// Independent control for comparing every stage with a fresh exact search.
// The public Worker never imports this factory. Even a comparison frame must
// obtain its own integer solution, verify it and commit the actual charge.
export function beginExactFrame(budget: number): NativeIntegerFrame {
  let used = 0;
  const frame: NativeIntegerFrame = {
    get spent() { return used; },
    solve(A, b, c, groups) {
      const spent = used;
      const point = mixedProposal(A, b, c, groups, budget - spent);
      if (!point) throw new Error('Missing strict proposal');
      const commit = nativeCommit(2, budget, spent, point.spent, feasible(A, b, point.x, c.length, groups));
      if (!commit || commit.kind !== 2 || used !== spent) throw new Error('Unproved strict proposal');
      used = commit.total;
      return { status: 'optimal', value: point.value, x: point.x };
    },
  };
  return issue(frame, budget, beginExactFrame);
}

function issue(frame: NativeIntegerFrame, budget: number, create: typeof beginRattleFrame) {
  // Observers may wrap solve, but cannot lower the recorded charge.
  Object.defineProperty(frame, 'spent', { configurable: false });
  const previous = issuing;
  issuing = { frame, budget, create };
  try {
    return bindRattleFrame(frame, budget, create);
  } finally {
    issuing = previous;
  }
}
