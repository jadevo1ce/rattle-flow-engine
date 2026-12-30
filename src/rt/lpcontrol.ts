import { legacySolve, rattleOnly, refuseLegacy } from './execution';
import { wasm } from './lpcontrol.generated';
import { runtime } from './runtime';
import { receiptWord, receiptWords } from './replayReceipt';

const rt = runtime('lpcontrol', wasm);

type Control = 'price_request' | 'phase_entry' | 'basis_route' | 'rebuild_action' | 'scan_route' | 'second_pass' | 'settle_pass' | 'refine_route' | 'failure_step'
  | 'recovery_probe' | 'recovery_miss' | 'certificate_pass' | 'certificate_exit' | 'price_audit' | 'price_policy';

// Each command and its independently coded check read the same event.
// Both runs share a single accounting entry. Only the first can publish.
// Missing or inconsistent receipts invalidate the strict solver scope.
function decision(name: 'second_pass' | 'settle_pass' | 'price_policy', args: number[]): number[];
function decision(name: Exclude<Control, 'second_pass' | 'settle_pass' | 'price_policy'>, args: number[]): number;
function decision(name: Control, args: number[]): number | number[] {
  return rt.call(({ fn }) => {
    if (!args.every(v => Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff)) return;
    const [a, b, c, d, e, f, g, h, i] = args;
    switch (name) {
      case 'price_audit': {
        if (fn.price_audit === fn.review_price_audit) throw new Error('Aliased price audit');
        const code = receiptWord(name, fn.price_audit(a, b, c), fn.review_price_audit(a, b, c));
        if (!code || code > 4) throw new Error('Invalid price audit');
        return code;
      }
      case 'price_policy': {
        if (fn.price_policy === fn.review_price_policy) throw new Error('Aliased price policy');
        const words = receiptWords(name, 3, fn.price_policy(a, b, c, d, e, f),
          fn.review_price_policy(a, b, c, d, e, f));
        if (words.some(v => v > 1)) throw new Error('Invalid price policy');
        return words;
      }
      case 'certificate_pass': return receiptWord(name, fn.certificate_pass(a, b, c, d, e, f, g),
        fn.review_certificate_pass(a, b, c, d, e, f, g));
      case 'certificate_exit': return receiptWord(name, fn.certificate_exit(a, b, c, d, e, f, g, h),
        fn.review_certificate_exit(a, b, c, d, e, f, g, h));
      case 'recovery_probe': return receiptWord(name, fn.recovery_probe(a, b, c, d, e),
        fn.review_recovery_probe(a, b, c, d, e));
      case 'recovery_miss': return receiptWord(name, fn.recovery_miss(a, b, c, d, e),
        fn.review_recovery_miss(a, b, c, d, e));
      case 'failure_step': return receiptWord(name, fn.failure_step(a, b, c, d, e, f, g, h, i),
        fn.review_failure_step(a, b, c, d, e, f, g, h, i));
      case 'refine_route': return receiptWord(name, fn.refine_route(a, b, c, d),
        fn.review_refine_route(a, b, c, d));
      case 'price_request': return receiptWord(name, fn.price_request(a, b, c, d, e),
        fn.review_price_request(a, b, c, d, e));
      case 'phase_entry': return receiptWord(name, fn.phase_entry(a, b, c, d, e, f, g, h),
        fn.review_phase_entry(a, b, c, d, e, f, g, h));
      case 'basis_route': return receiptWord(name, fn.basis_route(a, b, c, d, e, f),
        fn.review_basis_route(a, b, c, d, e, f));
      case 'rebuild_action': return receiptWord(name, fn.rebuild_action(a, b, c, d, e, f),
        fn.review_rebuild_action(a, b, c, d, e, f));
      case 'scan_route': return receiptWord(name, fn.scan_route(a, b, c, d, e, f),
        fn.review_scan_route(a, b, c, d, e, f));
      case 'second_pass': return receiptWords(name, 2, fn.second_pass(a, b, c, d, e, f),
        fn.review_second_pass(a, b, c, d, e, f));
      case 'settle_pass': return receiptWords(name, 4, fn.settle_pass(a, b, c, d, e, f, g, h, i),
        fn.review_settle_pass(a, b, c, d, e, f, g, h, i));
    }
  }) ?? refuseLegacy('lp.control.' + name);
}

