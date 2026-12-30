import { wasm } from './limbadd.generated';
import { fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { rattleOnly } from './execution';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';

const rt = runtime('limbadd', wasm);
const review = runtime('limbadd.review', wasm);
const sign = runtime('limbadd.sign', wasm);
const signReview = runtime('limbadd.signReview', wasm);
const slot = BigInt(limbBytes);

function run(a: bigint, b: bigint, sub: boolean) {
  if (!rt.enabled || !fitsLimbs(a) || !fitsLimbs(b)) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(3 * limbBytes + 4);
    const view = new DataView(buffer, Number(ptr), 3 * limbBytes + 4);
    const sa = a < 0n, sb = b < 0n;
    const na = writeMagnitude(view, 0, sa ? -a : a);
    const nb = writeMagnitude(view, limbBytes, sb ? -b : b);
    const words = Math.max(na, nb);
    padMagnitude(view, 0, na, words);
    padMagnitude(view, limbBytes, nb, words);
    const second = ptr + slot, n = BigInt(words);

    const code = fn.limb_add(ptr, n, second, n, +sa, +sb, +sub, second + slot, n + 1n);
    if (code !== 1 && code !== 2) throw new Error('Invalid limb addition status');
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr));
    if (out.getUint32(2 * limbBytes + words * 4, true) > 1) throw new Error('Invalid limb carry');
    const magnitude = readMagnitude(out, 2 * limbBytes, words + 1);
    return code === 2 ? -magnitude : magnitude;
  });
}

// Re-encode from the original BigInts for each instance. The sign bits
// belong to the wire format. Only a kernel may determine the order code.
// A fixed word count makes checking the entire magnitude cover padding too.
function packet({ workspace, memory }: KernelApi, a: bigint, b?: bigint) {
  const bytes = b === undefined ? 8193 * 4 : 2 * limbBytes;
  const { ptr, buffer } = workspace(bytes);
  const view = new DataView(buffer, Number(ptr), bytes);
  const sa = a < 0n, sb = b !== undefined && b < 0n;
  const x = sa ? -a : a, y = b === undefined ? 0n : sb ? -b : b;
  const na = writeMagnitude(view, 0, x);
  const nb = b === undefined ? 0 : writeMagnitude(view, limbBytes, y);
  const words = Math.max(na, nb);
  padMagnitude(view, 0, na, words);
  if (b !== undefined) padMagnitude(view, limbBytes, nb, words);
  const intact = () => {
    const live = new DataView(memory.buffer, Number(ptr), bytes);
    return readMagnitude(live, 0, words) === x
      && (b === undefined || readMagnitude(live, limbBytes, words) === y);
  };
  return { ptr, n: BigInt(words), sa: +sa, sb: +sb, intact };
}

function decode(code: unknown): -1 | 0 | 1 {
  if (code === 1) return 0;
  if (code === 2) return -1;
  if (code === 3) return 1;
  throw new Error('Invalid limb comparison status');
}

// Keep both instances leased until the original and review packets have
// been checked again. A failed comparison cannot disable sign recovery.
function ordered(a: bigint, b?: bigint) {
  const producer = b === undefined ? sign : rt;
  const verifier = b === undefined ? signReview : review;
  const epoch = kernelFailureEpoch();
  return producer.call(first => {
    const { ptr, n, sa, sb, intact } = packet(first, a, b);
    const result = decode(b === undefined
      ? first.fn.limb_sign(ptr, n, sa)
      : first.fn.limb_compare(ptr, n, ptr + slot, n, sa, sb));
    if (!rattleOnly) return result;
    if (!intact() || kernelFailureEpoch() !== epoch) return;
    return verifier.call(second => {
      if (first.memory === second.memory || (b === undefined
        ? first.fn.limb_sign === second.fn.review_limb_sign
        : first.fn.limb_compare === second.fn.review_limb_compare)) return;
      const p = packet(second, a, b);
      const confirmed = decode(b === undefined
        ? second.fn.review_limb_sign(p.ptr, p.n, p.sa)
        : second.fn.review_limb_compare(p.ptr, p.n, p.ptr + slot, p.n, p.sa, p.sb));
      if (confirmed === result && p.intact() && intact() && kernelFailureEpoch() === epoch) return result;
    });
  });
}

/** Exact signed arithmetic. Inputs are limited to 16,384 magnitude bits.
 * The result may use 16,385 bits. The caller applies its own result budget.
 * Missing receipts defer to the caller's recovery or refusal policy.
 */
export const limbAdd = (a: bigint, b: bigint) => run(a, b, false);
export const limbSub = (a: bigint, b: bigint) => run(a, b, true);
export function limbCompare(a: bigint, b: bigint) {
  if (rt.enabled && fitsLimbs(a) && fitsLimbs(b)) return ordered(a, b);
}

// A full difference of products can carry beyond both 4096-word factors.
const signLimit = 1n << 262176n, signFloor = -signLimit;
export function limbSign(value: bigint) {
  if (rattleOnly && typeof value === 'bigint' && value > signFloor && value < signLimit) return ordered(value);
}
