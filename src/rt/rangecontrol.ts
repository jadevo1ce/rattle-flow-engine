// The LP, exact-face and source arithmetic callbacks own their budgets.
// Submit observations only. Validate every next command before issuing it.
import type { FlowRange } from '../linsolve';
import type { IndeterminateReason } from '../determination';
import type { SourceRational } from './sourceArithmetic';
import { legacyCalculation, refuseLegacy } from './execution';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';
import { receiptWord } from './replayReceipt';
import { wasm } from './rangecontrol.generated';

const rt = runtime('rangecontrol', wasm, 65536, 'point_reuse', 'audit_reuse', 'review_face_pins');

// A byte records the five independent observations on one original LP
// column. The two programs classify the full vector in separate memories.
// No host-side test of the size of a reduced cost enters this packet.
function pinPacket({fn, memory, workspace}: KernelApi, cert: boolean, tags: Uint8Array,
    review: boolean, expected?: Uint8Array) {
  const n = tags.length, len = BigInt(n);
  const {ptr, buffer} = workspace(2*n + 2);
  const data = new Uint8Array(buffer, Number(ptr), 2*n + 2);
  data.set(tags);
  data.fill(0xff, n);
  const args = [+cert, ptr, len, ptr + len + 1n, len] as const;
  const code = review ? fn.review_face_pins(...args) : fn.face_pins(...args);
  const pinCodes = data.subarray(n+1, 2*n+1);
  function check(reference?: Uint8Array) {
    if (code !== 1 || memory.buffer !== buffer || data[n] !== 0xff || data[2*n+1] !== 0xff)
      throw new Error('Invalid face pin packet');
    for (let j = 0; j < n; j++) {
      if (data[j] !== tags[j] || pinCodes[j] > 5 || (pinCodes[j] && !(tags[j] & (1 << (pinCodes[j]-1))))
          || (reference && pinCodes[j] !== reference[j]))
        throw new Error('Inconsistent face pin receipt');
    }
  }
  check(expected);
  return {pinCodes, check};
}

export function facePins(columns: number, cert: boolean, preliminary: ReadonlySet<number>,
    forced: readonly number[], certified: readonly number[], temporary: readonly number[],
    positive: readonly number[]) {
  const review = rt.isolated('dedicated', 'review_face_pins');
  return rt.call(api => {
    // The shared workspace limit is 2^29 bytes, including both guards.
    if (!review || !word(columns) || typeof cert !== 'boolean' || columns > 0x0fff_ffff)
      throw new Error('Invalid face pin shape');
    const epoch = kernelFailureEpoch();
    const tags = new Uint8Array(columns);
    const sources = [preliminary, forced, certified, temporary, positive];
    const groups = sources.map(source => [...source]);
    for (let k = 0; k < groups.length; k++) for (const j of groups[k]) {
      if (!word(j) || j >= columns) throw new Error('Invalid face pin column');
      tags[j] |= 1 << k;
    }
    if (api.fn.face_pins === api.fn.review_face_pins) throw new Error('Aliased face pin export');
    const first = pinPacket(api, cert, tags, false);
    const issued = first.pinCodes.slice();
    const checked = review.call(peer => {
      if (peer.memory === api.memory || peer.fn.review_face_pins === api.fn.face_pins)
        throw new Error('Aliased face pin replay');
      pinPacket(peer, cert, tags, true, issued);
      return true;
    });
    if (!checked || kernelFailureEpoch() !== epoch) throw new Error('Missing face pin replay');
    first.check(issued);

    // A command identifies its source, not just membership. Preserve each
    // source's own order, including duplicates in the extra-cost sequence.
    const certifiedZero = new Set<number>(), extraZero: number[] = [];
    for (let k = 0; k < groups.length; k++) {
      let i = 0;
      for (const j of sources[k]) {
        if (groups[k][i++] !== j) throw new Error('Changed face pin source');
        if (issued[j] !== k+1) continue;
        if (k === 4) extraZero.push(j);
        else certifiedZero.add(j);
      }
      if (i !== groups[k].length) throw new Error('Changed face pin count');
    }
    return {certifiedZero, extraZero};
  }) ?? legacyCalculation('rangecontrol.facePins', () => {
    const certifiedZero = new Set([...preliminary, ...forced, ...certified]);
    if (cert && temporary.length) {
      const costs = new Set(positive);
      for (const j of temporary) if (costs.has(j)) certifiedZero.add(j);
    }
    return {certifiedZero, extraZero: positive.filter(j => !certifiedZero.has(j))};
  });
}

