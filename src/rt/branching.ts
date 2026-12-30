import { legacyCalculation } from './execution';
import { wasm } from './branching.generated';
import { runtime } from './runtime';

const rt = runtime('branching', wasm, 65536,
  'reuse_probe', 'root_defer', 'review_reuse_probe', 'review_root_defer');

// Soft declines are local to the supplied packet. The native transition
// and its separately exported replay must agree before dispatch.
function agreed(first: unknown, replay: unknown, max: number) {
  if (typeof first === 'number' && Number.isInteger(first) && first >= 0 && first <= max
      && !Object.is(first,-0) && Object.is(first,replay)) return first;
}
function word(first: unknown, replay: unknown, min: bigint) {
  if (typeof first === 'bigint' && first >= min && first <= 9007199254740991n && first === replay) return first;
}

// Keep these IDs in sync with kernel/branching/src/main.rt. Only the current
// action and its observations cross the boundary. No LP work runs inside a
// Wasm call. Compatibility replays only a rejected transition. In strict
// mode a rejection blocks the solve, including when a code was in range.
export enum Branch {
  Queue = 0,
  Solve = 1,
  Bound = 2,
  Select = 3,
  Certify = 4,
  Audit = 5,
  Compare = 6,
  Remember = 7,
  Commit = 8,
  Exclude = 9,
  LowerFirst = 10,
  UpperFirst = 11,
  LowerLast = 12,
  UpperLast = 13,
  PartialBest = 14,
  PartialUnknown = 15,
  PartialRoot = 16,
  Unknown = 17,
  Finish = 18,
  UncertainRoot = 19,
  Conflict = 20,
  Unresolved = 22,
}

// Check the returned action before the host can consume a missing result
// or publish an incumbent. An unresolved LP takes precedence over cutoff.
export function scheduleBranch(
  exhausted: boolean, pending: boolean, unknown: boolean, best: boolean,
  uncertainRoot: boolean, partitioned: boolean, unresolved = false,
): Branch {
  const next = rt.call(api => {
    const args = [+unresolved, +exhausted, +pending, +unknown, +best, +uncertainRoot, +partitioned] as const;
    return agreed(api.fn.queue_decision(...args),api.fn.review_queue_decision(...args),Branch.Unresolved);
  });
  if (next !== undefined) return next;

  return legacyCalculation('integer.schedule', () => {
    if (unresolved) return Branch.Unresolved;
    if (exhausted) return best ? Branch.PartialBest : unknown ? Branch.PartialUnknown : Branch.PartialRoot;
    if (pending) return Branch.Solve;
    if (unknown) return Branch.Unknown;
    if (best) return Branch.Finish;
    return uncertainRoot && !partitioned ? Branch.UncertainRoot : Branch.Conflict;
  });
}

export function nodeDisposition(conflict: boolean, incomplete: boolean) {
  const next = rt.call<'discard' | 'defer' | 'retain' | undefined>(({ fn }) => {
    const code = agreed(fn.node_disposition(+conflict,+incomplete),
      fn.review_node_disposition(+conflict,+incomplete),2);
    if (code !== undefined) return (['discard','defer','retain'] as const)[code];
  });
  if (next !== undefined) return next;
  return legacyCalculation('integer.nodeDisposition', (): 'discard' | 'defer' | 'retain' =>
    conflict ? 'discard' : incomplete ? 'defer' : 'retain');
}

type RootPlan = { domain: 'closed' | 'selected' | 'all'; replay: 'keep' | 'ordinary' | 'certified' };
const domains = ['closed', 'selected', 'all'] as const;
const replays = ['keep', 'ordinary', 'certified'] as const;

export function rootPlan(
  infeasible: boolean, conflict: boolean, ordinary: boolean, vents: boolean, selected: boolean,
): RootPlan {
  const plan = rt.call<RootPlan | undefined>(({ fn }) => {
    const args = [+infeasible, +conflict, +ordinary, +vents, +selected] as const;
    const answer = fn.root_plan(...args), proof = fn.review_root_plan(...args);
    if (!Array.isArray(answer) || answer.length !== 2 || !Array.isArray(proof) || proof.length !== 2
        || !Object.hasOwn(answer,0) || !Object.hasOwn(answer,1)
        || !Object.hasOwn(proof,0) || !Object.hasOwn(proof,1)) return;
    const domain = agreed(answer[0],proof[0],2), replay = agreed(answer[1],proof[1],2);
    if (domain === undefined || replay === undefined) return;
    return { domain: domains[domain], replay: replays[replay] };
  });
  if (plan) return plan;
  return legacyCalculation('integer.rootPlan', (): RootPlan => {
    const retry = infeasible && !conflict && ordinary && vents;
    const all = (conflict || retry) && ordinary;
    return {
      domain: all ? 'all' : selected ? 'selected' : 'closed',
      replay: (conflict || retry) && (all ? vents : selected) ? retry ? 'certified' : 'ordinary' : 'keep',
    };
  });
}

