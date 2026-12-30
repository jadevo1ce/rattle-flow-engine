import { wordCheck } from './wordcheck';
import { wasm } from './mixedgrid.generated';
import { runtime } from './runtime';

const rt = runtime('mixedgrid', wasm);
const word = 1n << 64n;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
function invalid(): never { throw new Error('Invalid mixed denominator grid'); }

/** Checked single-word fast path. The wide path starts over from the
 * original fractions on any refusal, including LCM or product overflow. */
export function mixedGrid(nums: readonly bigint[], den: readonly bigint[]) {
  if (!rt.enabled || !littleEndian || !Array.isArray(nums) || !Array.isArray(den)) return;
  const n = nums.length;
  if (!n || n > 192 || den.length !== n) return;
  for (let i = 0; i < n; i++) {
    const a = nums[i], b = den[i];
    if (typeof a !== 'bigint' || a < 0n || a >= word || typeof b !== 'bigint' || b <= 0n || b >= word) return;
  }
  return rt.call(({ fn, memory, workspace }) => {
    if (typeof fn.mixed_grid !== 'function' || typeof fn.primitive !== 'function') return;
    const { ptr, buffer } = workspace(32 * n);
    const v = new BigUint64Array(buffer, Number(ptr), 4 * n);
    for (let j = 0; j < n; j++) {
      v[2 * j] = nums[j];
      v[2 * j + 1] = den[j];
    }
    v.fill(0n, 2 * n);
    const out = ptr + BigInt(16 * n), len = BigInt(n);
    const raw = fn.mixed_grid(ptr, len, out, len);
    if (raw === 0n) return;
    if (typeof raw !== 'bigint' || raw !== BigInt.asIntN(64, raw) || memory.buffer !== buffer) invalid();
    const d = BigInt.asUintN(64, raw);
    // d/b_i must jointly be primitive. Otherwise an inflated common
    // multiple could pass every multiplication check and change admission.
    if (fn.primitive(out, len) !== 1 || memory.buffer !== buffer) invalid();
    const x = new Array<bigint>(n);
    for (let i = 0, j = 2 * n; i < n; i++, j += 2) {
      const factor = v[j], value = v[j + 1];
      if (v[i * 2] !== nums[i] || v[i * 2 + 1] !== den[i]
        || wordCheck(factor,den[i],0n,0n,d) !== true || wordCheck(factor,nums[i],0n,0n,value) !== true) invalid();
      x[i] = value;
    }
    return { d, x };
  });
}

function amount(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}

// 1 finite, 2 mixed, 3 canvas, 4 canvas with lock-only permission.
// The alternate route is valid only when enumeration supplied no point.
export function nativeStart(grouped: boolean, locked: boolean, canvas: boolean, lockOnly: boolean,
  budget: number, spent: number) {
  if (!rt.enabled || !amount(budget) || !amount(spent)
    || typeof grouped !== 'boolean' || typeof locked !== 'boolean'
    || typeof canvas !== 'boolean' || typeof lockOnly !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (typeof fn.native_start !== 'function') return;
    const raw = fn.native_start(+grouped, +locked, +canvas, +lockOnly, BigInt(budget), BigInt(spent));
    if (!Array.isArray(raw) || raw.length !== 3 || !grouped || spent >= budget) return;
    const [first, next, left] = raw;
    const search = canvas ? (lockOnly ? 4 : 3) : 2;
    if (first !== (locked ? search : 1) || next !== (locked ? 0 : search)
      || left !== BigInt(budget - spent)) return;
    return { first, next, left: Number(left) };
  });
}

// A damaged commit cannot cancel a veto or transfer a previous stage's
// history. Recheck the allowance before converting the total to Number.
export function nativeCommit(route: number, budget: number, spent: number, charge: number, verified: boolean) {
  if (!rt.enabled || !amount(budget) || !amount(spent) || !amount(charge)
    || !Number.isInteger(route) || route < 1 || route > 4 || typeof verified !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (typeof fn.native_commit !== 'function') return;
    const raw = fn.native_commit(route, BigInt(budget), BigInt(spent), BigInt(charge), +verified);
    if (!Array.isArray(raw) || raw.length !== 2 || !verified || !charge || charge > budget - spent) return;
    const [kind, total] = raw;
    if (kind !== (route > 2 ? 3 : route) || total !== BigInt(spent + charge)) return;
    return { kind, total: Number(total) };
  });
}
