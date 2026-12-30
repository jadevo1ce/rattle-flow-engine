import * as exactInt from './replayInteger';
import { wasm } from './fieldwide.generated';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';

const rt = runtime('fieldwide', wasm);
const limit = 1n << 16384n;
const lower = -limit;
type Poly = readonly bigint[];

// Each side uses one width shared by its denominator and coefficients.
// Width is computed before entering the runtime, including sparse rows.
function width(row: Poly, denominator: bigint) {
  if (typeof denominator !== 'bigint' || denominator <= 0n || denominator >= limit) return 0;
  let lo = 0n, hi = denominator;
  for (let i = 0; i < row.length; i++) {
    const x = row[i];
    if (typeof x !== 'bigint') return 0;
    if (x < lo) lo = x;
    if (x > hi) hi = x;
  }
  if (lo <= lower || hi >= limit) return 0;
  const max = -lo > hi ? -lo : hi;
  return Math.ceil(max.toString(2).length / 32);
}

function pack(view: DataView, start: number, x: bigint) {
  if (!x) return;
  if (x < 0n) {
    view.setUint32(4 * start, 1, true);
    x = -x;
  }
  writeMagnitude(view, 4 * (start + 1), x);
}

/** Compute (p*e+q*d, d*e) before content removal. The carry word is
 * included in the original 32768-bit limit, even on cancellation. */
export function fieldWide(p: Poly, d: bigint, q: Poly, e: bigint):
    { p: bigint[]; d: bigint } | undefined {
  if (!rt.enabled || !Array.isArray(p) || !Array.isArray(q)) return;
  const countP = p.length, countQ = q.length;
  const n = Math.max(countP, countQ);
  if (n > 513) return;
  // Width selection, packing and verification must refer to the same inputs.
  const a = Array.from({length:countP}, (_,i) => p[i]);
  const b = Array.from({length:countQ}, (_,i) => q[i]);
  const wp = width(a, d), wq = width(b, e);
  const size = wp + wq;
  if (!wp || !wq || size > 1023 || (2*n + 1) * wp * wq > 33554432) return;
  return rt.call(({ fn, workspace, memory }) => {
    const ps = wp + 1, qs = wq + 1, stride = size + 2;
    const second = n*ps, dx = second + n*qs, dy = dx + ps;
    const left = dy + qs, right = left + size, out = right + size;
    const words = out + (n + 1)*stride;
    const { ptr, buffer } = workspace(4*words);
    const data = new Uint32Array(buffer, Number(ptr), words);
    const view = new DataView(buffer, Number(ptr), 4*words);
    // Pad missing coefficients and high words on every reuse.
    data.fill(0, 0, left);
    for (let i = 0; i < countP; i++) pack(view, i*ps, a[i]);
    for (let i = 0; i < countQ; i++) pack(view, second + i*qs, b[i]);
    pack(view, dx, d);
    pack(view, dy, e);
    for (let i = 0; i <= n; i++) {
      data[out + i*stride] = data[out + (i+1)*stride - 1] = 0xffff_ffff;
    }
    const at = (i: number) => ptr + BigInt(4*i);
    const ok = fn.field_wide(ptr, BigInt(n*ps), at(second), BigInt(n*qs),
      at(dx), BigInt(ps), at(dy), BigInt(qs), BigInt(n),
      at(left), BigInt(size), at(right), BigInt(size), at(out), BigInt((n+1)*stride));
    if (ok === 0) return;
    if (ok !== 1) throw new Error('Invalid wide field status');
    const current = memory.buffer;
    const result = current === buffer ? view : new DataView(current, Number(ptr), 4*words);
    function read(i: number) {
      const start = out + i*stride;
      const sign = result.getUint32(4*start, true);
      if (sign > 1 || result.getUint32(4*(start+stride-1), true) > 1)
        throw new Error('Invalid wide field sign or carry');
      const value = readMagnitude(result, 4*(start+1), size+1);
      return sign ? -value : value;
    }
    const denominator = read(n);
    if (denominator !== exactInt.mul(d, e)) throw new Error('Invalid wide field denominator');
    const row = new Array<bigint>(n);
    // A residue and the low 64 bits can miss simultaneous changes in
    // two higher words. Check the full integer identity for every slot,
    // including cancellations and the zero padding on the shorter side.
    if (p.length !== countP || q.length !== countQ) return;
    for (let i = 0; i < n; i++) {
      if ((i < countP && p[i] !== a[i]) || (i < countQ && q[i] !== b[i])) return;
      const value = read(i);
      if (value !== exactInt.fuse(a[i] ?? 0n, e, b[i] ?? 0n, d))
        throw new Error('Invalid wide field coefficient');
      row[i] = value;
    }
    while (row.length && !row[row.length-1]) row.pop();
    return { p: row, d: denominator };
  });
}
