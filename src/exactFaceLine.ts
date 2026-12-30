import * as exactInt from './rt/replayInteger';
import { faceAdvance, faceCoordinate, faceLinePlan, faceSpan, faceTravel } from './rt/faceplan';
import { limbDot } from './rt/limbfuse';
import { limbMul } from './rt/limbmul';
import { sparseWide } from './rt/sparsewide';
import { ratioPick } from './rt/limbcross';
import { limbGcd } from './rt/limbgcd';
import { batchExactDivide } from './rt/limbdiv';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { rationalFromIntegers, rationalParts, type SourceRational } from './rt/sourceArithmetic';
import { addInteger, exactQuotient, gcdInteger, multiplyInteger } from './rt/extendedInteger';

type Fraction = { numerator: bigint; denominator: bigint };
type Endpoints = { lo: SourceRational[] | null; hi: SourceRational[] | null };
const limit = 1n << 16384n;
const lowerLimit = -limit;
const capacity = Symbol('face line capacity');
const abs = (x: bigint) => x < 0n ? -x : x;
function checked(x: bigint) {
  if (x <= lowerLimit || x >= limit) throw capacity;
  return x;
}
const mul = (x: bigint, y: bigint) => checked(multiplyInteger(x, y));
const add = (x: bigint, y: bigint) => checked(addInteger(x, y));

// A point on this line is base + t*v. Each coordinate bounds the travel
// distance on just one side. Keep the two distances nonnegative.
function travel(x: Fraction, speed: bigint, previous?: Fraction): Fraction {
  if (previous?.numerator === 0n) return previous;
  if (x.numerator === 0n) return { numerator: 0n, denominator: 1n };
  const denominator = mul(x.denominator, speed);
  if (previous && mul(previous.numerator, denominator) <= mul(x.numerator, previous.denominator)) {
    return previous;
  }
  return { numerator: x.numerator, denominator };
}

function endpoint(base: Fraction[], v: bigint[], sign: bigint, distance?: Fraction) {
  if (!distance) return null;
  const out: SourceRational[] = [];
  for (let i = 0; i < base.length; i++) {
    const x = base[i];
    const command = rattleOnly ? faceCoordinate(v[i], distance.numerator, sign)
      : v[i] === 0n || distance.numerator === 0n ? 'still' : sign < 0n ? 'minus' : 'plus';
    if (!command) return;
    if (command === 'still') {
      const value = rationalFromIntegers(x.numerator, x.denominator);
      if (!value) return;
      out.push(value);
      continue;
    }
    const moved = rattleOnly ? faceAdvance(x, v[i], distance, command === 'minus') : 'wide';
    if (!moved) return;
    let n: bigint, d: bigint;
    if (moved === 'wide') {
      const change = mul(v[i], command === 'minus' ? -distance.numerator : distance.numerator);
      n = add(mul(x.numerator, distance.denominator), mul(x.denominator, change));
      d = mul(x.denominator, distance.denominator);
      if (n < 0n) return;
    } else {
      n = moved.numerator;
      d = moved.denominator;
    }
    // Reduce in the LP work domain before enforcing the source output limit.
    const g = gcdInteger(n, d);
    const numerator = rattleOnly ? exactQuotient(n,g) : n/g;
    const denominator = rattleOnly ? exactQuotient(d,g) : d/g;
    if (numerator === undefined || denominator === undefined) return;
    const value = rationalFromIntegers(numerator,denominator);
    if (!value) return;
    out.push(value);
  }
  return out;
}

