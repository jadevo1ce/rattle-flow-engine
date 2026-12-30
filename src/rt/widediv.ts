import { runtime, type KernelApi } from './runtime';
import { wasm } from './widediv.generated';
import { smallFuse } from './smallint';
import { wordCheck } from './wordcheck';
import { fitsLimbs, readMagnitude } from './limbCodec';
import { checkedRemainder, limbExactDivide, limbExactReceipt } from './limbdiv';
import { legacyCalculation, rattleOnly } from './execution';

const rt = runtime('widediv', wasm);
const wordBase = 1n << 32n;

// A word in Wasm memory is little-endian. Short division consumes the most
// significant word first, while multi-word carries start at the other end.
function writeWords(view: DataView, hex: string, count: number, lowFirst: boolean) {
  for (let i = 0, end = hex.length; i < count; i++, end -= 8) {
    const word = parseInt(hex.slice(Math.max(0, end - 8), end), 16);
    view.setUint32((lowFirst ? i : count - i - 1) * 4, word, true);
  }
}

function shortDivide({ fn, workspace, memory }: KernelApi, n: bigint, d: bigint) {
  const hex = n.toString(16);
  const count = Math.ceil(hex.length / 8);
  const bytes = count * 4;
  const { ptr, buffer } = workspace(bytes * 2);
  const view = new DataView(buffer, Number(ptr), bytes * 2);
  writeWords(view, hex, count, false);
  const len = BigInt(count);
  const ok = fn.exact_divide(ptr, len, ptr + BigInt(bytes), len, Number(d));
  if (ok !== 0 && ok !== 1) throw new Error('invalid exact_divide status');
  if (!rattleOnly && !ok) return null;
  const output = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), bytes * 2);
  let digits = '';
  for (let i = 0; i < bytes; i += 4) {
    digits += output.getUint32(bytes + i, true).toString(16).padStart(8, '0');
  }
  const q = BigInt('0x' + digits);
  if (ok) return q;

  // A one-word divisor leaves a one-word remainder. Signed low words
  // keep n0-q0*d strictly inside i64. Verify on the full inputs below.
  const low = smallFuse(BigInt.asIntN(32, n), 1n, -BigInt.asIntN(32, q), d);
  if (low === undefined) return;
  return refused(memory, q, d, BigInt.asUintN(32, low), n);
}

function multiDivide({ fn, workspace, memory }: KernelApi, n: bigint, d: bigint) {
  const hex = d.toString(16);
  const count = Math.ceil(hex.length / 8);
  const allBits = n.toString(2);
  const prefix = (count - 1) * 32;
  // The top m-1 words are strictly below an m-word divisor. Seed the
  // remainder with this prefix and compute only the remaining quotient bits.
  const seeded = allBits.length > prefix;
  const bits = seeded ? allBits.slice(prefix) : allBits;
  // Two u32 slices (divisor, remainder) followed by two u8 bit slices
  // (dividend, quotient).
  const bytes = count * 8;
  const { ptr, buffer } = workspace(bytes + 2 * bits.length);
  writeWords(new DataView(buffer, Number(ptr), count * 4), hex, count, true);
  const digits = new Uint8Array(buffer, Number(ptr) + bytes, bits.length * 2);
  for (let i = 0; i < bits.length; i++) digits[i] = bits.charCodeAt(i) - 48;
  const src = ptr + BigInt(bytes);
  const len = BigInt(bits.length), words = BigInt(count);
  const rem = ptr + words * 4n;
  if (seeded) {
    // The high prefix contains exactly 32 * (count - 1) bits, since
    // BigInt's binary representation has no leading zeroes.
    const high = (n >> len).toString(16);
    const view = new DataView(buffer, Number(rem), count * 4);
    writeWords(view, high, count - 1, true);
    view.setUint32((count - 1) * 4, 0, true);
  }
  const ok = seeded
    ? fn.exact_seeded(src, len, src + len, len, ptr, words, rem, words)
    : fn.exact_multi(src, len, src + len, len, ptr, words, rem, words);
  if (ok !== 0 && ok !== 1) throw new Error('invalid exact_multi status');
  if (!rattleOnly && !ok) return null;
  const output = new Uint8Array(memory.buffer, Number(src + len), bits.length);
  // A byte such as 10 would otherwise turn into two valid digits on join.
  for (let i = 0; i < output.length; i++) {
    if (output[i] > 1) throw new Error('Invalid exact division digit');
  }
  const q = BigInt('0b' + output.join(''));
  if (ok) return q;
  const view = new DataView(memory.buffer, Number(rem), count * 4);
  return refused(memory, q, d, readMagnitude(view, 0, count), n);
}

