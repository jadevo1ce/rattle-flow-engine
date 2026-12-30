import { compareInteger, optionalCompare } from './extendedInteger';
import { credit } from './certcontrol';
import { receiptWord, receiptWords } from './replayReceipt';
import { legacyCalculation, rattleOnly } from './execution';
import { mergeBasis, pivotWork } from './pivotcheck';
import { wasm } from './recoverplan.generated';
import { runtime } from './runtime';

const rt = runtime('recoverplan', wasm);
export const recoveryPlannerEnabled = () => rt.enabled;
const bit = (x: number) => x === 0 || x === 1;
const within = (x: number, lo: number, hi: number) => Number.isInteger(x) && x >= lo && x <= hi;
const dimensions = (m: number, n: number, limit: number) =>
  within(m,1,24) && within(n,1,32) && within(limit,1,16);

export const recovery = { stop: 0, wide: 1, chain: 2, narrow: 3 } as const;
export const onMiss = { stop: 0, auxiliary: 1, basis: 2 } as const;
export const pivot = { stop: 0, exact: 1, wide: 2, block: 3, pair: 4, hostExact: 5, hostWide: 6 } as const;

// Local decision formulas are reserved for the comparison profile.
// An unavailable checked command never restores a spent allowance.
function start(m: number, n: number, limit: number, face: number, zero: number,
  exhausted: number, left: number) {
  if (!m || !n || m > 24 || n > 32 || limit <= 0 || exhausted) return 0;
  if ((m > 12 || n > 20) && (!face || m-limit > 12 || n-limit > 20 || !zero)) return 0;
  const work = (n+m+1) * m * (1 + (m > 4 || n > 8 ? 3 : 2) * limit);
  return work > left ? 0 : work;
}

export function recoverStart(m: number, n: number, limit: number, face: number, zero: number,
  exhausted: number, left: number): number | undefined {
  if (!rt.enabled || !dimensions(m,n,limit) || !bit(face) || !bit(zero) ||
      !bit(exhausted) || !within(left,0,0x7fff_ffff)) return;
  return rt.call(({ fn }) => {
    const args = [m,n,limit,face,zero,exhausted,left] as const;
    if (fn.recover_start === fn.review_recover_start) throw new Error('Aliased recover_start');
    const work = receiptWord('recover_start',fn.recover_start(...args),fn.review_recover_start(...args));
    return work;
  });
}

// The largest possible charge is 57 * 24 * 49. Leave the original sum
// comparison to the caller for nonintegral budgets outside the ABI.
export function recoveryWork(m: number, n: number, limit: number, face: boolean, zero: boolean,
  exhausted: boolean, used: number, ceiling: number) {
  const left = Number.isSafeInteger(ceiling) && Number.isSafeInteger(used) && used >= 0
    ? ceiling < 0 ? 0 : credit(used,ceiling,0x7fff_ffff) : Infinity;
  return recoverStart(m,n,limit,+face,+zero,+exhausted,left) ??
    (rattleOnly ? 0 : start(m,n,limit,+face,+zero,+exhausted,left));
}

type Recovery = { action: number; quota: number; reserve: number; miss: number; work: number };

function dispatch(m: number, n: number, limit: number, face: number, supported: number,
  zero: number, suspect: number, tiny: number, infeasible: number, mixed: number,
  peak: number, retry: number, blocks: number): Recovery {
  const wide = face && supported &&
    ((suspect && tiny) || infeasible || mixed || m > 4 || n > 8 || peak);
  const chain = !supported && face && zero;
  const action = wide ? recovery.wide : chain ? recovery.chain : recovery.narrow;
  const reserve = !wide && !chain && face && suspect && !retry && !mixed && n+m <= 20
    ? Math.min(m+1,limit >> 1) : 0;
  const miss = reserve && blocks ? onMiss.auxiliary : face && !retry && mixed ? onMiss.basis : onMiss.stop;
  const work = miss === onMiss.auxiliary ? (n+2*m+1)*m*(1+2*reserve)
    : miss === onMiss.basis ? 4*m*n*(m+n+1) : 0;
  return { action, quota:limit-reserve, reserve, miss, work };
}

export function recoverPlan(m: number, n: number, limit: number, face: number, supported: number,
  zero: number, suspect: number, tiny: number, infeasible: number, mixed: number,
  peak: number, retry: number, blocks: number): Recovery | undefined {
  if (!rt.enabled || !dimensions(m,n,limit) ||
      ![face,supported,zero,suspect,tiny,infeasible,mixed,peak,retry,blocks].every(bit)) return;
  return rt.call(({ fn }) => {
    const args = [m,n,limit,face,supported,zero,suspect,tiny,infeasible,mixed,peak,retry,blocks] as const;
    if (fn.recover_plan === fn.review_recover_plan) throw new Error('Aliased recover_plan');
    const [action, quota, reserve, miss, work] = receiptWords('recover_plan',5,
      fn.recover_plan(...args),fn.review_recover_plan(...args));
    return { action, quota, reserve, miss, work };
  });
}

export function recoveryDecision(...args: Parameters<typeof dispatch>): Recovery | undefined {
  return recoverPlan(...args) ?? (rattleOnly ? undefined : dispatch(...args));
}

