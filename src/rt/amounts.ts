import * as exactInt from './replayInteger';
import { wasm } from './amounts.generated';
import { legacyCalculation } from './execution';
import { runtime, type KernelApi } from './runtime';
import { limbExactDivide } from './limbdiv';
import { roundShift } from './dyadshift';
import { matchesSourceRhs } from './mixedLocks';
import { orderedGcd, strictFraction } from './strictRational';
import type { DriverNode } from '../linsolve';
import {
  rationalFromNumber, rationalParts, type SourceRational,
} from './sourceArithmetic';

const rt = runtime('amounts', wasm);

// Compare the ABI cells against the caller's snapshot, including -0.
function intact(cells: Float64Array | Uint16Array, source: ArrayLike<number>, start = 0) {
  if (cells.length < source.length + start) return false;
  for (let i = 0; i < source.length; i++) if (!Object.is(cells[start+i],source[i])) return false;
  return true;
}

type Scale = Readonly<{ driver: string; value: number }>;
type Target = Readonly<{ material: string; target: number }>;
type External = Readonly<{ material: string; value: number }>;
type Amounts = {
  totals: Map<string, number>;
  counts: number[];
  main: number;
  reference: number;
};

// A single-recipe driver uses the same 1e-9 test as a proposal group.
// Return integral inputs unchanged so the initial +0 in group and driver
// cannot turn a reported -0 into +0.
export function snapAmount(value: number): number {
  if (!Number.isFinite(value) || Number.isInteger(value)) return value;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(16);
    const row = new Float64Array(buffer, Number(ptr), 2);
    row[0] = value;
    const close = fn.group(ptr, 1n);
    if (memory.buffer !== buffer || !Object.is(row[0], value) ||
      !Object.is(close,fn.review_group(ptr,1n)) || !Object.is(row[0],value))
      throw new Error('Invalid amount threshold');
    if (!close) return value;
    row[1] = NaN;
    const raw = fn.driver(ptr, 1n, ptr + 8n, 1n);
    const first = row[1];
    if (!Number.isInteger(first) || !Object.is(row[0],value)) throw new Error('Invalid rounded amount');
    row[1] = NaN;
    const review = fn.review_driver(ptr,1n,ptr+8n,1n);
    if (memory.buffer !== buffer || !Object.is(row[0], value) || !Object.is(raw, value)
      || !Object.is(review,raw) || !Object.is(row[1], first)) throw new Error('Invalid rounded amount');
    return row[1];
  }) ?? legacyCalculation('integer.snapAmount', () => {
    const rounded = Math.round(value);
    return Math.abs(value - rounded) <= 1e-9 ? rounded : value;
  });
}

// Preserve the original filter order within each driver and roundable order
// across drivers. Without a separate reference this is the continuous root.
export function driverAmounts(
  scales: readonly Scale[], roundable: readonly string[], reference?: ReadonlyMap<string, number>,
): Amounts | undefined {
  if (!rt.enabled || !roundable.length) return undefined;
  return rt.call(({ fn, workspace, memory }) => {
    const grouped = new Map<string, number[]>();
    for (const id of roundable) grouped.set(id, []);
    let width = 1;
    for (const scale of scales) {
      const row = grouped.get(scale.driver);
      if (!row) continue;
      if (!Number.isFinite(scale.value)) return undefined;
      width = Math.max(width, row.push(scale.value));
    }
    const n = roundable.length;
    // One reusable recipe row and one separate output cell. Raw sums and
    // references occupy disjoint n-element arrays for the two reductions.
    const { ptr, buffer } = workspace((width + 1 + 2 * n) * 8);
    const out = ptr + BigInt(width * 8);
    const raw = out + 8n;
    const ref = raw + BigInt(n * 8);
    const input = new Float64Array(buffer, Number(ptr), width);
    const count = new Float64Array(buffer, Number(out), 1);
    const actual = new Float64Array(buffer, Number(raw), n);
    const baseline = new Float64Array(buffer, Number(ref), n);
    const totals = new Map<string, number>();
    const counts: number[] = [];
    for (let i = 0; i < n; i++) {
      const id = roundable[i];
      const row = grouped.get(id)!;
      input.set(row);
      count[0] = NaN;
      const total = fn.driver(ptr, BigInt(row.length), out, 1n);
      if (memory.buffer !== buffer || typeof total !== 'number' || !Number.isFinite(total)
        || !Number.isInteger(count[0])) return undefined;
      const target = reference ? reference.get(id) : total;
      if (target == null || !Number.isFinite(target)) return undefined;
      const first = count[0];
      if (!intact(input,row)) return;
      count[0] = NaN;
      const checked = fn.review_driver(ptr,BigInt(row.length),out,1n);
      if (!Object.is(checked,total) || !Object.is(count[0],first) || !intact(input,row)) return;
      actual[i] = total;
      baseline[i] = target;
      totals.set(id, total);
      counts.push(count[0]);
    }
    const packet = new Float64Array(buffer,Number(raw),2*n);
    const expected = packet.slice();
    const main = fn.sum(raw, BigInt(n));
    const distance = fn.distance(raw, BigInt(n), ref, BigInt(n));
    if (typeof main !== 'number' || !Number.isFinite(main)
      || typeof distance !== 'number' || !Number.isFinite(distance)) return undefined;
    if (!intact(packet,expected) || !Object.is(main,fn.review_sum(raw,BigInt(n)))
      || !Object.is(distance,fn.review_distance(raw,BigInt(n),ref,BigInt(n))) || !intact(packet,expected)) return;
    return { totals, counts, main, reference: distance };
  });
}

