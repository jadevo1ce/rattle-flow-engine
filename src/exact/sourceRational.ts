import { scaleSourceRow } from '../rt/exactbasis';
import { gcdInteger, multiplyInteger } from '../rt/compactInteger';
import { euclidBlock } from '../rt/euclidblock';
import { fractionBits as width, fractionFold } from '../rt/fractionplan';
import { isLegacySolveBlocked, legacySolve, rattleOnly } from '../rt/execution';
import { smallDivRem } from '../rt/smallint';
import { rationalFromNumber } from '../rt/sourceArithmetic';
import { rowBatch, rowFold, rowStep, sourceCell, sourceRow } from '../rt/rowunits';
import { wordCheck } from '../rt/wordcheck';
import { orderedGcd } from '../rt/strictRational';
import { certificateDivide } from '../rt/widediv';
import { batchExactDivide } from '../rt/limbdiv';
import { scaleWideSourceRow } from '../rt/sourceWide';
import {
  rationalGcd,
  rationalParts,
  rationalApproximation,
  type SourceRational,
} from '../rt/replayRational';

export type { SourceRational } from '../rt/replayRational';

const MAX_TERMS = 512;
const MAX_INTERMEDIATE = 1n << 4096n;
// Integer exactness alone is insufficient for the floating simplex. Bound both
// absolute row magnitude and amplification; large unsupported rows stay unknown.
const MAX_COEFFICIENT = 1_000_000_000n;
const MAX_AMPLIFICATION = 10_000;
const abs = (value: bigint) => value < 0n ? -value : value;

type Parts = { numerator: bigint; denominator: bigint };
type Terms = ReadonlyMap<number, SourceRational | undefined>;

// Keep the caller's order and check the submitted values again before
// publishing. A getter, a stale mapping or a failed call must not switch
// a sourced coefficient to its rounded hint halfway through the row.
function snapshot(row: readonly number[], source: Terms, rhs?: SourceRational, max = Infinity) {
  const copy = (q: SourceRational) => ({ numerator: q.numerator, denominator: q.denominator });
  const same = (a?: SourceRational, b?: SourceRational) =>
    a === b || !!a && !!b && a.numerator === b.numerator && a.denominator === b.denominator;
  try {
    if (!Array.isArray(row) || row.length > max || !source || !Number.isSafeInteger(source.size)
        || source.size < 0 || source.size > row.length) return;
    const values = new Array<number>(row.length), terms = new Map<number, SourceRational | undefined>();
    for (let i = 0; i < values.length; i++) {
      const value = row[i];
      if (!Number.isFinite(value)) return;
      values[i] = value;
    }
    const constant = rhs == null ? undefined : copy(rhs);
    for (const [i,q] of source) {
      if (!Number.isInteger(i) || i < 0 || i >= values.length || terms.has(i) || q === null) return;
      terms.set(i, q === undefined ? undefined : copy(q));
    }
    if (terms.size !== source.size) return;
    const current = () => {
      try {
        if (row.length !== values.length || source.size !== terms.size || !same(rhs, constant)) return false;
        for (let i = 0; i < values.length; i++) if (row[i] !== values[i]) return false;
        for (const [i,q] of terms) if (!source.has(i) || !same(source.get(i), q)) return false;
        return true;
      } catch (error) {
        if (isLegacySolveBlocked(error)) throw error;
        return false;
      }
    };
    return { values, terms, rhs: constant, current };
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
  }
}

type SourceBalance =
  | { kind: 'numeric' }
  | { kind: 'direct'; row: number[] }
  | { kind: 'wide'; coefficients: bigint[] };

/**
 * Compile one homogeneous material balance. A recipe with no replayable
 * formula contributes its exact IEEE coefficient, just like an external
 * flow column. It must not erase another recipe's source evidence.
 *
 * Budget the actual support, including structural columns. Scatter back
 * to the original LP order only after the complete equation succeeds.
 * Undefined means the numeric row cannot certify the source balance.
 */
export function compileSourceBalance(
  row: readonly number[],
  sourceTerms: ReadonlyMap<number, SourceRational | undefined>,
): SourceBalance | undefined {
  if (!rattleOnly) return balance(row, sourceTerms);
  const input = snapshot(row, sourceTerms);
  if (!input) return;
  const result = balance(input.values, input.terms);
  return result && input.current() ? result : undefined;
}

