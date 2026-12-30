import { writeMagnitude } from './limbCodec';
import type { KernelApi } from './runtime';

// Never read the selector's mutable buffer during the audit. A second
// instance consumes the original integer, high digit first. This also
// covers the arbitrary widths admitted by polynomial projection.
function digit(run: KernelApi['fn'][string], r: number, w: number, m: number, neg: boolean) {
  const z = run(r,w,m,+neg);
  if (typeof z !== 'number' || !Number.isInteger(z) || z < 0 || z >= m || Object.is(z,-0))
    throw new Error('Invalid residue replay');
  return z;
}
export function replayResidue({fn}: KernelApi, x: bigint, m: number) {
  if (!Number.isInteger(m) || m < 2 || m > 2147483647) return;
  const run = fn.audit_residue;
  const magnitude = x < 0n ? -x : x;
  if (magnitude < 0x100000000n) return digit(run,0,Number(magnitude),m,x < 0n);
  const hex = magnitude.toString(16);
  let r = 0;
  for (let i = (hex.length % 8) || 8; i <= hex.length; i += 8)
    r = digit(run,r,parseInt(hex.slice(Math.max(0,i-8),i),16),m,i === hex.length && x < 0n);
  return r;
}

const batch = 4096;
const ordinary = 512;
const limit = 1n << BigInt(32 * ordinary);

/** The caller owns the input snapshot. Each cell has an independent
 * little-endian magnitude and a sign. Copy only checked kernel outputs
 * before reusing the workspace for the next packet or the selector. */
export function positiveResidues({ fn, memory, workspace }: KernelApi, values: bigint[], modulus: bigint, audit: (x: bigint, m: number) => number | undefined) {
  const run = fn.positive_residues;
  if (typeof run !== 'function') return;
  const result = new Uint32Array(values.length);
  let first = 0;
  while (first < values.length) {
    const head = values[first];
    // Row selection also accepts integers beyond the ordinary limb limit.
    // Give such a cell a packet of its own, without truncating it.
    const large = head <= -limit || head >= limit;
    const count = large ? 1 : Math.min(batch, values.length - first);
    const space = large ? Math.ceil((head < 0n ? -head : head).toString(16).length / 8)
      : 2 * count + ordinary;
    const bytes = 4 * (space + 4 * count);
    const { ptr, buffer } = workspace(bytes);
    const base = Number(ptr);
    const digits = new DataView(buffer, base, 4 * space);
    const spans = new Uint32Array(buffer, base + 4 * space, 3 * count);
    const out = new Uint32Array(buffer, spans.byteOffset + spans.byteLength, count);
    let used = 0, n = 0;
    while (n < count) {
      const x = values[first + n], magnitude = x < 0n ? -x : x;
      if (n && (space - used < ordinary || magnitude >= limit)) break;
      const width = magnitude ? writeMagnitude(digits, 4 * used, magnitude) : 0;
      spans[3*n] = used;
      spans[3*n+1] = width;
      spans[3*n+2] = +(x < 0n);
      used += width;
      n++;
    }
    out.fill(0xffff_ffff, 0, n);
    const size = BigInt(n);
    const status = run(ptr, BigInt(used), BigInt(spans.byteOffset), size,
      BigInt(out.byteOffset), size, Number(modulus));
    if (status === 0) return;
    if (status !== 1 || memory.buffer !== buffer) throw new Error('Invalid residue batch');
    for (let i = 0; i < n; i++) {
      const value = out[i], r = audit(values[first+i],Number(modulus));
      if (r === undefined) return;
      if (value !== r) throw new Error('Incorrect signed residue');
      result[first+i] = value;
    }
    first += n;
  }
  return result;
}