export function priceRequest(m: number, n: number, rows: number, cells: number, remaining: number) {
  if (!rattleOnly) return m <= 192 && (m > rows || m * (m + n + 2) > cells) && m * (n + 2) <= cells
    && remaining >= m * (2 * n + 5);
  return decision('price_request', [m, n, rows, cells, Math.max(0, remaining)]) === 1;
}

export function phaseEntry(m: number, exact: boolean, open: boolean, scaled: boolean, mixed: boolean,
  standard: boolean, operations: number, pivots: number) {
  const action = rattleOnly
    ? decision('phase_entry', [m, +exact, +open, +scaled, +mixed, +standard, operations, pivots])
    : m < 12 ? 1 : exact ? 2 : open && !scaled && !mixed && standard && !operations && !pivots ? 4 : 3;
  return (['', 'scalar', 'paired', 'resident', 'shared'] as const)[action];
}

export function basisRoute(m: number, width: number, paired: boolean, prepare: boolean,
  steps: number, original: boolean) {
  const action = rattleOnly
    ? decision('basis_route', [m, width, +paired, +prepare, steps, +original])
    : paired ? (m <= 192 && width <= 512 ? (prepare ? 3 : 2) : 1)
      : steps > 0 && original ? 5 : 4;
  return (['', 'rebuild', 'inspect', 'prepare', 'fine', 'finished'] as const)[action];
}

export function rebuildAction(restored: boolean, rebuilt: boolean, prior: boolean,
  feasible: boolean, exact: boolean, rows: number) {
  const action = rattleOnly
    ? decision('rebuild_action', [+restored, +rebuilt, +prior, +feasible, +exact, rows])
    : restored ? (rebuilt && feasible ? 4 : exact && rows >= 12 ? 6 : 5)
      : rebuilt ? 1 : prior ? 3 : 2;
  return (['', 'ready', 'reject', 'restore', 'fine', 'reset', 'restart'] as const)[action];
}

// The last completed action is the continuation state. Neither a
// proposal nor a numerical optimum alone can authorize publication.
const steps = ['', 'separate', 'prices', 'scale', 'retry', 'proven', 'cache', 'exact', 'project', 'decline'] as const;
export function failureStep(after: 0 | 1 | 2 | 3 | 4, prove: boolean, price: boolean, scaled: boolean,
  finite: boolean, exact: boolean, success = false, complete = false, valid = false) {
  const reference = () => {
    const eligible = !scaled && finite;
    if (after === 4) return !eligible ? 0 : success && complete && valid ? (exact ? 7 : 8) : 9;
    if (after === 3) return !eligible ? 0 : success ? 4 : 6;
    if (after === 2 && !price || after === 1 && !prove) return 0;
    if (after && success) return 5;
    if (!after && prove) return 1;
    if (after !== 2 && price) return 2;
    return eligible ? 3 : 6;
  };
  const code = rattleOnly ? decision('failure_step', [after, +prove, +price, +scaled, +finite, +exact,
    +success, +complete, +valid]) : reference();
  if (!code) refuseLegacy('lp.control.failure_step');
  return steps[code];
}

// An ambiguous numeric price can request wide pricing on a supported
// unlocked table. A suspected ray needs an actual face request for this.
export function recoveryProbe(face: boolean, suspect: boolean, ambiguous: boolean,
  mixed: boolean, supported: boolean) {
  if (rattleOnly) return decision('recovery_probe', [+face, +suspect, +ambiguous, +mixed, +supported]);
  const review = ambiguous && supported && !mixed && !suspect;
  return face && suspect ? 3 : face || review ? 2 : 1;
}

// Observe the ledger after the primary quota has been debited. A failed
// debit cannot transfer the request to the other kind of fallback.
export function recoveryMiss(miss: number, used: number, cap: number, work: number, exhausted: boolean) {
  if (rattleOnly) return decision('recovery_miss', [miss, used, cap, work, +exhausted]);
  return used + work > cap ? 1 : miss === 1 ? 2 : miss === 2 && !exhausted ? 3 : 1;
}

// Only a declined batch can supply a continuation. Terminal column
// scans are never fed back. Require each reviewed cursor to advance.
const scans = { start: 0, fused: 1, coarse: 2, fine: 3 } as const;
const actions = ['', 'fused', 'coarse', 'fine', 'columns', 'occupied'] as const;
function referenceScanRoute(cursor: number, refactor: boolean, finish: boolean,
  grant: number, exact: boolean, full: boolean) {
  if (refactor) return 4;
  if (!cursor) return grant ? 1 : finish ? 3 : 2;
  if (cursor === 1) return 2;
  return exact && full && !finish ? 5 : 4;
}

