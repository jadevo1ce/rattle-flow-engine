import { legacyCalculation } from './execution';
import { wasm } from './frontier.generated';
import { kernelScratch, runtime, type KernelApi } from './runtime';

const rt = runtime('frontier', wasm);
type Bounds = ReadonlyMap<string, { min?: number; max?: number }>;
type ValueOf = (id: string) => number;
type Direction = 'lower' | 'upper';
type Split = { id: string; lowerValue: number; upperValue: number };

const columns = 64, rows = 128, bias = 65535;
// Share the structural exclusion with mixed search replay. A finite
// enumerator can charge differently even for an identical optimum.
export const exceedsFiniteColumns = (n: number) => n > columns;
const rhsOffset = columns * rows, upperOffset = rhsOffset + rows, groupsOffset = upperOffset + columns;
const small = (x: number) => Number.isInteger(x) && Math.abs(x) <= bias;
const axisWord = (x: number) => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff && !Object.is(x, -0);

// A copied entry point can return the same invalid prefix twice. This
// matters even for zero, which would silently discard every child.
function separate(main: unknown, review: unknown) {
  return typeof main === 'function' && typeof review === 'function' && main !== review;
}
function sameFlag(value: unknown, reviewed: unknown): boolean | undefined {
  if (Object.is(value, reviewed) && (Object.is(value, 0) || value === 1)) return value === 1;
}

/** null declines enumeration. undefined indicates a missing or invalid
 * receipt. The ABI carries biased signed words and the first index and
 * arity of each group, including non-singletons. */
export function finitePolicy(
  A: number[][], b: number[], c: number[], groups: number[][], budget: number,
): { upper: number[]; spent: number } | null | undefined {
  if (!rt.enabled) return;
  const n = c.length, m = A.length;
  if (!n || exceedsFiniteColumns(n) || !m || m > rows || b.length !== m
    || !Number.isSafeInteger(budget) || budget <= 0 || !c.every(small)) return null;
  const words = groupsOffset + 2 * groups.length;
  if (words > 0x0800_0000) return;
  return rt.call(api => {
    if (!separate(api.fn.finite_policy, api.fn.review_finite_policy)) return;
    const { ptr, buffer } = api.workspace(4 * words);
    const data = new Uint32Array(buffer, Number(ptr), words);
    for (let i = 0; i < m; i++) {
      const row = A[i];
      if (row.length !== n || !small(b[i])) return null;
      data[rhsOffset + i] = b[i] + bias;
      for (let j = 0; j < n; j++) {
        if (!small(row[j])) return null;
        data[i * columns + j] = row[j] + bias;
      }
    }
    for (let i = 0; i < groups.length; i++) {
      const group = groups[i];
      for (const j of group) if (!Number.isInteger(j) || j < 0 || j >= n) return null;
      data[groupsOffset + 2 * i] = group[0] ?? 0;
      data[groupsOffset + 2 * i + 1] = group.length;
    }
    const out = ptr + BigInt(4 * upperOffset);
    const args = [ptr, ptr + BigInt(4 * rhsOffset), ptr + BigInt(4 * groupsOffset),
      BigInt(groups.length), BigInt(n), BigInt(m), BigInt(budget), out] as const;
    const source = data.slice();
    function intact() {
      if (api.memory.buffer !== buffer) return false;
      for (let i = 0; i < upperOffset; i++) if (data[i] !== source[i]) return false;
      for (let i = groupsOffset; i < words; i++) if (data[i] !== source[i]) return false;
      return true;
    }
    data.fill(0xffff_ffff,upperOffset,groupsOffset);
    const spent = api.fn.finite_policy(...args);
    if (!intact()) return;
    if (Object.is(spent,0)) return null;
    if (typeof spent !== 'number' || !Number.isInteger(spent) || spent < 1 || spent > 4096 || spent > budget) return;
    const upper = Array.from(data.subarray(upperOffset,upperOffset+n));
    data.fill(0xffff_fffe,upperOffset,groupsOffset);
    if (api.fn.review_finite_policy(...args) !== spent || !intact()) return;
    for (let i = 0; i < n; i++) if (upper[i] !== data[upperOffset+i]) return;
    return { upper,spent };
  });
}

/**
 * General bound intersection after flowBranch's u32 fast path. An accepted
 * step installs value verbatim on the chosen side. Missing limits and an
 * explicitly installed infinity must stay distinguishable for repeat checks.
 */
