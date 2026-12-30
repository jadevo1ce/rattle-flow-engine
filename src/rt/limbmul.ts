import { wasm } from './limbmul.generated';
import { fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';
import { wordCheck, wordCheckBatch, type WordRelation } from './wordcheck';

const rt = runtime('limbmul', wasm);
const slot = BigInt(limbBytes);
const outOffset = 2n * slot;

function product(a: bigint, b: bigint, square: boolean): bigint | undefined {
  if (!rt.enabled || !fitsLimbs(a) || !fitsLimbs(b)) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(4 * limbBytes);
    const view = new DataView(buffer, Number(ptr), 4 * limbBytes);
    const sa = a < 0n, sb = b < 0n;
    const nx = writeMagnitude(view, 0, sa ? -a : a);
    const ny = square ? nx : writeMagnitude(view, limbBytes, sb ? -b : b);
    const out = ptr + outOffset;
    const n = nx + ny;
    const ok = square
      ? fn.square(ptr, BigInt(nx), out, BigInt(n))
      : fn.multiply(ptr, BigInt(nx), ptr + slot, BigInt(ny), out, BigInt(n));
    if (ok !== 1) throw new Error('invalid limb product status');
    const result = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr));
    const magnitude = readMagnitude(result, 2 * limbBytes, n);
    const z = sa !== sb ? -magnitude : magnitude;
    const checked = wordCheck(a, b, 0n, 0n, z);
    // Reject an unverified result for this call only. A later request
    // must still pass its own independent check, including on retries.
    return checked === true ? z : undefined;
  });
}

/** Exact signed product of two magnitudes up to 16384 bits. The caller
 * retains its own result-size checks and policy for missing receipts. */
export function limbMul(a: bigint, b: bigint): bigint | undefined {
  return product(a, b, false);
}

/** Square with a single operand allocation, including negative inputs. */
export function limbSquare(a: bigint): bigint | undefined {
  return product(a, a, true);
}

let missingProducts = false;
export const sourceProductsEnabled = () => !missingProducts && rt.enabled;

/** Multiply the unsigned numerators and already checked factor words.
 * Verify each signed output against the original fraction, independently
 * of both modules' scratch storage. */
export function multiplySourceRows(
  nums: readonly bigint[], ds: readonly bigint[], common: bigint, factors: Uint32Array, width: number,
): bigint[] | undefined {
  if (!sourceProductsEnabled() || !Number.isInteger(width) || width < 1 || width > 128
      || !Array.isArray(nums) || !Array.isArray(ds) || !nums.length || nums.length > 513
      || ds.length !== nums.length || !(factors instanceof Uint32Array)
      || factors.length !== nums.length * width) return;
  const limit = 1n << BigInt(width * 32);
  if (typeof common !== 'bigint' || common <= 0n || common >= limit) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.multiply_rows !== 'function') {
      missingProducts = true;
      return;
    }
    const n = nums.length, row = width * 4, bytes = n * row, size = 4 * bytes;
    const original = new Array<bigint>(n), denominators = new Array<bigint>(n);
    const { ptr, buffer } = workspace(size);
    const view = new DataView(buffer, Number(ptr), size);
    for (let i = 0; i < n; i++) {
      const x = nums[i], d = ds[i], pos = i * row;
      if (typeof x !== 'bigint' || typeof d !== 'bigint' || d <= 0n || d > common) return;
      const magnitude = x < 0n ? -x : x;
      if (magnitude >= limit) return;
      original[i] = x;
      denominators[i] = d;
      padMagnitude(view, pos, writeMagnitude(view, pos, magnitude), width);
    }
    new Uint32Array(buffer, Number(ptr) + bytes, n * width).set(factors);
    const len = BigInt(n * width), ys = ptr + BigInt(bytes);
    const code = fn.multiply_rows(ptr, len, ys, len, ys + BigInt(bytes), 2n * len, BigInt(width));
    if (code === 0) return;
    if (code !== 1) throw new Error('Invalid source product status');
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), size);
    const result = new Array<bigint>(n);
    const checks = new Array<WordRelation>(n);
    for (let i = 0; i < n; i++) {
      const magnitude = readMagnitude(out, 2 * (bytes + i * row), 2 * width);
      const z = original[i] < 0n ? -magnitude : magnitude;
      checks[i] = [z, denominators[i], original[i], -common, 0n];
      result[i] = z;
    }
    const checked = wordCheckBatch(checks);
    if (checked === false) throw new Error('Invalid source product');
    if (checked !== true || nums.length !== n || ds.length !== n) return;
    for (let i = 0; i < n; i++) {
      if (nums[i] !== original[i] || ds[i] !== denominators[i]) return;
    }
    return result;
  });
}