export const reduction = { stop: 0, exact: 1, fan: 2, child: 3 } as const;
export const probe = { stop: 0, basis: 1, ports: 2, wide: 3, accept: 4 } as const;

// Reference builds also run with every native module disabled. Keep the
// original order available there without admitting it to a strict realm.
function referenceReduction(stage: number, scan: number, limit: number, spent: number, supported: boolean) {
  if (scan === 0 && (stage === 0 || stage === 2)) return { action: reduction.exact, left: limit };
  if (scan === 1 && stage < 2) return { action: reduction.fan, left: limit };
  if (scan !== 2 || !spent || spent > limit) return;
  const left = limit - spent;
  if (supported) return { action: reduction.child, left };
  if (stage < 2 && left > 0) return { action: reduction.fan, left };
}

type Reduced = { A: bigint[][]; b: bigint[]; c: bigint[]; steps: readonly unknown[] };
type Scan<T extends Reduced> = (limit: number) => T | null | undefined;
type Supports = (A: bigint[][], b: bigint[], c: bigint[]) => boolean;

function reductionDecision(stage: number, table: Reduced | null | undefined, limit: number, supports: Supports) {
  const scan = table === undefined ? 0 : table === null ? 1 : 2;
  const spent = table?.steps.length ?? 0;
  const supported = !!table && supports(table.A,table.b,table.c);
  if (!within(limit,0,16) || !within(spent,0,16) || typeof supported !== 'boolean') return;
  const plan = rt.enabled ? rt.call(({ fn }) => {
    const args = [stage,scan,limit,spent,+supported] as const;
    if (fn.recover_reduce === fn.review_recover_reduce) throw new Error('Aliased recover_reduce');
    const [action,left] = receiptWords('recover_reduce',2,
      fn.recover_reduce(...args),fn.review_recover_reduce(...args));
    if (action > reduction.child || left > limit) throw new Error('Invalid recover_reduce command');
    return { action, left };
  }) : undefined;
  return plan ?? (rattleOnly ? undefined : referenceReduction(stage,scan,limit,spent,supported));
}

// Scan callbacks and the width probe run outside the planner's Wasm lock.
// Preserve null (complete scan, no deletion) and undefined (decline).
export function reductionOrder<T extends Reduced>(family: 'chain' | 'fan', limit: number,
  bulk: Scan<T>, exact: Scan<T>, supports: Supports) {
  if (rattleOnly && !rt.enabled) return;
  let table = bulk(limit);
  let plan = reductionDecision(family === 'chain' ? 0 : 2,table,limit,supports);
  if (plan?.action === reduction.exact) {
    table = exact(plan.left);
    plan = reductionDecision(family === 'chain' ? 1 : 3,table,plan.left,supports);
  }
  if (plan && plan.action !== reduction.stop) return { ...plan, table };
}

function referenceChild(after: number, hit: boolean, left: number, spent: number) {
  if (hit) return after && spent <= left ? probe.accept : probe.stop;
  return spent || after === probe.wide ? probe.stop : after + 1;
}

export function childDecision(after: number, hit: boolean, left: number, spent: number) {
  if (!within(after,0,3) || typeof hit !== 'boolean' || !within(left,0,16) || !within(spent,0,16))
    return probe.stop;
  const next = rt.enabled ? rt.call(({ fn }) => {
    const args = [after,+hit,left,spent] as const;
    if (fn.recover_child === fn.review_recover_child) throw new Error('Aliased recover_child');
    const action = receiptWord('recover_child',fn.recover_child(...args),fn.review_recover_child(...args));
    if (action > probe.accept || (action && action <= after)) throw new Error('Invalid recover_child command');
    return action;
  }) : undefined;
  return next ?? (rattleOnly ? probe.stop : referenceChild(after,hit,left,spent));
}

type Proposal = { first: number; onNull: number; compat: number };

function proposal(mode: number, m: number, n: number, limit: number, retry: number,
  supported: number, small: number): Proposal {
  if (!supported) return { first:pivot.stop, onNull:0, compat:0 };
  if (mode === pivot.exact) return { first:retry ? pivot.hostExact : pivot.exact,
    onNull:0, compat:retry ? 0 : pivot.hostExact };
  const pair = mode === pivot.wide && !small && (m > 4 || n > 8);
  const direct = retry ? pivot.hostWide : mode === pivot.wide && small ? pivot.wide : pivot.block;
  return { first:pair ? pivot.pair : direct, onNull:pair ? direct : 0, compat:retry ? 0 : pivot.hostWide };
}

export function proposalPlan(mode: number, m: number, n: number, limit: number, retry: number,
  supported: number, small: number): Proposal | undefined {
  if (!rt.enabled || !within(mode,1,3) || !within(m,1,12) || !within(n,1,20) ||
      !within(limit,0,mode === pivot.exact ? 64 : 16) || !bit(retry) || !bit(supported) || !bit(small)) return;
  return rt.call(({ fn }) => {
    const args = [mode,m,n,limit,retry,supported,small] as const;
    if (fn.proposal_plan === fn.review_proposal_plan) throw new Error('Aliased proposal_plan');
    const [first, onNull, compat] = receiptWords('proposal_plan',3,
      fn.proposal_plan(...args),fn.review_proposal_plan(...args));
    return { first, onNull, compat };
  });
}