function balance(row: readonly number[], sourceTerms: Terms): SourceBalance | undefined {
  let sourced = false;
  for (const [index, source] of sourceTerms) {
    if (!Number.isInteger(index) || index < 0 || index >= row.length) return;
    if (source === undefined) continue;
    if (row[index] === 0) {
      if (rationalParts(source)?.numerator !== 0n) return;
    } else sourced = true;
  }
  if (!sourced) return { kind: 'numeric' };

  const columns: number[] = [], values: number[] = [];
  const terms = new Map<number, SourceRational>();
  for (let i = 0; i < row.length; i++) {
    if (row[i] === 0) continue;
    if (columns.length >= MAX_TERMS) return;
    const source = sourceTerms.get(i);
    // Unlisted terms use rationalFromNumber below, including e.g. 0.1.
    if (source !== undefined) terms.set(columns.length, source);
    columns.push(i);
    values.push(row[i]);
  }
  const restore = <T>(packed: T[], zero: T) => {
    const full = new Array<T>(row.length).fill(zero);
    columns.forEach((column, i) => { full[column] = packed[i]; });
    return full;
  };
  let wide: bigint[] | undefined;
  const direct = integerize(values, 0, terms, undefined, coefficients => { wide = coefficients; });
  if (direct) return { kind: 'direct', row: restore(direct.row, 0) };
  if (wide) return { kind: 'wide', coefficients: restore(wide, 0n) };
}

/**
 * Compile a complete source-derived material equation to exact integer doubles.
 * Each listed term needs valid source evidence. Explicit undefined rejects
 * this transformation. Unlisted columns retain their IEEE values, including
 * structural LP terms such as +/-1 for external flow.
 * RHS remains the original number unless its original-unit source is supplied.
 * A source RHS must be provided by a verified conversion, never guessed from
 * the rounded g/s value of a saved pin.
 */
export function integerizeSourceEquation(
  row: readonly number[],
  rhs: number,
  sourceTerms: ReadonlyMap<number, SourceRational | undefined>,
  sourceRhs?: SourceRational,
  onWide?: (coefficients: bigint[]) => void,
): { row: number[]; rhs: number } | undefined {
  if (!rattleOnly) return integerize(row, rhs, sourceTerms, sourceRhs, onWide);
  if (!Number.isFinite(rhs) || (onWide !== undefined && typeof onWide !== 'function')) return;
  const input = snapshot(row, sourceTerms, sourceRhs, MAX_TERMS);
  if (!input) return;
  let wide: bigint[] | undefined;
  const direct = integerize(input.values, rhs, input.terms, input.rhs,
    onWide && (coefficients => { wide = coefficients; }));
  if ((!direct && !wide) || !input.current()) return;
  if (wide) onWide?.(wide);
  return direct;
}

// The projected value identifies stale metadata only. Its magnitude is
// never substituted for the submitted fraction, even at signed underflow.
function aligned(hint: number, term: SourceRational) {
  const rounded = rationalApproximation(term);
  if (rounded === undefined) return;
  const parts = rationalParts(term);
  if (!parts) return;
  const valid = sourceCell(hint, rounded, parts.numerator);
  if (valid === undefined) return unavailable();
  if (valid) return parts;
}