// Repeated materials use the first matching external, exactly like find().
// Empty supply sets and conflict sentinels stay in the caller.
export function supplyAmounts(
  externals: readonly External[], targets: readonly Target[],
): [number, number] | undefined {
  if (!rt.enabled || !targets.length) return undefined;
  return rt.call<[number, number] | undefined>(({ fn, workspace, memory }) => {
    const first = new Map<string, number>();
    for (const { material, value } of externals) if (!first.has(material)) first.set(material, value);
    const n = targets.length;
    const { ptr, buffer } = workspace((2 * n + 1) * 8);
    const values = new Float64Array(buffer, Number(ptr), 2 * n);
    for (let i = 0; i < n; i++) {
      const { material, target } = targets[i];
      const actual = first.get(material) ?? 0;
      if (!Number.isFinite(target) || target <= 0 || !Number.isFinite(actual)) return undefined;
      values[i] = actual;
      values[i + n] = target;
    }
    const out = ptr + BigInt(16 * n);
    const packet = values.slice();
    const result = new Float64Array(buffer, Number(out), 1);
    const args = [ptr,BigInt(n),ptr+BigInt(8*n),BigInt(n),out,1n] as const;
    result[0] = NaN;
    const fair = fn.metric(...args);
    const total = result[0];
    if (memory.buffer !== buffer || typeof fair !== 'number' || !Number.isFinite(fair)
      || !Number.isFinite(total) || !intact(values,packet)) return;
    result[0] = NaN;
    const checked = fn.review_metric(...args);
    if (!Object.is(checked,fair) || !Object.is(result[0],total) || !intact(values,packet)) return;
    return [fair, total];
  });
}

export function compareAmounts(left: readonly number[], right: readonly number[]): number | undefined {
  if (!rt.enabled || left.length !== right.length) return undefined;
  return rt.call(({ fn, workspace }) => {
    const n = left.length;
    const { ptr, buffer } = workspace(16 * n);
    const input = new Float64Array(buffer, Number(ptr), 2 * n);
    for (let i = 0; i < n; i++) {
      if (!Number.isFinite(left[i]) || !Number.isFinite(right[i])) return undefined;
      input[i] = left[i];
      input[i + n] = right[i];
    }
    const args = [ptr,BigInt(n),ptr+BigInt(n*8),BigInt(n)] as const;
    const delta = fn.compare(...args);
    if (typeof delta !== 'number' || !Number.isFinite(delta) || !intact(input,left) || !intact(input,right,n)) return;
    return Object.is(delta,fn.review_compare(...args)) && intact(input,left) && intact(input,right,n) ? delta : undefined;
  });
}

type Product = { left: bigint; right: bigint };
type BinaryProduct = Product & { countWidth: number; rateWidth: number };
type Column = { plus: number[]; minus: number[] };
const magnitude = (value: bigint) => value < 0n ? -value : value;