// Add the equation v[free] = 1. The resulting triangular system has a
// unique rational solution. Its primitive integer numerator points toward
// increasing free, matching the orientation of the original line.
function direction(
  n: number, plan: NonNullable<ReturnType<typeof faceLinePlan>>,
  pivots: ReadonlyMap<number, readonly bigint[]>,
) {
  const { axes, free, kind, blocks } = plan;
  const slots = new Map(axes.map((j, k) => [j, k]));
  const end: number[] = [], index: number[] = [], values: bigint[] = [], rhs: bigint[] = [];
  for (const i of axes) {
    if (i === free) {
      index.push(end.length);
      values.push(1n);
      rhs.push(1n);
    } else {
      const row = pivots.get(i);
      if (!row || row.length !== n || !row[i]) return;
      for (let j = 0; j < n; j++) {
        const a = row[j];
        if (a === 0n) continue;
        const k = slots.get(j);
        if (typeof a !== 'bigint' || j < i || k === undefined) return;
        index.push(k);
        values.push(checked(a));
      }
      rhs.push(0n);
    }
    end.push(index.length);
  }
  // With only two axes no sum is needed. The signed perpendicular
  // also covers coefficients wider than sparse_solve's 1280 bits.
  const v = new Array<bigint>(n).fill(0n);
  if (kind === 'pair') {
    const i = axes[0] === free ? axes[1] : axes[0];
    const p = pivots.get(i)!;
    const g = limbGcd(p[i], p[free]);
    if (!g) return;
    const pair = batchExactDivide([p[i] < 0n ? p[free] : -p[free], abs(p[i])], g);
    if (!pair || gcdInteger(pair[0], pair[1]) !== 1n) return;
    [v[i], v[free]] = pair;
  } else if (kind === 'blocked') {
    // The input work cap bounds live axes by 316, hence at most four
    // diagonal blocks. Scaling each solved suffix by the next positive
    // denominator preserves every homogeneous constraint. Each block's
    // primitive tuple and the old primitive suffix give a primitive join.
    // All speeds are below 2^5120; even 316 products with 1280-bit
    // coefficients therefore fit the original prefix guard.
    const bound = 1n << 1280n;
    if (values.some(a => abs(a) >= bound)) return;
    for (const { start, stop } of blocks) {
      const block = { end: [] as number[], index: [] as number[], values: [] as bigint[] };
      const target: bigint[] = [];
      for (let i = start; i < stop; i++) {
        // limb_dot computes x0*y0 minus all remaining products.
        let xs = [rhs[i]], ys = [1n];
        for (let k = i ? end[i - 1] : 0; k < end[i]; k++) {
          const j = index[k];
          if (j < stop) {
            block.index.push(j - start);
            block.values.push(values[k]);
          } else if (v[axes[j]]) {
            if (xs.length === 193) {
              const part = limbDot(xs, ys, limit);
              if (part === undefined) return;
              xs = [part];
              ys = [1n];
            }
            xs.push(values[k]);
            ys.push(v[axes[j]]);
          }
        }
        const value = xs.length === 1 ? xs[0] : limbDot(xs, ys, limit);
        if (value === undefined) return;
        target.push(value);
        block.end.push(block.index.length);
      }
      const chunk = sparseWide(block, target, limit);
      if (!chunk) return;
      for (let k = start; k < stop; k++) v[axes[k]] = chunk.numerators[k - start];
      if (chunk.denominator !== 1n) for (let k = stop; k < axes.length; k++) {
        const j = axes[k];
        if (!v[j]) continue;
        const scaled = limbMul(v[j], chunk.denominator);
        if (scaled !== exactInt.mul(v[j], chunk.denominator)) return;
        v[j] = scaled;
      }
    }
  } else {
    // Every original partial product involves a coefficient and a suffix
    // coordinate bounded by the final primitive vector. Both fit 1280 bits
    // here, so even a 96-term prefix fits the 16384-bit arithmetic guard.
    const solution = sparseWide({ end, index, values }, rhs, limit);
    if (!solution) return;
    for (let k = 0; k < axes.length; k++) v[axes[k]] = solution.numerators[k];
  }
  return v;
}

