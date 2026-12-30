import { wasm } from './limbcross.generated';
import { fitsLimbs, limbBytes, writeMagnitude, padMagnitude, readMagnitude } from './limbCodec';
import { runtime, type KernelApi } from './runtime';
import { rattleOnly, refuseLegacy } from './execution';
import { smallCross } from './smallint';

const rt = runtime('limbcross', wasm, 65536, 'repair_window', 'cross_sign');
const slot = BigInt(limbBytes);
const signTag = (x: bigint) => x < 0n ? 0 : x > 0n ? 2 : 1;
const signs = [-1n, 0n, 1n];
const word = 0x1_0000_0000n;
let signPort: ReturnType<typeof rt.isolated>;

// Two 32-entry tables find the highest occupied 16-bit group without
// allocating a string, or ~1 MiB of thresholds for a flat lookup.
const thresholds = (bits: number) => Array.from({ length: 32 }, (_, i) => 1n << BigInt(i * bits));
let blocks: bigint[] | undefined, groups: bigint[] | undefined;
function bucket(x: bigint, keys: bigint[]) {
  let lo = 0, hi = keys.length;
  while (hi > lo + 1) {
    const mid = (hi + lo) >> 1;
    if (x >= keys[mid]) lo = mid;
    else hi = mid;
  }
  return lo;
}

// Encode the exact hexadecimal width independently for each input.
// Only the kernel chooses pairs, orientation and common column scales.
function digits(x: bigint) {
  if (x < word) return (35 - Math.clz32(Number(x))) >>> 2;
  const bits = 512 * bucket(x, blocks ??= thresholds(512));
  const high = x >> BigInt(bits);
  const tail = 16 * bucket(high, groups ??= thresholds(16));
  return (bits + tail + 35 - Math.clz32(Number(high >> BigInt(tail)))) >>> 2;
}

function column(view: DataView, offset: number, x: bigint, y: bigint) {
  const other = offset + 2 * limbBytes;
  const nx = writeMagnitude(view, offset, x);
  const ny = writeMagnitude(view, other, y);
  const n = Math.max(nx, ny);
  padMagnitude(view, offset, nx, n);
  padMagnitude(view, other, ny, n);
  return BigInt(n);
}

type Order = -1 | 0 | 1;
type Check = { value: Order; confirmed: boolean };

/** Return a proposal and, where possible, a separate signed or interval
 * receipt. An overlapping interval can never certify the proposal. */
export function checkedLimbCross(a: bigint, b: bigint, c: bigint, d: bigint) {
  const check: Check = { value: 0, confirmed: false };
  const value = cross(a,b,c,d,check);
  if (value === undefined) return;
  check.value = value;
  return check;
}

/** Exact sign of a*b - c*d, without exporting either wide product.
 * An undecided head comparison always continues with all input words. */
export function limbCross(a: bigint, b: bigint, c: bigint, d: bigint) {
  return cross(a,b,c,d);
}

function signedRoute(sx: number, sy: number, sz: number, sw: number) {
  const route = (signPort ??= rt.isolated('dedicated', 'cross_sign'))?.call(({fn}) => {
    const code = fn.cross_sign(sx,sy,sz,sw,0);
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 5 ||
        fn.cross_sign(sx,sy,sz,sw,code) !== 6) throw new Error('Invalid limb sign receipt');
    return code;
  });
  // A nested request sees a busy endpoint. Only a failed endpoint
  // quarantines the enclosing product comparison.
  if (route === undefined && signPort?.failed)
    return rt.call(() => { throw new Error('Invalid limb sign route'); });
  return route;
}

function layout(fn: KernelApi['fn'], a: number, b: number, c: number, d: number, reverse: number) {
  const plan = fn.cross_layout(a,b,c,d,reverse);
  if (!Array.isArray(plan) || plan.length !== 3) throw new Error('Invalid limb layout');
  const flags = plan[0], p = plan[1], q = plan[2];
  const replay = fn.review_cross_layout(a,b,c,d,reverse);
  if (!Array.isArray(replay) || replay.length !== 3 ||
      typeof flags !== 'number' || typeof p !== 'number' || typeof q !== 'number' ||
      !Object.is(flags,flags & 7) || !Object.is(p,p & 0xfffffff) || !Object.is(q,q & 0xfffffff) ||
      !Object.is(flags,replay[0]) || !Object.is(p,replay[1]) || !Object.is(q,replay[2]))
    throw new Error('Invalid limb layout receipt');
  return [flags,p,q] as const;
}

