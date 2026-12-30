import { euclidBlock } from '../rt/euclidblock';
import { isLegacySolveBlocked } from '../rt/execution';
import { limbGcd } from '../rt/limbgcd';
import { roundRatio } from '../rt/limbdiv';
import { roundRational as roundBinary64, roundWideRational } from '../rt/qround';

import type { SourceRational } from '../contract';
export type { SourceRational } from '../contract';

const MAX_BITS = 4096;
const MAX_TEXT_LENGTH = 1240;
const MAX_GCD_STEPS = 4096;
const LIMIT = 1n << BigInt(MAX_BITS);
const bits = new DataView(new ArrayBuffer(8));
const abs = (value: bigint) => value < 0n ? -value : value;
const bounded = (value: bigint) => abs(value) < LIMIT;

export function rationalGcd(left: bigint, right: bigint): bigint | undefined {
  let a = abs(left), b = abs(right);
  // Preserve the input order, including an initial quotient of zero.
  // Short ratios finish before staging a pair of wide remainders.
  if (!b) return a;
  a %= b;
  if (!a) return b;
  b %= a;
  if (!b) return a;
  a %= b;
  if (!a) return b;
  b %= a;
  if (!b) return a;

  if (b >= (1n << 95n)) {
    const block = euclidBlock(a, b);
    if (block) {
      let x = block.a, y = block.b;
      for (let used = 4 + block.steps; used < MAX_GCD_STEPS; used++) {
        if (!y) {
          // A second implementation reads the original pair in reverse.
          // A matching gcd x leaves b/x < 2^2045 under this guard. Scaling
          // preserves all quotients, and every two divisions more than
          // halve the divisor, so even a bad step count cannot admit an
          // over-budget pair. Neither the tag nor the sum proves this.
          if (x > (b >> 2045n) && limbGcd(b, a) === x) return x;
          break;
        }
        [x, y] = [y, x % y];
      }
    }
  }
  // Replay a declined or ambiguous receipt from the saved fourth pair.
  // Reaching zero on division 4096 still has no check left to accept it.
  for (let steps = 4; steps < MAX_GCD_STEPS; steps++) {
    if (b === 0n) return a;
    [a, b] = [b, a % b];
  }
  return undefined;
}

// Only freshly constructed, frozen values match by identity. External
// objects and serialized copies always pass through the parser below.
let prior: SourceRational | undefined, priorN = 0n, priorD = 1n;
let last: SourceRational | undefined, lastN = 0n, lastD = 1n;

// A non-unit denominator needs a proof that the original pair was reduced.
// Keep private parts only for frozen results created here. External copies
// still pass through rationalParts, whose result stays mutable and private
// to its caller. A denominator of one proves reduction by itself.
type Parts = Readonly<{ numerator: bigint; denominator: bigint }>;
const issued = new WeakMap<SourceRational, Parts>();

function freezeFraction(numerator: bigint, denominator: bigint): SourceRational {
  const q = Object.freeze({ numerator: String(numerator), denominator: String(denominator) });
  if (denominator > 1n) issued.set(q, { numerator, denominator });
  prior = last; priorN = lastN; priorD = lastD;
  last = q; lastN = numerator; lastD = denominator;
  return q;
}

export function rationalFromIntegers(numerator: bigint, denominator = 1n): SourceRational | undefined {
  if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint') return undefined;
  if (denominator === 0n || !bounded(numerator) || !bounded(denominator)) return undefined;
  if (numerator === 0n) return freezeFraction(0n, 1n);
  const gcd = rationalGcd(numerator, denominator);
  if (gcd == null || gcd === 0n) return undefined;
  const sign = denominator < 0n ? -1n : 1n;
  return freezeFraction(sign * numerator / gcd, sign * denominator / gcd);
}

export function rationalParts(value: SourceRational): { numerator: bigint; denominator: bigint } | undefined {
  if (value && value === last) return { numerator: lastN, denominator: lastD };
  if (value && value === prior) return { numerator: priorN, denominator: priorD };
  // Parse the exact strings we validated. An accessor must not replace
  // either field after the length, syntax or denominator-sign check.
  let n: string, d: string;
  try {
    n = value?.numerator;
    if (typeof n !== 'string') return;
    d = value.denominator;
    if (typeof d !== 'string' || n.length > MAX_TEXT_LENGTH || d.length > MAX_TEXT_LENGTH
        || !/^-?\d+$/.test(n) || !/^\d+$/.test(d)
        || value.numerator !== n || value.denominator !== d) return;
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return;
  }
  const numerator = BigInt(n), denominator = BigInt(d);
  if (denominator <= 0n || !bounded(numerator) || denominator >= LIMIT) return undefined;
  return { numerator, denominator };
}

