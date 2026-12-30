import * as exactInt from './replayInteger';
import type { GlobalModel, GlobalResult, Polynomial, Rational, Term, Variable } from '../globalTypes';
import { limbAdd } from './limbadd';
import { polynomialBounds } from './polybox';
import { radixOffsets } from './radixplan';
import { wasm } from './discretebox.generated';
import { rattleOnly } from './execution';
import { isolatedSmallSub } from './smallint';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';

const rt = runtime('discretebox', wasm);
const empty = runtime('discretebox.empty', wasm, 65536, 'discrete_check');
const axes = 8, terms = 128, rows = 128, goals = 16, maxPoints = 65536;
const i16 = (x: bigint) => typeof x === 'bigint' && x >= -32768n && x <= 32767n;
const rational = (numerator: bigint) => ({ numerator, denominator: 1n });

// Disjoint ABI slices. Widths store inclusive offsets, and a term's two
// nibbles are coordinate IDs or the constant sentinel 8.
const low = 2 * axes;
const coefficients = low + 2 * axes;
const indices = coefficients + 2 * terms;
const constraints = indices + 2 * terms;
const objectives = constraints + 4 * rows;
const bytes = objectives + 4 * goals;

function encode(model: GlobalModel, cap: number, prices?: Term[][], negativeOnly = false) {
  if (!model
      || !Array.isArray(model.variables) || model.variables.length > axes
      || !Array.isArray(model.constraints) || model.constraints.length > rows
      || (model.objectives !== undefined && !Array.isArray(model.objectives))) return;
  const variables: readonly Variable[] = model.variables;
  const n = variables.length, targets = model.objectives ?? [];
  if (targets.length > (negativeOnly ? 0 : goals)) return;
  const input = new Uint32Array(bytes / 4);
  const view = new DataView(input.buffer);
  let nodes = 1;
  for (let i = 0; i < n; i++) {
    const variable = variables[i];
    if (!variable || variable.integer !== true) return;
    const { lo, hi } = variable;
    if (!i16(lo) || !i16(hi) || lo > hi) return;
    const span = !negativeOnly ? exactInt.sub(hi, lo) : lo === 0n ? hi : isolatedSmallSub(hi, lo);
    if (span === undefined || span < 0n || span > 65535n) return;
    const width = Number(span);
    nodes *= width + 1;
    if (nodes > cap) return;
    view.setUint16(2 * i, width, true);
    view.setInt16(low + 2 * i, Number(lo), true);
  }
  let count = 0;
  const index = (j: number) => Number.isInteger(j) && j >= -1 && j < n;
  const pack = (poly: Polynomial, offset: number, op: number, copy?: Term[]) => {
    if (!Array.isArray(poly) || count + poly.length > terms) return false;
    view.setUint32(offset, count * 1024 + poly.length * 4 + op, true);
    for (let j = 0; j < poly.length; j++) {
      const t = poly[j];
      if (!Array.isArray(t) || t.length !== 3) return false;
      const c = t[0], x = t[1], y = t[2];
      if (!i16(c) || !index(x) || !index(y)) return false;
      view.setInt16(coefficients + 2 * count, Number(c), true);
      const a = x === -1 ? axes : x, b = y === -1 ? axes : y;
      view.setUint16(indices + 2 * count, 16 * a + b, true);
      copy?.push([c, x, y]);
      count++;
    }
    return true;
  };
  for (let i = 0; i < model.constraints.length; i++) {
    const row = model.constraints[i];
    if (!row) return;
    const code = row.op === '=' ? 0 : row.op === '<=' ? 1 : row.op === '>=' ? 2 : -1;
    if (code < 0 || !pack(row.terms, constraints + 4 * i, code)) return;
  }
  for (let i = 0; i < targets.length; i++) {
    const copy: Term[] | undefined = prices && [];
    if (!pack(targets[i], objectives + 4 * i, 0, copy)) return;
    if (copy) prices?.push(copy);
  }

  return { input, n, count, nodes, rowCount: model.constraints.length, goals: targets.length };
}

function invalid(): never { throw new Error('Invalid discretebox receipt'); }

type Packet = NonNullable<ReturnType<typeof encode>>;

function stage({ memory, workspace }: KernelApi, packed: Packet, cap: number, extra = 0) {
  const { input, n, count, rowCount, goals } = packed;
  const { ptr, buffer } = workspace(bytes + extra);
  new Uint32Array(buffer, Number(ptr), input.length).set(input);
  const same = (words: Uint32Array) => {
    for (let i = 0; i < input.length; i++) if (words[i] !== input[i]) return false;
    return true;
  };
  // Any call can grow memory and detach every previous view.
  const unchanged = () => same(new Uint32Array(memory.buffer, Number(ptr), input.length));
  const matches = (now?: Packet) => !!now && now.n === n && now.count === count && now.rowCount === rowCount
    && now.goals === goals && now.nodes === packed.nodes && same(now.input);
  const args = [
    ptr, BigInt(n), ptr + BigInt(coefficients), BigInt(count), ptr + BigInt(indices), BigInt(count),
    ptr + BigInt(low), BigInt(n), ptr + BigInt(constraints), BigInt(rowCount),
    ptr + BigInt(objectives), BigInt(goals), cap,
  ] as const;
  return { args, unchanged, matches, tail: ptr + BigInt(bytes) };
}

