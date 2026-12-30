import { flowKernelEnabled } from '../flow-kernel';
import { legacyCalculation } from './execution';
import { runtime } from './runtime';
import { rationalParts, type SourceRational } from './sourceArithmetic';
import { wasm } from './splitprice.generated';

const rt = runtime('splitprice', wasm);
const capacity = 79; // scale plus ceil(4096/53) nonempty chunks
const bytes = capacity * 8;
type Price = { scale: number; parts: number[] };

export function referenceSplitPrice(numerator: bigint, denominator: bigint, align: boolean, unit: boolean) {
  return legacyCalculation('integer.splitPrice', () => {
    const bits = denominator.toString(2).length - 1;
    const right = Math.max(0, bits - 52);
    const head = denominator >> BigInt(right);
    const one = unit ? { scale: 1, parts: [1] } : undefined;
    if ((head << BigInt(right)) !== denominator) return one;
    const scale = Number(head) * (2 ** (right - bits));
    const parts: number[] = [];
    for (let n = numerator; n > 0n;) {
      const width = n.toString(2).length;
      const shift = align ? Math.floor((width - 1) / 53) * 53 : Math.max(0, width - 53);
      const high = n >> BigInt(shift);
      if (shift - bits < -1074) return one;
      const term = Number(high) * (2 ** (shift - bits));
      if (!Number.isFinite(term) || !(term > 0)) return one;
      parts.push(term);
      n -= high << BigInt(shift);
    }
    return unit && (scale !== 1 || parts.length > 1) ? one : { scale, parts };
  });
}

// Read each returned word back at its actual exponent. Match the one
// bits directly to the source string, including the low end of a subnormal.
function matches(word: bigint, text: string, start: number, end: number, exponent: number) {
  const field = Number(word >> 52n);
  if (!word || field >= 2047) return false;
  const mantissa = ((word & 0xfffffffffffffn) | (field ? 0x10000000000000n : 0n)).toString(2);
  if ((field ? field - 1023 : mantissa.length - 1075) !== exponent) return false;
  const significant = mantissa.slice(0, mantissa.lastIndexOf('1') + 1);
  const rest = start + significant.length;
  return rest <= end && text.startsWith(significant, start) && !text.slice(rest, end).includes('1');
}

function accepted(words: BigUint64Array, n: string, d: string, align: boolean, unit: boolean) {
  if (!matches(words[0], d, 0, d.length, 0)) return false;
  if (unit && (words.length !== 2 || words[0] !== 0x3ff0000000000000n)) return false;
  let start = 0;
  for (let i = 1; i < words.length; i++) {
    if (start < 0) return false;
    const size = n.length - start;
    const end = start + (align ? (size - 1) % 53 + 1 : Math.min(53, size));
    if (n.length - end + 1075 < d.length || !matches(words[i], n, start, end, size - d.length)) return false;
    start = n.indexOf('1', end);
  }
  return start === -1;
}

export function splitPrice(value: SourceRational | undefined, align = false, unit = false): Price | undefined {
  if (typeof align !== 'boolean' || typeof unit !== 'boolean' || (align && unit)) return;
  const q = value && rationalParts(value);
  if (!q || q.numerator <= 0n) return;
  if (!flowKernelEnabled) return referenceSplitPrice(q.numerator, q.denominator, align, unit);
  const n = q.numerator.toString(2), d = q.denominator.toString(2);
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(bytes + n.length + d.length);
    const at = Number(ptr), text = n + d;
    const data = new Uint8Array(buffer, at + bytes, text.length);
    for (let i = 0; i < data.length; i++) data[i] = text.charCodeAt(i);
    new Float64Array(buffer, at, capacity).fill(NaN);
    const code = fn.split_price(BigInt(at + bytes), BigInt(n.length), BigInt(at + bytes + n.length),
      BigInt(d.length), +align, +unit, ptr, BigInt(capacity));
    const echo = new Uint8Array(memory.buffer, at + bytes, text.length);
    for (let i = 0; i < echo.length; i++)
      if (echo[i] !== text.charCodeAt(i)) throw new Error('Changed priority input');
    if (Object.is(code, 0)) return null;
    if (code === 1) {
      // Never accept unit normalization for a shared objective or in
      // place of the ordinary unscaled single-term representation.
      const top = n.length - d.length;
      if (!unit || (d.indexOf('1', 1) === -1 && n.indexOf('1', 53) === -1
        && top <= 1023 && top + 1075 >= Math.min(n.length, 53))) throw new Error('Invalid unit price');
      return { scale: 1, parts: [1] };
    }
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 2 || code > capacity
      || !accepted(new BigUint64Array(memory.buffer, at, code), n, d, align, unit))
      throw new Error('Invalid priority words');
    const prices = new Float64Array(memory.buffer, at, code);
    return { scale: prices[0], parts: Array.from(prices.subarray(1)) };
  }) ?? undefined;
}
