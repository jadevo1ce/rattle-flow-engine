import type { LpResult } from './lp';
import { issuingRattleFrame } from './rt/native';
import { rattleOnly } from './rt/execution';
import { extendsDomain } from './rt/emptyPaths';
import { extendMixedRow, mixedRightSides } from './rt/mixedLocks';

export interface NativeIntegerFrame {
  spent: number;
  readonly wide?: boolean;
  solve(A: number[][], b: number[], c: number[], groups: number[][], relaxation: () => LpResult, lockOnly?: boolean): LpResult;
}
type FrameFactory = (budget: number) => NativeIntegerFrame;
type Args = Parameters<NativeIntegerFrame['solve']>;
type Stage = {
  start(...args: Args): Args;
  accept(result: LpResult, used: number): LpResult;
};
type Request = {
  factory: FrameFactory; budget: number;
  direct?: NativeIntegerFrame; issuer?: NativeIntegerFrame;
  stage?: Stage; used: number; failed: boolean;
};
let opening: Request | undefined;
let request: Request | undefined;

function reject(owner: Request): never {
  owner.failed = true;
  throw new Error('Unverified integer proposal stage');
}

// The ordinary worker invokes the Rattle factory directly. An observer
// may also wrap that factory to collect a trace. In that case bind the
// result and charge before returning control to the observer.
export function bindRattleFrame(frame: NativeIntegerFrame, budget: number, create: FrameFactory) {
  const owner = opening;
  if (!owner) return frame;
  if (!issuingRattleFrame(frame, budget, create) || owner.budget !== budget || owner.issuer) return reject(owner);
  owner.issuer = frame;
  if (owner.factory === create) {
    owner.direct = frame;
    return frame;
  }
  const run = frame.solve;
  frame.solve = (...args) => {
    const stage = owner.stage;
    if (!stage || owner !== request || owner.failed || frame.spent !== owner.used) return reject(owner);
    const inputs = stage.start(...args);
    const result = run(...inputs);
    if (owner.stage !== stage || owner !== request || frame.spent <= owner.used) return reject(owner);
    return stage.accept(result, frame.spent);
  };
  return frame;
}

// Pass private copies to observation hooks. The locked rows retain the
// original exact data, even when two distinct RHSs round to the same double.
function observed(owner: Request, frame: NativeIntegerFrame, A: number[][], b: number[], c: number[], groups: number[][],
  relaxation: () => LpResult, lockOnly: boolean) {
  if (owner.stage || owner.failed) return reject(owner);
  const source = { A, b, groups, locks: mixedRightSides(A, b), proofs: [], size: 0 };
  const rows = A.map(row => extendMixedRow(row, [])), rhs = b.slice(), cost = c.slice(), sets = groups.map(g => g.slice());
  const same = () => rows.length === A.length && rhs.length === b.length && cost.length === c.length
    && c.every((v, j) => Object.is(cost[j], v)) && extendsDomain(source, rows, rhs, sets, mixedRightSides(rows, rhs));
  let entered = false, receipt: LpResult | undefined;
  const stage: Stage = {
    start(a, d, q, g, _solve, intermediate = false) {
      if (entered || request !== owner || owner.stage !== stage) return reject(owner);
      entered = true;
      if (a !== rows || d !== rhs || q !== cost || g !== sets || typeof intermediate !== 'boolean'
        || (intermediate && !lockOnly) || !same() || owner.failed) return reject(owner);
      // Solve on the caller's private model, never on the observer's copies.
      return [A, b, c, groups, relaxation, intermediate];
    },
    accept(result, spent) {
      if (receipt || owner.failed || !entered || !Number.isSafeInteger(spent)
        || spent < owner.used || spent > owner.budget) return reject(owner);
      owner.used = spent;
      if (result.x) Object.freeze(result.x);
      receipt = Object.freeze(result);
      return receipt;
    },
  };
  owner.stage = stage;
  try {
    const relax = () => {
      if (owner.issuer) return reject(owner);
      stage.start(rows, rhs, cost, sets, relax, lockOnly);
      return stage.accept(relaxation(), frame.spent);
    };
    const result = frame.solve(rows, rhs, cost, sets, relax, lockOnly);
    if (owner.failed || !receipt || result !== receipt || frame.spent !== owner.used || !same()) return reject(owner);
    return receipt;
  } catch (error) {
    owner.failed = true;
    throw error;
  } finally {
    owner.stage = undefined;
  }
}

let factory: FrameFactory | undefined;
// A new provider may have a different search cost or prove a different
// diagnostic. Reinstalling the same provider leaves warm entries usable.
let generation = 0;
export const nativeIntegerGeneration = () => generation;
export const nativeProposalGeneration = () => factory ? generation : undefined;
let active: NativeIntegerFrame | undefined;
let canvasTrial = false;
const counters = { attempts: 0, accepted: 0, relaxed: 0 };
export const nativePublicationStats = () => ({ ...counters });
export const isCanvasTrial = () => canvasTrial;
export function recordNativeAcceptance() { counters.accepted++; }

export function setNativeIntegerSolver(next: FrameFactory | undefined): void {
  if (next !== factory) generation++;
  factory = next;
}
export function nativeIntegerStage(
  A: number[][], b: number[], c: number[], groups: number[][], relaxation: () => LpResult, lockOnly = false,
): LpResult | undefined {
  if (!active) return;
  return request && request.direct !== active
    ? observed(request, active, A, b, c, groups, relaxation, lockOnly)
    : active.solve(A, b, c, groups, relaxation, lockOnly);
}

/** The ordinary search retains its full budget if a native proposal is unproved. */
export function nativeIntegerProposal<T>(callback: () => T, budget: number, canvas = false): { result: T; spent: number; wide?: true } | undefined {
  if (!factory) return undefined;
  const previous = active, previousTrial = canvasTrial;
  if (canvas) counters.attempts++;
  const parent = request, previousOpening = opening;
  const owner: Request | undefined = rattleOnly ? { factory, budget, used: 0, failed: false } : undefined;
  let frame: NativeIntegerFrame;
  opening = owner;
  try {
    frame = factory(budget);
  } finally {
    opening = previousOpening;
  }
  request = owner;
  active = frame;
  canvasTrial = canvas;
  try {
    const result = callback(), spent = frame.spent;
    if (!Number.isSafeInteger(spent) || spent < 0 || spent > budget) throw new Error('Invalid integer proposal charge');
    if (owner && owner.direct !== frame && (owner.failed || owner.used !== spent)) return reject(owner);
    // Only accept structural evidence from the in-module factory itself.
    // Observers, external providers and partial requests stay budget-specific.
    if (canvas && owner?.direct === frame && !owner.failed && frame.wide === true) {
      return { result, spent, wide: true };
    }
    return { result, spent };
  } finally {
    request = parent;
    active = previous;
    canvasTrial = previousTrial;
  }
}