function fixedReceipt(first: unknown, review: unknown, max: number): number {
  if (typeof first !== 'number' || !Number.isInteger(first) || first < 0 || first > max
    || Object.is(first, -0) || !Object.is(first, review)) throw new Error('Invalid fixed material receipt');
  return first;
}

// Multiplication in base 2^16. The host places the factor pairs, the
// kernel evaluates the signed sums of products and propagates the carry.
function exactDot(api: KernelApi, terms: readonly Product[]) {
  const columns: Column[] = [];
  let width = 0;
  for (const { left, right } of terms) {
    const aSign = +(left < 0n), bSign = +(right < 0n);
    const negative = fixedReceipt(api.fn.fixed_pair(aSign, bSign), api.fn.review_fixed_pair(aSign, bSign), 1);
    let i = 0;
    for (let a = magnitude(left); a; a >>= 16n, i++) {
      const x = Number(a & 65535n);
      if (!x) continue;
      let k = i;
      for (let b = magnitude(right); b; b >>= 16n, k++) {
        const y = Number(b & 65535n);
        if (!y) continue;
        const column: Column = columns[k] ??= { plus: [], minus: [] };
        const pairs = negative ? column.minus : column.plus;
        if (pairs.length >= 2 * 32767) return undefined;
        pairs.push(x, y);
        width = Math.max(width, column.plus.length + column.minus.length);
      }
    }
  }
  const { ptr, buffer } = api.workspace(2 * width);
  const words = new Uint16Array(buffer, Number(ptr), width);
  let carry = 0x80000000;
  let digits = 0n;
  // Empty columns still propagate borrows across gaps in sparse powers.
  for (let i = 0; i < columns.length; i++) {
    const plus = columns[i]?.plus ?? [];
    const minus = columns[i]?.minus ?? [];
    words.set(plus);
    words.set(minus, plus.length);
    const next = api.fn.fixed_column(
      ptr, BigInt(plus.length / 2), ptr + BigInt(2 * plus.length), BigInt(minus.length / 2), carry,
    );
    if (typeof next !== 'bigint' || next < 0n || next >= 1n << 48n || api.memory.buffer !== buffer
      || !intact(words, plus) || !intact(words, minus, plus.length)) throw new Error('Invalid fixed material column');
    digits |= (next & 65535n) << BigInt(16 * i);
    carry = Number(next >> 16n);
  }
  const value = (BigInt(carry ^ -0x80000000) << BigInt(16 * columns.length)) | digits;
  // The operands remain outside the shared workspace. A wrong carry or
  // changed input must not provide a sign for excluding an integer leaf.
  let check = 0n;
  for (const { left, right } of terms) check = exactInt.fuse(check, 1n, left, right);
  if (value !== check) throw new Error('Invalid fixed material sum');
  return { value, carry };
}

// Keep the same prefix order and the two original cross cancellations.
// Each GCD must also fit the source replay's Euclidean step budget.
function cancel(a: bigint, b: bigint) {
  const divisor = orderedGcd(a, b);
  if (!divisor) return;
  if (divisor === 1n) return [a, b] as const;
  const x = limbExactDivide(a, divisor), y = limbExactDivide(b, divisor);
  if (x !== undefined && y !== undefined) return [x, y] as const;
}

function fixedProduct(api: KernelApi, count: SourceRational, rate: SourceRational) {
  const a = rationalParts(count), b = rationalParts(rate);
  if (!a || !b) return;
  const x = cancel(a.numerator, b.denominator), y = cancel(b.numerator, a.denominator);
  if (!x || !y) return;
  const numerator = exactDot(api, [{ left: x[0], right: y[0] }]);
  const denominator = exactDot(api, [{ left: y[1], right: x[1] }]);
  if (numerator && denominator) return strictFraction(numerator.value, denominator.value);
}

function fixedSum(api: KernelApi, left: SourceRational, right: SourceRational) {
  const a = rationalParts(left), b = rationalParts(right);
  if (!a || !b) return;
  const factors = cancel(a.denominator, b.denominator);
  if (!factors) return;
  const numerator = exactDot(api, [
    { left: a.numerator, right: factors[1] },
    { left: b.numerator, right: factors[0] },
  ]);
  const denominator = exactDot(api, [{ left: factors[0], right: b.denominator }]);
  if (!numerator || !denominator) return;
  const fraction = strictFraction(numerator.value, denominator.value);
  if (fraction) return { fraction, carry: numerator.carry };
}