// The highest nonzero nibble of the XOR locates the first difference.
// Encode just these two digits as keys 1..16 for the same pair selector.
function exchange(fn: KernelApi['fn'], x: bigint, y: bigint) {
  const shift = BigInt(4 * (digits(x ^ y) - 1));
  return layout(fn,Number((x >> shift) & 15n) + 1,Number((y >> shift) & 15n) + 1,1,1,0)[0] & 1;
}

function cross(x: bigint, y: bigint, z: bigint, w: bigint, check?: Check): Order | undefined {
  if (!rt.enabled || !fitsLimbs(x) || !fitsLimbs(y) || !fitsLimbs(z) || !fitsLimbs(w)) return;
  const sx = signTag(x), sy = signTag(y), sz = signTag(z), sw = signTag(w);
  const route = signedRoute(sx,sy,sz,sw);
  if (route === undefined) return;
  if (route <= 3) {
    const value = (route - 2) as Order;
    if ((rattleOnly || check) && smallCross(signs[sx],signs[sy],signs[sz],signs[sw]) !== value) return;
    if (check) check.confirmed = true;
    return value;
  }

  return rt.call(({ fn, workspace }) => {
    let a = sx === 0 ? -x : x, b = sy === 0 ? -y : y;
    let c = sz === 0 ? -z : z, d = sw === 0 ? -w : w;
    const reverse = +(route === 5);
    let first = 0, second = 0;
    let status: ReturnType<typeof fn.limb_head>;
    // A single u32 encodes each magnitude exactly. The two scales are
    // then one regardless of pairing, so pass the words directly.
    if (a < word && b < word && c < word && d < word) {
      if (reverse) [a,b,c,d] = [c,d,a,b];
      status = fn.limb_head(Number(a), Number(b), Number(c), Number(d));
    } else {
      const na = digits(a), nb = digits(b), nc = digits(c), nd = digits(d);
      const [flags,p,q] = layout(fn,na,nb,nc,nd,reverse);
      first = p; second = q;
      // With equal shifts exchanging factors is immaterial. Otherwise
      // a width tie must keep the old exact pairing, even for nearly
      // equal products whose fine boxes meet at a single endpoint.
      if ((flags & 1) || (p !== q && na === nb && a !== b && exchange(fn,a,b))) [a,b] = [b,a];
      if ((flags & 2) || (p !== q && nc === nd && c !== d && exchange(fn,c,d))) [c,d] = [d,c];
      if (flags & 4) [a,b,c,d] = [c,d,a,b];

      const u = BigInt(first >>> 14), v = BigInt(second >>> 14);
      status = fn.limb_head(Number(a >> u), Number(b >> v), Number(c >> u), Number(d >> v));
    }
    if (Object.is(status,0)) {
      const { ptr, buffer } = workspace(8 * limbBytes);
      const view = new DataView(buffer, Number(ptr), 4 * limbBytes);
      const n = column(view, 0, a, c), m = column(view, limbBytes, b, d);
      status = fn.limb_cross(ptr, n, ptr + slot, m, ptr + 2n * slot, n, ptr + 3n * slot, m,
        ptr + 4n * slot, n + m, ptr + 6n * slot, n + m);
      if (status !== 1 && status !== 2 && status !== 3) throw new Error('Invalid limb product comparison');
    } else if (status !== 1 && status !== 3) throw new Error('Invalid limb head comparison');

    const value = (status - 2) as Order;
    if (check) {
      const exact = smallCross(x,y,z,w);
      if (exact !== undefined) check.confirmed = exact === value;
      else if (status !== 2) {
        // Truncated unsigned heads and one nonzero-tail bit per operand.
        // The kernel alone rounds outward, multiplies and certifies.
        const i = first & 0x3fff, j = second & 0x3fff;
        const r = BigInt(i), s = BigInt(j);
        const A = a >> r, B = b >> s, C = c >> r, D = d >> s;
        const ta = +(BigInt.asUintN(i,a) !== 0n), tb = +(BigInt.asUintN(j,b) !== 0n);
        const tc = +(BigInt.asUintN(i,c) !== 0n), td = +(BigInt.asUintN(j,d) !== 0n);
        const bound = fn.cross_bound(A,B,C,D,ta,tb,tc,td,status);
        const audit = fn.review_cross_bound(A,B,C,D,ta,tb,tc,td,status);
        if ((!Object.is(bound,0) && bound !== 1) || !Object.is(bound,audit))
          throw new Error('Invalid limb bound receipt');
        check.confirmed = bound === 1;
      }
    }
    return value;
  });
}

