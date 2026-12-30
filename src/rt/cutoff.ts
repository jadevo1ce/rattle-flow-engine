import { wasm } from './cutoff.generated';
import { runtime } from './runtime';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { rattleOnly } from './execution';
import { limbPower } from './limbpower';
import { limbDivRem } from './limbdiv';
import { limbFuse } from './limbfuse';
import { compareInteger, multiplyInteger } from './extendedInteger';

const rt = runtime('cutoff', wasm);
const width = 1024;
// ceil((1023 - (-1074)) / 32) includes a partial final word.
const padding = 66;
const bytes = 4 * (2 * width + padding);
const limit = 1n << 32768n;

// Removing trailing zeros from a finite binary64 significand can
// leave just one bit at exponent 1023. Subnormals start at -1074.
const exponent = (e: number) => Number.isInteger(e) && e >= -1074 && e <= 1023;

// A rejected driver cut can disable the entire division module. The
// independent fused kernel and word check can still prove the unique
// quotient, including for products too wide for one div_limbs call.
function checkedFloor(product: bigint, divisor: bigint, value: bigint): boolean | undefined {
  if (!product) return value === 0n;
  const receipt = limbDivRem(product, divisor);
  if (receipt) return value === receipt.quotient;
  if (value >= limit) return false;
  const remainder = limbFuse(product, 1n, -divisor, value);
  if (remainder === undefined) return;
  return remainder >= 0n && compareInteger(remainder, divisor) < 0;
}

/** Floor in the original dual units. Only the shifted words are published.
 * Check the proposed integer independently by exact multiplication or
 * Euclidean division in the arithmetic kernels, with no shared memory. */
export function priceCutoff(product: bigint, threshold: number, objective: number): bigint | undefined {
  if (!rattleOnly || typeof product !== 'bigint' || product < 0n || product >= limit ||
      !exponent(threshold) || !exponent(objective)) return;
  return rt.call(({ fn, workspace, memory }) => {
    // The opcode is checked on the biased source exponents before the
    // window can use any workspace. The independent integer check retains
    // its original division / residual / multiplication budget.
    const l = threshold + 1074, r = objective + 1074;
    const op = fn.price_shift(l,r);
    if (typeof op !== 'number' || !Number.isInteger(op) || op < 1 || op > 6193 || fn.confirms_shift(l,r,op) !== 1)
      throw new Error('Invalid price shift');
    const { ptr, buffer } = workspace(bytes);
    const view = new DataView(buffer, Number(ptr), bytes);
    const n = writeMagnitude(view, 0, product), words = n + padding;
    const offset = 4 * n;
    new Uint8Array(buffer, Number(ptr) + offset, 4 * words).fill(255);
    const code = fn.price_cutoff(ptr, BigInt(n), l, r,
      ptr + BigInt(offset), BigInt(words));
    if (code !== 1 || buffer !== memory.buffer || readMagnitude(view, 0, n) !== product)
      throw new Error('Invalid price cutoff input or status');
    const value = readMagnitude(view, offset, words);
    const factor = limbPower(2n, op & 0xfff);
    if (factor === undefined) return;
    const verified = op < 4096
      ? checkedFloor(product, factor, value)
      : value === multiplyInteger(product, factor);
    if (verified === undefined) return;
    if (!verified) throw new Error('Incorrect price cutoff');
    return value;
  });
}