export function scanRoute(after: keyof typeof scans, refactor: boolean, finish: boolean,
  grant: number, exact: boolean, full: boolean) {
  const cursor = scans[after];
  const code = rattleOnly ? decision('scan_route', [cursor, +refactor, +finish, grant, +exact, +full])
    : referenceScanRoute(cursor, refactor, finish, grant, exact, full);
  const action = actions[code];
  if (!action || code <= cursor || code > 5) refuseLegacy('lp.control.scan_route');
  return action;
}

export function secondPass(m: number, n: number, used: number, limit: number, exact: boolean, partial: boolean) {
  const reference = () => {
    const remaining = limit - used;
    const reserve = exact && partial && m === n && m === remaining;
    const trial = m >= 12 && remaining > 0 && !reserve;
    return remaining < 0 ? [0, 0] : [reserve ? 2 : trial ? 3 : 1, trial ? remaining : 0];
  };
  const [mode, grant] = rattleOnly
    ? decision('second_pass', [m, n, used, limit, +exact, +partial])
    : reference();
  if (!mode) legacySolve('lp.control.overdraft');
  return { reserve: mode === 2, grant };
}

export function settlePass(used: number, limit: number, count: number, grant: number, reserve: boolean,
  artificial: boolean, resume: boolean, exact: boolean, mixed: boolean) {
  const reference = () => {
    const debit = count > 0 ? count - 1 : 0;
    const valid = used + grant <= limit && (!count || (grant > 0 && debit <= grant));
    return valid ? [1, used + debit, +(count > 0 && exact && !mixed), +((!count || resume) && !(reserve && artificial))]
      : [0, used, 0, 0];
  };
  const [accepted, pivots, replay, refine] = rattleOnly
    ? decision('settle_pass', [used, limit, count, grant, +reserve, +artificial, +resume, +exact, +mixed])
    : reference();
  if (!accepted) legacySolve('lp.control.history');
  return { pivots, replay: replay === 1, refine: refine === 1 };
}

// Origins 0..2 follow PhaseSchedule.resume. Only a numerical ray can
// stop the solve. A direct repair that did not pivot retains its failure.
type Observation =
  | [queue: 'numeric' | 'primal' | 'reduced', outcome: 'blocked' | 'unbounded' | 'pivoted']
  | [queue: 'start']
  | [queue: 'offer' | 'history', present: boolean]
  | [queue: 'leave', hasRow: boolean, exact: boolean];
const origins = { numeric: 0, primal: 1, reduced: 2, start: 3, offer: 4, leave: 5, history: 6 };
const outcomes = { blocked: 0, unbounded: 1, pivoted: 2 };
const routes = ['', 'scan', 'check', 'stop', 'ray', 'try', 'inspect', 'continue', 'reset'] as const;

export function refineRoute(used: number, limit: number, ...event: Observation) {
  const [queue, value, exact] = event;
  const state = typeof value === 'string' ? outcomes[value] : Number(!!value) + 2 * Number(!!exact);
  const reference = () => {
    const room = used < limit;
    if (used > limit) return 0;
    switch (queue) {
      case 'start': return room ? 1 : 2;
      case 'offer': return value && room ? 5 : 2;
      case 'leave': return !value && !exact ? 6 : 7;
      case 'history': return value && used > 0 ? 8 : 7;
      case 'numeric': return value === 'unbounded' ? 4 : value === 'pivoted' && room ? 1 : 2;
      case 'primal': return value === 'pivoted' ? 2 : 3;
      case 'reduced': return value !== 'pivoted' ? 3 : room ? 1 : 2;
    }
  };
  const code = rattleOnly ? decision('refine_route', [origins[queue], state, used, limit]) : reference();
  if (!code) refuseLegacy('lp.control.refine_route');
  return routes[code];
}