// Last-resort replay after a declined fused sum. Both signed products
// already carry independent wordCheck receipts. audit_pair supports two
// complementary strict tests with (i,best,next)=(0,1,0). It also writes
// both full magnitudes, which must match those receipts byte for byte.
export function replayProducts(a: bigint, b: bigint, c: bigint, d: bigint,
  left: bigint, right: bigint, value: Order): boolean {
  if (!rt.enabled || !fitsLimbs(a) || !fitsLimbs(b) || !fitsLimbs(c) || !fitsLimbs(d)) return false;
  if (typeof left !== 'bigint' || typeof right !== 'bigint' ||
      (value !== -1 && value !== 1 && !Object.is(value,0)) || (value === 0) !== (left === right)) return false;
  const route = signedRoute(signTag(a),signTag(b),signTag(c),signTag(d));
  if (route !== 4 && route !== 5) return false;
  if (route === 5) {
    [a,b,c,d] = [c,d,a,b];
    [left,right] = [-right,-left];
  }
  return rt.call(({fn,workspace}) => {
    const { ptr,buffer } = workspace(8 * limbBytes);
    const view = new DataView(buffer,Number(ptr),8 * limbBytes);
    const n = column(view,0,a < 0n ? -a : a,c < 0n ? -c : c);
    const m = column(view,limbBytes,b < 0n ? -b : b,d < 0n ? -d : d);
    const length = Number(n + m);
    new Uint8Array(buffer,Number(ptr) + 4 * limbBytes,4 * limbBytes).fill(0);
    // Equality uses the non-strict winner test. Identical independently
    // checked products and matching scratch words then force a tie.
    const tie = +(value === 0);
    const test = (winner: number) => fn.audit_pair(ptr,n,ptr+slot,m,ptr+2n*slot,n,ptr+3n*slot,m,
      ptr+4n*slot,n+m,ptr+6n*slot,n+m,tie,1-tie,0,winner);
    const wanted = +(value !== -1);
    if (test(wanted) !== 1 || readMagnitude(view,4*limbBytes,length) !== left ||
        readMagnitude(view,6*limbBytes,length) !== right) return false;
    return value === 0 || Object.is(test(1-wanted),0);
  }) === true;
}

const ratioLimit = 1n << 8192n;
let picking = false;
export const ratioPickEnabled = () => !picking && rt.enabled;

/** Return the first least ratio in the caller's original column order.
 * A rejected batch leaves both the choice and its budget to the scalar path. */
export function ratioPick(nums: readonly bigint[], den: readonly bigint[]): number | undefined {
  if (!ratioPickEnabled()) return;
  picking = true;
  try {
    if (!Array.isArray(nums) || !Array.isArray(den)) return;
    const n = nums.length;
    if (!Number.isInteger(n) || n < 1 || n > 4096 || den.length !== n) return;
    const inputs = new Array<bigint>(2 * n);
    let peak = 0n;
    for (let i = 0; i < n; i++) {
      const a = nums[i], b = den[i];
      if (typeof a !== 'bigint' || a < 0n || typeof b !== 'bigint' || b <= 0n) return;
      if (a > peak) peak = a;
      if (b > peak) peak = b;
      inputs[i] = a;
      inputs[n + i] = b;
    }
    // Each cross product then fits the original strict 16384-bit guard.
    if (peak >= ratioLimit) return;
    const width = Math.ceil(peak.toString(16).length / 8);
    const words = n * width;
    if (words > 65536) return;
    const stride = 4 * width, bytes = 4 * words;
    const size = 2 * bytes + 4 * stride;
    return rt.call(({ fn, workspace, memory }) => {
      // Older modules still support the two scalar comparisons.
      if (typeof fn.ratio_pick !== 'function') return;
      const { ptr, buffer } = workspace(size);
      const view = new DataView(buffer, Number(ptr), size);
      for (let i = 0; i < inputs.length; i++) {
        const offset = i * stride;
        const used = writeMagnitude(view, offset, inputs[i]);
        padMagnitude(view, offset, used, width);
      }
      const len = BigInt(words), scratch = BigInt(2 * width);
      const left = ptr + BigInt(2 * bytes);
      const code = fn.ratio_pick(ptr, len, ptr + BigInt(bytes), len,
        left, scratch, left + BigInt(2 * stride), scratch, BigInt(width));
      if (code === 0) return;
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > n) {
        throw new Error('Invalid ratio pick status');
      }
      const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), size);
      if (nums.length !== n || den.length !== n) return;
      const winner = code - 1;
      const w = BigInt(width), split = ptr + BigInt(bytes);
      const chosen = BigInt(winner * stride);
      // Only validate the returned index. An earlier equal ratio vetoes it.
      for (let i = 0; i < n; i++) {
        const x = inputs[i], y = inputs[n + i];
        if (nums[i] !== x || den[i] !== y) return;
        if (readMagnitude(out, i * stride, width) !== x
            || readMagnitude(out, bytes + i * stride, width) !== y) {
          throw new Error('Invalid ratio pick input');
        }
        if (i === winner) continue;
        const at = BigInt(i * stride);
        if (fn.audit_pair(ptr+at,w,split+chosen,w,ptr+chosen,w,split+at,w,
          left,scratch,left+BigInt(2*stride),scratch,i,winner,winner,1) !== 1)
          throw new Error('Invalid ratio pick winner');
      }
      return winner;
    });
  } finally {
    picking = false;
  }
}

