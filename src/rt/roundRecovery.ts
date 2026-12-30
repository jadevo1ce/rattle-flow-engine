import { legacySolve } from './execution';
import { compareInteger } from './extendedInteger';
import { alignRatio, roundEven, roundScale } from './extcontrol';
import { wordCheck } from './wordcheck';
import { fitsLimbs } from './limbCodec';
import { limbDivRem } from './limbdiv';
import { limbFuse } from './limbfuse';
import { roundShift } from './dyadshift';

function unavailable(): undefined {
  legacySolve('quantity.roundUnavailable');
  return undefined;
}

/** Independent nearest-even projection when qround is unavailable.
 * Preserve the sign of an underflow and let the caller reject infinity. */
export function recoverBinary64(n: bigint, d: bigint): number | undefined {
  if (!fitsLimbs(n) || !fitsLimbs(d) || d <= 0n) return;
  if (n === 0n) return 0;
  const x = n < 0n ? -n : n;
  const width = x.toString(2).length, bits = d.toString(2).length;
  const alignment = alignRatio(width,bits);
  if (!alignment) return unavailable();
  const num = alignment[0] ? roundShift(x, alignment[0]) : x;
  const den = alignment[1] ? roundShift(d, alignment[1]) : d;
  if (num === undefined || den === undefined) return unavailable();
  const plan = roundScale(width,bits,compareInteger(num, den) < 0);
  if (!plan) return unavailable();
  const [mode,left,right,trim] = plan;
  if (mode === 2) return n < 0n ? -Infinity : Infinity;
  const a = left ? roundShift(x, left) : x;
  const b = right ? roundShift(d, right) : d;
  if (a === undefined || b === undefined) return unavailable();

  // Here a/b < 2^53. If a exceeds the divider, the top 16384 bits
  // give a quotient q with -b/2 < a-q*b < b: the discarded denominator
  // tail contributes less than q*2^shift, while b/2 >= 2^(shift+16329).
  // Check the interval on the original inputs before deciding any carry.
  // Form each trimmed window from its original 512-word input. The
  // untrimmed numerator may already exceed the divider's capacity.
  const highA = trim ? roundShift(x, left, trim) : a;
  const highB = trim ? roundShift(d, right, trim) : b;
  if (highA === undefined || highB === undefined) return unavailable();
  const part = limbDivRem(highA, highB);
  if (!part) return unavailable();
  const q = part.quotient;
  const r = trim ? limbFuse(a, 1n, -q, b) : part.remainder;
  if (r === undefined || r >= b || r <= -b) return unavailable();
  // Doubling a valid remainder can require 16385 bits.
  const magnitude = roundShift(r < 0n ? -r : r, 1);
  if (magnitude === undefined) return unavailable();
  const twice = r < 0n ? -magnitude : magnitude;
  if (twice <= -b || wordCheck(q,b,r,1n,a) !== true) return unavailable();
  return roundEven(q,compareInteger(twice,b),1074+right-left,n < 0n) ?? unavailable();
}