export function proposalDecision(...args: Parameters<typeof proposal>): Proposal | undefined {
  return proposalPlan(...args) ?? (rattleOnly ? undefined : proposal(...args));
}

const u32 = (x: number) => within(x,0,0xffff_ffff);
const flag = (x: boolean) => typeof x === 'boolean';

// Zero stops the current cursor. A missing receipt cannot trigger a scaled
// trial, replace the incumbent with a repair, or claim a conflict.
function retry(after: number, face: boolean, complete: boolean, ambiguous: boolean,
  exhausted: boolean, pivots: number, m: number, n: number, rows: number, cells: number): 0 | 1 | 2 {
  if (complete) return 0;
  // Products too large for exact JS multiplication already exceed any u32
  // cell ceiling. For host-only inputs keep the original numeric comparison.
  if (after === 0 && face && !exhausted && pivots < 16 && m <= rows && m*n <= cells) return 1;
  return after <= 1 && (face || ambiguous) && m <= 24 && n <= 32 ? 2 : 0;
}

export function postRetry(after: number, face: boolean, complete: boolean, ambiguous: boolean,
  exhausted: boolean, pivots: number, m: number, n: number, rows: number, cells: number): 0 | 1 | 2 | undefined {
  if (!rt.enabled || ![after,pivots,m,n,rows,cells].every(u32) ||
      ![face,complete,ambiguous,exhausted].every(flag)) return;
  return rt.call(({ fn }) => {
    const args = [after,+face,+complete,+ambiguous,+exhausted,pivots,m,n,rows,cells] as const;
    if (fn.post_retry === fn.review_post_retry) throw new Error('Aliased post_retry');
    const action = receiptWord('post_retry',fn.post_retry(...args),fn.review_post_retry(...args));
    if (action !== 0 && action !== 1 && action !== 2)
      throw new Error('Unknown post_retry action');
    return action;
  });
}

export function retryDecision(...args: Parameters<typeof retry>): 0 | 1 | 2 {
  return postRetry(...args) ?? (rattleOnly ? 0 : retry(...args));
}

function accept(present: boolean, infeasible: boolean, optimal: boolean, requested: boolean,
  locked: boolean, partial: boolean, proved: boolean): 0 | 1 | 2 {
  if (!present) return 0;
  if (!infeasible || !optimal || requested || (locked && !partial)) return 1;
  return proved && partial ? 2 : 0;
}

export function postAccept(present: boolean, infeasible: boolean, optimal: boolean, requested: boolean,
  locked: boolean, partial: boolean, proved: boolean): 0 | 1 | 2 | undefined {
  if (!rt.enabled || ![present,infeasible,optimal,requested,locked,partial,proved].every(flag)) return;
  return rt.call(({ fn }) => {
    const args = [+present,+infeasible,+optimal,+requested,+locked,+partial,+proved] as const;
    if (fn.post_accept === fn.review_post_accept) throw new Error('Aliased post_accept');
    const action = receiptWord('post_accept',fn.post_accept(...args),fn.review_post_accept(...args));
    if (action !== 0 && action !== 1 && action !== 2)
      throw new Error('Unknown post_accept action');
    return action;
  });
}

export function acceptDecision(...args: Parameters<typeof accept>): 0 | 1 | 2 {
  return postAccept(...args) ?? (rattleOnly ? 0 : accept(...args));
}

// Acceptance consults surviving projected locks. The audit instead uses
// the original system's lock marker, including fully projected rows.
function audit(after: number, complete: boolean, face: boolean, ray: boolean, requested: boolean,
  partial: boolean, forced: boolean, equation: boolean, locked: boolean, mixed: boolean,
  proved: boolean): 0 | 1 | 2 | 3 | 4 {
  if (complete) return 0;
  if (after === 0 && face && (ray || requested)) return 1;
  if (after <= 1 && face && partial && forced) return 2;
  if (after <= 2 && (requested || equation)) {
    if (locked) return proved ? 0 : 3;
    if (equation && !(mixed && proved)) return 4;
  }
  return 0;
}

export function postAudit(after: number, complete: boolean, face: boolean, ray: boolean, requested: boolean,
  partial: boolean, forced: boolean, equation: boolean, locked: boolean, mixed: boolean,
  proved: boolean): 0 | 1 | 2 | 3 | 4 | undefined {
  if (!rt.enabled || !u32(after) ||
      ![complete,face,ray,requested,partial,forced,equation,locked,mixed,proved].every(flag)) return;
  return rt.call(({ fn }) => {
    const args = [after,+complete,+face,+ray,+requested,+partial,+forced,+equation,+locked,+mixed,+proved] as const;
    if (fn.post_audit === fn.review_post_audit) throw new Error('Aliased post_audit');
    const action = receiptWord('post_audit',fn.post_audit(...args),fn.review_post_audit(...args));
    if (action !== 0 && action !== 1 && action !== 2 && action !== 3 && action !== 4)
      throw new Error('Unknown post_audit action');
    return action;
  });
}