export function frontierBound(
  old: Readonly<{ min?: number; max?: number }>, direction: Direction, value: number,
): boolean | undefined {
  if (!rt.enabled) return undefined;
  const min = old.min, max = old.max;
  const lo = min ?? -Infinity, hi = max ?? Infinity;
  if (Number.isNaN(lo) || Number.isNaN(hi) || Number.isNaN(value)) return undefined;
  const lower = direction === 'lower';
  const present = (lower ? min : max) != null;
  return rt.call(({ fn }) => {
    if (!separate(fn.admit, fn.review_admit)) return;
    const args = [+lower, +present, lo, hi, value] as const;
    return sameFlag(fn.admit(...args), fn.review_admit(...args));
  });
}

// Each auxiliary solve can overlap a different active frontier call.
// Keep its host copy isolated just like the corresponding Wasm memory.
const blockSize = 1024;
const snapshot = kernelScratch(() => new Float64Array(3 * blockSize));

function reserve(api: KernelApi, n: number) {
  const data = n <= blockSize ? snapshot() : new Float64Array(3 * n);
  const { ptr, buffer } = api.workspace(24 * n);
  const input = new Float64Array(buffer, Number(ptr), 3 * n);
  const length = BigInt(n);
  return { data, input, args: [ptr, length, ptr + 8n * length, length, ptr + 16n * length, length] as const };
}

// A valid scan or exclusion trace need not cover the search box. The
// neighbors of an out-of-box count can repeat an old bound, and a span
// stops before an unsafe count. Check the integer domain before using
// either receipt to retire a node or accepting a native candidate.
export function coversFrontier(ids: readonly string[], bounds: Bounds, plan: Split | readonly number[]): boolean {
  const result = rt.call(api => {
    const { fn } = api;
    if ('id' in plan) {
      const { id, upperValue: a, lowerValue: b } = plan;
      if (!ids.includes(id) || typeof a !== 'number' || typeof b !== 'number') return false;
      if (!separate(fn.covered, fn.review_covered)) return;
      const bound = bounds.get(id);
      const args = [a, b, bound?.min ?? -Infinity, bound?.max ?? Infinity, 1] as const;
      return sameFlag(fn.covered(...args), fn.review_covered(...args));
    }
    const size = ids.length;
    if (plan.length !== size) return false;
    if (!separate(fn.covered_prefix, fn.review_covered_prefix)) return;
    // A full packet certifies every count. A short one must identify the
    // same first gap in both directions, even if a later count also fails.
    for (let start = 0; start < size; start += blockSize) {
      const n = Math.min(blockSize, size - start);
      const staged = reserve(api, n);
      const { data, input, args } = staged;
      for (let i = 0; i < n; i++) {
        const count = plan[start + i];
        if (typeof count !== 'number') return false;
        const bound = bounds.get(ids[start + i]);
        input[i] = data[i] = count;
        input[n + i] = data[n + i] = bound?.min ?? -Infinity;
        input[2 * n + i] = data[2 * n + i] = bound?.max ?? Infinity;
      }
      const length = fn.covered_prefix(...args);
      if (typeof length !== 'number' || !axisWord(length) || length > n || !unchanged(api, staged)
        || !Object.is(length, fn.review_covered_prefix(...args)) || !unchanged(api, staged)) return;
      if (length !== n) return false;
    }
    return true;
  });
  return result ?? legacyCalculation('integer.frontierCoverage', () => {
    const inside = (id: string, count: number) => {
      const bound = bounds.get(id);
      return Number.isSafeInteger(count) && count >= 0
        && count >= Math.ceil(bound?.min ?? -Infinity) && count <= Math.floor(bound?.max ?? Infinity);
    };
    if ('id' in plan) {
      const { id, lowerValue, upperValue } = plan;
      return ids.includes(id) && inside(id, upperValue) && inside(id, lowerValue) && lowerValue === upperValue + 1;
    }
    if (plan.length !== ids.length) return false;
    for (let i = 0; i < ids.length; i++) if (!inside(ids[i], plan[i])) return false;
    return true;
  });
}

