import { legacyCalculation, rattleOnly } from './rt/execution';
import { freePair, type Primal, type Proposal } from './freePair';
import { columnFold } from './columnFold';
import { chainPivot } from './chainPivot';
import { pinBasis } from './pinBasis';
import { pinPorts } from './pinPorts';
import { blockPivot, blockPivotEnabled, blockPivotWidth } from './rt/blockpivot';
import { exactPivot, exactPivotEnabled } from './rt/exactpivot';
import { widePivot, widePivotEnabled, widePivotWidth } from './rt/widepivot';
import { childDecision, onMiss, pivot, probe, proposalDecision, recovery, recoveryDecision } from './rt/recoverplan';

// Compatibility path for the disabled module or a trapped call. The tableau
// is [A I b] with a single positive denominator. A proposal never replaces a
// primal/dual or a ray check on the original problem.
const upper = 1n << 63n;
const overflow = Symbol('pivot capacity');
const fits = (v: bigint) => typeof v === 'bigint' && v >= -upper && v < upper;
function checked(v: bigint) {
  if (!fits(v)) throw overflow;
  return v;
}

function compatible(A: bigint[][], b: bigint[], c: bigint[], limit: number, wide = false, primal?: Primal): Proposal | undefined {
  const m = A.length, n = c.length, end = n + m;
  const guard = wide ? (v: bigint) => v : checked;
  const large = wide && (m > 4 || n > 8);
  // A gain comparison needs one price and two minors. For m <= 12
  // a bound of 96 bits covers (m+1)*(m!)^3. For larger inputs revert
  // to pricing alone, without comparing products beyond the bit limit.
  const cap = large ? 1n << BigInt(Math.floor((16384 - 96) / (3*m + 1))) : 0n, lower = -cap;
  const fitsGain = (x: bigint) => x > lower && x < cap;
  const gains = large && A.every(row => row.every(fitsGain)) && b.every(fitsGain) && c.every(fitsGain);
  const basis = A.map((_, i) => n + i);
  const table = A.map((row, i) => [...row, ...basis.map(j => j === n + i ? 1n : 0n), b[i]]);
  let denominator = 1n, steps = 0;
  function pivot(h: number, j: number) {
    if (steps === limit) return false;
    const row = table[h], negative = row[j] < 0n;
    if (negative) for (let k = 0; k <= end; k++) row[k] = guard(-row[k]);
    const p = row[j];
    for (let i = 0; i < m; i++) if (i !== h) {
      const values = table[i], a = values[j];
      for (let k = 0; k <= end; k++) {
        const z = guard(guard(p * values[k]) - guard(a * row[k]));
        if (z % denominator !== 0n) return false;
        values[k] = z / denominator;
      }
    }
    denominator = row[j];
    basis[h] = j;
    steps++;
    return true;
  }
  for (const first of [true, false]) {
    // Artificial variables of positive value preclude a feasible basis.
    // At zero, a pivot of either sign ejects one without moving the point.
    if (!first) for (let i = 0; i < m; i++) if (basis[i] >= n) {
      if (table[i][end] !== 0n) return;
      const j = table[i].findIndex((v, k) => k < n && v !== 0n);
      if (j >= 0 && !pivot(i, j)) return;
    }
    const costs = first ? [...c.map(() => 0n), ...b.map(() => 1n)] : [...c, ...b.map(() => 0n)];
    for (;;) {
      if (large && first && basis.every((id, i) => id < n || !table[i][end])) break;
      const width = first ? end : n;
      // If the ratio is tied in Phase I, eject an artificial first.
      const rank = (i: number) => large && first ? (basis[i] + m) % end : basis[i];
      let j = -1, h = -1, best = 0n, num = 0n, den = 1n;
      for (let k = 0; k < width; k++) {
        let price = guard(denominator * costs[k]);
        for (let i = 0; i < m; i++) price = guard(price - guard(costs[basis[i]] * table[i][k]));
        if (price >= 0n) continue;
        let out = -1;
        for (let i = 0; i < m; i++) if (table[i][k] > 0n) {
          if (out < 0) { out = i; continue; }
          const left = guard(table[i][end] * table[out][k]), right = guard(table[out][end] * table[i][k]);
          if (left < right || (left === right && rank(i) < rank(out))) out = i;
        }
        if (!large || out < 0) { j = k; h = out; break; }
        // Compare the exact change -price * step, up to the common
        // denominator. A zero step is still an eligible degenerate pivot.
        const gain = gains ? -price * table[out][end] : 0n;
        const a = gain * den, b = num * table[out][k];
        if (a > b || (a === b && price < best)) {
          num = gain; den = table[out][k]; best = price;
          j = k; h = out;
        }
      }
      if (j < 0) break;
      if (h < 0) {
        if (first) return;
        const ray = c.map(() => 0n);
        ray[j] = denominator;
        for (let i = 0; i < m; i++) if (basis[i] < n) ray[basis[i]] = guard(-table[i][j]);
        primal?.(basis, table, denominator);
        return { basis, steps, ray };
      }
      if (!pivot(h, j)) return;
    }
    if (wide && first && basis.some((j,i) => j >= n && table[i][end] > 0n)) {
      // This is D times the phase-I dual. The caller checks both signs
      // directly, without trusting the pivot sequence or optimality.
      const conflict = b.map(() => 0n);
      for (let i = 0; i < m; i++) if (basis[i] >= n) {
        for (let k = 0; k < m; k++) conflict[k] += table[i][n+k];
      }
      return { basis, steps, conflict };
    }
  }
  primal?.(basis, table, denominator);
  return { basis, steps };
}