function distance(point: Fraction[], live: number[], v: bigint[], positive: boolean) {
  const plan = faceTravel(live, point, v, positive);
  if (!plan) throw capacity;
  if (!plan.zero && plan.indices.length) {
    const selected = faceSpan(plan.indices, point, v);
    if (!selected) throw capacity;
    if (selected !== 'wide') return selected;
  }
  const nums: bigint[] = [], den: bigint[] = [];
  // Keep the original prefix of checked multiplications even when the
  // following coordinate pins this side at zero.
  for (const i of plan.indices) {
    nums.push(point[i].numerator);
    den.push(mul(point[i].denominator, abs(v[i])));
  }
  if (plan.zero) return { numerator: 0n, denominator: 1n };
  if (!nums.length) return;
  const k = ratioPick(nums, den);
  if (k === undefined) throw capacity;
  return { numerator: nums[k], denominator: den[k] };
}

/**
 * Intersect a certified affine line with x >= 0. The caller supplies an
 * exact feasible base and echelon rows spanning its homogeneous constraints.
 * Pinned columns are zero. A null endpoint means unbounded travel on that
 * side. Undefined asks the caller to use its general range solver.
 */
export function faceLine(
  live: number[], pivots: ReadonlyMap<number, readonly bigint[]>,
  base: readonly (SourceRational | undefined)[],
): Endpoints | undefined {
  const n = base.length;
  if (live.length > n) return;
  if (!rattleOnly && (live.length !== pivots.size + 1 || n * live.length > 100_000)) return;
  const active = new Set<number>();
  for (const i of live) {
    if (!Number.isInteger(i) || i < 0 || i >= n || active.has(i)) return;
    active.add(i);
  }
  const plan = rattleOnly ? faceLinePlan(n, active, pivots) : undefined;
  if (rattleOnly && !plan) return;
  const point: Fraction[] = [];
  for (let i = 0; i < n; i++) {
    const value = base[i], x = value && rationalParts(value);
    if (!x || x.numerator < 0n || (!active.has(i) && x.numerator !== 0n)) return;
    point.push(x);
  }
  if (rattleOnly) {
    try {
      const v = direction(n, plan!, pivots);
      if (!v) return;
      const lo = endpoint(point, v, -1n, distance(point, live, v, true));
      const hi = endpoint(point, v, 1n, distance(point, live, v, false));
      if (lo !== undefined && hi !== undefined) return { lo, hi };
    } catch (error) {
      if (error !== capacity) throw error;
    }
    return; // General certified endpoints, never the host triangular solve.
  }
  return legacyCalculation('exactFace.faceLine', () => {
    const free = live.filter(i => !pivots.has(i));
    if (free.length !== 1) return;
    const v = Array<bigint>(n).fill(0n);
    v[free[0]] = 1n;
    try {
      // Solve the triangular homogeneous system backwards. A positive rescale
      // of the solved suffix preserves its equations and the free-axis order.
      for (let i = n - 1; i >= 0; i--) {
        if (!active.has(i) || i === free[0]) continue;
        const row = pivots.get(i);
        if (!row || row.length !== n || !row[i]) return;
        let sum = 0n;
        for (let j = 0; j < n; j++) {
          const a = row[j];
          if (a === 0n) continue;
          if (typeof a !== 'bigint' || j < i || !active.has(j)) return;
          checked(a);
          if (v[j]) sum = add(sum, mul(a, v[j]));
        }
        if (!sum) continue;
        const pivot = row[i], g = gcdInteger(sum, pivot), scale = abs(pivot) / g;
        if (scale !== 1n) for (let j = i + 1; j < n; j++) v[j] = mul(v[j], scale);
        v[i] = (pivot < 0n ? sum : -sum) / g;
      }
      let left: Fraction | undefined, right: Fraction | undefined;
      for (const i of live) {
        if (v[i] > 0n) left = travel(point[i], v[i], left);
        if (v[i] < 0n) right = travel(point[i], -v[i], right);
      }
      const lo = endpoint(point, v, -1n, left), hi = endpoint(point, v, 1n, right);
      if (lo !== undefined && hi !== undefined) return { lo, hi };
    } catch (error) {
      if (error !== capacity) throw error;
    }
  });
}