// No-equation certificate. Keep the cumulative state across chunks so a
// distant nonfinite cost can invalidate an otherwise genuine negative ray.
export function costReport(costs: readonly number[], threshold: number) {
  const classify = (x: number) => !Number.isFinite(x) ? 0 : x < 0 ? 1 : x > threshold ? 4 : x > 0 ? 3 : 2;
  const reference = () => ({
    state: costs.every(Number.isFinite) ? costs.some(v => v < 0) ? 1 : 2 : 0,
    labels: Uint8Array.from(costs, classify),
  });
  if (!rattleOnly) return reference();
  return rt.call(({ fn, memory, workspace }) => {
    const width = Math.min(costs.length, 65536);
    const { ptr, buffer } = workspace(12 * width);
    const tagsPtr = ptr + 8n * BigInt(width);
    const values = new Float64Array(buffer, Number(ptr), width);
    const tags = new Uint32Array(buffer, Number(tagsPtr), width);
    const labels = new Uint8Array(costs.length);
    let state = 2, start = 0;
    do {
      const count = Math.min(width, costs.length - start);
      for (let j = 0; j < count; j++) values[j] = costs[start + j];
      tags.fill(0xffff_ffff, 0, count);
      const n = BigInt(count);
      const args = [state, ptr, n, tagsPtr, n] as const;
      const code = fn.cost_report(...args);
      if (memory.buffer !== buffer) return;
      if (code !== 0 && code !== 1 && code !== 2) throw new Error('Invalid LP cost summary');
      for (let j = 0; j < count; j++) {
        if (!Object.is(costs[start + j], values[j]) || tags[j] > 4) throw new Error('Invalid LP cost tag');
        labels[start + j] = tags[j];
      }
      // The second pass audits the actual submitted labels and the caller's
      // threshold. It may veto the report but cannot rewrite any input.
      if (!Object.is(code, fn.review_cost_report(state, ptr, n, tagsPtr, n, threshold)) || memory.buffer !== buffer)
        throw new Error('Invalid LP cost report');
      for (let j = 0; j < count; j++) {
        if (!Object.is(costs[start + j], values[j]) || tags[j] !== labels[start + j])
          throw new Error('Changed LP cost report');
      }
      state = code;
      start += count;
    } while (start < costs.length);
    return { state, labels };
  }) ?? refuseLegacy('lp.control.cost_report');
}

export function zeroTail(value: number) {
  if (!rattleOnly) return value < 0 ? 0 : value;
  return rt.call(({ fn }) => {
    const output = fn.zero_tail(value);
    if (typeof output === 'number' && Object.is(output, fn.review_zero_tail(value))) return output;
    throw new Error('Invalid LP zero correction');
  }) ?? refuseLegacy('lp.control.zero_tail');
}

// Reply zero requests a preflight. Actual review replies must come
// from the checked phase scanner, including its original finite domain.
const priceActions = ['', 'review', 'none', 'recover', 'mark'] as const;
export function priceAudit(exact: boolean, finite: boolean, reply: number) {
  if (!rattleOnly) return 'none';
  if (typeof exact !== 'boolean' || typeof finite !== 'boolean' || Object.is(reply, -0))
    refuseLegacy('lp.control.price_audit');
  return priceActions[decision('price_audit', [+exact, +finite, reply])];
}

export function pricePolicy(exact: boolean, optimal: boolean, ambiguous: boolean, unresolved: boolean,
  equation: boolean, requested: boolean) {
  if (!rattleOnly) return { mark: false, recover: ambiguous, required: false };
  const flags = [exact, optimal, ambiguous, unresolved, equation, requested];
  if (!flags.every(v => typeof v === 'boolean')) refuseLegacy('lp.control.price_policy');
  const [mark, recover, required] = decision('price_policy', flags.map(Number));
  return { mark: mark === 1, recover: recover === 1, required: required === 1 };
}

// Independent guards are vetoes. Only the checked command moves the
// cursor or authorizes publication in the production engine.
export function certificatePass(after: number, solved: boolean, exact: boolean, ambiguous: boolean,
  equation: boolean, requested: boolean, planner: boolean) {
  if (rattleOnly) return decision('certificate_pass',
    [after, +solved, +exact, +ambiguous, +equation, +requested, +planner]);
  return solved ? 0 : !after && (exact || ambiguous) ? 1
    : after < 2 && (exact || equation || requested) ? 2 : after < 3 && exact && planner ? 3 : 0;
}

export function certificateExit(required: boolean, missing: boolean, enabled: boolean, optimal: boolean,
  ray: boolean, empty: boolean, partial: boolean, equation: boolean) {
  if (rattleOnly) return decision('certificate_exit',
    [+required, +missing, +enabled, +optimal, +ray, +empty, +partial, +equation]);
  return optimal || ray || empty || partial || equation ? 0 : missing ? 1 : required && !enabled ? 2 : 0;
}