export function auditDecision(...args: Parameters<typeof audit>): 0 | 1 | 2 | 3 | 4 {
  return postAudit(...args) ?? (rattleOnly ? 0 : audit(...args));
}

export const witnessAction = { stop:0, skip:1, solve:2, accept:3 } as const;
export const witnessTest = { reject:0, prepare:1, verify:2 } as const;

// The comparison profile keeps the existing numerical trace. A missing
// command in the strict solver cannot enable a comparison calculation.
function referenceWitnessRow(used: Uint8Array, cursor: number, hit: boolean) {
  if (hit && cursor && cursor <= used.length && used[cursor-1] === 0)
    return {action:witnessAction.accept,next:cursor};
  if (hit || cursor >= used.length || used[cursor] > 1) return {action:witnessAction.stop,next:0};
  return {action:used[cursor] ? witnessAction.skip : witnessAction.solve,next:cursor+1};
}

function referenceWitnessGate(phase: number, sign: number, count: number, rank: number) {
  return sign && count === rank && phase <= 1 ? phase+1 : 0;
}

// The current row is still part of the original matrix. Send the complete
// mask twice in disjoint regions. Never reuse the first call's input as
// the independent reviewer's source, even if both return the same packet.
export function witnessRow(used: Uint8Array, cursor: number, hit: boolean) {
  if (!(used instanceof Uint8Array) || !u32(used.length) || !u32(cursor) || !flag(hit)) return;
  const m = used.length;
  const receipt = rt.call(({fn,workspace,memory}) => {
    if (fn.witness_row === fn.review_witness_row) throw new Error('Aliased witness_row');
    const {ptr,buffer} = workspace(2*m);
    const primary = new Uint8Array(buffer,Number(ptr),m);
    const review = new Uint8Array(buffer,Number(ptr)+m,m);
    primary.set(used);
    review.set(used);
    const args = [BigInt(m),cursor,+hit] as const;
    const check = () => {
      if (memory.buffer !== buffer) throw new Error('Invalid witness_row memory');
      for (let j=0;j<m;j++) if (primary[j] !== used[j] || review[j] !== used[j])
        throw new Error('Changed witness_row mask');
    };
    const first = fn.witness_row(ptr,...args);
    check();
    const second = fn.review_witness_row(ptr+BigInt(m),...args);
    const [action,next] = receiptWords('witness_row',2,first,second);
    check();
    if (action > witnessAction.accept || next > m ||
        (action === witnessAction.stop ? next !== 0 :
          action === witnessAction.accept ? !hit || !cursor || next !== cursor :
          hit || next !== cursor+1)) throw new Error('Invalid witness_row');
    return {action,next};
  });
  return receipt ?? (rattleOnly ? undefined : referenceWitnessRow(used,cursor,hit));
}

// The denominator and RHS dot may be wider than a machine word. Only
// their checked signs cross the ABI. No scaling or extra debit is needed.
export function witnessGate(phase: number, value: bigint | undefined, count: number, rank: number) {
  if (!u32(phase) || !u32(count) || !u32(rank)
      || (value !== undefined && typeof value !== 'bigint')) return;
  const sign = value === undefined ? 0 : rattleOnly ? optionalCompare(value,0n)
    : value === 0n ? 0 : value < 0n ? -1 : 1;
  if (sign === undefined) return;
  const receipt = rt.call(({fn}) => {
    if (fn.witness_gate === fn.review_witness_gate) throw new Error('Aliased witness_gate');
    const args = [phase,+(value !== undefined),sign+1,count,rank] as const;
    const code = receiptWord('witness_gate',fn.witness_gate(...args),fn.review_witness_gate(...args));
    if (code > witnessTest.verify || (code && (code !== phase+1 || value === undefined || count !== rank)))
      throw new Error('Invalid witness_gate');
    return code;
  });
  return receipt ?? (rattleOnly ? undefined : referenceWitnessGate(phase,sign,count,rank));
}

export const lockedStep = { stop: 0, projected: 1, full: 2, component: 3, accepted: 4 } as const;

// A missing projection and a valid projection with no shared columns
// are different. The ledger is read again after each completed attempt.
export function lockedTrial(after: number, width: number | undefined, n: number, exhausted: boolean, hit: boolean) {
  if (!u32(after) || !u32(n) || (width !== undefined && (!u32(width) || width > n))
      || !flag(exhausted) || !flag(hit)) return;
  const receipt = rt.call(({ fn }) => {
    const args = [after, +(width !== undefined), width ?? 0, n, +exhausted, +hit] as const;
    if (fn.locked_trial === fn.review_locked_trial) throw new Error('Aliased locked_trial');
    const step = receiptWord('locked_trial', fn.locked_trial(...args), fn.review_locked_trial(...args));
    if (step > lockedStep.accepted || (step && step <= after)
        || (step && step < lockedStep.accepted && (hit || exhausted))
        || (step === lockedStep.projected && (width === undefined || width >= n))
        || (step === lockedStep.accepted && (!after || !hit)))
      throw new Error('Invalid locked_trial');
    return step;
  });
  return receipt ?? (rattleOnly ? undefined : legacyCalculation('lp.lockedTrial', () => {
    if (hit) return after > 0 && after <= 3 ? lockedStep.accepted : lockedStep.stop;
    if (exhausted || after >= 3) return lockedStep.stop;
    if (!after && width !== undefined && width < n) return lockedStep.projected;
    return after <= 1 ? lockedStep.full : lockedStep.component;
  }));
}

