import { wasm } from './affinewide.generated';
import { runtime } from './runtime';
import { makeAffinePlan } from './affinewidePlan';
import { read24, write24 } from './digits24';
import { add, sub } from './replayInteger';

const rt = runtime('affinewide', wasm);
export const affinePlan = makeAffinePlan(rt);
const maxWidth = 384;
const coefficientLimit = 1n << BigInt(24 * maxWidth);
const scalarLimit = 1n << 4096n;
const abs = (x: bigint) => x < 0n ? -x : x;
const scalar = (x: bigint) => typeof x === 'bigint' && abs(x) < scalarLimit;

/** Ascending coefficients of s^m A((d*Y-b)/s), before content removal. */
export function affineWide(a: readonly bigint[], b: bigint, s: bigint, d: bigint): bigint[] | undefined {
  if (!rt.enabled || !Array.isArray(a) || !a.length || a.length > 97
      || !scalar(b) || !scalar(s) || !scalar(d) || !s || !d) return;
  const n = a.length, coefficients: bigint[] = [];
  let peak = 0n;
  for (let i = 0; i < n; i++) {
    const coefficient = a[i];
    if (typeof coefficient !== 'bigint') return;
    coefficients.push(coefficient);
    const value = abs(coefficient);
    if (value >= coefficientLimit) return;
    if (value > peak) peak = value;
  }

  if (!coefficients[n-1]) return;
  // Each sweep grows the largest coefficient by at most this factor.
  // Bound the original host powers too, even if terms later cancel.
  const factor = abs(s) > abs(d) ? abs(s) : abs(d);
  // A missing runtime must decline here, before any nested integer call.
  if (typeof WebAssembly === 'undefined') return rt.call(() => undefined);
  const shift = abs(b), growth = add(factor,shift);
  const bits = peak.toString(2).length + (n-1) * (growth === 1n ? 0 : sub(growth,1n).toString(2).length);
  if (bits > 32768) return;
  const h = Math.ceil((factor > shift ? factor : shift).toString(2).length / 24);
  // Leave an extra digit for mixed-sign carries. At the cap the kernel
  // must still reject any nonzero discarded high words.
  const w = Math.min(maxWidth,Math.ceil(bits / 24) + 1);
  if (n*n*w*h > 16_777_216) return;
  return rt.call(({ fn, workspace, memory }) => {
    const rows = n*w, tmp = rows + 3*h;
    const { ptr, buffer } = workspace(8 * (tmp + w + h));
    const input = new DataView(buffer,Number(ptr),tmp*8);
    const words = new BigInt64Array(buffer,Number(ptr),tmp);
    words.fill(0n);
    for (let i = 0; i < n; i++) write24(input,i*w,coefficients[i]);
    write24(input,rows,b);
    write24(input,rows+h,s);
    write24(input,rows+2*h,d);
    const source = words.slice();
    const stride = BigInt(h);
    const args = [ptr,BigInt(rows),ptr+BigInt(8*rows),stride,ptr+BigInt(8*(rows+h)),stride,
      ptr+BigInt(8*(rows+2*h)),stride,BigInt(n),BigInt(w),ptr+BigInt(8*tmp),BigInt(w+h)];
    const status = fn.affine_wide(...args);
    if (status === 0) return;
    if (status !== 1) throw new Error('Invalid affine_wide status');

    // The transform is in-place. Restore its original packet and compare
    // every signed digit of the two certified sweeps, including the lead.
    // Each call can replace memory.buffer, even when growing by zero.
    function view() {
      const packet = new BigInt64Array(memory.buffer,Number(ptr),tmp);
      for (let i = rows; i < tmp; i++) {
        if (packet[i] !== source[i]) throw new Error('Modified affine_wide parameters');
      }
      return packet;
    }
    const first = view(), answer = first.slice(0,rows);
    first.set(source);
    if (fn.review_affine(...args) !== 1) throw new Error('Missing affine_wide review');
    const replay = view();
    for (let i = 0; i < rows; i++) if (answer[i] !== replay[i]) {
      if (!b && factor === 1n) throw new Error('Invalid affine_wide reflection');
      if (n > 1 && i >= rows-w) throw new Error('Invalid affine_wide leading term');
      throw new Error('Invalid affine_wide coefficient');
    }
    if (a.length !== n || coefficients.some((value,i) => value !== a[i])) return;
    const checked = new DataView(answer.buffer);
    return Array.from({ length:n }, (_,i) => read24(checked,i*w,w,'affine_wide'));
  });
}