// Issue and replay each observation on the same accounting entry. Only
// an unavailable kernel can reach the lazy comparison-build formulas.
export function strategy(cert: boolean, exact: boolean, spills: boolean) {
  return rt.call(({fn}) => receiptWord('strategy',
    fn.strategy(+cert, +exact, +spills),
    fn.review_strategy(+cert, +exact, +spills)))
    ?? legacyCalculation('rangecontrol.strategy', () => cert ? 2 : spills && !exact ? 1 : 0);
}

// A zero header covers empty bases. After each read both commands see
// the same scalar. No workspace or callback is retained across dot calls.
export function structural<T>(directions: readonly T[], product: (direction: T) => number): boolean {
  const count = directions.length;
  let seen = 0, value = 0;
  for (;;) {
    const action = rt.call(({fn}) => {
      if (!word(count) || typeof value !== 'number' || fn.structural_step === fn.review_structural_step)
        throw new Error('Invalid structural query');
      const code = receiptWord('structural_step',
        fn.structural_step(count, seen, value), fn.review_structural_step(count, seen, value));
      if (directions.length !== count || !code || code > 3 || (code === 1 && seen >= count)
          || (code === 2 && !seen) || (code === 3 && seen !== count))
        throw new Error('Invalid structural cursor');
      return code;
    }) ?? legacyCalculation('rangecontrol.structural', () => value !== 0 ? 2 : seen === count ? 3 : 1);
    if (action !== 1) return action === 3;
    value = product(directions[seen++]);
  }
}

type Bound = { fixed: true } | { fixed: false; range: { min: number; max: number } };
type Interval = { rng: FlowRange; fixed: boolean };
type Reading = { value?: number; unverified: boolean };
type Result = {
  determined: boolean;
  value?: number;
  precise?: SourceRational;
  rng?: FlowRange;
  indeterminateReason?: IndeterminateReason;
};
type Request = {
  cached?: Result;
  source: boolean;
  certified: boolean;
  exact: boolean;
  extra: boolean;
  classify(sourced: boolean): Reading;
  project(narrow: boolean): Bound | undefined;
  structural(): boolean;
  range(): Interval | undefined;
};

// Every nonterminal code is greater than the preceding cursor. In
// particular the wider and stricter faces are each queried at most once.
export function determine(request: Request): Result {
  const {cached, source, certified, exact, extra} = request;
  let reading: Reading | undefined, wide: Bound | undefined, narrow: Bound | undefined;
  let interval: Interval | undefined;
  let cursor = 0, answered = false, fixed = false, different = false;
  for (;;) {
    const known = reading?.value != null, tainted = !!reading?.unverified;
    // The hard value precedes taint only for a query without source terms.
    // Numerical tolerance never promotes a certified varying interval.
    cursor = rt.call(({fn}) => receiptWord('dispatch',
      fn.dispatch(cursor, Number(!!cached), +source, +known,
        +tainted, +certified, +exact, +extra, +answered, +fixed, +different),
      fn.review_dispatch(cursor, Number(!!cached), +source, +known,
        +tainted, +certified, +exact, +extra, +answered, +fixed, +different)))
      ?? legacyCalculation('rangecontrol.dispatch', () =>
        cursor === 0 ? cached ? 7 : source ? 2 : 1
        : cursor <= 2 ? cursor === 1 && !source && known ? 8 : tainted ? 9 : certified ? 3 : 5
        : cursor === 3 ? !answered ? 9 : fixed ? 10 : extra ? 4 : 11
        : cursor === 4 ? !answered ? 9 : fixed ? 12 : different ? 13 : 11
        : cursor === 5 ? fixed ? 10 : 6
        : answered ? fixed ? 15 : 16 : exact ? 9 : 14);
    switch (cursor) {
      case 1: case 2:
        reading = request.classify(cursor === 2);
        break;
      case 3:
        wide = request.project(false);
        answered = !!wide;
        fixed = !!wide?.fixed;
        break;
      case 4:
        narrow = request.project(true);
        answered = !!narrow;
        fixed = !!narrow?.fixed;
        different = !!(wide && !wide.fixed && narrow && !narrow.fixed &&
          (wide.range.min !== narrow.range.min || wide.range.max !== narrow.range.max));
        break;
      case 5:
        fixed = request.structural();
        break;
      case 6:
        interval = request.range();
        answered = !!interval;
        fixed = !!interval?.fixed;
        break;
      case 7: return cached!;
      case 8: return { determined: true, value: reading!.value };
      case 9: return { determined: false, indeterminateReason: 'verification-incomplete' };
      case 10: return { determined: true };
      case 11: case 12: case 13: {
        if (!wide || wide.fixed) throw new Error('Missing display range');
        const rng: FlowRange = { ...wide.range };
        if (cursor === 13 && narrow && !narrow.fixed) rng.optimal = narrow.range;
        return { determined: false, rng, indeterminateReason: cursor === 12 ? 'near-tie' : 'multiple-solutions' };
      }
      case 14: return { determined: false, indeterminateReason: 'numeric-range-unavailable' };
      case 15: return { determined: true, rng: interval!.rng };
      case 16: return { determined: false, rng: interval!.rng, indeterminateReason: 'multiple-solutions' };
    }
  }
}

