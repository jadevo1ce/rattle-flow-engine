import { flowKernelEnabled } from '../flow-kernel';
import { decimalDigits } from './amounts';
import { legacySolve, rattleOnly } from './execution';
import { divideInteger, fuseInteger, gcdInteger, multiplyInteger } from './compactInteger';
import { smallFuse } from './smallint';
import { strictFraction } from './strictRational';
import { rationalFromIntegers, type SourceRational } from '../exact/rational';
import { parseDecimal } from '../decimal';
export { isDecimalText } from '../decimal';

function powerOfTen(n: number) {
  let factor = 10n, value = 1n;
  while (n > 0) {
    if (n & 1) value = multiplyInteger(value, factor);
    n >>= 1;
    if (n) factor = multiplyInteger(factor, factor);
  }
  return value;
}

// The longest chunk is below 10^18. A second Rattle module can read
// every digit from the original text if the packed reader is unavailable.
function readChunk(chunk: string) {
  const direct = decimalDigits(chunk);
  if (direct !== undefined) return direct;
  let value = 0n;
  for (let i = 0; i < chunk.length; i++) {
    const next = smallFuse(value, 10n, 1n, BigInt(chunk.charCodeAt(i) - 48));
    if (next === undefined) {
      legacySolve('decimal.unavailable');
      return;
    }
    value = next;
  }
  return value;
}

function exactDecimal(digits: string, negative: boolean, places: number) {
  let n = 0n;
  for (let start = 0; start < digits.length; start += 18) {
    const chunk = digits.slice(start, start + 18);
    const part = readChunk(chunk);
    if (part === undefined) return;
    n = n ? fuseInteger(n, powerOfTen(chunk.length), 1n, part) : part;
  }
  if (!n) return strictFraction(0n);
  if (places < 0) n = multiplyInteger(n, powerOfTen(-places));
  if (places <= 0) return strictFraction(negative ? -n : n);
  let d = powerOfTen(places);
  // Apply the source width bound after cancellation, including when
  // the written decimal denominator itself exceeds 4096 bits.
  const g = gcdInteger(n, d);
  if (g > 1n) {
    const a = divideInteger(n, g), b = divideInteger(d, g);
    if (a.remainder || b.remainder) {
      legacySolve('decimal.reduction');
      return;
    }
    n = a.quotient;
    d = b.quotient;
  }
  return strictFraction(negative ? -n : n, d);
}

/** Decimal text records an authored value, even beyond binary64 precision.
 * Editing and saving stay available without Wasm. Solve-time projection
 * reads the text again and requires verified arithmetic for each step. */
export function decimalSource(value: number | string, solving = false): SourceRational | undefined {
  const parsed = parseDecimal(typeof value === 'number' ? String(value) : value);
  if (!parsed) return;
  const { digits, negative, places } = parsed;
  if (solving && rattleOnly) return exactDecimal(digits, negative, places);
  let n = 0n;
  for (let start = 0; start < digits.length; start += 18) {
    const chunk = digits.slice(start, start + 18);
    n = n * 10n ** BigInt(chunk.length) + (decimalDigits(chunk) ?? BigInt(chunk));
  }
  if (!n) return rationalFromIntegers(0n);
  if (places <= 0) n *= 10n ** BigInt(-places);
  let twos = Math.max(0, places), fives = twos;
  while (twos && n % 2n === 0n) { n /= 2n; twos--; }
  while (fives && n % 5n === 0n) { n /= 5n; fives--; }
  return rationalFromIntegers(negative ? -n : n, (1n << BigInt(twos)) * 5n ** BigInt(fives));
}

/** Keep valid text even when the reduced fraction is beyond the solve limit.
 * A rocket capped at one cannot attest to a slightly larger decimal that
 * happened to round to one. Compare its original decimal positions. */
export function hasCountText(value: number | undefined, raw: unknown, capped = false): raw is string {
  if (!flowKernelEnabled || value == null || !Number.isFinite(value) || value <= 0) return false;
  const parts = parseDecimal(raw);
  if (!parts || Number(raw) !== value) return false;
  if (!capped) return true;
  const digits = parts.digits.replace(/^0+/, '');
  return digits.length <= parts.places
    || (digits.length === parts.places + 1 && /^10*$/.test(digits));
}

/** A changed numeric field or a capped value can invalidate archived text. */
export function countSource(value: number | undefined, raw: unknown, capped = false, solving = false) {
  if (!flowKernelEnabled || typeof raw !== 'string' || raw.length > 1240
    || value == null || !Number.isFinite(value) || value <= 0 || Number(raw) !== value) return;
  const exact = decimalSource(raw, solving);
  if (!exact || (capped && BigInt(exact.numerator) > BigInt(exact.denominator))) return;
  return exact;
}
