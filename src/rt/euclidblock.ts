import { auditSpan } from './limbgcd';
import { wasm } from './euclidblock.generated';
import { fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';

const rt = runtime('euclidblock', wasm);
const offset = BigInt(limbBytes);

export type EuclidBlock = { a: bigint; b: bigint; steps: number };
export const euclidBlockEnabled = () => rt.enabled;

/** Apply a nonempty prefix of the ordinary Euclidean divisions on a>b>0.
 * The kernel can stop at an ambiguous quotient or finish with b=0.
 * Declined calls never expose a partially overwritten input pair. */
export function euclidBlock(a: bigint, b: bigint): EuclidBlock | undefined {
  if (!rt.enabled || !fitsLimbs(a) || typeof b !== 'bigint' || b <= 0n || a <= b) return;
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(2 * limbBytes);
    const view = new DataView(buffer, Number(ptr), 2 * limbBytes);
    const words = writeMagnitude(view, 0, a);
    const used = writeMagnitude(view, limbBytes, b);
    padMagnitude(view, limbBytes, used, words);
    const length = BigInt(words);
    const status = fn.euclid_block(ptr, length, ptr + offset, length);
    if (!Array.isArray(status) || status.length !== 4) throw new Error('Invalid Euclidean block status');
    const [steps, width, tag, checksum] = status;
    if (steps === 0 && width === 0 && tag === 0 && checksum === 0) return;
    // Every two divisions at least halve the larger operand. The kernel
    // permits at most 512 plans of 40 steps and a 96-division tail.
    if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 1
        || steps > 20576 || steps > 64 * words
        || typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > words
        || tag !== steps * 1024 + width) throw new Error('Invalid Euclidean block charge');

    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), 2 * limbBytes);
    // The sum fits exactly in a JS number. Wasm returns its low word as i32.
    let sum = 0;
    for (let i = 0; i < width * 4; i += 4) {
      sum += out.getUint32(i, true) + 3 * out.getUint32(limbBytes + i, true);
    }
    if (checksum !== (sum | 0)) throw new Error('Invalid Euclidean block checksum');
    const next = readMagnitude(out, 0, width);
    const rest = readMagnitude(out, limbBytes, width);
    const valid = auditSpan(a,b,steps,next,rest);
    if (valid === undefined) return;
    if (rest >= next || next > b || !valid)
      throw new Error('Invalid Euclidean block prefix');
    return { a: next, b: rest, steps };
  });
}