// Solver pins replace the previous user quantity, as in the original
// tableau. Stale source metadata must never exclude an integer vector.
export function fixedCountSource(count: number, source?: SourceRational): SourceRational | undefined {
  if (source == null) return rationalFromNumber(count);
  const copy = Object.freeze({ numerator: source.numerator, denominator: source.denominator });
  if (matchesSourceRhs(count, copy)) return copy;
}

// null disqualifies this material. undefined means the certificate was
// unavailable. Only the comparison build can run the legacy loop.
export function fixedMaterialNet(
  drivers: readonly DriverNode[], material: string,
): SourceRational | null | undefined {
  if (!rt.enabled) return undefined;
  return rt.call(api => {
    let width = 1;
    for (const driver of drivers) width = Math.max(width, driver.recipes.length);
    const { ptr, buffer } = api.workspace(8 * width);
    const rates = new Float64Array(buffer, Number(ptr), width);
    const terms: BinaryProduct[] = [];
    const sources = drivers.map(d => d.fixedCountOrigin === 'solver' ? undefined : d.exactFixedCount);
    const ordered = sources.some(source => source != null);
    const contributions: [SourceRational, SourceRational][] = [];
    let denominatorBits = 0;
    for (let j = 0; j < drivers.length; j++) {
      const { fixedCount, recipes } = drivers[j];
      let source = false;
      for (let i = 0; i < recipes.length; i++) {
        rates[i] = recipes[i].rates[material] ?? 0;
        source ||= recipes[i].exactRates?.[material] != null || (!!recipes[i].requiresExactRates && rates[i] !== 0);
      }
      const first = recipes.length ? rates[0] : 0;
      const args = [ptr,BigInt(recipes.length),first,fixedCount ?? 0,+(fixedCount != null),+source] as const;
      const verify = () => {
        if (api.memory.buffer !== buffer) throw new Error('Changed fixed material buffer');
        for (let i = 0; i < recipes.length; i++)
          if (!Object.is(rates[i],recipes[i].rates[material] ?? 0)) throw new Error('Changed fixed material row');
      };
      const primary = api.fn.fixed_row(...args);
      verify();
      const kind = fixedReceipt(primary, api.fn.review_fixed_row(...args), 2);
      verify();
      if (kind === 2) return null;
      if (kind === 0) continue;
      if (fixedCount == null) return undefined;
      const count = fixedCountSource(fixedCount, sources[j]);
      if (!count && sources[j] != null) return;
      const rate = rationalFromNumber(first);
      if (!count || !rate) return null;
      if (ordered) {
        contributions.push([count, rate]);
        continue;
      }
      // Pass the raw lengths including the leading one. The kernel
      // derives both exponents and handles zero only on this binary path.
      const countWidth = BigInt(count.denominator).toString(2).length;
      const rateWidth = BigInt(rate.denominator).toString(2).length;
      const unit = [denominatorBits, countWidth, rateWidth, fixedCount] as const;
      const bits = fixedReceipt(api.fn.fixed_unit(...unit), api.fn.review_fixed_unit(...unit), 2150);
      if (bits === 2150) return;
      if (bits === 2149) continue;
      denominatorBits = bits;
      terms.push({ left: BigInt(count.numerator), right: BigInt(rate.numerator), countWidth, rateWidth });
    }
    // fixed_column reuses the fixed_row staging space. Finish all rate
    // classifications before growing or overwriting that allocation.
    if (ordered) {
      let sum = rationalFromNumber(0);
      if (!sum) return;
      for (const [count, rate] of contributions) {
        const term = fixedProduct(api, count, rate);
        if (!term) return;
        const next = fixedSum(api, sum, term);
        if (!next) return;
        sum = next.fraction;
      }
      return sum;
    }
    // Only combine denominators when *every prefix* of the ordered
    // rational loop must fit its 4096-bit budget, including before reduction.
    // The bit length of the term count bounds growth in the sum.
    for (const term of terms) {
      const args = [denominatorBits, term.countWidth, term.rateWidth,
        term.left.toString(2).length, magnitude(term.right).toString(2).length, terms.length] as const;
      const shift = fixedReceipt(api.fn.fixed_shift(...args), api.fn.review_fixed_shift(...args), 2149);
      if (shift === 2149) return;
      if (shift) {
        const aligned = roundShift(term.left, shift);
        if (aligned === undefined) return;
        term.left = aligned;
      }
    }
    const net = exactDot(api, terms);
    if (!net) return;
    const denominator = denominatorBits ? roundShift(1n, denominatorBits) : 1n;
    if (denominator !== undefined) return strictFraction(net.value, denominator);
  });
}