export function rootResume(certified: boolean, verified: boolean): boolean {
  const adopt = rt.call(({ fn }) => {
    const code = agreed(fn.root_resume(+certified,+verified),fn.review_root_resume(+certified,+verified),1);
    if (code !== undefined) return code === 1;
  });
  if (adopt !== undefined) return adopt;
  return legacyCalculation('integer.rootResume', () => !certified || verified);
}

// Optional and isolated: a trap must leave ordinary branching and the
// independent fixed-count checks available for the full report.
export function deferRootReport(
  ordinary: boolean, shared: boolean, discrete: boolean, provider: boolean,
  certified: boolean, primal: boolean, clean: boolean, retry: boolean,
): boolean {
  if (!rt.enabled || typeof ordinary !== 'boolean' || typeof shared !== 'boolean'
    || typeof discrete !== 'boolean' || typeof provider !== 'boolean' || typeof certified !== 'boolean'
    || typeof primal !== 'boolean' || typeof clean !== 'boolean' || typeof retry !== 'boolean') return false;
  return rt.isolated('dedicated', 'root_defer')?.call(({ fn }) => {
    if (typeof fn.root_defer !== 'function') return;
    const args = [+ordinary, +shared, +discrete, +provider, +certified, +primal, +clean, +retry] as const;
    return fn.root_defer(...args) === 1 && rt.isolated('dedicated','review_root_defer')
      ?.call(api => api.fn.review_root_defer(...args) === 1) === true;
  }) === true;
}

export function pruneGate(stable: boolean, lower: boolean): boolean {
  const permit = rt.call(({ fn }) => {
    const code = agreed(fn.prune_gate(+stable,+lower),fn.review_prune_gate(+stable,+lower),1);
    if (code !== undefined) return code === 1;
  });
  return permit ?? legacyCalculation('integer.pruneGate', () => stable && lower);
}

// Observations refer to the just-completed action. At Bound the three bits
// are incumbent, stable domain, strict loss. At Certify they are existence
// and verification. At Compare they are incumbent and strict improvement.
export function advanceBranch(action: Branch, a = false, b = false, c = false): Branch {
  // Progress alone cannot justify pruning a feasible root or committing
  // a leaf without its certificate. Require the exact successor.
  const expected = () => {
    switch (action) {
      case Branch.Solve: return a ? Branch.Bound : Branch.Queue;
      case Branch.Bound: return a && b && c ? Branch.Queue : Branch.Select;
      case Branch.Select: return a ? (b ? Branch.UpperFirst : Branch.LowerFirst) : Branch.Certify;
      case Branch.Certify: return a ? (b ? Branch.Compare : Branch.Audit) : Branch.Exclude;
      case Branch.Audit: return a ? Branch.Exclude : Branch.Remember;
      case Branch.Compare: return !a || b ? Branch.Commit : Branch.Queue;
      case Branch.LowerFirst: return a ? Branch.Queue : Branch.UpperLast;
      case Branch.UpperFirst: return a ? Branch.Queue : Branch.LowerLast;
      default: return Branch.Queue;
    }
  };
  if (!Number.isInteger(action) || action < Branch.Solve || action > Branch.UpperLast) {
    return legacyCalculation('integer.advance', () => expected());
  }
  const next = rt.call(({ fn }) => {
    return agreed(fn.advance(action,+a,+b,+c),fn.review_advance(action,+a,+b,+c),Branch.UpperLast);
  });
  return next ?? legacyCalculation('integer.advance', () => expected());
}

// Cleanup verifies the domain left by the probe and fixed-supply trials.
// Return preserves the LP's original certificate, including missing or
// incomplete verification. Retired candidate codes remain unassigned.
export enum Candidate {
  Probe = 0,
  Reopen = 1,
  Restrict = 2,
  Trial = 3,
  SkipTrial = 4,
  TakeTrial = 5,
  Cleanup = 6,
  Verify = 8,
  Return = 11,
  Reject = 12,
  Invalid = 13,
}

interface CandidateObservation {
  conflict?: boolean;
  // Reopen permission at Probe only.
  gate?: boolean;
  restrict?: boolean;
  fast?: boolean;
}

// On any refusal keep the ordinary probe. This receipt can never
// authorize a candidate, even when there are no outlets to restrict.
export function reuseProbe(submitted: boolean, shared: boolean, complete: boolean, caps: boolean, fast: boolean) {
  // A trap here must not disable the ordinary fixed-count verification.
  return rt.isolated('dedicated','reuse_probe')?.call(({ fn }) => {
    if (typeof fn.reuse_probe !== 'function') return false;
    const args = [+submitted, +shared, +complete, +caps, +fast] as const;
    return fn.reuse_probe(...args) === 1 && rt.isolated('dedicated','review_reuse_probe')
      ?.call(api => api.fn.review_reuse_probe(...args) === 1) === true;
  }) === true;
}

