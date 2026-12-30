import * as source from '../exact/rational';
import { legacySolve, rattleOnly } from './execution';
import { sourceDenominator } from './dyadshift';
import { sourceBinary } from './rowunits';
import { compareProducts } from './extendedInteger';
import { fractionOrder } from './fractionplan';
import { smallCross } from './smallint';
import { diagnosticSum, orderedGcd, strictAdd, strictFraction, strictMultiply } from './strictRational';

export { rationalParts, type SourceRational } from '../exact/rational';

// Solver callers also reduce determinants wider than a source fraction.
// Verify both maximality and the original ordered 4096-step bound. Swapping
// the inputs before this check can save one division and change admission.
function checkedGcd(a: bigint, b: bigint): bigint | undefined {
  const g = orderedGcd(a, b, true);
  if (g === null) {
    legacySolve('quantity.unavailable');
    return;
  }
  return g;
}

function opposite(x: source.SourceRational) {
  const parts = source.rationalParts(x);
  return parts && strictFraction(-parts.numerator, parts.denominator);
}

// Preserve the source operation order, including reduction of the
// intermediate opposite or reciprocal before the final operation.
function subtractWith(add: typeof strictAdd) {
  return (left: source.SourceRational, right: source.SourceRational) => {
    const negative = opposite(right);
    return negative && add(left, negative);
  };
}

function divide(left: source.SourceRational, right: source.SourceRational) {
  const parts = source.rationalParts(right);
  if (!parts?.numerator) return;
  const reciprocal = strictFraction(parts.denominator, parts.numerator);
  return reciprocal && strictMultiply(left, reciprocal);
}

const twoWords = 1n << 128n;
function compare(left: source.SourceRational, right: source.SourceRational) {
  const a = source.rationalParts(left), b = source.rationalParts(right);
  if (!a || !b) return;
  const same = a.denominator === b.denominator;
  if ((!same || a.numerator !== b.numerator) && a.denominator < twoWords && b.denominator < twoWords) {
    const short = smallCross(a.numerator, b.denominator, b.numerator, a.denominator);
    if (short !== undefined) return short;
    // The limb path already has a checked sign-only instruction for
    // unlike products. Reserve the two-word ABI for full comparisons.
    if (same || (a.numerator && b.numerator && (a.numerator < 0n) === (b.numerator < 0n))) {
      const order = fractionOrder(a.numerator, a.denominator, b.numerator, b.denominator);
      if (order !== undefined) return order;
    }
  }
  return compareProducts(a.numerator, b.denominator, b.numerator, a.denominator);
}

// Transcribe the represented input bits. A finite noninteger has a
// nonzero significand and still needs a power-of-two denominator after
// its trailing zeros have been stripped. The result is already reduced.
function binary64(x: number) {
  if (!Number.isFinite(x)) return;
  if (Number.isInteger(x)) return strictFraction(BigInt(x));
  const parts = sourceBinary(x);
  const denominator = parts && sourceDenominator(parts.index);
  if (!parts?.coefficient || denominator === undefined) {
    legacySolve('quantity.unavailable');
    return;
  }
  return Object.freeze({ numerator: String(parts.coefficient), denominator: String(denominator) });
}

// Leave menu data, source construction and replay on their existing API.
export const rationalGcd = rattleOnly ? checkedGcd : source.rationalGcd;
export const rationalFromNumber = rattleOnly ? binary64 : source.rationalFromNumber;
export const rationalFromIntegers = rattleOnly ? strictFraction : source.rationalFromIntegers;
export const negateRational = rattleOnly ? opposite : source.negateRational;
export const addRational = rattleOnly ? strictAdd : source.addRational;
export const multiplyRational = rattleOnly ? strictMultiply : source.multiplyRational;
export const subtractRational = rattleOnly ? subtractWith(strictAdd) : source.subtractRational;
export const divideRational = rattleOnly ? divide : source.divideRational;
export const compareRational = rattleOnly ? compare : source.compareRational;

export const diagnosticAdd = rattleOnly ? diagnosticSum : source.addRational;
export const diagnosticSubtract = rattleOnly ? subtractWith(diagnosticSum) : source.subtractRational;
