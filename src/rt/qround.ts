import { limbBytes, writeMagnitude } from './limbCodec';
import { wasm } from './qround.generated';
import { kernelScratch, runtime } from './runtime';

const rt = runtime('qround', wasm);
export const roundRationalEnabled = () => rt.enabled;
const limit = 1n << 4096n;
const wideLimit = 1n << 16384n;
const infinity = 0x7ff0_0000_0000_0000n;
const declined = 0x7ff8_0000_0000_0000n;
const bits = new DataView(new ArrayBuffer(8));
// A nested solve can enter the same module in another kernel domain.
// Both source slices are written and snapshotted afresh on every call.
const snapshot = kernelScratch(() => new Uint32Array(limbBytes / 2));
// A view must not pin a retired Wasm buffer between calls.
const stages = new WeakMap<ArrayBuffer, { ptr: bigint; view: DataView; words: Uint32Array }>();

/** One nearest-even binary64 rounding, including signed underflow and
 * overflow. Only undefined asks the caller to repeat the conversion. */
export function roundRational(n: bigint, d: bigint): number | undefined {
  return rounded(n, d, false);
}

/** Project an already certified total. Keep the ordinary conversion's
 * 4096-bit input limit and workspace independent of these wider slots. */
export function roundWideRational(n: bigint, d: bigint): number | undefined {
  return rounded(n, d, true);
}

function rounded(n: bigint, d: bigint, wide: boolean): number | undefined {
  if (!rt.enabled || typeof n !== 'bigint' || typeof d !== 'bigint' || d <= 0n) return;
  const bound = wide ? wideLimit : limit;
  if (d >= bound) return;
  const magnitude = n < 0n ? -n : n;
  if (magnitude >= bound) return;
  return rt.call(({fn,workspace,memory}) => {
    const round = wide ? fn.qround_wide : fn.qround;
    if (typeof round !== 'function' || typeof fn.qround_verify !== 'function') return;
    const block = wide ? limbBytes : 128 * 4;
    const {ptr,buffer} = workspace(4*block);
    let staging = stages.get(buffer);
    if (!staging || staging.view.buffer !== buffer ||
        staging.ptr !== ptr || staging.view.byteLength !== 2*block) {
      staging = {
        ptr, view: new DataView(buffer,Number(ptr),2*block),
        words: new Uint32Array(buffer,Number(ptr),block/2),
      };
      stages.set(buffer, staging);
    }
    const { view, words } = staging;
    const left = writeMagnitude(view,0,magnitude);
    const right = writeMagnitude(view,block,d);
    const width = BigInt(Math.max(left,right));
    const l = BigInt(left), r = BigInt(right), stride = BigInt(block);
    const den = ptr+stride, rem = den+stride;
    // Raw words are for identity only. Limb encoding remains little-endian.
    const original = snapshot();
    original.set(words);
    const word = round(ptr,l,den,r,rem,width,rem+stride,width);
    if (word === declined) return;
    // The midpoint checker reads only the original two slices. Neither
    // kernel may change the input, even if the memory buffer was replaced.
    if (typeof word !== 'bigint' || word < 0n || word > infinity ||
        fn.qround_verify(ptr,l,den,r,word) !== 1) {
      throw new Error('Invalid qround result');
    }
    const out = memory.buffer === buffer ? words : new Uint32Array(memory.buffer,Number(ptr),block/2);
    const split = block/4;
    for (let i = 0; i < left; i++) if (out[i] !== original[i]) throw new Error('Invalid qround result');
    for (let i = split; i < split + right; i++) if (out[i] !== original[i]) throw new Error('Invalid qround result');
    bits.setBigUint64(0,word);
    const value = bits.getFloat64(0);
    return n < 0n ? -value : value;
  });
}