function integerize(
  row: readonly number[], rhs: number, sourceTerms: Terms, sourceRhs?: SourceRational,
  onWide?: (coefficients: bigint[]) => void,
): { row: number[]; rhs: number } | undefined {
  if (row.length > MAX_TERMS || (sourceTerms.size === 0 && sourceRhs == null) || !Number.isFinite(rhs)
    || row.some((value) => !Number.isFinite(value))) return undefined;
  if (rattleOnly) {
    const reduced = exactEquation(row, rhs, sourceTerms, sourceRhs);
    if (!reduced) return;
    const numbers = reduced.map(Number);
    const action = sourceRow([...row, rhs], numbers);
    if (action === undefined) return unavailable();
    if (action === 1) return { row: numbers.slice(0, row.length), rhs: numbers[row.length] };
    if (action === 2) onWide?.(reduced.slice(0, -1));
    return;
  }
  const reduced = compatibilityEquation(row, rhs, sourceTerms, sourceRhs);
  if (!reduced) return;
  const wide = () => {
    // Only a homogeneous row with unchanged support and signs can be
    // projected through the same numeric presolve and certified separately.
    if (onWide && rhs === 0 && reduced[row.length] === 0n && row.every((v, i) =>
      Math.sign(v) === (reduced[i] > 0n ? 1 : reduced[i] < 0n ? -1 : 0))) onWide(reduced.slice(0, -1));
    return undefined;
  };
  if (reduced.some((value) => abs(value) > MAX_COEFFICIENT)) return wide();
  // Safe integers are exactly representable, so lpMin's existing IEEE contract
  // certifies precisely this source equation, without accepting a residual.
  const numbers = reduced.map(Number);
  const originalMagnitude = Math.max(Math.abs(rhs), ...row.map(Math.abs));
  const compiledMagnitude = Math.max(...numbers.map(Math.abs));
  if (compiledMagnitude > MAX_AMPLIFICATION * Math.max(originalMagnitude, Number.MIN_VALUE)) return wide();
  return { row: numbers.slice(0, row.length), rhs: numbers[row.length] };
}

function compatibilityEquation(row: readonly number[], rhs: number, sourceTerms: Terms, sourceRhs?: SourceRational) {
  const valid = (hint: number, term: SourceRational) => {
    const rounded = rationalApproximation(term);
    return rounded !== undefined && Math.abs(rounded - hint) <= 512 * Number.EPSILON * Math.max(1, Math.abs(hint));
  };
  if (sourceRhs != null && !valid(rhs, sourceRhs)) return;
  for (const [index, term] of sourceTerms) {
    if (!Number.isInteger(index) || index < 0 || index >= row.length || term == null || !valid(row[index], term)) return;
  }
  const values = [...row.map((value, index) => sourceTerms.has(index)
    ? sourceTerms.get(index) : rationalFromNumber(value)), sourceRhs ?? rationalFromNumber(rhs)];
  const parsed = values.map((value) => value && rationalParts(value));
  if (!parsed.every((value) => value != null)) return undefined;
  let commonDenominator = 1n;
  for (const value of parsed) {
    const common = rationalGcd(commonDenominator, value.denominator);
    if (common == null) return undefined;
    commonDenominator = commonDenominator / common * value.denominator;
    if (commonDenominator >= MAX_INTERMEDIATE) return undefined;
  }
  const narrow = scaleSourceRow(parsed, commonDenominator);
  const lifted = narrow ? undefined : scaleWideSourceRow(parsed, commonDenominator, true);
  const integers = narrow ?? lifted
    ?? parsed.map((value) => value.numerator * (commonDenominator / value.denominator));
  if (integers.some((value) => abs(value) >= MAX_INTERMEDIATE)) return undefined;
  let commonFactor = 0n;
  for (const value of integers) {
    const factor = rationalGcd(commonFactor, value);
    if (factor == null) return undefined;
    commonFactor = factor;
  }
  if (commonFactor === 0n) commonFactor = 1n;
  const quotient = lifted && commonFactor > 1n ? batchExactDivide(integers, commonFactor) : undefined;
  return quotient ?? integers.map((value) => value / commonFactor);
}

const zero: Parts = { numerator: 0n, denominator: 1n };
const one: Parts = { numerator: 1n, denominator: 1n };
const minusOne: Parts = { numerator: -1n, denominator: 1n };

function exactEquation(row: readonly number[], rhs: number, sourceTerms: Terms, sourceRhs?: SourceRational) {
  // Snapshot has checked the indexes. Keep the very same parsed pair
  // whose signed projection was checked, including for the RHS.
  const parsed = new Array<Parts>(row.length + 1);
  if (sourceRhs != null) {
    const pair = aligned(rhs, sourceRhs);
    if (!pair) return;
    parsed[row.length] = pair;
  }
  for (const [index, term] of sourceTerms) {
    const pair = term && aligned(row[index], term);
    if (!pair) return;
    parsed[index] = pair;
  }
  for (let i = 0; i <= row.length; i++) {
    if (Object.hasOwn(parsed, i)) continue;
    const value = i === row.length ? rhs : row[i];
    if (Number.isInteger(value)) {
      parsed[i] = value === 0 ? zero : value === 1 ? one : value === -1 ? minusOne
        : { numerator: BigInt(value), denominator: 1n };
    } else {
      const encoded = rationalFromNumber(value);
      const pair = encoded && rationalParts(encoded);
      if (!pair) return;
      parsed[i] = pair;
    }
  }
  return reduceSourceEquation(parsed);
}