// The caller must first validate any exact user limit against its source.
// Repeat addRational's denominator reduction and its final budget check,
// including for odd denominators that do not represent a binary64 value.
export function fixedMaterialDeficit(net: SourceRational, limit: SourceRational): boolean | undefined {
  if (!rt.enabled) return undefined;
  return rt.call(api => {
    const available = fixedSum(api, net, limit);
    if (!available) return;
    // Only a successfully reduced fraction may use its checked carry.
    // The denominator and both cancellation factors are positive.
    const carry = available.carry;
    return fixedReceipt(api.fn.fixed_deficit(carry), api.fn.review_fixed_deficit(carry), 1) === 1;
  });
}

// The feasibility gate reuses the same two views across all equations.
// Check the entire live vector against the caller after each export.
function sameVector(cells: Float64Array, source: readonly number[], n: number) {
  if (cells.length < n || source.length !== n) return false;
  for (let i = 0; i < n; i++) {
    const a = cells[i], b = source[i];
    // Equal nonzero numbers already agree under Object.is. Preserve
    // its treatment of both signs of zero and NaNs in all other cases.
    if ((a !== b || a === 0) && !Object.is(a, b)) return false;
  }
  return true;
}

function sameGroup(cells: Float64Array, x: readonly number[], group: readonly number[], size: number) {
  if (cells.length < size || group.length !== size) return false;
  for (let i = 0; i < size; i++) if (!Object.is(cells[i], x[group[i]])) return false;
  return true;
}

// A native incumbent and a Rattle proposal pass the same gate. A malformed
// shape cannot be encoded as a pair of same-length slices. Repeated indices
// in a group are retained in order, exactly as in the original reduction.
export function feasibleAmounts(
  A: readonly (readonly number[])[], b: readonly number[], x: readonly number[],
  n: number, groups: readonly (readonly number[])[],
): boolean {
  if (x.length !== n || A.length !== b.length) return false;
  for (const row of A) if (row.length !== n) return false;
  let width = n;
  for (const group of groups) {
    width = Math.max(width, group.length);
    for (const j of group) if (!Number.isInteger(j) || j < 0 || j >= n) return false;
  }
  const passed = rt.call(({ fn, workspace, memory }) => {
    // Only two vectors are live. The same scratch holds either one gathered
    // driver or one equation, with no writes to the candidate or input rows.
    const { ptr, buffer } = workspace((n + width) * 8);
    const scratch = ptr + BigInt(8 * n);
    const values = new Float64Array(buffer, Number(ptr), n);
    const current = new Float64Array(buffer, Number(scratch), width);
    const len = BigInt(n);
    for (let j = 0; j < n; j++) values[j] = x[j];
    if (fn.point(ptr, len) !== 1 || !sameVector(values, x, n)
      || fn.review_point(ptr, len) !== 1 || !sameVector(values, x, n)) return false;
    for (const group of groups) {
      const size = group.length, count = BigInt(size);
      for (let i = 0; i < size; i++) current[i] = x[group[i]];
      if (fn.group(scratch, count) !== 1 || !sameGroup(current, x, group, size)
        || fn.review_group(scratch, count) !== 1 || !sameGroup(current, x, group, size)) return false;
    }
    if (!sameVector(values, x, n)) return false;
    for (let i = 0; i < A.length; i++) {
      // Copy directly from ordinary JS arrays, including signed zeros.
      // Reuse both views and the same checks for every equation.
      const row = A[i];
      if (row.length !== n) return false;
      for (let j = 0; j < n; j++) current[j] = row[j];
      if (fn.row(scratch, len, ptr, len, b[i]) !== 1 || !sameVector(current, A[i], n) || !sameVector(values, x, n)
        || fn.review_row(scratch, len, ptr, len, b[i]) !== 1 || !sameVector(current, A[i], n) || !sameVector(values, x, n))
        return false;
    }
    return memory.buffer === buffer;
  });
  if (passed !== undefined) return passed;
  // This body is stripped from the strict engine.
  return legacyCalculation('integer.feasible', () => {
    for (const value of x) if (!Number.isFinite(value) || value < -1e-9) return false;
    for (const group of groups) {
      let count = 0;
      for (const index of group) count += x[index];
      if (!Number.isFinite(count) || Math.abs(count - Math.round(count)) > 1e-9) return false;
    }
    for (let i = 0; i < A.length; i++) {
      const rhs = b[i];
      let dot = 0, absolute = 0;
      for (let j = 0; j < n; j++) {
        const product = A[i][j] * x[j];
        dot += product;
        absolute += Math.abs(product);
      }
      const magnitude = Math.abs(rhs) + absolute;
      const residual = Math.abs(dot - rhs);
      if (!Number.isFinite(magnitude) || !Number.isFinite(residual)
        || residual > 1e-8 + 1e-10 * magnitude) return false;
    }
    return true;
  });
}