export const lockedOrientation = { reject: 0, forward: 1, reverse: 2 } as const;

// Only a checked exact comparison enters the strict selector. No part
// of the potentially wide target is converted to a floating-point value.
export function lockedDirection(target: bigint, dependent: boolean) {
  if (typeof target !== 'bigint' || !flag(dependent)) return;
  const sign = rattleOnly ? optionalCompare(target, 0n) : compareInteger(target, 0n);
  if (sign === undefined) return;
  const receipt = rt.call(({ fn }) => {
    const args = [sign + 1, +dependent] as const;
    if (fn.locked_direction === fn.review_locked_direction) throw new Error('Aliased locked_direction');
    const code = receiptWord('locked_direction', fn.locked_direction(...args), fn.review_locked_direction(...args));
    if (code > lockedOrientation.reverse || (code && (!dependent || !sign)))
      throw new Error('Invalid locked_direction');
    return code;
  });
  return receipt ?? (rattleOnly ? undefined : legacyCalculation('lp.lockedDirection', () =>
    !dependent || !sign ? lockedOrientation.reject
      : sign > 0 ? lockedOrientation.forward : lockedOrientation.reverse));
}

// Full rank is not required. Reserve both selection passes and the trial
// reconstruction before selecting rows or touching the original problem.
export function recoveryBasisWork(m: number, n: number, remaining: number): number | undefined {
  if (!within(m,1,64) || !within(n,1,64) ||
      !(remaining === Infinity || (Number.isSafeInteger(remaining) && remaining >= 0))) return;
  const left = Math.min(remaining,0x7fff_ffff);
  const referenceWork = () => {
    const work = m*(n+1)*(2*n+1);
    return work <= left ? work : 0;
  };
  const charged = rt.call(({ fn }) => {
    const args = [m,n,left] as const;
    if (fn.recover_work === fn.review_recover_work) throw new Error('Aliased recover_work');
    const amount = receiptWord('recover_work',fn.recover_work(...args),fn.review_recover_work(...args));
    return amount;
  }) ?? (rattleOnly ? pivotWork(m,n,0,left) : referenceWork());
  return charged || undefined;
}

function selection(indices: readonly number[], bound: number): Uint32Array | undefined {
  try {
    if (!Array.isArray(indices)) return;
    const r = indices.length;
    if (!within(r,1,bound)) return;
    const chosen = new Uint32Array(r);
    for (let i = 0; i < r; i++) {
      const j = Object.getOwnPropertyDescriptor(indices,i)?.value;
      if (!within(j,0,bound-1) || (i && chosen[i-1] >= j)) return;
      chosen[i] = j;
    }
    return chosen;
  } catch { return; }
}

// The producer scatters into a poisoned buffer. A separate row-order
// pass verifies every label, including unchanged artificial columns.
// The original LP still checks the primal and dual on this proposal.
export function recoveryBasis(m: number, n: number, selected: readonly number[],
  columns: readonly number[]): number[] | undefined {
  if (!within(m,1,64) || !within(n,1,64)) return;
  const rows = selection(selected,m), cols = selection(columns,n);
  if (!rows || !cols || rows.length !== cols.length) return;
  const r = rows.length;
  const basis = rt.call(({ fn, workspace, memory }) => {
    if (fn.recover_basis === fn.review_recover_basis) throw new Error('Aliased recover_basis');
    const { ptr, buffer } = workspace(4*(2*r+m));
    const words = new Uint32Array(buffer,Number(ptr),2*r+m);
    words.set(rows);
    words.set(cols,r);
    words.fill(0xffff_ffff,2*r);
    const width = BigInt(r), size = BigInt(m);
    const args = [ptr,width,ptr+4n*width,width,ptr+8n*width,size,n] as const;
    const check = (code: unknown) => {
      if (code !== 1 || memory.buffer !== buffer) throw new Error('Inconsistent recover_basis');
      for (let j = 0; j < r; j++) {
        if (words[j] !== rows[j] || words[r+j] !== cols[j]) throw new Error('Modified recover_basis input');
      }
    };
    check(fn.recover_basis(...args));
    const out = Array.from(words.subarray(2*r));
    check(fn.review_recover_basis(...args));
    for (let i = 0; i < m; i++) {
      if (out[i] >= n+m || out[i] !== words[2*r+i]) throw new Error('Inconsistent recover_basis');
    }
    return out;
  });
  if (basis) return basis;
  if (rattleOnly) return mergeBasis(m,n,rows,cols,false);
  // Both selections are already fixed. Each unselected row keeps its
  // original artificial variable n+i.
  const fallback = Array.from({length:m}, (_,i) => n+i);
  for (let j = 0; j < r; j++) fallback[rows[j]] = cols[j];
  return fallback;
}

