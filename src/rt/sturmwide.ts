import * as exactInt from './replayInteger';
import { wasm } from './sturmwide.generated';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';

const rt = runtime('sturmwide', wasm);
const limit = 1n << 4096n;
const lower = -limit;

// One width per operand pair. The multiplier of r comes from q and
// conversely, so both products use mr + mq magnitude words.
function width(row: readonly bigint[], extra: bigint) {
  if (typeof extra !== 'bigint' || extra <= lower || extra >= limit) return 0;
  let lo = extra, hi = extra;
  for (let i = 0; i < row.length; i++) {
    const x = row[i];
    if (typeof x !== 'bigint') return 0;
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  if (lo <= lower || hi >= limit) return 0;
  const negative = -lo;
  const magnitude = negative > hi ? negative : hi;
  return Math.ceil(magnitude.toString(2).length / 32);
}

// The staging area is cleared once, including padding and zero entries.
function pack(view: DataView, start: number, value: bigint) {
  if (!value) return;
  if (value < 0n) {
    view.setUint32(4*start,1,true);
    value = -value;
  }
  writeMagnitude(view,4*(start+1),value);
}

/** Return the full ascending row factor*r - scale*t^(nr-nq)*q.
 * In positive pseudo-division the leading coefficient must cancel.
 * Never change either input, trim, divide by content or charge here.
 */
export function sturmWide(r: readonly bigint[], q: readonly bigint[], factor: bigint,
  scale: bigint, cancel = false): bigint[] | undefined {
  return update(r,q,factor,scale,cancel,128*128);
}

// Restrict production calls to longer rows and modest limb products.
// On shorter or very wide rows, packing and the two full multiplications
// cost more than the host path. Direct checks cover the full kernel.
export function sturmWideStep(r: readonly bigint[], q: readonly bigint[], factor: bigint, scale: bigint) {
  if (!Array.isArray(r) || r.length < 9) return;
  return update(r,q,factor,scale,true,64);
}

function update(r: readonly bigint[], q: readonly bigint[], factor: bigint, scale: bigint,
  cancel: boolean, maxProduct: number): bigint[] | undefined {
  if (!rt.enabled || typeof cancel !== 'boolean' || !Array.isArray(r) || !Array.isArray(q)
      || !q.length || q.length > r.length || r.length > 257
      || typeof factor !== 'bigint' || factor <= 0n) return;
  const nr = r.length, nq = q.length;
  const mr = width(r,scale);
  if (!mr || mr > maxProduct) return;
  const mq = width(q,factor);
  if (!mq || mr*mq > maxProduct || nr*mr*mq > 262144) return;
  return rt.call(({ fn, workspace, memory }) => {
    const rs = mr+1, qs = mq+1, size = mr+mq, stride = size+2;
    const divisor = nr*rs, mul = divisor+nq*qs, sub = mul+qs;
    const left = sub+rs, right = left+size, out = right+size;
    const words = out+nr*stride;
    const { ptr, buffer } = workspace(4*words);
    const data = new Uint32Array(buffer,Number(ptr),words);
    const view = new DataView(buffer,Number(ptr),4*words);
    data.fill(0,0,left);
    for (let i=0; i<nr; i++) {
      pack(view,i*rs,r[i]);
      // The sign and the carry of a difference of two full products
      // are each at most one. Mark both to detect unwritten output.
      data[out+i*stride] = data[out+(i+1)*stride-1] = 0xffff_ffff;
    }
    for (let i=0; i<nq; i++) pack(view,divisor+i*qs,q[i]);
    pack(view,mul,factor);
    pack(view,sub,scale);
    const at = (index: number) => ptr+BigInt(4*index);
    const ok = fn.sturm_wide(ptr,BigInt(divisor),at(divisor),BigInt(nq*qs),
      at(mul),BigInt(qs),at(sub),BigInt(rs),BigInt(nr),BigInt(nq),
      at(left),BigInt(size),at(right),BigInt(size),at(out),BigInt(nr*stride));
    if (ok === 0) return;
    if (ok !== 1) throw new Error('Invalid Sturm wide status');
    const current = memory.buffer;
    const result = current === buffer ? view : new DataView(current,Number(ptr),4*words);
    const row = new Array<bigint>(nr), shift = nr - nq;
    for (let i=0; i<nr; i++) {
      const start = out+i*stride;
      const sign = result.getUint32(4*start,true);
      if (sign > 1 || result.getUint32(4*(start+stride-1),true) > 1)
        throw new Error('Invalid Sturm wide coefficient');
      const value = readMagnitude(result,4*(start+1),size+1);
      row[i] = sign ? -value : value;
      if (row[i] !== exactInt.fuse(factor, r[i], i < shift ? 0n : exactInt.mul(scale, q[i-shift]), -1n))
        throw new Error('Invalid Sturm wide difference');
    }
    if (cancel && row[nr-1]) throw new Error('Invalid Sturm wide cancellation');
    return row;
  });
}