// The scan keeps the first maximum, so driver IDs must already be distinct
// and ordered by the same UTF-16 comparison as the public integer solver.
function stage(api: KernelApi, ids: readonly string[], bounds: Bounds, valueOf: ValueOf) {
  const n = ids.length;
  if (24 * n > 0x2000_0000) return undefined;
  // Read each amount and bound once. Validate against this host copy,
  // never against the workspace a callee was free to overwrite.
  const staged = reserve(api, n);
  const { data, input } = staged;
  for (let i = 0; i < n; i++) {
    const id = ids[i];
    if (i && ids[i - 1] >= id) return undefined;
    const x = valueOf(id);
    const bound = bounds.get(id);
    const lo = bound?.min ?? -Infinity, hi = bound?.max ?? Infinity;
    if (!Number.isFinite(x) || Number.isNaN(lo) || Number.isNaN(hi)) return undefined;
    input[i] = data[i] = x;
    input[n + i] = data[n + i] = lo;
    input[2 * n + i] = data[2 * n + i] = hi;
  }
  return staged;
}

function unchanged(api: KernelApi, staged: { data: Float64Array; input: Float64Array }) {
  const { data, input } = staged;
  if (api.memory.buffer !== input.buffer) return false;
  for (let i = 0; i < input.length; i++) if (!Object.is(data[i], input[i])) return false;
  return true;
}

/** null denotes a leaf. undefined means no checked receipt was available. */
export function chooseFrontier(
  ids: readonly string[], bounds: Bounds, valueOf: ValueOf, reviewLeaf = false, onNear?: () => void,
): Split | null | undefined {
  return rt.call(api => {
    if (!separate(api.fn.choose, api.fn.review_choose)) return;
    const staged = stage(api, ids, bounds, valueOf);
    if (!staged) return undefined;
    const picked = api.fn.choose(...staged.args);
    const n = ids.length;
    if (typeof picked !== 'number' || !axisWord(picked) || picked > n) return;
    const i = picked - 1, { data } = staged;
    if (!unchanged(api,staged) || !Object.is(picked,api.fn.review_choose(...staged.args))) return;
    if (!picked) {
      if (!unchanged(api, staged)) return;
      if (!reviewLeaf) return null;
      // The ordinary scan ranks sizable fractions first. Its tolerance is
      // not an integrality certificate. Replay a separate raw-count scan
      // before retiring a node and validate the whole split, including 0.
      if (!separate(api.fn.near_split, api.fn.audit_near_split)) return;
      const receipt = api.fn.near_split(...staged.args);
      if (!Array.isArray(receipt) || receipt.length !== 3 || !unchanged(api, staged)) return;
      const [index, left, right] = receipt;
      if (typeof index !== 'number' || !axisWord(index) || index > n
        || typeof left !== 'number' || typeof right !== 'number' || !Number.isFinite(left) || !Number.isFinite(right)
        || Object.is(left, -0) || Object.is(right, -0) || (!index && (left !== 0 || right !== 0))) return;
      const intact = () => receipt.length === 3 && [index, left, right].every((field, i) =>
        Object.is(Object.getOwnPropertyDescriptor(receipt, i)?.value, field)) && unchanged(api, staged);
      if (!intact() || api.fn.audit_near_split(...staged.args, index, left, right) !== 1 || !intact()) return;
      if (!index) return null;
      onNear?.();
      return { id: ids[index - 1], upperValue: left, lowerValue: right };
    }
    if (!separate(api.fn.cut, api.fn.review_cut)) return;
    const x = data[i], lo = data[n + i], hi = data[2 * n + i];
    const lowerValue = api.fn.cut(x, lo, hi, 1);
    const upperValue = api.fn.cut(x, lo, hi, 0);
    if (typeof lowerValue !== 'number' || typeof upperValue !== 'number'
      || !Number.isInteger(lowerValue) || !Number.isInteger(upperValue)
      || !Object.is(lowerValue, api.fn.review_cut(x,lo,hi,1)) || !Object.is(upperValue, api.fn.review_cut(x,lo,hi,0))
      || !unchanged(api, staged)) return;
    return { id: ids[i], lowerValue, upperValue };
  });
}

// Only a checked action may replace a near-integer split. The LP and
// vector callbacks run outside the frontier transaction and never own
// the workspace or change the node ledger.
export enum NearAction { Split, Replay, Audit, Certify, Exclude }
const flag = (x: unknown) => typeof x === 'boolean';

export function nearGate(verify: boolean, exact: boolean, certify: boolean, face: boolean,
  values: boolean, failed: boolean, unverified: number, limits: number, counts: number,
  balance: number, sources: number, fair: number): boolean | undefined {
  if (![verify, exact, certify, face, values, failed].every(flag)
      || ![unverified, limits, counts, balance, sources, fair].every(axisWord)) return;
  return rt.call(({ fn }) => {
    if (!separate(fn.near_gate, fn.review_near_gate)) return;
    const args = [+verify, +exact, +certify, +face, +values, +failed,
      unverified, limits, counts, balance, sources, fair] as const;
    return sameFlag(fn.near_gate(...args), fn.review_near_gate(...args));
  });
}