/** The represented IEEE-754 number, not a guessed decimal or nearby fraction. */
export function rationalFromNumber(value: number): SourceRational | undefined {
  if (!Number.isFinite(value)) return undefined;
  // A safe integer is exact, already reduced over one, and at most 53 bits.
  // BigInt also maps -0 to the source format's single zero.
  if (Number.isSafeInteger(value)) return freezeFraction(BigInt(value), 1n);
  bits.setFloat64(0, value, false);
  const high = bits.getUint32(0, false), low = bits.getUint32(4, false);
  const exponentBits = (high >>> 20) & 0x7ff;
  const fraction = (BigInt(high & 0xfffff) << 32n) | BigInt(low);
  const coefficient = exponentBits === 0 ? fraction : (1n << 52n) | fraction;
  const exponent = exponentBits === 0 ? -1074 : exponentBits - 1023 - 52;
  const numerator = (high >>> 31) === 0 ? coefficient : -coefficient;
  return exponent >= 0
    ? rationalFromIntegers(numerator << BigInt(exponent))
    : rationalFromIntegers(numerator, 1n << BigInt(-exponent));
}

/** Decimal rounding explicitly requested by a formula; never infer a fraction. */
export function roundRational(
  value: SourceRational,
  digits: number,
  mode: 'nearest' | 'floor' | 'ceil',
): SourceRational | undefined {
  const parts = rationalParts(value);
  if (!parts || !Number.isInteger(digits) || Math.abs(digits) > 300) return undefined;
  const factor = 10n ** BigInt(Math.abs(digits));
  const numerator = digits >= 0 ? parts.numerator * factor : parts.numerator;
  const denominator = digits >= 0 ? parts.denominator : parts.denominator * factor;
  let integer = roundRatio(numerator, denominator, mode);
  if (integer === undefined) {
    integer = numerator / denominator;
    let remainder = numerator % denominator;
    // BigInt division truncates towards zero. Work from floor for negative
    // values too, matching Math.round's ties towards positive infinity.
    if (remainder < 0n) { integer--; remainder += denominator; }
    if ((mode === 'ceil' && remainder > 0n)
      || (mode === 'nearest' && remainder * 2n >= denominator)) integer++;
  }
  return digits >= 0
    ? rationalFromIntegers(integer, factor) : rationalFromIntegers(integer * factor);
}

// Preserve both original width checks before the final cancellation.
// With d < 2^2047 every two Euclidean divisions more than halve the
// divisor, so at most 4094 divisions are possible in the original order.
const shortDenominator = 1n << 2047n;
function composed(n: bigint, d: bigint, residual: bigint, known: boolean): SourceRational | undefined {
  if (!known || d <= 0n || d >= shortDenominator) return rationalFromIntegers(n, d);
  if (!bounded(n)) return undefined;
  if (!n) return freezeFraction(0n, 1n);
  if (residual === 1n) return freezeFraction(n, d);
  const g = rationalGcd(n, residual);
  return g ? freezeFraction(n / g, d / g) : undefined;
}

export function addRational(left: SourceRational, right: SourceRational): SourceRational | undefined {
  const first = issued.get(left), second = issued.get(right);
  const a = first ?? rationalParts(left), b = second ?? rationalParts(right);
  if (!a || !b) return undefined;
  const common = rationalGcd(a.denominator, b.denominator);
  if (common == null) return undefined;
  // With d1=g*u, d2=g*v and gcd(u,v)=1, n=n1*v+n2*u is
  // coprime to both u and v. Only their shared factor g can cancel.
  return composed(
    a.numerator * (b.denominator / common) + b.numerator * (a.denominator / common),
    (a.denominator / common) * b.denominator,
    common, (first !== undefined || a.denominator === 1n) && (second !== undefined || b.denominator === 1n),
  );
}

export function negateRational(value: SourceRational): SourceRational | undefined {
  const parsed = rationalParts(value);
  return parsed && rationalFromIntegers(-parsed.numerator, parsed.denominator);
}