/** Stable positions in the nonbasic list. Zero candidates is a successful
 * plan. A missing or declined plan leaves selection to the old path. */
export function repairPlan(
  residuals: readonly bigint[], size: number,
): { indices: number[]; charge: number } | undefined {
  if (!ratioPickEnabled() || !Number.isInteger(size) || size < 1 || size > 192) return;
  picking = true;
  try {
    if (!Array.isArray(residuals)) return;
    const k = residuals.length;
    if (!Number.isInteger(k) || k < 2 || k > 4096) return;
    const saved = new Array<bigint>(k);
    for (let i = 0; i < k; i++) {
      const x = residuals[i];
      if (typeof x !== 'bigint') return;
      saved[i] = x;
    }
    return rt.call(({ fn, workspace, memory }) => {
      if (typeof fn.repair_plan !== 'function') return;
      const bytes = 4 * k, length = BigInt(k);
      const { ptr, buffer } = workspace(2 * bytes);
      const view = new DataView(buffer, Number(ptr), 2 * bytes);
      for (let i = 0; i < k; i++) {
        view.setUint32(4 * i, +(saved[i] > 0n), true);
        view.setUint32(bytes + 4 * i, 0xffff_ffff, true);
      }
      const result = fn.repair_plan(ptr, length, size, ptr + BigInt(bytes), length);
      if (!Array.isArray(result) || result.length !== 2) throw new Error('Invalid repair plan status');
      const [code, charge] = result;
      if (code === 0 && charge === 0) return;
      const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), 2 * bytes);
      if (residuals.length !== k) return;
      const indices: number[] = [];
      for (let i = 0; i < k; i++) {
        if (residuals[i] !== saved[i]) return;
        const positive = saved[i] > 0n;
        if (out.getUint32(4 * i, true) !== +positive) throw new Error('Invalid repair plan input');
        if (positive) {
          const index = out.getUint32(bytes + 4 * indices.length, true);
          if (index !== i) throw new Error('Invalid repair plan index');
          indices.push(index);
        }
      }
      if (code !== indices.length + 1 || charge !== k * size + 2 * Math.max(0, indices.length - 1)) {
        throw new Error('Invalid repair plan count or charge');
      }
      return { indices, charge };
    });
  } finally {
    picking = false;
  }
}

type RepairEntry = { reducedCost: bigint; coefficient: bigint };

// Pack the largest contributing factor as its zero-based 512-bit group.
// An ineligible positive coefficient is not a denominator. Its reduced
// cost still participates in the historical panel width guard.
export function repairGroup(entry: RepairEntry, prior?: RepairEntry) {
  let peak = entry.reducedCost;
  if (-entry.coefficient > peak) peak = -entry.coefficient;
  if (prior) {
    if (prior.reducedCost > peak) peak = prior.reducedCost;
    if (-prior.coefficient > peak) peak = -prior.coefficient;
  }
  return bucket(peak, blocks ??= thresholds(512));
}