function verifyEmpty(api: KernelApi, packed: Packet, limit: number) {
  if (typeof api.fn.discrete_check !== 'function') return;
  const frame = stage(api, packed, limit);
  const verdict = api.fn.discrete_check(...frame.args, 0, 0);
  if (!frame.unchanged() || (!Object.is(verdict, 0) && verdict !== 1)) invalid();
  return { ...frame, verdict };
}

// A bound emptiness proof stages the very same packet in the caller's
// independent validators. Keep their snapshots live across both replays.
// The binding may refuse the proof, but cannot supply its own verdict.
export type EmptyBoxBinding = (
  nodes: number,
  write: (api: KernelApi, extra: number) => Pick<ReturnType<typeof stage>, 'args' | 'unchanged' | 'tail'>,
  check: () => void,
) => true | undefined;

// Both answers must agree, even when the proposed absence is rejected.
// A single false reply cannot establish a cacheable rejection.
function emptyReceipt(model: GlobalModel, limit: number, bind?: EmptyBoxBinding): boolean | undefined {
  if (!rattleOnly || !empty.enabled || !Number.isSafeInteger(limit) || limit < 1 || limit > 1024) return;
  const review = empty.isolated('dedicated');
  if (!review?.enabled) return;
  const epoch = kernelFailureEpoch();
  const snapshot = () => encode(model, limit, undefined, true);
  const packed = snapshot();
  if (!packed || epoch !== kernelFailureEpoch()) return;
  const validators = bind && new Set<WebAssembly.Memory>();
  const inspect = () => empty.call(first => {
    if (validators?.has(first.memory)) return;
    const checked = verifyEmpty(first, packed, limit);
    if (!checked) return;
    const replay = snapshot();
    if (!replay || !checked.matches(replay) || epoch !== kernelFailureEpoch()) return;
    return review.call(second => {
      if (validators?.has(second.memory) || first.memory === second.memory
          || first.fn.discrete_check === second.fn.discrete_check) return;
      const confirmed = verifyEmpty(second, replay, limit);
      if (!confirmed || confirmed.verdict !== checked.verdict || !checked.matches(snapshot())
        || !checked.unchanged() || !confirmed.unchanged() || epoch !== kernelFailureEpoch()) return;
      return checked.verdict === 1;
    });
  });
  if (!bind || !validators) return inspect();
  let verdict: boolean | undefined, calls = 0;
  const bound = bind(packed.nodes, (api, extra) => {
    validators.add(api.memory);
    return stage(api, packed, limit, extra);
  }, () => {
    if (++calls === 1 && validators.size === 2 && epoch === kernelFailureEpoch()) verdict = inspect();
  });
  if (bound === true && calls === 1 && epoch === kernelFailureEpoch()) return verdict;
}

/** Optional proof of absence only. The limit bounds the entire box on
 * each of two independent replays. Neither pass asks for a candidate.
 * Notify the host if it cannot safely cache the conservative result. */
export function certifyEmptyIntegerBox(model: GlobalModel, limit: number, onIncomplete?: () => void,
    bind?: EmptyBoxBinding): boolean {
  let result: boolean | undefined;
  try {
    result = emptyReceipt(model, limit, bind);
  } catch {
    // A caller's input can throw while being re-encoded.
  }
  if (result === undefined) onIncomplete?.();
  return result === true;
}

/** A point budget covers the entire product or this kernel declines.
 * Rattle verifies the first minimizer or absence of any feasible point in a
 * separate pass. Decode only that rank, preserving the independent check
 * of the original constraints in physical units.
 */