// Rounding the chosen representative is distinct from granting it the
// authority to serve as a new exact constraint.
export function refine(result: Result, cert: boolean, primal: boolean, complete: boolean,
    compute: () => { total: SourceRational; value: number } | undefined): Result {
  const incomplete = result.indeterminateReason === 'verification-incomplete';
  let rounded: ReturnType<typeof compute>;
  for (let tried = false;; tried = true) {
    const known = result.value != null, fixed = result.determined;
    const action = rt.call(({fn}) => receiptWord('refine',
      fn.refine(+tried, +cert, +primal, +incomplete, Number(!!rounded), +known, +fixed, +complete),
      fn.review_refine(+tried, +cert, +primal, +incomplete, Number(!!rounded), +known, +fixed, +complete)))
      ?? legacyCalculation('rangecontrol.refine',
        () => !cert || !primal || incomplete ? 0 : !tried ? 1 : !rounded ? known ? 0 : 2
          : fixed && complete ? 4 : 3);
    if (action === 1) { rounded = compute(); continue; }
    if (action === 2) return { determined: false, indeterminateReason: 'verification-incomplete' };
    if (action === 3 || action === 4) result.value = rounded!.value;
    if (action === 4) result.precise = rounded!.total;
    return result;
  }
}

// Code 3 on input records an absent display receipt. This is distinct
// from a reviewed code 0 (invalid endpoints) and from failure of the LP
// queries themselves. Only the latter two can justify a new exact pass.
export const RangeResult = { Withhold: 0, Retry: 1, Fixed: 2, Varying: 3 } as const;
export function rangeResult(ordinary: boolean, endpoints: boolean, state: 0 | 1 | 2 | undefined) {
  return rt.call(({fn}) => {
    if (typeof ordinary !== 'boolean' || typeof endpoints !== 'boolean' ||
        (state !== undefined && !Object.is(state, 0) && state !== 1 && state !== 2) ||
        fn.range_result === fn.review_range_result) throw new Error('Invalid range result input');
    const args = [+ordinary, +endpoints, state ?? 3] as const;
    const action = receiptWord('range_result', fn.range_result(...args), fn.review_range_result(...args));
    if (action > RangeResult.Varying) throw new Error('Invalid range result command');
    return action;
  }) ?? refuseLegacy('rangecontrol.rangeResult');
}

// null denotes a rejected query. An absent or infeasible projected
// pair returns undefined. Strict callers submit both to range_result.
export function endpoints<T extends {status: string}>(ready: boolean, invalid: boolean,
    query: (upper: boolean) => T | null | undefined): [T,T] | null | undefined {
  let cursor = 0, low: T | null | undefined, high: T | null | undefined;
  for (;;) {
    const available = cursor === 0 ? ready : cursor === 1 ? !!low : !!high;
    const infeasible = low?.status === 'infeasible' || high?.status === 'infeasible';
    cursor = rt.call(({fn}) => receiptWord('endpoint',
      fn.endpoint(cursor, +available, +invalid, +infeasible),
      fn.review_endpoint(cursor, +available, +invalid, +infeasible)))
      ?? legacyCalculation('rangecontrol.endpoint',
        () => invalid ? 0 : !cursor ? ready ? 1 : 0 : !available ? 3 : cursor === 1 ? 2 : infeasible ? 0 : 4);
    if (cursor === 0) return;
    if (cursor === 1) low = query(false);
    if (cursor === 2) high = query(true);
    if (cursor === 3) return null;
    if (cursor === 4) return [low!,high!];
  }
}

