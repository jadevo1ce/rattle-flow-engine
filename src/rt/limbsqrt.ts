import { wordCheck } from './wordcheck';
import { limbCross } from './limbcross';
import { fitsLimbs, limbBytes, readMagnitude, writeMagnitude } from './limbCodec';
import { wasm } from './limbsqrt.generated';
import { runtime } from './runtime';

const rt = runtime('limbsqrt', wasm);
const root = limbBytes;
const remainder = root + 257 * 4;
const capacity = remainder + 257 * 4;

/** Exact floor(sqrt(n)) for nonnegative magnitudes of up to 16,384 bits.
 * An unavailable kernel or invalid result leaves the caller's fallback intact.
 */
export function limbSqrt(n: bigint): bigint | undefined {
  if (!rt.enabled || !fitsLimbs(n) || n < 0n) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(capacity);
    const view = new DataView(buffer, Number(ptr), capacity);
    const words = writeMagnitude(view, 0, n);
    // Each input word adds 16 root bits. Reserve one word for 2q.
    const width = Math.ceil(words / 2) + 1;
    const size = BigInt(width);
    const ok = fn.limb_sqrt(ptr, BigInt(words),
      ptr + BigInt(root), size, ptr + BigInt(remainder), size);
    if (ok !== 1) throw new Error('Invalid limb square root status');
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), capacity);
    const q = readMagnitude(out, root, width);
    const r = readMagnitude(out, remainder, width);
    const cmp = limbCross(r,1n,2n,q);
    if (cmp === undefined || cmp > 0 || wordCheck(q,q,r,1n,n) !== true) throw new Error('Invalid limb square root identity');
    return q;
  });
}