// Pack only the proposed independent rows. A source lock may represent a
// different number from its binary64 display and bypasses this ordering.
function priorityRows(A: number[][], b: number[], selected: number[], n: number) {
  try {
    if (!Array.isArray(A) || !Array.isArray(b) || !Array.isArray(selected)
        || !within(A.length,1,64) || b.length !== A.length || !within(n,2,64)
        || !within(selected.length,1,n-1)) return;
    const rows = new Float64Array(selected.length*(n+1));
    let last = -1, p = 0;
    for (let k = 0; k < selected.length; k++) {
      const i = Object.getOwnPropertyDescriptor(selected,k)?.value;
      if (!within(i,last+1,A.length-1)) return;
      last = i;
      const row = Object.getOwnPropertyDescriptor(A,i)?.value;
      if (!Array.isArray(row) || row.length !== n) return;
      for (let j = 0; j <= n; j++) {
        const v = j === n ? Object.getOwnPropertyDescriptor(b,i)?.value
          : Object.getOwnPropertyDescriptor(row,j)?.value;
        if (!Number.isFinite(v)) return;
        rows[p++] = v;
      }
    }
    return rows;
  } catch { return; }
}

// b_i>b_k forces positive mass on A_ij>A_kj for at least one j.
// Compare the original numbers directly, including adjacent dyadics.
function priorityFlags(rows: Float64Array, n: number) {
  const flags = new Uint8Array(n);
  for (let i = 0; i < rows.length; i += n+1) for (let k = 0; k < rows.length; k += n+1) {
    if (rows[i+n] <= rows[k+n]) continue;
    let only = -1;
    for (let j = 0; j < n; j++) if (rows[i+j] > rows[k+j]) {
      if (only >= 0) { only = -1; break; }
      only = j;
    }
    if (only >= 0) flags[only] = 1;
  }
  return flags;
}

function priorityOrder(flags: Uint8Array) {
  const order: number[] = [];
  for (let bit = 1; bit >= 0; bit--) {
    for (let j = 0; j < flags.length; j++) if (flags[j] === bit) order.push(j);
  }
  return order;
}

function readPriority(rows: Float64Array, n: number) {
  return rt.call(({ fn, workspace, memory }) => {
    if (!fn.recover_priority) return;
    if (fn.recover_priority === fn.review_recover_priority) throw new Error('Aliased recover_priority');
    const { ptr, buffer } = workspace(rows.byteLength + 4*n);
    const table = new Float64Array(buffer,Number(ptr),rows.length);
    const flagPtr = ptr+BigInt(rows.byteLength), width = BigInt(n);
    const bits = new Uint8Array(buffer,Number(flagPtr),n);
    const replay = new Uint8Array(buffer,Number(flagPtr+width),n);
    table.set(rows);
    bits.fill(255);
    const args = [ptr,BigInt(rows.length),n] as const;
    const check = () => {
      if (memory.buffer !== buffer) throw new Error('Invalid recover_priority buffer');
      for (let i = 0; i < rows.length; i++) {
        if (!Object.is(table[i],rows[i])) throw new Error('Modified recover_priority input');
      }
    };
    const code = fn.recover_priority(...args,flagPtr,width);
    check();
    if (code === 0) return;
    const expected = bits.slice();
    replay.fill(254);
    if (code !== 1 || fn.review_recover_priority(...args,flagPtr+width,width) !== 1)
      throw new Error('Invalid recover_priority');
    check();
    const verify = () => {
      if (memory.buffer !== buffer) throw new Error('Invalid recover_order buffer');
      for (let j = 0; j < n; j++) {
        if (expected[j] > 1 || bits[j] !== expected[j] || replay[j] !== expected[j])
          throw new Error('Inconsistent recover_priority');
      }
    };
    verify();
    // Keep each order attached to its own verified mask. Sorting never
    // releases the runtime lock or starts a second modular selection.
    if (fn.recover_order === fn.review_recover_order) throw new Error('Aliased recover_order');
    const out = flagPtr+2n*width;
    const first = new Uint8Array(buffer,Number(out),n);
    const second = new Uint8Array(buffer,Number(out+width),n);
    first.fill(255);
    if (fn.recover_order(flagPtr,width,out,width) !== 1) throw new Error('Invalid recover_order');
    verify();
    const order = Array.from(first);
    second.fill(254);
    if (fn.review_recover_order(flagPtr+width,width,out+width,width) !== 1)
      throw new Error('Invalid review_recover_order');
    verify();
    for (let j = 0; j < n; j++) {
      if (order[j] >= n || order[j] !== first[j] || order[j] !== second[j])
        throw new Error('Inconsistent recover_order');
    }
    return order;
  });
}

export function recoveryPriority(A: number[][], b: number[], selected: number[], n: number) {
  if (!rt.enabled) return;
  const rows = priorityRows(A,b,selected,n);
  return rows && readPriority(rows,n);
}

export function recoveryColumnOrder(A: number[][], b: number[], selected: number[], n: number) {
  const rows = priorityRows(A,b,selected,n);
  if (!rows) return;
  const order = readPriority(rows,n);
  // Without a checked priority hint, strict recovery lets the modular
  // selector work in source order. No new trial or budget is needed.
  if (order || rattleOnly) return order;
  return legacyCalculation('rt.recoverplan.priority', () => priorityOrder(priorityFlags(rows,n)));
}