// Pricing, whole-batch reservation, then the ordered comparison stream.
// The selector endpoints retain their own failure latch. A rejected
// ratio can never authorize a fresh ratio_pick or repair_scan instance.
export function repairWindow(phase: 0 | 1 | 2, size: number, count: number, used: number,
  limit: number, amount: number, ready: boolean, stop: boolean): number {
  const reference = () => {
    if (phase === 0) {
      if (!ready || count > 4096) return 1;
      return count >= 8 ? 3 : rattleOnly && size >= 8 && count >= 3 ? 2 : 1;
    }
    if (phase === 1) return ready && !stop && count === amount && count >= 2 && count <= 4096
      && used + count * size + 2 * (count - 1) <= limit ? 2 : 1;
    return ready || count === 128 || amount >= 16 || used + size + 2 * count > limit ? 2 : 1;
  };
  if (!rattleOnly) return reference();
  const window = rt.isolated('dedicated') ?? rt.isolated();
  return window?.call(({ fn }) => {
    if (size < 1 || size > 192 || phase > 2 || (phase === 2 && (!count || count > 128 || amount > 31))
      || ![phase, size, count, used, limit, amount].every(v => Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff)
      || typeof ready !== 'boolean' || typeof stop !== 'boolean') return;
    const code = fn.repair_window(phase, size, count, used, limit, amount, +ready, +stop);
    if (code !== reference()) throw new Error('Invalid repair window receipt');
    return code;
  }) ?? refuseLegacy('lp.repairWindow');
}

/** First minimizer in a segment, or null when no column can enter.
 * A nonnegative coefficient is represented by 1/0 (never beats a
 * finite ratio). Return the checked products in their old debit order. */
export function repairScan(panel: readonly RepairEntry[]): { winner: number | null; products: bigint[] } | undefined {
  if (!ratioPickEnabled() || !Array.isArray(panel) || !panel.length || panel.length > 128) return;
  picking = true;
  try {
    const n = panel.length, nums: bigint[] = [], den: bigint[] = [];
    let peak = 1n;
    for (let i = 0; i < n; i++) {
      const entry: RepairEntry = panel[i];
      if (!entry || !fitsLimbs(entry.reducedCost) || entry.reducedCost < 0n || !fitsLimbs(entry.coefficient)) return;
      const a = entry.coefficient < 0n ? entry.reducedCost : 1n;
      const b = entry.coefficient < 0n ? -entry.coefficient : 0n;
      nums.push(a);
      den.push(b);
      if (a > peak) peak = a;
      if (b > peak) peak = b;
    }
    const width = Math.ceil(peak.toString(16).length / 8), stride = width * 4;
    const bytes = n * stride, offset = 2 * bytes + 4 * stride, size = offset + 4 * n;
    return rt.call(({ fn, workspace, memory }) => {
      if (typeof fn.repair_scan !== 'function') return;
      const { ptr, buffer } = workspace(size);
      const view = new DataView(buffer, Number(ptr), size);
      for (let i = 0; i < n; i++) {
        const p = i * stride;
        padMagnitude(view, p, writeMagnitude(view, p, nums[i]), width);
        padMagnitude(view, bytes + p, writeMagnitude(view, bytes + p, den[i]), width);
        view.setUint32(offset + 4 * i, 0xffff_ffff, true);
      }
      const count = BigInt(n * width), scratch = BigInt(2 * width), left = ptr + BigInt(2 * bytes);
      const code = fn.repair_scan(ptr, count, ptr + BigInt(bytes), count,
        left, scratch, left + BigInt(2 * stride), scratch, ptr + BigInt(offset), BigInt(n), BigInt(width));
      if (code === 0) return;
      if (code !== 1) throw new Error('Invalid repair scan status');
      const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), size);
      const products: bigint[] = [];
      let best = 0;
      for (let i = 0; i < n; i++) {
        const p = i * stride;
        if (readMagnitude(out, p, width) !== nums[i] || readMagnitude(out, bytes + p, width) !== den[i]) {
          throw new Error('Invalid repair scan input');
        }
        const next = out.getUint32(offset + 4 * i, true);
        const w = BigInt(width), split = ptr + BigInt(bytes);
        const at = BigInt(p), chosen = BigInt(best * stride);
        if (fn.audit_pair(ptr+at,w,split+chosen,w,ptr+chosen,w,split+at,w,
          left,scratch,left+BigInt(2*stride),scratch,i,best,next,0) !== 1) {
          throw new Error('Invalid repair scan prefix');
        }
        if (i && den[best] && den[i]) products.push(readMagnitude(out,2*bytes,2*width),
          readMagnitude(out,2*bytes+2*stride,2*width));
        best = next;
      }
      return { winner: den[best] ? best : null, products };
    });
  } finally {
    picking = false;
  }
}