function unavailable(): undefined {
  legacySolve('source-equation.unavailable');
  return;
}

// Every requested divisor is already proved exact. Retry a missing panel
// with independently checked scalar exports, including the separate wide
// divider when a failed batch has disabled its own limb instance.
function quotient(n: bigint, d: bigint) {
  if (!n || d === 1n) return n;
  if (n === d || n === -d) return n === d ? 1n : -1n;
  const q = smallDivRem(n,d)?.quotient ?? certificateDivide(n,d);
  return q !== undefined && wordCheck(q,d,0n,0n,n) === true ? q : unavailable();
}

function step(mode: 1 | 2 | 3 | 4 | 5, a: number, b: number) {
  const action = rowStep(mode, a, b);
  if (action === undefined) legacySolve('source-equation.unavailable');
  return action;
}

function gcd(a: bigint, b: bigint, action: number) {
  // Only the ordered route may approach the 4096-check bound. A swapped
  // block is admissible when the smaller magnitude is below 2^2047.
  if (action === 5) {
    const g = orderedGcd(a,b,true);
    return g === null ? unavailable() : g;
  }
  if (action === 4) {
    const prefix = a > b ? euclidBlock(a,b) : euclidBlock(b,a);
    if (prefix) return gcdInteger(prefix.a,prefix.b);
  }
  return gcdInteger(a,b);
}

function wideFold(values: readonly bigint[], mode: 1 | 2) {
  let state = mode === 1 ? 1n : 0n;
  for (const value of values) {
    const x = abs(value);
    const bits = width(x);
    const action = step(mode, width(state), bits);
    if (!action) return;
    if (action === 7) return state;
    if (action === 1 || x === state) continue;
    if (action === 2) { state = x; continue; }
    const g = gcd(state, x, action);
    if (g === undefined) return;
    if (mode === 2) { state = g; continue; }
    if (g === x) continue;
    const first = quotient(state,g);
    if (first === undefined || !step(3, width(first), bits)) return;
    state = multiplyInteger(first,x);
    if (!step(5, width(state), 0)) return;
  }
  return state;
}

function reduceSourceEquation(values: readonly Parts[]): bigint[] | undefined {
  const batch = rowBatch(values);
  if (batch) return batch;
  const denominators = values.map(value => value.denominator);
  const common = rowFold(denominators,1) ?? fractionFold(denominators,1) ?? wideFold(denominators,1);
  if (common === undefined) return;
  // Both batch adapters replay every scaled entry, including the RHS.
  const narrow = scaleSourceRow(values,common);
  const lifted = narrow ? undefined : scaleWideSourceRow(values,common,true);
  let integers = narrow ?? lifted;
  if (!integers) {
    integers = [];
    for (const {numerator:n, denominator:d} of values) {
      if (!n) { integers.push(0n); continue; }
      const scale = quotient(common,d);
      if (scale === undefined) return;
      integers.push(multiplyInteger(n,scale));
    }
  }
  // Both complete folds bind every magnitude to at most 128 bits.
  // A scalar retry must still check the entire panel before a unit
  // factor can end the fold or cancellation can hide an oversized cell.
  let factor = rowFold(integers,2) ?? fractionFold(integers,2);
  if (factor === undefined) {
    let peak = 0n;
    for (const x of integers) if (abs(x) > peak) peak = abs(x);
    if (!step(5, width(common), width(peak))) return;
    factor = wideFold(integers,2);
    if (factor === undefined) return;
  }
  const route = step(4, width(factor), lifted ? 514 : narrow ? integers.length : 0);
  if (!route) return;
  if (route === 7) return integers;
  const reduced = route === 8 ? batchExactDivide(integers,factor) : undefined;
  if (reduced) return reduced;
  const row: bigint[] = [];
  for (const x of integers) {
    const q = quotient(x,factor);
    if (q === undefined) return;
    row.push(q);
  }
  return row;
}
