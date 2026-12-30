// Carry a certified optimum across numeric LP stages without serializing
// internal proof data into the graph, the public LP result, or the worker.
import { rationalApproximation, rationalParts, type SourceRational } from '../exact/rational';
import { flowKernelEnabled } from '../flow-kernel';
import { legacyCalculation, rattleOnly, scopeToken } from './execution';
import { matchesRhsProjection } from './mixedguard';
import { roundRational, roundRationalEnabled } from './qround';
import { kernelFailureEpoch } from './runtime';
import { recoverBinary64 } from './roundRecovery';

type Goal = { cost: SourceRational; coefficients: number[] };
const optima = new WeakMap<number[], Goal & { point: number[] }>();
const equalities = new WeakMap<number[], Goal & { rhs: number; wide?: bigint[] }>();
// Array.every and Array.some skip holes. A missing entry must never
// certify a zero or allow evidence to survive an edit to a locked row.
function same(a: number[], b: number[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Number.isFinite(a[i]) || !Object.is(a[i], b[i])) return false;
  return true;
}

function copyRow(row: number[]) {
  const copy = new Array<number>(row.length);
  for (let i = 0; i < copy.length; i++) {
    const value = row[i];
    if (!Number.isFinite(value)) return;
    copy[i] = value;
  }
  return copy;
}

// Keep the exact pair whose sign and zero support the numeric row uses.
// SourceRational is readonly in TS, but imported objects can still change.
const snapshot = (value: SourceRational): SourceRational =>
  Object.freeze({ numerator: value?.numerator, denominator: value?.denominator });
const balanceZero = Object.freeze({ numerator: '0', denominator: '1' });

export function rememberMixedOptimum(x: number[], objective: number[], cost: SourceRational) {
  if (Object.isFrozen(x)) throw new Error('Sealed mixed solution');
  const coefficients = copyRow(objective);
  const point = copyRow(x);
  if (!coefficients || !point) throw new RangeError('Invalid mixed objective');
  optima.set(x, { cost: snapshot(cost), coefficients, point });
}

// The same exact coordinates recur across LP stages and candidate checks.
// Only a successful nearest-even receipt and its independent midpoint
// check may seed this table. Store the original signed pair, not a ratio
// reconstructed from a numeric row. A failure invalidates the whole scope.
// Use both original decimal strings. Exact matches also preserve the
// parsing checks from the first call, even for a new or mutable wrapper.
const projections = new Map<string, Map<string, number>>();
const compact = 1n << 256n;
let owner: symbol | undefined, epoch = 0, stored = 0;

function projection(n: string, d: string) {
  if (typeof n !== 'string' || typeof d !== 'string') return;
  // 256 bits take at most 78 decimal digits, plus a possible minus sign.
  // The exact magnitude check below still governs admission.
  const token = n.length <= 79 && d.length <= 78 && roundRationalEnabled() ? scopeToken() : undefined;
  const now = kernelFailureEpoch();
  if (token) {
    if (owner !== token || now !== epoch) {
      projections.clear();
      stored = 0;
      owner = token;
      epoch = now;
    }
    const hit = projections.get(d)?.get(n);
    if (hit !== undefined) return hit;
  }
  const value = { numerator: n, denominator: d };
  const pair = rationalParts(value);
  if (!pair) return;
  const rounded = roundRational(pair.numerator, pair.denominator);
  if (token && owner === token && now === kernelFailureEpoch() && rounded !== undefined && Number.isFinite(rounded)
    && pair.numerator > -compact && pair.numerator < compact && pair.denominator < compact) {
    if (stored === 128) {
      projections.clear();
      stored = 0;
    }
    let bank = projections.get(d);
    if (!bank) projections.set(d, bank = new Map());
    bank.set(n, rounded);
    stored++;
  }
  // Recovery can answer this call but cannot populate the receipt table.
  const hint = rounded
    ?? (rattleOnly ? recoverBinary64(pair.numerator, pair.denominator)
      : legacyCalculation('mixed.round', () => rationalApproximation(value)));
  return Number.isFinite(hint) ? hint : undefined;
}

// A final certified coordinate may round to signed zero.
export function sourceApproximation(value: SourceRational) {
  return projection(value?.numerator, value?.denominator);
}

// A nonzero quantity rounded to signed zero loses its support in the model.
export function mixedApproximation(value: SourceRational) {
  const n = value?.numerator;
  const hint = projection(n, value?.denominator);
  return hint === 0 && n !== '0' ? undefined : hint;
}

/** A scheduling hint. Only mixedObjectiveLock can issue the actual row
 * with its private exact cost and verified objective coefficients. */
