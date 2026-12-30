import {
  rationalFromNumber, rationalGcd, rationalParts, type SourceRational,
} from './sourceArithmetic';
import { approximateWideQuotient } from '../exact/rational';
import { legacyCalculation, rattleOnly } from './execution';
import { fitsLimbs } from './limbCodec';
import { limbGcd } from './limbgcd';
import { roundWideRational } from './qround';
import { recoverBinary64 } from './roundRecovery';
import { addInteger, exactQuotient, multiplyInteger } from './extendedInteger';
import { wideCross } from './wide';
import { wideCoordinate, wideCoverage, wideStep, wideTerm } from './certcontrol';

export type WideValue = Readonly<{ numerator: bigint; denominator: bigint }>;

export function projectWideCoordinate(n: bigint, d: bigint) {
  if (!fitsLimbs(n) || !fitsLimbs(d) || d <= 0n) return;
  const value = roundWideRational(n, d) ?? (rattleOnly ? recoverBinary64(n, d)
    : legacyCalculation('quantity.wideProjection', () => approximateWideQuotient(n, d)));
  return Number.isFinite(value) ? value : undefined;
}

// Preserve the original argument order for the 4096-step budget. A
// divisor that is too small also divides both inputs but changes the
// width of every subsequent prefix.
function common(b: bigint, v: bigint) {
  if (rattleOnly) return rationalGcd(b, v); // Ordered Rattle prefix, including the final zero test.
  const g = limbGcd(b, v);
  const checked = rationalGcd(b, v);
  if (!checked) return;
  return g === checked ? g : legacyCalculation('quantity.wideGcdMismatch', () => checked);
}

/**
 * Project a certified LP objective when the denominator of an intermediate
 * term did not fit a SourceRational. Keep every input at its original
 * precision, sum over a common denominator, then round just once. This
 * produces no lock, source value, certificate or additional solver credit.
 */
export function projectWideObjective(
  cost: readonly number[], x: readonly (SourceRational | undefined)[],
): number | undefined {
  if (cost.length !== x.length) return;
  return sum(cost, j => {
    const raw = x[j];
    return raw && rationalParts(raw);
  });
}

// A certified coordinate may be wider than the public source format.
// Use the original determinant pair privately, without filling an absent
// source value or making the rounded point available as an exact lock.
export function projectWidePrimal(
  cost: readonly number[], values: readonly (SourceRational | undefined)[],
  missing: ReadonlyMap<number, WideValue>,
) {
  if (cost.length !== values.length || !missing.size) return;
  const x: number[] = [];
  let used = 0;
  const value = sum(cost, j => {
    const source = values[j];
    const point = source ? rationalParts(source) : missing.get(j);
    if (!point || point.numerator < 0n) return;
    const v = projectWideCoordinate(point.numerator, point.denominator);
    if (!wideCoordinate(v)) return;
    if (!source) used++;
    x.push(v);
    return point;
  });
  if (wideCoverage(used, missing.size, value !== undefined)) return { x, value: value! };
}

function sum(cost: readonly number[], read: (j: number) => WideValue | undefined) {
  let a = 0n, b = 1n, terms = 0;
  for (let j = 0; j < cost.length; j++) {
    const coefficient = cost[j], point = read(j);
    if (typeof coefficient !== 'number' || !point) return;
    const [action, nextTerms] = wideTerm(terms, coefficient, point.numerator);
    if (action === 1) return;
    if (action === 2) continue;
    terms = nextTerms;
    const dyadic = rationalFromNumber(coefficient);
    const c = dyadic && rationalParts(dyadic);
    if (!c) return;
    const u = multiplyInteger(point.numerator, c.numerator);
    const v = multiplyInteger(point.denominator, c.denominator);
    const step = wideStep(0, u, v, 0n, b === 1n);
    if (step === 1) return;
    const g = step === 3 ? 1n : common(b, v);
    if (!g || g < 0n) return;
    const p = exactQuotient(v, g), q = exactQuotient(b, g);
    if (!p || !q) return;
    // Settle the full product packet before addition. Cancellation
    // must not conceal an overflowing intermediate.
    // The first prefix and an unchanged denominator have at most one
    // nontrivial product. Retain the checked scalar path for those and
    // for any packet whose factors exceed the single-word multiplier.
    const packet = rattleOnly && b !== 1n && p !== 1n ? wideCross(a, b, u, p, q) : undefined;
    const [left, right, den] = packet ?? [multiplyInteger(a, p), multiplyInteger(u, q), multiplyInteger(b, p)];
    if (wideStep(1, left, right, den) !== 4) return;
    const next = addInteger(left, right);
    const finish = wideStep(2, next);
    if (finish === 1) return;
    a = next;
    b = finish === 6 ? 1n : den;
  }
  return projectWideCoordinate(a, b);
}
