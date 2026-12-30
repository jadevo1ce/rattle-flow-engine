import * as exactInt from './replayInteger';
import type { KernelApi } from './runtime';
import { rattleOnly } from './execution';
import { compareProducts, subtractInteger } from './extendedInteger';

const difference = rattleOnly ? subtractInteger : (a: bigint, b: bigint) => a - b;

type Pair = readonly [bigint, bigint];
const sign = (x: bigint) => x === 0n ? 0 : x < 0n ? 1 : 2;
function invalid(): never { throw new Error('Invalid wide duty receipt'); }

/** Each pair encodes k*m <= z. The guest only needs signs and comparisons,
 * never rounded quotients. Original positions 0 and 1 are the mass box. */
export function projectWide(api: KernelApi, lo: bigint, hi: bigint, bands: readonly bigint[][]) {
  if (typeof api.fn.project_wide !== 'function') return;
  const pairs: Pair[] = [[-1n, -lo], [1n, hi]];
  for (const [s, r] of bands) for (const [,, t, u] of bands) pairs.push([difference(s, t), difference(u, r)]);
  const size = pairs.length, count = size - 2, start = 2 * count;
  const packet = new Uint8Array(start + size * size);
  const values = pairs.map(([k, z], i): Pair => {
    if (i >= 2) {
      packet[2 * i - 4] = sign(k);
      packet[2 * i - 3] = sign(z);
    }
    return !k ? [0n, 1n] : k < 0n ? [-z, -k] : [z, k];
  });
  // The matrix orders candidate bounds. Compute only one triangle;
  // diagonal cells start at zero and the opposite order reverses sign.
  for (let i = 0; i < size; i++) {
    const [a, b] = values[i];
    for (let j = i + 1; j < size; j++) {
      const [c, d] = values[j];
      const order = rattleOnly ? compareProducts(a, d, c, b) : a*d - b*c;
      packet[start + i*size + j] = order < 0 ? 1 : order > 0 ? 2 : 0;
      packet[start + j*size + i] = order < 0 ? 2 : order > 0 ? 1 : 0;
    }
  }

  const { ptr, buffer } = api.workspace(packet.length);
  new Uint8Array(buffer, Number(ptr), packet.length).set(packet);
  const result = api.fn.project_wide(ptr, BigInt(count), ptr + BigInt(start), BigInt(size * size));
  const after = new Uint8Array(api.memory.buffer, Number(ptr), packet.length);
  for (let i = 0; i < packet.length; i++) if (packet[i] !== after[i]) invalid();
  if (!Array.isArray(result) || result.length !== 3) invalid();
  const code = result[0], l = result[1], h = result[2];
  if (typeof l !== 'number' || !Number.isInteger(l) || l < 0 || l >= size
    || typeof h !== 'number' || !Number.isInteger(h) || h < 0 || h >= size) invalid();

  if ((code !== 1 && code !== 2 && code !== 3) || Object.is(l,-0) || Object.is(h,-0)
      || api.fn.confirm_wide(ptr,BigInt(count),ptr+BigInt(start),BigInt(size*size),code,l,h) !== 1) invalid();
  const sealed = new Uint8Array(api.memory.buffer, Number(ptr), packet.length);
  for (let i = 0; i < packet.length; i++) if (sealed[i] !== packet[i]) invalid();

  // A constant contradiction must identify the first such original pair.
  // The supports are checked against the source signs both on success
  // and on either form of impossibility.
  if (code === 3) {
    for (let i=0; i<size; i++) {
      if (api.fn.support(code,l,h,i,sign(pairs[i][0]),sign(pairs[i][1]),0) !== 1) invalid();
    }
    return null;
  }
  const a = -pairs[l][1], b = -pairs[l][0], c = pairs[h][1], d = pairs[h][0];
  // The lower candidate must satisfy every lower bound, likewise for
  // upper bounds. Earlier equal supports would contradict the tie rule.
  // Use the source inequalities, independently of the comparison table.
  for (let i = 0; i < size; i++) {
    const [k, z] = pairs[i];
    const slack = !k ? z : k < 0n ? exactInt.fuse(z,b,k,-a) : exactInt.fuse(z,d,k,-c);
    const earlier = i < (k < 0n ? l : h);
    if (api.fn.cut_valid(+(!k),+(z < 0n),sign(slack),+earlier) !== 1
        || api.fn.support(code,l,h,i,sign(k),sign(z),sign(slack)) !== 1) invalid();
  }
  const relation = sign(exactInt.fuse(a,d,-c,b));
  if (api.fn.duty_step(11,relation,0,0,0) !== code || api.fn.confirm_step(11,relation,0,0,0,code) !== 1) invalid();
  return code === 2 ? null : [a, b, c, d] as const;
}