// Scratch output on refusal is only a proposal. It must prove a
// nonzero bounded remainder against the original operands.
function refused(memory: WebAssembly.Memory, q: bigint, d: bigint, r: bigint, n: bigint) {
  const code = checkedRemainder(memory, d, r, 1);
  if (code === undefined) return;
  const valid = code === 2 && wordCheck(q, d, r, 1n, n);
  if (valid === undefined) return;
  if (valid !== true) throw new Error('Invalid exact division receipt');
  return {quotient:q, remainder:r};
}

// An optional Euclidean step can use a checked nonzero remainder even
// when the exact-division interface would reject this same quotient.
function checkedDivision(api: KernelApi, n: bigint, d: bigint) {
  const value = (d < wordBase ? shortDivide : multiDivide)(api,n,d);
  if (value == null) return;
  if (typeof value !== 'bigint') return value;
  const valid = wordCheck(value,d,0n,0n,n);
  if (valid === undefined) return;
  if (valid !== true) throw new Error('Invalid exact division receipt');
  return value;
}

export function wideDivisionReceipt(n: bigint, d: bigint) {
  if (!rattleOnly || !fitsLimbs(n) || !fitsLimbs(d) || n < 0n || d <= 0n) return;
  return rt.call(api => {
    const receipt = checkedDivision(api,n,d);
    return typeof receipt === 'bigint' ? { quotient: receipt, remainder: 0n } : receipt;
  });
}

function divide(n: bigint, d: bigint, packed: boolean): bigint | undefined {
  if (d === 0n || !fitsLimbs(d) || !fitsLimbs(n)) return undefined;
  if (rt.enabled) {
    const dividend = n < 0n ? -n : n;
    const divisor = d < 0n ? -d : d;
    if (packed && divisor >= wordBase && (dividend >> 32n) >= divisor) {
      const result = limbExactReceipt(n, d);
      if (result !== undefined) return result ?? undefined;
    }
    const operation = divisor < wordBase ? shortDivide : multiDivide;
    const q = rt.call(api => {
      if (rattleOnly) {
        const receipt = checkedDivision(api,dividend,divisor);
        return receipt === undefined || typeof receipt === 'bigint' ? receipt : null;
      }
      const value = operation(api, dividend, divisor);
      if (value === undefined) return;
      if (value !== null && typeof value !== 'bigint') throw new Error('Unexpected division receipt');
      if (value === null ? dividend % divisor === 0n : value * divisor !== dividend) {
        throw new Error('Invalid exact division receipt');
      }
      return value;
    });
    if (q === null) return undefined;
    if (q !== undefined) return (n < 0n) !== (d < 0n) ? -q : q;
  }
  // Only missing or invalid receipts reach this point. A checked nonzero
  // remainder is final. The second kernel verifies its own signed q and r.
  if (rattleOnly) return limbExactDivide(n, d);
  return legacyCalculation('wide.exactDivision', () => {
    const q = n / d;
    return q * d === n ? q : undefined;
  });
}

export function wideExactDivide(n: bigint, d: bigint): bigint | undefined {
  return divide(n, d, false);
}

/** Certificate elimination already accounts for the arithmetic operation.
 * Use packed division when both divisor and quotient span multiple words.
 * A failed packed call falls back to the original exact division path. */
export function certificateDivide(n: bigint, d: bigint): bigint | undefined {
  return divide(n, d, true);
}