export function discreteSolve(model: GlobalModel, budget: number): GlobalResult | undefined {
  if (!rt.enabled || !Number.isSafeInteger(budget) || budget < 1) return;
  const cap = Math.min(budget, maxPoints);
  // Keep the exact goal terms that enter the checked search. A callback
  // during reconstruction cannot change a price by editing the caller.
  const prices: Term[][] = [];
  const packed = encode(model, cap, prices);
  if (!packed) return;
  const { input, n, nodes } = packed;
  return rt.call<GlobalResult | undefined>(api => {
    const { fn } = api;
    if (typeof fn.discrete_solve !== 'function' || typeof fn.discrete_check !== 'function') return;
    const { args, unchanged, matches } = stage(api, packed, cap);
    const result = fn.discrete_solve(...args);
    if (!Array.isArray(result) || result.length !== 4 || result[0] !== 1) invalid();
    const visited = result[1], found = result[2], chosen = result[3];
    if (visited !== nodes || (found !== 0 && found !== 1) || typeof chosen !== 'number' || !Number.isInteger(chosen)
      || chosen < 0 || chosen >= nodes || (!found && chosen !== 0) || !unchanged()) invalid();
    if (fn.discrete_check(...args, found, chosen) !== 1 || !unchanged()) invalid();
    const current = () => matches(encode(model, cap));
    if (!found) return current() ? { status: 'infeasible', nodes: visited } : undefined;

    // Decode from the checked input snapshot. Axis zero changes fastest.
    // Losing any part of this replay discards the whole proposed solution.
    const view = new DataView(input.buffer);
    const widths = Array.from({ length: n }, (_, i) => BigInt(view.getUint16(2 * i, true)));
    const digits = radixOffsets(widths, chosen);
    if (!digits || digits === 'done') return;
    const coordinates: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const lo = BigInt(view.getInt16(low + 2 * i, true)), digit = digits[i];
      const x = !digit ? lo : !lo ? digit : limbAdd(lo, digit);
      if (x === undefined || exactInt.sub(x, lo) !== digit) return;
      coordinates.push(x);
    }

    // Every term has three i16 factors and a goal has at most 128 terms,
    // so every prefix fits i64. Polybox also checks both endpoints.
    const values: Rational[] = [];
    for (const target of prices) {
      const bounds = polynomialBounds(coordinates, coordinates, target);
      if (!bounds || bounds[0] !== bounds[1]) return;
      values.push(rational(bounds[0]));
    }
    if (!current()) return;
    const at = (j: number) => j === -1 ? 1n : coordinates[j];
    for (const row of model.constraints) {
      const v = row.terms.reduce((s, [c, i, j]) => exactInt.fuse(s, 1n, exactInt.mul(c, at(i)), at(j)), 0n);
      if (row.op === '=' ? v !== 0n : row.op === '<=' ? v > 0n : v < 0n) invalid();
    }
    const point = coordinates.map(rational);
    return { status: 'optimal', nodes: visited, point, values, lower: values };
  });
}

// A material and the aggregate price each have an independent second
// reader. A trap never retries inside the interrupted publication. A
// later call may open a fresh instance for just that failed export.
const ledger = runtime('orderledger', wasm, 65536, 'order_material', 'order_total');
const auditLedger = runtime('orderledger.review', wasm, 65536, 'review_order_material', 'review_order_total');
type LedgerCall = { role: number; actual: bigint; delivery: bigint } | { mode: number; axes: number; score: bigint };

function stageLedger(api: KernelApi, words: readonly bigint[], query: LedgerCall, audit: boolean) {
  const { fn, memory } = api;
  const { ptr, buffer } = api.workspace(Math.max(8, words.length * 8));
  const view = new DataView(buffer, Number(ptr), words.length * 8);
  for (let i = 0; i < words.length; i++) view.setBigInt64(i * 8, words[i], true);
  const intact = () => {
    // Re-create the view even when called from the other instance. A
    // successful memory.grow can detach the earlier ArrayBuffer.
    const read = new DataView(memory.buffer, Number(ptr), words.length * 8);
    for (let i = 0; i < words.length; i++) if (read.getBigInt64(i * 8, true) !== words[i]) return false;
    return true;
  };
  const n = BigInt(words.length);
  let value;
  if ('role' in query) {
    const { role, actual, delivery } = query;
    if (fn.order_material === fn.review_order_material
        || typeof (audit ? fn.review_order_material : fn.order_material) !== 'function') return;
    value = audit ? fn.review_order_material(ptr, n, role, actual, delivery)
      : fn.order_material(ptr, n, role, actual, delivery);
  } else {
    const { score, mode, axes } = query;
    if (fn.order_total === fn.review_order_total
        || typeof (audit ? fn.review_order_total : fn.order_total) !== 'function') return;
    value = audit ? fn.review_order_total(ptr, n, score, mode, axes) : fn.order_total(ptr, n, score, mode, axes);
  }
  if (typeof value !== 'bigint' || value < -1n || value > 32767n || !intact()) return;
  return { value, intact };
}

// -1 is a checked rejection. Missing, altered and contradictory replies
// are separate so a failed proof never installs a cached refusal.
export function orderLedgerPacket(words: readonly bigint[], query: LedgerCall): bigint | undefined {
  const material = 'role' in query;
  const primary = ledger.failed ? ledger.isolated('recovery', material ? 'order_material' : 'order_total') : ledger;
  const review = auditLedger.failed ? auditLedger.isolated('recovery', material
    ? 'review_order_material' : 'review_order_total') : auditLedger;
  if (!rattleOnly || !primary?.enabled || !review?.enabled) return;
  const epoch = kernelFailureEpoch();
  return primary.call(first => {
    const checked = stageLedger(first, words, query, false);
    if (!checked || epoch !== kernelFailureEpoch()) return;
    return review.call(second => {
      if (first.memory === second.memory || (material
          ? first.fn.order_material === second.fn.review_order_material
          : first.fn.order_total === second.fn.review_order_total)) return;
      const confirmed = stageLedger(second, words, query, true);
      if (!confirmed || checked.value !== confirmed.value || !checked.intact()
          || !confirmed.intact() || epoch !== kernelFailureEpoch()) return;
      return checked.value;
    });
  });
}