export function candidateStep(
  phase: Candidate, { conflict = false, gate = false, restrict = false, fast = false }: CandidateObservation = {},
): Candidate {
  if (!Number.isInteger(phase) || phase < Candidate.Probe || phase > Candidate.Invalid) return Candidate.Invalid;
  const checked = rt.call(({ fn }) => {
    const args = [phase, +conflict, +gate, +restrict, +fast] as const;
    return agreed(fn.candidate_step(...args),fn.review_candidate_step(...args),Candidate.Invalid);
  });
  if (checked !== undefined) return checked;
  return legacyCalculation('integer.candidate', () =>
    candidateTransition(phase, conflict, gate, restrict, fast));
}

function candidateTransition(
  phase: Candidate, conflict: boolean, gate: boolean, restrict: boolean, fast: boolean,
): Candidate {
  switch (phase) {
    case Candidate.Probe:
    case Candidate.Reopen:
      if (conflict) return phase === Candidate.Probe && gate ? Candidate.Reopen : Candidate.Reject;
      if (restrict) return Candidate.Restrict;
      return fast ? Candidate.Return : Candidate.Cleanup;
    case Candidate.Restrict: return fast ? Candidate.Return : Candidate.Cleanup;
    case Candidate.Trial: return conflict ? Candidate.SkipTrial : Candidate.TakeTrial;
    case Candidate.Cleanup: return Candidate.Verify;
    case Candidate.Verify: return conflict ? Candidate.Reject : Candidate.Return;
    default: return Candidate.Invalid;
  }
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

// Return the next counter, or zero when this visit would exceed the limit.
// A rejected or duplicate bound never requests a charge in the first place.
export function chargeBranch(spent: number, budget: number): number {
  if (rt.enabled && count(spent) && count(budget)) {
    const next = rt.call(({ fn }) => {
      const args = [BigInt(spent),BigInt(budget)] as const;
      return word(fn.charge(...args),fn.review_charge(...args),0n);
    });
    if (next !== undefined) return Number(next);
  }
  return legacyCalculation('integer.charge', () => spent >= budget ? 0 : spent + 1);
}

// A zero allowance still admits a proposal. The u64 all-ones sentinel is
// returned as -1n through the Wasm i64 interface and means no proposal.
export function nativeAllowance(budget: number, numerical: boolean, shared: boolean): number | undefined {
  if (rt.enabled && count(budget)) {
    const left = rt.call(({ fn }) => {
      const args = [BigInt(budget),+numerical,+shared] as const;
      return word(fn.allowance(...args),fn.review_allowance(...args),-1n);
    });
    if (left !== undefined) return left === -1n ? undefined : Number(left);
  }
  return legacyCalculation('integer.allowance', () =>
    numerical && shared && budget > 0 ? Math.max(0, budget - 1) : undefined);
}

export enum Publication {
  Ordinary = 0,
  Verify = 1,
  Finish = 2,
  Pending = 3,
  Accept = 4,
}

// At Ordinary, test the proposal and its solver status. At Verify, test
// the fixed-count candidate and its certificate. At Finish, test both
// completion flags on the residual plan before recording acceptance.
export function publicationStep(phase: Publication, present: boolean, verified: boolean): Publication {
  const expected = () => {
    if (phase === Publication.Finish) return present && verified ? Publication.Accept : Publication.Pending;
    if (present && verified) {
      if (phase === Publication.Ordinary) return Publication.Verify;
      if (phase === Publication.Verify) return Publication.Finish;
    }
    return Publication.Ordinary;
  };
  if (!Number.isInteger(phase) || phase < Publication.Ordinary || phase > Publication.Accept) {
    return legacyCalculation('integer.publication', () => expected());
  }
  const next = rt.call(({ fn }) => {
    return agreed(fn.publication(phase,+present,+verified),
      fn.review_publication(phase,+present,+verified),Publication.Accept);
  });
  return next ?? legacyCalculation('integer.publication', () => expected());
}

export function rootPartition(previous: boolean, root: boolean, lower: number, upper: number): boolean {
  if (rt.enabled && count(lower) && count(upper)) {
    const next = rt.call(({ fn }) => {
      const args = [+previous,+root,BigInt(lower),BigInt(upper)] as const;
      const code = agreed(fn.partition(...args),fn.review_partition(...args),1);
      if (code !== undefined) return code === 1;
    });
    if (next !== undefined) return next;
  }
  return legacyCalculation('integer.partition', () => previous || (root && upper >= 0 && lower === upper + 1));
}