export function subtractRational(left: SourceRational, right: SourceRational): SourceRational | undefined {
  const negative = negateRational(right);
  return negative && addRational(left, negative);
}

export function multiplyRational(left: SourceRational, right: SourceRational): SourceRational | undefined {
  const first = issued.get(left), second = issued.get(right);
  const a = first ?? rationalParts(left), b = second ?? rationalParts(right);
  if (!a || !b) return undefined;
  const gcd1 = rationalGcd(a.numerator, b.denominator), gcd2 = rationalGcd(b.numerator, a.denominator);
  if (gcd1 == null || gcd2 == null) return undefined;
  // Both cross pairs are now reduced. The original diagonals
  // were already coprime, so no other common factor can remain.
  return composed(
    (a.numerator / gcd1) * (b.numerator / gcd2),
    (a.denominator / gcd2) * (b.denominator / gcd1),
    1n, (first !== undefined || a.denominator === 1n) && (second !== undefined || b.denominator === 1n),
  );
}

export function divideRational(left: SourceRational, right: SourceRational): SourceRational | undefined {
  const parsed = rationalParts(right);
  if (!parsed || parsed.numerator === 0n) return undefined;
  const reciprocal = rationalFromIntegers(parsed.denominator, parsed.numerator);
  return reciprocal && multiplyRational(left, reciprocal);
}

export function compareRational(left: SourceRational, right: SourceRational): -1 | 0 | 1 | undefined {
  const a = rationalParts(left), b = rationalParts(right);
  if (!a || !b) return undefined;
  const difference = a.numerator * b.denominator - b.numerator * a.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

// Round the quotient once on its own binary64 grid, including subnormals.
// First rounding either integer can move the quotient across a midpoint.
function wideQuotient(numerator: bigint, denominator: bigint): number {
  if (numerator === 0n) return 0;
  const n = abs(numerator);
  const gap = n.toString(2).length - denominator.toString(2).length;
  const below = gap >= 0 ? n < (denominator << BigInt(gap)) : (n << BigInt(-gap)) < denominator;
  const exponent = below ? gap - 1 : gap;
  if (exponent > 1023) return numerator < 0n ? -Infinity : Infinity;
  const scale = Math.max(-1074, exponent - 52);
  const a = scale < 0 ? n << BigInt(-scale) : n;
  const b = scale > 0 ? denominator << BigInt(scale) : denominator;
  const q = a / b;
  const twice = 2n * (a % b);
  const rounded = twice > b || (twice === b && q % 2n !== 0n) ? q + 1n : q;
  // Even a carry to 2^53 converts exactly. Apply the sign after rounding
  // to preserve -0 on underflow. Overflow is checked by the caller.
  const value = Number(rounded) * 2 ** scale;
  return numerator < 0n ? -value : value;
}

const WIDE_LIMIT = 1n << 16384n;

/** Display a checked objective once, without making it a source fraction. */
export function approximateWideQuotient(n: bigint, d: bigint): number | undefined {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' ||
      n <= -WIDE_LIMIT || n >= WIDE_LIMIT || d <= 0n || d >= WIDE_LIMIT) return;
  const value = roundWideRational(n, d) ?? wideQuotient(n, d);
  return Number.isFinite(value) ? value : undefined;
}

// Successive objective and range queries often replay the same source.
// A numerator hit alone conveys nothing about the denominator.
const rounded = new Map<bigint,{ d:bigint; value:number }>();
const kernelWidth = 1n << 160n;
function project(n: bigint, d: bigint): number {
  const prior = rounded.get(n);
  if (prior?.d === d) return prior.value;
  const accelerated = n <= -kernelWidth || n >= kernelWidth || d >= kernelWidth
    ? roundBinary64(n,d) : undefined;
  const value = accelerated ?? wideQuotient(n,d);
  if (rounded.size >= 256) rounded.clear();
  rounded.set(n,{d,value});
  return value;
}

/** Only for a parity check/display approximation; never used to build a proof. */
export function rationalApproximation(value: SourceRational): number | undefined {
  const parsed = rationalParts(value);
  if (!parsed) return undefined;
  const numerator = Number(parsed.numerator), denominator = Number(parsed.denominator);
  const approximation = Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator)
    ? numerator / denominator : project(parsed.numerator, parsed.denominator);
  return Number.isFinite(approximation) ? approximation : undefined;
}
