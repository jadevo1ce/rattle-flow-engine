import { wasm } from './limbpower.generated';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';

const rt = runtime('limbpower',wasm);
const limit = 1n << 32768n, floor = -limit;
const slot = 1024 * 4;

/** Exact signed integer power within the real arithmetic work limit.
 * Zero to the zeroth power is one. Undefined requests a host retry. */
export function limbPower(base: bigint,n: number): bigint | undefined {
  if (!rt.enabled || typeof base !== 'bigint' || base <= floor || base >= limit ||
      !Number.isInteger(n) || n < 0 || n > 65535) return;
  const magnitude = base < 0n ? -base : base;
  // A nonzero bit at ceil(32768/n) already proves overflow.
  if (n && (magnitude >> BigInt(Math.ceil(32768/n)))) return;
  return rt.call(({fn,workspace,memory}) => {
    const size = 2*slot;
    const {ptr,buffer} = workspace(size);
    const view = new DataView(buffer,Number(ptr),size);
    const width = writeMagnitude(view,0,magnitude);
    const high = view.getUint32(4*(width-1),true);
    const bits = Math.max(1,width*32-Math.clz32(high));
    const words = Math.max(1,Math.min(1024,Math.ceil(bits*n/32)));
    const code = fn.limb_power(ptr,BigInt(width),+(base < 0n),n,ptr+BigInt(slot),BigInt(words));
    if (code === 0) return;
    if (code !== 1 && code !== 2) throw new Error('Invalid limb power status');
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer,Number(ptr),size);
    const value = readMagnitude(out,slot,words);
    const result = code === 1 ? value : -value;
    if ((!value && code === 2) || readMagnitude(out,0,width) !== magnitude)
      throw new Error('Incorrect limb power');
    // Re-evaluate from the unchanged base with plain schoolbook multiplication.
    new Uint8Array(out.buffer,Number(ptr)+slot,4*words).fill(0);
    const audit = fn.replay_power(ptr,BigInt(width),+(base < 0n),n,ptr+BigInt(slot),BigInt(words));
    const replay = memory.buffer === buffer ? view : new DataView(memory.buffer,Number(ptr),size);
    if (audit !== code || readMagnitude(replay,0,width) !== magnitude || readMagnitude(replay,slot,words) !== value)
      throw new Error('Incorrect limb power');
    return result;
  });
}