// All four receipts below are checked against the original inputs. A
// checker may replace a missing receipt only in the compatibility build.
function aux(m: number, n: number, limit: number, mixed: boolean, exact: boolean) {
  return m && n && m+n <= 20 && limit && limit <= 16 && !mixed && exact
    ? (n+2*m+1)*m*(1+2*limit) : 0;
}

export function auxiliaryWork(m: number, n: number, limit: number, mixed: boolean, exact: boolean) {
  if (![m,n,limit].every(u32) || !flag(mixed) || !flag(exact)) return;
  const check = () => aux(m,n,limit,mixed,exact);
  return rt.call(({ fn }) => {
    const args = [m,n,limit,+mixed,+exact] as const;
    if (fn.recover_aux === fn.review_recover_aux) throw new Error('Aliased recover_aux');
    const amount = receiptWord('recover_aux',fn.recover_aux(...args),fn.review_recover_aux(...args));
    return amount;
  }) ?? (rattleOnly ? undefined : check());
}

export function auxiliaryResidual(complete: boolean, n: number, flags: readonly number[]) {
  if (!flag(complete) || !u32(n) || !Array.isArray(flags) || flags.length > 20) return;
  const size = flags.length;
  for (let i = 0; i < size; i++) if (!bit(flags[i])) return;
  const check = () => complete && n > 0 && n < size && flags.includes(1,n);
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(Math.max(4,4*size));
    const words = new Uint32Array(buffer,Number(ptr),size);
    words.set(flags);
    const verify = () => {
      if (memory.buffer !== buffer) throw new Error('Invalid recover_residual buffer');
      for (let i = 0; i < size; i++) if (words[i] !== flags[i]) throw new Error('Modified recover_residual input');
    };
    if (fn.recover_residual === fn.review_recover_residual) throw new Error('Aliased recover_residual');
    const code = fn.recover_residual(+complete,n,ptr,BigInt(size));
    verify();
    receiptWord('recover_residual',code,fn.review_recover_residual(+complete,n,ptr,BigInt(size)));
    verify();
    return code === 1;
  }) ?? (rattleOnly ? undefined : check());
}

export const componentAction = { stop: 0, split: 1, skip: 2, prepare: 3, attempt: 4 } as const;

function component(stage: number, count: number, m: number, k: number, pivots: number,
  exhausted: boolean, locked: boolean, work: number, supported: boolean) {
  if (exhausted || pivots >= 16 || stage > 2 || (stage && count < 2)) return { action:0, limit:0, debit:0 };
  const limit = 16-pivots;
  if (!stage) return { action:1, limit, debit:0 };
  if (m && m <= 12 && k && k <= 20 && locked) {
    if (stage === 1) return { action:3, limit, debit:0 };
    if (supported && work === (m+k+1)*m*(1+3*limit)) return { action:4, limit, debit:work };
  }
  return { action:2, limit, debit:0 };
}

export function componentDecision(stage: number, count: number, m: number, k: number, pivots: number,
  exhausted: boolean, locked: boolean, work: number, supported: boolean) {
  if (![stage,count,m,k,pivots,work].every(u32) || ![exhausted,locked,supported].every(flag)) return;
  const check = () => component(stage,count,m,k,pivots,exhausted,locked,work,supported);
  return rt.call(({ fn }) => {
    const args = [stage,count,m,k,pivots,+exhausted,+locked,work,+supported] as const;
    if (fn.recover_component === fn.review_recover_component) throw new Error('Aliased recover_component');
    const [action, limit, debit] = receiptWords('recover_component',3,
      fn.recover_component(...args),fn.review_recover_component(...args));
    return { action, limit, debit };
  }) ?? (rattleOnly ? undefined : check());
}

function commit(auxiliary: boolean, limit: number, m: number, present: boolean, ray: boolean,
  steps: number, count: number) {
  if (!limit || limit > 16) return { action:0, charge:0 };
  if (!present || steps > limit || !m) return { action:0, charge:auxiliary ? 0 : limit };
  if (auxiliary) return ray ? { action:0, charge:0 } : { action:1, charge:steps };
  return { action:count === m ? 2 : 0, charge:steps };
}

export function recoveryCommit(auxiliary: boolean, limit: number, m: number, present: boolean,
  ray: boolean, steps: number, count: number) {
  if (![limit,m,steps,count].every(u32) || ![auxiliary,present,ray].every(flag)) return;
  const check = () => commit(auxiliary,limit,m,present,ray,steps,count);
  return rt.call(({ fn }) => {
    const args = [+auxiliary,limit,m,+present,+ray,steps,count] as const;
    if (fn.recover_commit === fn.review_recover_commit) throw new Error('Aliased recover_commit');
    const [action, charge] = receiptWords('recover_commit',2,
      fn.recover_commit(...args),fn.review_recover_commit(...args));
    return { action, charge };
  }) ?? (rattleOnly ? undefined : check());
}