export function hasMixedOptimum(solution: number[]) {
  const saved = optima.get(solution);
  if (saved && !same(saved.point, solution)) throw new Error('Mixed solution changed');
  return !!saved;
}

// The numerical simplex sees the original cost and a rounded RHS. The
// certificate and the independent primal check see the exact equation.
// A utilization stage has just one nonzero coefficient, so the same rule
// preserves its optimum without dividing by that coefficient.
export function mixedObjectiveLock(objective: number[], solution: number[]) {
  const saved = optima.get(solution);
  if (!saved) return;
  if (!same(saved.point, solution)) throw new Error('Mixed solution changed');
  if (!same(saved.coefficients, objective)) throw new Error('Mixed objective changed');
  const rhs = mixedApproximation(saved.cost);
  if (rhs == null) throw new Error('Unrepresentable mixed lock');
  const row = saved.coefficients.slice();
  equalities.set(row, { cost: saved.cost, coefficients: saved.coefficients, rhs });
  return { row, rhs };
}

// The rounded RHS is only a simplex hint. Keep its provenance private to
// this equation and validate it again if it survives into another stage.
export function matchesSourceRhs(rhs: number, value: SourceRational) {
  const hint = mixedApproximation(value);
  if (hint == null || typeof rhs !== 'number') return false;
  const checked = flowKernelEnabled ? matchesRhsProjection(hint, rhs) : undefined;
  // An unavailable strict receipt inside a solve must reach the shared
  // refusal gate. Its reference callback exists only in the disabled build.
  if (!flowKernelEnabled || (checked === undefined && rattleOnly && scopeToken())) {
    return legacyCalculation('mixed.sourceGuard', () =>
      Number.isFinite(rhs) && Math.sign(hint) === Math.sign(rhs)
        && Math.abs(hint - rhs) <= 32 * Number.EPSILON * Math.abs(rhs));
  }
  return checked === true;
}

export function attachSourceRhs(row: number[], rhs: number, value: SourceRational) {
  const cost = snapshot(value);
  const coefficients = copyRow(row);
  if (!coefficients || !matchesSourceRhs(rhs, cost)) return false;
  equalities.set(row, { cost, coefficients, rhs });
  return true;
}

// For integerized material rows too wide for the floating tableau, carry
// all coefficients as one indivisible equation, never as independent hints.
export function attachSourceBalance(row: number[], wide: bigint[]) {
  // Presolve and component partitioning use the signs of the numeric
  // coefficients. Never use that partition for a different exact support.
  const coefficients = copyRow(row);
  if (!coefficients || coefficients.length !== wide.length) throw new RangeError('Invalid source balance support');
  const exact = new Array<bigint>(coefficients.length);
  for (let i = 0; i < coefficients.length; i++) {
    const value = wide[i];
    if (typeof value !== 'bigint' || Math.sign(coefficients[i]) !== (value < 0n ? -1 : value > 0n ? 1 : 0)) {
      throw new RangeError('Invalid source balance support');
    }
    exact[i] = value;
  }
  equalities.set(row, { cost: balanceZero, coefficients, rhs: 0, wide: exact });
}

export function hasMixedLock(rows: number[][]) {
  return rows.some(row => equalities.has(row));
}

// Branch slack columns are zero in every earlier lock. Do not transfer
// evidence to unrelated rows just because their floating values coincide.
export function extendMixedRow(row: number[], padding: number[]) {
  const saved = equalities.get(row);
  if (!saved) return row.concat(padding);
  const added = copyRow(padding);
  if (!added || !same(saved.coefficients, row) || added.some(v => v !== 0)) throw new Error('Invalid lock extension');
  const result = saved.coefficients.concat(added);
  equalities.set(result, { ...saved, coefficients: result.slice(),
    ...(saved.wide ? { wide: saved.wide.concat(new Array<bigint>(added.length).fill(0n)) } : {}) });
  return result;
}

type ExactRow = { cost: SourceRational; numerator: bigint; denominator: bigint; wide?: bigint[] };
export type MixedRhs = ReadonlyMap<number, ExactRow>;

export function mixedRightSides(A: number[][], b: number[]): MixedRhs {
  const out = new Map<number, ExactRow>();
  for (let i = 0; i < A.length; i++) {
    const saved = equalities.get(A[i]);
    if (!saved) continue;
    const parts = rationalParts(saved.cost);
    if (!parts || !same(saved.coefficients, A[i]) || !Object.is(saved.rhs, b[i])) {
      throw new Error('Stale mixed objective lock');
    }
    out.set(i, { cost: saved.cost, ...parts, ...(saved.wide ? { wide: saved.wide.slice() } : {}) });
  }
  return out;
}