// One entry from each input row bounds a minor by m! * cap^m. The
// block layout includes room for a difference of two such products.
export function supportsWidePivot(A: bigint[][], b: bigint[], c: bigint[]) {
  return blockPivotWidth(A,b,c) !== undefined;
}

// A structural miss (null) spends no pivots. Once a child ran, even an
// undefined result consumes the attempt. No child runs under the planner lock.
function propose(mode: number, A: bigint[][], b: bigint[], c: bigint[], limit: number,
  retry: boolean, supported: boolean, primal?: Primal): Proposal | undefined {
  const small = supported && mode === pivot.wide && widePivotWidth(A,b,c) !== undefined;
  // The outer scheduler has already debited previous pivots. Here the
  // flag only selects a host replay. A strict replay rebuilds the
  // native table at the remaining limit, including any reduced child.
  const hostReplay = retry && !rattleOnly;
  const plan = proposalDecision(mode,A.length,c.length,limit,+hostReplay,+supported,+small);
  // Without a checked plan, only the explicitly requested native engine
  // may run. No structural child, alternate engine or extra quota.
  if (!plan && (!supported || (mode === pivot.wide && !small))) return;
  let action = plan?.first ?? mode;
  if (plan && action === pivot.pair) {
    // Elimination may reveal proportional columns. Fold before pivoting.
    const reduced = freePair(A,b,c,limit,
      (M,rhs,cost,left,primal) => columnFold(M,rhs,cost,left,primal,
        (matrix,bounds,prices,fuel,read) => proposeBlockPivot(matrix,bounds,prices,fuel,retry,read)),
      supportsWidePivot);
    if (reduced !== null) return reduced;
    action = plan.onNull;
  }
  // Only a disabled or trapped native engine can use the compatibility
  // transition. A normal decline has no step count to replay for free.
  if (action === pivot.exact) {
    const result = exactPivot(A,b,c,limit);
    if (result || exactPivotEnabled()) return result;
    action = plan?.compat ?? pivot.hostExact;
  } else if (action === pivot.wide) {
    const result = widePivot(A,b,c,limit);
    if (result || widePivotEnabled()) return result;
    action = plan?.compat ?? pivot.hostWide;
  } else if (action === pivot.block) {
    if (blockPivotEnabled()) {
      const result = blockPivot(A,b,c,limit,primal);
      if (result || blockPivotEnabled()) return result;
    }
    action = plan?.compat ?? pivot.hostWide;
  }
  if (action === pivot.hostWide) {
    return legacyCalculation('exactPivot.compatible-wide', () => compatible(A,b,c,limit,true,primal));
  }
  if (action === pivot.hostExact) {
    return legacyCalculation('exactPivot.compatible-i64', () => {
      try { return compatible(A,b,c,limit); }
      catch (e) { if (e !== overflow) throw e; }
    });
  }
}