// Restore packets belong to the original, dense LP. Treat labels and
// coefficient classes as bytes, with no coercion of arbitrary JS ids.
function restoreBytes(xs: readonly number[], max: number) {
  if (!Array.isArray(xs) || xs.length > max) return;
  const frozen = new Uint8Array(xs.length);
  for (let i = 0; i < frozen.length; i++) {
    const v = xs[i];
    if (!within(v,0,255)) return;
    frozen[i] = v;
  }
  return frozen;
}

function intact(memory: WebAssembly.Memory, ptr: bigint, bytes: Uint8Array) {
  const current = new Uint8Array(memory.buffer,Number(ptr),bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    if (current[i] !== bytes[i]) throw new Error('Modified restoration input');
  }
}

export function restoreBegin(family: number, m: number, n: number, limit: number, cuts: number,
    spent: number, flags: number, ids: readonly number[]) {
  const args = [family,m,n,limit,cuts,spent,flags] as const;
  if (!rt.enabled || !args.every(u32)) return;
  const labels = restoreBytes(ids,24);
  if (!labels) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(1+labels.length);
    new Uint8Array(buffer,Number(ptr),labels.length).set(labels);
    const fields = [...args,ptr,BigInt(labels.length)] as const;
    if (fn.restore_begin === fn.review_restore_begin) throw new Error('Aliased restore_begin');
    const first = fn.restore_begin(...fields);
    intact(memory,ptr,labels);
    const trial = fn.review_restore_begin(...fields);
    intact(memory,ptr,labels);
    const packet = receiptWords('restore_begin',3,first,trial);
    if (packet[0] > 6 || packet[1] > 32 || packet[2] > 16) throw new Error('Invalid restore_begin');
    return packet;
  });
}

export function restoreLift(mode: number, n: number, row: number, x: number, y: number, pivot: number,
    ids: readonly number[], signs: readonly number[]) {
  const args = [mode,n,row,x,y,pivot] as const;
  if (!rt.enabled || !args.every(u32)) return;
  const labels = restoreBytes(ids,24), tags = restoreBytes(signs,32);
  if (!labels || !tags) return;
  return rt.call(({fn,workspace,memory}) => {
    const length = labels.length + 1;
    const {ptr,buffer} = workspace(labels.length+tags.length+length);
    const coeffs = ptr + BigInt(labels.length), out = ptr + BigInt(labels.length+tags.length);
    const fields = [...args,ptr,BigInt(labels.length),coeffs,BigInt(tags.length),out,BigInt(length)] as const;
    new Uint8Array(buffer,Number(ptr),labels.length).set(labels);
    new Uint8Array(buffer,Number(coeffs),tags.length).set(tags);
    const view = () => new Uint8Array(memory.buffer,Number(out),length);
    const check = () => { intact(memory,ptr,labels); intact(memory,coeffs,tags); };
    // Different poison bytes catch even a missing write in both calls.
    view().fill(255);
    if (fn.restore_lift === fn.review_restore_lift) throw new Error('Aliased restore_lift');
    const first = fn.restore_lift(...fields);
    check();
    const basis = Array.from(view());
    view().fill(254);
    const replay = fn.review_restore_lift(...fields);
    check();
    const packet = receiptWords('restore_lift',4,first,replay);
    const confirmed = view();
    if (packet[0] > 7 || packet[1] >= 32 || packet[2] >= 32 || packet[3] > 32)
      throw new Error('Invalid restore_lift');
    for (let i = 0; i < length; i++) {
      if (packet[0] ? basis[i] !== confirmed[i] || basis[i] >= 254 : basis[i] !== 255 || confirmed[i] !== 254)
        throw new Error('Inconsistent restored basis');
    }
    return {packet,basis:packet[0] ? basis : []};
  });
}

export function restoreScale(op: number, pos: number, n: number, cursor: number, wide: number, tag: number) {
  const fields = [op,pos,n,cursor,wide,tag] as const;
  if (!rt.enabled || !fields.every(u32)) return;
  return rt.call(({fn}) => {
    if (fn.restore_scale === fn.review_restore_scale) throw new Error('Aliased restore_scale');
    const packet = receiptWords('restore_scale',2,fn.restore_scale(...fields),fn.review_restore_scale(...fields));
    if (packet[0] > 3 || (packet[0] > 1 && packet[1] >= n))
      throw new Error('Invalid restore_scale');
    return packet;
  });
}

export function restoreFinish(mode: number, n: number, charge: number, ids: readonly number[]) {
  const args = [mode,n,charge] as const;
  if (!rt.enabled || !args.every(u32)) return;
  const labels = restoreBytes(ids,24);
  if (!labels) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(1+labels.length);
    new Uint8Array(buffer,Number(ptr),labels.length).set(labels);
    const fields = [...args,ptr,BigInt(labels.length)] as const;
    if (fn.restore_finish === fn.review_restore_finish) throw new Error('Aliased restore_finish');
    const first = fn.restore_finish(...fields);
    intact(memory,ptr,labels);
    const last = fn.review_restore_finish(...fields);
    intact(memory,ptr,labels);
    const verdict = receiptWord('restore_finish',first,last);
    if (verdict > 3) throw new Error('Invalid restore_finish');
    return verdict;
  });
}