// Stage only the observations requested by review. A cap can be negative
// (a minimum export). Never read an uncapped value or an undetermined scale.
function watch<T extends {value: number}>(tiny: boolean, rows: readonly T[],
    limit: (row: T) => number | undefined) {
  return rt.call(({fn, workspace, memory}) => {
    const pairs = new Float64Array(2 * rows.length);
    let n = 0;
    for (const row of rows) {
      const bound = limit(row);
      if (bound != null) {
        pairs[n++] = row.value;
        pairs[n++] = bound;
      }
    }
    const image = new Uint32Array(pairs.buffer, 0, 2 * n);
    const {ptr, buffer} = workspace(image.byteLength);
    const view = new Uint32Array(buffer, Number(ptr), image.length);
    view.set(image);
    const intact = () => {
      if (memory.buffer !== buffer) throw new Error('Replaced range input');
      for (let i = 0; i < image.length; i++)
        if (view[i] !== image[i]) throw new Error('Modified range input');
    };
    const args = [+tiny, ptr, BigInt(n / 2)] as const;
    const first = fn.range_watch(...args);
    intact();
    const replay = fn.review_range_watch(...args);
    intact();
    const answer = receiptWord('range_watch', first, replay);
    if (answer > 1) throw new Error('Invalid range response');
    return answer === 1;
  }) ?? legacyCalculation('rangecontrol.watch', () => rows.some(row => {
    const bound = limit(row);
    return bound != null && (tiny ? row.value > 0 && row.value < bound
      : !Number.isFinite(row.value) || row.value > bound);
  }));
}

export function missedCap<M>(externals: readonly {material: M; value: number}[],
    caps: ReadonlyMap<M, number | undefined>) {
  return watch(false, externals, e => caps.get(e.material));
}

export function tinyScale(scales: readonly {determined: boolean; value: number}[], epsilon: number) {
  return watch(true, scales, s => s.determined ? epsilon : undefined);
}

export function review(exact: boolean, varied: boolean, allFixed: boolean, capped: boolean,
    rows: () => boolean, limits: () => boolean, small: () => boolean) {
  let cursor = 0, unstable = false, missed = false, tiny = false;
  for (;;) {
    cursor = rt.call(({fn}) => receiptWord('review',
      fn.review(cursor, +exact, +varied, +allFixed, +unstable, +capped, +missed, +tiny),
      fn.review_review(cursor, +exact, +varied, +allFixed, +unstable, +capped, +missed, +tiny)))
      ?? legacyCalculation('rangecontrol.review', () => exact ? 0 : !cursor ? varied && allFixed ? 3 : 1
        : unstable ? 3 : !capped ? 0 : cursor === 1 ? 2 : missed || tiny ? 3 : 0);
    if (cursor === 1) unstable = rows();
    else if (cursor === 2) { missed = limits(); tiny = !missed && small(); }
    else return cursor === 3;
  }
}

// Remember an unavailable auxiliary face, too. Never repeat the LP.
export function publisher(exact: boolean, fast: boolean, failed: boolean,
    prepare: () => ((q: number[]) => Bound | undefined) | undefined) {
  let face: ReturnType<typeof prepare> | null = null;
  return (q: number[], original: FlowRange) => {
    let tried = false, range: Bound | undefined;
    for (;;) {
      const cold = face === null, available = tried ? !!range : !!face, fixed = !!range?.fixed;
      const action = rt.call(({fn}) => receiptWord('refresh',
        fn.refresh(+exact, +fast, +failed, +cold, +tried, +available, +fixed),
        fn.review_refresh(+exact, +fast, +failed, +cold, +tried, +available, +fixed)))
        ?? legacyCalculation('rangecontrol.refresh',
          () => exact || fast || failed ? 0 : cold ? 1 : !available ? 0 : !tried ? 2 : fixed ? 0 : 3);
      if (!action) return original;
      if (action === 1) face = prepare();
      if (action === 2) { range = face!(q); tried = true; }
      if (action === 3 && range && !range.fixed) return range.range;
    }
  };
}

export function eligible(display: boolean, cert: boolean, verified: boolean, complete: boolean) {
  return (rt.call(({fn}) => receiptWord('eligible',
    fn.eligible(+display, +cert, +verified, +complete),
    fn.review_eligible(+display, +cert, +verified, +complete)))
    ?? legacyCalculation('rangecontrol.eligible', () => Number(display && cert && verified && complete))) === 1;
}

