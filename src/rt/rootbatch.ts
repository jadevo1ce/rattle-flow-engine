import * as exactInt from './replayInteger';
import type { Polynomial } from '../globalTypes';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { wasm } from './rootbatch.generated';
import { runtime } from './runtime';

const rt = runtime('rootbatch', wasm);
export const batchScaleLimit = 1n << 4224n;
export const batchWeightLimit = 1n << 4096n;
const abs = (x: bigint) => x < 0n ? -x : x;
const width = (x: bigint) => x <= 0xffff_ffffn ? 1 : Math.ceil(x.toString(16).length / 8);

function pack(view: DataView, slot: number, x: bigint) {
  if (!x) return;
  view.setUint32(4*slot,x < 0n ? 2 : 1,true);
  writeMagnitude(view,4*(slot+1),abs(x));
}

/** All rows use the same positive D. A root slot has scale D and contributes
 * one power of its row's root. Read back three signed integers per row. */
export function rootBatchCoefficients(rows: readonly Polynomial[], scales: readonly bigint[],
  roles: Uint8Array): bigint[][] | undefined {
  if (!rt.enabled || !Array.isArray(rows) || !rows.length || rows.length > 656 ||
      !Array.isArray(scales) || !scales.length || scales.length > 81 ||
      !(roles instanceof Uint8Array) || roles.length !== scales.length || roles[0] !== 0) return;
  const axes = scales.length, n = rows.length;
  const flags = new Uint8Array(roles), values: bigint[] = [];
  let largest = 0n;
  for (let i = 0; i < axes; i++) {
    const x = scales[i];
    if (typeof x !== 'bigint' || (!i && x <= 0n) || flags[i] > 1 ||
        (flags[i] && x !== values[0])) return;
    const magnitude = abs(x);
    if (magnitude >= batchScaleLimit) return;
    if (magnitude > largest) largest = magnitude;
    values.push(x);
  }
  const s = width(largest);
  let count = 0;
  for (const row of rows)
    if (!Array.isArray(row) || (count += row.length) > 16384) return;
  const tags = new Uint32Array(3*count), weights: bigint[] = [];
  const expected: bigint[][] = [];
  largest = 0n;
  for (let r = 0; r < n; r++) {
    const p = [0n,0n,0n];
    for (const term of rows[r]) {
      if (!Array.isArray(term) || term.length !== 3 || weights.length >= count) return;
      const [c,i,j] = term;
      if (typeof c !== 'bigint' || !Number.isInteger(i) || i < -1 || i >= axes-1 ||
          !Number.isInteger(j) || j < -1 || j >= axes-1) return;
      const magnitude = abs(c);
      if (magnitude >= batchWeightLimit) return;
      if (magnitude > largest) largest = magnitude;
      const t = weights.length;
      tags[3*t] = i+1;
      tags[3*t+1] = j+1;
      tags[3*t+2] = r;
      weights.push(c);
      p[flags[i+1]+flags[j+1]] = exactInt.fuse(p[flags[i+1]+flags[j+1]], 1n, exactInt.mul(c, values[i+1]), values[j+1]);
    }
    expected.push(p);
  }
  if (weights.length !== count) return;

  // One spare magnitude word absorbs the sum of up to 16384 products.
  const k = width(largest), stride = 2*s + k + 2;
  const ns = axes*(s+1), nw = count*(k+1), no = 3*n*stride;
  const offset = ns + nw + tags.length, end = offset + no;
  const source = new Uint32Array(offset);
  const input = new DataView(source.buffer);
  for (let i = 0; i < axes; i++) pack(input,i*(s+1),values[i]);
  for (let i = 0; i < count; i++) pack(input,ns+i*(k+1),weights[i]);
  source.set(tags,ns+nw);
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(4*end + axes);
    const base = Number(ptr), out = ptr + BigInt(4*offset);
    const words = new Uint32Array(buffer,base,end);
    words.set(source);
    words.fill(0xffff_ffff,offset);
    new Uint8Array(buffer,base+4*end,axes).set(flags);
    const status = fn.root_batch(ptr,BigInt(ns),ptr+BigInt(4*ns),BigInt(nw),
      ptr+BigInt(4*(ns+nw)),BigInt(count),ptr+BigInt(4*end),BigInt(axes),
      out,BigInt(no),BigInt(s),BigInt(k));
    if (status !== 1) throw new Error('Invalid root_batch status');
    const actual = new Uint32Array(memory.buffer,base,offset);
    for (let i = 0; i < offset; i++)
      if (actual[i] !== source[i]) throw new Error('Modified root_batch input');
    const actualRoles = new Uint8Array(memory.buffer,base+4*end,axes);
    for (let i = 0; i < axes; i++)
      if (actualRoles[i] !== flags[i]) throw new Error('Modified root_batch role');

    // Checking the value at the selected root alone could miss a damaged
    // coefficient. Check the full polynomial before publishing any row.
    const view = new DataView(memory.buffer,Number(out),4*no);
    const result: bigint[][] = [];
    for (let r = 0; r < n; r++) {
      const p: bigint[] = [];
      for (let i = 0; i < 3; i++) {
        const pos = 4*(3*r+i)*stride;
        const sign = view.getUint32(pos,true);
        const magnitude = readMagnitude(view,pos+4,stride-1);
        if (sign > 2 || (sign === 0) !== (magnitude === 0n)) throw new Error('Invalid root_batch sign');
        const value = sign === 2 ? -magnitude : magnitude;
        if (value !== expected[r][i]) throw new Error('Inconsistent root_batch coefficient');
        p.push(value);
      }
      result.push(p);
    }
    return result;
  });
}