export function nearAxis(previous: boolean, present: boolean, discrete: boolean, fixed: boolean,
  recipes: number, sum: boolean, target: boolean, comparison: number | undefined): boolean | undefined {
  if (![previous, present, discrete, fixed, sum, target].every(flag) || !axisWord(recipes)
      || !(comparison === undefined || comparison === 0 || comparison === -1 || comparison === 1)) return;
  return rt.call(({ fn }) => {
    if (!separate(fn.near_axis, fn.review_near_axis)) return;
    const args = [+previous, +present, +discrete, +fixed, recipes, +sum, +target, comparison ?? NaN] as const;
    return sameFlag(fn.near_axis(...args), fn.review_near_axis(...args));
  });
}

export function nearAction(covered: boolean, proof?: boolean, rejection?: boolean): NearAction | undefined {
  if (!flag(covered) || (proof !== undefined && !flag(proof)) || (rejection !== undefined && !flag(rejection))) return;
  return rt.call(({ fn }) => {
    if (!separate(fn.near_action, fn.review_near_action)) return;
    const args = [+covered, proof === undefined ? 0 : 1 + +proof,
      rejection === undefined ? 0 : 1 + +rejection] as const;
    const action = fn.near_action(...args);
    if (Object.is(action, fn.review_near_action(...args)) && typeof action === 'number'
        && axisWord(action) && action <= NearAction.Exclude) return action;
  });
}

type Exclusion = Split & { count: number; upperFirst: boolean };

/**
 * Visit children by the first differing count. The callback owns the LP
 * and node budget, returning false to stop before any further enqueue.
 * Validate and detach the entire plan before callbacks can reuse the arena.
 */
export function excludeFrontier(
  ids: readonly string[], bounds: Bounds, valueOf: ValueOf, isSupplyDriven: (id: string) => boolean,
  enqueue: (prefix: Bounds, id: string, direction: Direction, value: number) => boolean,
): true | undefined {
  const plan = rt.call(api => {
    if (!separate(api.fn.span, api.fn.review_span)) return;
    const staged = stage(api, ids, bounds, valueOf);
    if (!staged) return undefined;
    const n = api.fn.span(...staged.args);
    if (typeof n !== 'number' || !axisWord(n) || n > ids.length) return;
    const { data } = staged;
    const rows: Exclusion[] = [];
    if (!unchanged(api,staged) || !Object.is(n,api.fn.review_span(...staged.args))) return;
    if (n && (!separate(api.fn.rounding, api.fn.review_rounding)
      || !separate(api.fn.neighbor, api.fn.review_neighbor)
      || !separate(api.fn.upper_first, api.fn.review_upper_first))) return;
    for (let i = 0; i < n; i++) {
      const id = ids[i], count = api.fn.rounding(data[i]);
      if (typeof count !== 'number' || !Number.isSafeInteger(count)
          || !Object.is(count,api.fn.review_rounding(data[i]))) return;
      const lowerValue = api.fn.neighbor(count, 1);
      const upperValue = api.fn.neighbor(count, 0);
      const supply = isSupplyDriven(id);
      const upperFirst = sameFlag(api.fn.upper_first(+supply, 0), api.fn.review_upper_first(+supply, 0));
      if (typeof lowerValue !== 'number' || typeof upperValue !== 'number'
        || !Number.isInteger(lowerValue) || !Number.isInteger(upperValue) || upperFirst === undefined
        || !Object.is(lowerValue,api.fn.review_neighbor(count,1))
        || !Object.is(upperValue,api.fn.review_neighbor(count,0))) return;
      rows.push({ id, count, lowerValue, upperValue, upperFirst });
    }
    if (rows.length !== n || !unchanged(api, staged)) return;
    return rows;
  });
  if (!plan) return undefined;
  const prefix = new Map(bounds);
  for (let i = 0; i < plan.length; i++) {
    const { id, count, lowerValue, upperValue, upperFirst } = plan[i];
    if (upperFirst) {
      if (!enqueue(prefix, id, 'upper', upperValue) || !enqueue(prefix, id, 'lower', lowerValue)) break;
    } else {
      if (!enqueue(prefix, id, 'lower', lowerValue) || !enqueue(prefix, id, 'upper', upperValue)) break;
    }
    if (i + 1 < plan.length) prefix.set(id, { min: count, max: count });
  }
  return true;
}