export function outlet(temporary: boolean, fixed: boolean, zero: boolean, input: boolean, output: boolean) {
  return rt.call(({fn}) => receiptWord('outlet',
    fn.outlet(+temporary, +fixed, +zero, +input, +output),
    fn.review_outlet(+temporary, +fixed, +zero, +input, +output)))
    ?? legacyCalculation('rangecontrol.outlet', () => temporary && fixed && zero && input ? output ? 1 : 2 : 0);
}

type Support = {
  status: string;
  optimalFaceCertificateComplete?: boolean;
  exactValues?: readonly ({ numerator: string } | undefined)[];
};

type PointRequest = {
  exact: boolean;
  pointFace: boolean;
  columns: number;
  rows: number;
  mainLock: number;
  epoch: number;
  faceEpoch: number;
  point: Support['exactValues'];
  certified: ReadonlySet<number>;
  preliminary: ReadonlySet<number>;
  forced: readonly number[];
  final: readonly number[];
};

function word(n: number) { return Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff; }

// A declined shortcut must leave the ordinary maximization and its
// mandatory proof usable. Each optional pass has its own failure latch.
export function pointReuse(request: PointRequest): boolean {
  const { exact, pointFace, columns, rows, mainLock, epoch, faceEpoch, point } = request;
  const count = point?.length ?? 0;
  if (typeof exact !== 'boolean' || typeof pointFace !== 'boolean' || !word(columns) || !word(count)
      || !word(rows) || !word(mainLock) || !word(epoch) || !word(faceEpoch)
      || columns > 0x2000_0000) return false;
  const snapshot = kernelFailureEpoch();
  const main = rt.isolated('dedicated', 'point_reuse');
  const review = rt.isolated('dedicated', 'audit_reuse');
  function command(audit: boolean, tags?: Uint8Array) {
    return (audit ? review : main)?.call(({fn, memory, workspace}) => {
      const size = tags?.length ?? 0;
      const { ptr, buffer } = workspace(size);
      const values = tags && new Uint8Array(buffer, Number(ptr), size);
      if (values && tags) values.set(tags);
      const code = audit
        ? fn.audit_reuse(ptr, BigInt(size), +exact, +pointFace, columns, count, rows, mainLock, epoch, faceEpoch)
        : fn.point_reuse(ptr, BigInt(size), +exact, +pointFace, columns, count, rows, mainLock, epoch, faceEpoch);
      if (memory.buffer !== buffer || !(code === 1 || code === 2 || Object.is(code, 0)))
        throw new Error('Invalid exact point command');
      if (values && tags) for (let i = 0; i < size; i++) if (values[i] !== tags[i])
        throw new Error('Changed exact point snapshot');
      return code;
    });
  }
  // A header never authorizes reuse. Rejecting it saves staging an entire
  // face for a numerical, partial or superseded solve.
  if (command(false) !== 1 || command(true) !== 1) return false;
  let tags: Uint8Array;
  try { tags = new Uint8Array(columns); }
  catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  function mark(indices: Iterable<number>, bit: number) {
    for (const j of indices) {
      if (!Number.isInteger(j) || j < 0 || j >= columns) return false;
      tags[j] |= bit;
    }
    return true;
  }
  if (!mark(request.certified, 1) || !mark(request.preliminary, 2)
      || !mark(request.forced, 2) || !mark(request.final, 2)) return false;
  for (let i = 0; i < columns; i++) {
    const numerator = point?.[i]?.numerator;
    tags[i] |= (typeof numerator === 'string' ? 4 : 0) | (numerator === '0' ? 8 : 0);
  }
  return command(false, tags) === 2 && command(true, tags) === 2 && kernelFailureEpoch() === snapshot;
}

// One maximization for all still-open exports. A partial certificate or
// one missing/nonzero numerator keeps the entire pending set visible.
export function prove(columns: readonly number[], maximize: () => Support | undefined) {
  let bound: Support | undefined, started = false, index = 0, zero = true;
  for (;;) {
    const remaining = index < columns.length;
    const optimal = bound?.status === 'optimal', complete = !!bound?.optimalFaceCertificateComplete;
    const action = rt.call(({fn}) => receiptWord('proof',
      fn.proof(+started, +remaining, +optimal, +complete, +zero),
      fn.review_proof(+started, +remaining, +optimal, +complete, +zero)))
      ?? legacyCalculation('rangecontrol.proof',
        () => !started ? remaining ? 1 : 0 : !optimal || !complete || !zero ? 0 : remaining ? 2 : 3);
    if (action === 1) { started = true; bound = maximize(); }
    else if (action === 2) zero = bound!.exactValues?.[columns[index++]]?.numerator === '0';
    else return action === 3;
  }
}