export function proposeBlockPivot(A: bigint[][], b: bigint[], c: bigint[], limit: number,
  retry = false, primal?: Primal): Proposal | undefined {
  if (!Number.isInteger(limit) || limit < 0 || limit > 16 || !supportsWidePivot(A,b,c)) return;
  return propose(pivot.block,A,b,c,limit,retry,true,primal);
}

export function proposeWidePivot(A: bigint[][], b: bigint[], c: bigint[], limit: number, retry = false): Proposal | undefined {
  return wideAttempt(A,b,c,limit,retry);
}

// A top-level recovery already measured this table for recover_plan.
// The selected engine still validates its own input and capacity. Never
// carry this probe into a reduced child or across a retry.
function wideAttempt(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    retry: boolean, supported?: boolean): Proposal | undefined {
  if (!Number.isInteger(limit) || limit < 0 || limit > 16 || !(supported ?? supportsWidePivot(A,b,c))) return;
  return propose(pivot.wide,A,b,c,limit,retry,true);
}

// Indexed reads include holes that Array.every skips. An incomplete
// packet cannot enter either the i64 engine or its reference replay.
function signedRow(row: bigint[], n: number) {
  if (!Array.isArray(row) || row.length !== n) return false;
  for (let j = 0; j < n; j++) if (!fits(row[j])) return false;
  return true;
}

export function proposePivot(A: bigint[][], b: bigint[], c: bigint[], limit: number, retry = false): Proposal | undefined {
  if (!Array.isArray(A) || !Array.isArray(b) || !Array.isArray(c) ||
      A.length < 1 || A.length > 12 || !c.length || c.length > 20 || b.length !== A.length
      || !Number.isInteger(limit) || limit < 0 || limit > 64) return;
  let supported = signedRow(c,c.length);
  for (let i = 0; supported && i < A.length; i++) {
    supported = fits(b[i]) && b[i] >= 0n && signedRow(A[i],c.length);
  }
  return propose(pivot.exact,A,b,c,limit,retry,supported);
}

// The planner issues one command at a time. Only an explicit acceptance
// may publish a hit. A missing receipt cannot start another probe.
function reducedProposal(A: bigint[][], b: bigint[], c: bigint[], left: number, retry: boolean) {
  let result: Proposal | undefined;
  let command = childDecision(0,false,left,0);
  while (command !== probe.stop) {
    switch (command) {
      case probe.basis: result = pinBasis(A,b,c,left); break;
      case probe.ports: result = pinPorts(A,b,c,left); break;
      case probe.wide: result = proposeWidePivot(A,b,c,left,retry); break;
      case probe.accept: return result;
      default: return;
    }
    command = childDecision(command,result !== undefined,left,result ? result.steps : 0);
  }
}

// The LP caller still checks every returned basis, conflict or direction
// against the original data and alone debits the shared certificate budget.
export function runPivotRecovery(A: bigint[][], b: bigint[], c: bigint[], limit: number, options: {
  face: boolean; suspect: boolean; tiny: boolean; infeasible: boolean;
  mixed: boolean; peak: boolean; retry: boolean; blocks: boolean;
}) {
  const { face, suspect, tiny, infeasible, mixed, peak, retry, blocks } = options;
  const supported = supportsWidePivot(A,b,c);
  const plan = recoveryDecision(A.length,c.length,limit,+face,+supported,
    +b.includes(0n),+suspect,+tiny,+infeasible,+mixed,+peak,+retry,+blocks);
  // Work done to prepare this table remains charged. No pivot was started,
  // and there is no permission to spend a secondary quota on a miss.
  if (!plan) return {
    plan: { action: recovery.stop, quota: 0, reserve: 0, miss: onMiss.stop, work: 0 },
    proposal: undefined,
  };
  const { action, quota } = plan;
  // After contracting homogeneous transfers, fixed sources and independent
  // ports may already determine a full basis. These probes cost no pivots on miss.
  const proposal = action === recovery.chain ? chainPivot(A,b,c,quota,
    (M,rhs,cost,left) => reducedProposal(M,rhs,cost,left,retry), supportsWidePivot)
    : action === recovery.wide ? wideAttempt(A,b,c,quota,retry,supported)
    : proposePivot(A,b,c,quota,retry);
  return { plan, proposal };
}