// Send UTF-16 code units intact. Truncating to bytes would make some
// non-ASCII characters indistinguishable from digits. The Wasm result is
// already a bigint, including for values above Number.MAX_SAFE_INTEGER.
export function decimalDigits(digits: string): bigint | undefined {
  if (!rt.enabled || typeof digits !== 'string' || digits.length > 0x1000_0000) return undefined;
  return rt.call(({ fn, workspace, memory }) => {
    // Every digit before the last 19 must be an ASCII zero for i64.
    // Check that prefix in place, keeping both staging and replay bounded.
    const width = Math.min(digits.length, 19), start = digits.length - width;
    for (let i = 0; i < start; i++) if (digits.charCodeAt(i) !== 48) return;
    const { ptr, buffer } = workspace(2 * width);
    const codes = new Uint16Array(buffer, Number(ptr), width);
    for (let i = 0; i < width; i++) codes[i] = digits.charCodeAt(start + i);
    const value = fn.decimal_digits(ptr, BigInt(width));
    if (memory.buffer !== buffer || typeof value !== 'bigint' ||
        value < 0n || value > 9223372036854775807n) return;
    const expected = value.toString().padStart(width, '0');
    if (expected.length !== width) return;
    for (let i = 0; i < width; i++) {
      const code = digits.charCodeAt(start + i);
      if (codes[i] !== code || expected.charCodeAt(i) !== code) return;
    }
    return value;
  });
}

// For a nonnegative input vector each rate is at most its ordered sum.
// The existing one-element supply metric therefore returns exactly
// rate/total, including +0. Do not publish a partial or clipped mixture.
export function normalizedShares(rates: readonly number[]): number[] | undefined {
  const n = rates.length;
  if (!rt.enabled || !n || (n + 2) * 8 > 0x2000_0000) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(8 * (n + 2));
    const input = new Float64Array(buffer, Number(ptr), n + 2);
    for (let i = 0; i < n; i++) {
      const rate = rates[i];
      if (!Number.isFinite(rate) || rate < 0) return;
      input[i] = rate;
    }
    const total = fn.sum(ptr, BigInt(n));
    if (memory.buffer !== buffer || typeof total !== 'number' || !Number.isFinite(total) || total <= 0
      || !intact(input,rates) || fn.review_sum(ptr,BigInt(n)) !== total || !intact(input,rates)) return;
    const target = ptr + 8n * BigInt(n);
    input[n] = total;
    const result = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      input[n + 1] = NaN;
      const args = [ptr+8n*BigInt(i),1n,target,1n,target+8n,1n] as const;
      const ratio = fn.metric(...args);
      if (memory.buffer !== buffer || typeof ratio !== 'number' || !Number.isFinite(ratio)
        || input[n] !== total || !Object.is(input[i], rates[i]) || !Object.is(input[n+1],ratio)) return;
      input[n+1] = NaN;
      if (!Object.is(ratio,fn.review_metric(...args)) || !Object.is(ratio,input[n+1]) || input[n] !== total) return;
      if (rates[i] > 0 && ratio === 0) return;
      result[i] = ratio;
    }
    return intact(input,rates) ? result : undefined;
  });
}
