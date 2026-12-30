import { flowKernelEnabled } from '../flow-kernel';
import { legacyCalculation } from './execution';
import { wasm } from './boxscale.generated';
import { runtime } from './runtime';

const rt = runtime('boxscale', wasm);
const limit = 1n << 63n;
const fits = (x: bigint) => typeof x === 'bigint' && x >= -limit && x < limit;
type Row = readonly [bigint, bigint, bigint, bigint, boolean];
type Scaled = { lo: bigint; hi: bigint; scale: bigint };

/** Reduced lower and upper bounds followed by the integer flag.
 * Integral rows with lo > hi contain no integer. An unsupported row
 * declines the entire batch so the caller can retry with BigInt. */
export function boxScale(rows: readonly Row[]): Scaled[] | undefined {
  if (!rt.enabled || !Array.isArray(rows) || rows.length > 64) return;
  const n = rows.length;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5 || typeof row[4] !== 'boolean') return;
    if (!fits(row[0]) || !fits(row[1]) || row[1] <= 0n
      || !fits(row[2]) || !fits(row[3]) || row[3] <= 0n) return;
  }
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(64 * n);
    const inputs = new BigInt64Array(buffer, Number(ptr), 5 * n);
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      for (let j = 0; j < 4; j++) inputs[i * 5 + j] = row[j] as bigint;
      inputs[i * 5 + 4] = row[4] ? 1n : 0n;
    }
    const count = BigInt(n), out = ptr + 40n * count;
    if (fn.scale_box(ptr, count, out, count) !== 1) return;
    const data = new BigInt64Array(memory.buffer, Number(out), 3 * n);
    const result: Scaled[] = [];
    for (let i = 0; i < n; i++) {
      const lo = data[3*i], hi = data[3*i+1], scale = data[3*i+2];
      if (scale <= 0n || (rows[i][4] ? scale !== 1n : lo > hi)) return;
      result.push({ lo, hi, scale });
    }
    return result;
  });
}

// Only the low word is biased, to distinguish a declined row from an
// exact zero at the lower lattice boundary. All products below are
// exact powers-of-two changes of scale on the original binary64 datum.
const binary = new DataView(new ArrayBuffer(8));
type Rate = readonly [floor:number,ceiling:number,bound:number];
const natural = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && !Object.is(v,-0);

// The reference build retains this control even when the kernel is enabled.
export function referenceBoxRate(value: number, cap: number, ticks: boolean): Rate {
  return legacyCalculation('integer.boxRate', () => {
    const x = ticks ? value * 1024 : value;
    return [Math.floor(x) || 0, Math.ceil(x) || 0, Math.min(cap,4096) || 0] as const;
  });
}

export function boxRate(value: number, cap: number, ticks: boolean): Rate | undefined {
  if (typeof ticks !== 'boolean' || typeof value !== 'number' ||
      !(value >= (ticks ? 0 : 1) && value <= 4096) || !Number.isSafeInteger(cap) || cap < 0) return;
  if (!flowKernelEnabled) return referenceBoxRate(value, cap, ticks);
  return rt.call(({fn}) => {
    // Both signs of zero denote the same nonnegative coefficient.
    binary.setFloat64(0,value || 0);
    const packet = fn.box_rate(binary.getBigUint64(0),BigInt(cap),+ticks);
    if (!Array.isArray(packet) || packet.length !== 3 || !Object.hasOwn(packet,0)
        || !Object.hasOwn(packet,1) || !Object.hasOwn(packet,2))
      throw new Error('Invalid box rate packet');
    const code = packet[0], hi = packet[1], top = packet[2];
    if (!natural(code) || !natural(hi) || !natural(top)) throw new Error('Invalid box rate word');
    if (!code && !hi && !top) return null;
    // Both strict inequalities matter at integral ticks. A wider
    // enclosure would change the set of cuts and their node budgets.
    const scaled = ticks ? value * 1024 : value;
    if (!(code-1 <= scaled && scaled < code && hi-1 < scaled && scaled <= hi)
        || top > cap || top > 4096 || (top !== cap && top !== 4096))
      throw new Error('Invalid box rate enclosure');
    return [code-1,hi,top] as const;
  }) ?? undefined;
}
