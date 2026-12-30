import { wordCheck } from './wordcheck';
import { originalResidue } from './rowplan';
import type { BasisEntries } from './exactbasis';
import { runtime, kernelFailureEpoch, kernelScratch, type KernelApi } from './runtime';
import { wasm } from './sparsecheck.generated';
import { rattleOnly, scopeToken, isLegacySolveBlocked } from './execution';
import { limbMul } from './limbmul';
import { limbSub } from './limbadd';
import { batchExactDivide } from './limbdiv';
import { smallMul, smallReduce, smallSub } from './smallint';
import { orderedGcd } from './strictRational';
import { verifySparseRadix } from './radixcheck';

// Use the original CSR and a separate kernel. A sparseWide proposal
// cannot choose the pivots or the arithmetic bounds for its own audit.
const rt = runtime('sparsecheck', wasm);
const WORD = 1n << 64n;
const unavailable = Symbol(), overflow = Symbol();
function invalid(): never { throw new Error('Invalid sparse shadow receipt'); }

const MAX_N = 96;
const SUPPORT_LIMIT = 24;
const INPUT_BITS = 1280;
const TERM_BITS = 16384;
// A row has at most 97 terms including the RHS. Multiplication by a
// suffix of the primitive answer needs 1280 bits, addition needs 7.
const ROW_BITS = TERM_BITS - INPUT_BITS - 7;
const GCD_BITS = 2045, GCD_CHECKS = 4096;
const MOD = 32749, BIG_MOD = BigInt(MOD);
const MAX_PAIR = (MOD - 1) * 65536 + TERM_BITS;
const CAPACITY = 16384;

// 0 rejects. 1 needs the separate rank check. 2 also certifies
// nonsingularity by nonzero pivots modulo 32749 on this very scan.
type Forward = 0 | 1 | 2;
type Scanner = (entries: BasisEntries, rhs: readonly bigint[], verified?: readonly bigint[]) => Forward;
let scanner: Scanner | undefined;

// Only the isolated comparison build may run without a native scanner.
function referencePivot(keys: Uint16Array, count: number) {
  let best = 0;
  for (let i = 1; i < count; i++) if ((keys[i] >>> 1) < (keys[best] >>> 1)) best = i;
  return (keys[best] >>> 1) * 256 + 2 * best + 2 + (keys[best] & 1);
}

function referenceBound(bits: number, slow: boolean, measured: boolean) {
  return bits <= ROW_BITS ? 1 : slow && !measured ? 2 : 0;
}

function referenceRatio(hp: number, hf: number, u: number, v: number, slow: boolean) {
  return slow ? (u === 1 || v === 1 ? 1 : 2) : (Math.min(hp,hf) > GCD_BITS ? 0 : 1);
}

function referenceUpdate(row: number, pivot: number) {
  return row | (pivot << 1);
}

function referenceForward(slow: boolean, rank: Forward, missing: boolean) {
  return rank || (!slow && !missing ? 3 : 0);
}

// Both exports read the same request, never the other export's reply.
// A damaged receipt is different from a legitimate zero (a decline).
function decision(code: unknown, review: unknown, max: number) {
  if (code !== review || typeof code !== 'number' || code >>> 0 !== code || code > max ||
      (!code && (Object.is(code,-0) || Object.is(review,-0)))) invalid();
  return code;
}

function forwardAction(fn: KernelApi['fn'] | undefined, slow: boolean, rank: Forward, missing: boolean) {
  if (!fn) {
    if (rattleOnly) return 0;
    return referenceForward(slow,rank,missing);
  }
  // A second pass is terminal. Reject an extra restart even when two
  // malformed replies happen to report the same command.
  const command = decision(fn.forward_pass(+slow,rank,+missing),
    fn.review_forward_pass(+slow,rank,+missing),slow ? 2 : 3);
  // Success relays a rank earned on this scan. A missing witness
  // cannot start a second scan even when both replies request one.
  if (command && (missing || (command === 3 ? rank !== 0 : command !== rank))) invalid();
  return command;
}

function createScanner(): Scanner {
  // Private scratch for the synchronous sparseWide call. A signed index
  // denotes a value or its negation. Index 1 denotes the integer one.
  // Each live node satisfies |value| < 2^height, including both units.
  const height = new Uint16Array(CAPACITY);
  // Node ids (including signed cell references) have magnitude < CAPACITY.
  // Signed remainders have magnitude < MOD. Both fit i16 after arithmetic.
  const residues = new Int16Array(CAPACITY);
  const left = new Int16Array(CAPACITY), right = new Int16Array(CAPACITY);
  // Grow with the nodes actually used. Reset drops all BigInt references except 1.
  const cache: (bigint | undefined | null)[] = [undefined, 1n];
  height[1] = residues[1] = 1;
  let next = 2;

  const cells = new Int16Array(MAX_N * (MAX_N + 1));
  const masks = new Uint32Array(MAX_N * ((MAX_N >>> 5) + 1));
  const order = new Uint8Array(MAX_N), widths = new Uint8Array(MAX_N), hits = new Uint8Array(MAX_N);
  const positions = new Uint8Array(MAX_N);
  const staged = new Uint16Array(MAX_N);
  // The high half is the complete pair of original byte masks. A window
  // starts at a live bit, so an empty slot (key zero) cannot hit.
  const schedules = new Uint32Array(64);
  const sizes = Array.from({length:MAX_N+1},(_,i) => BigInt(i));
  let api: KernelApi | undefined;
  // A residue is only a slot hint. Reuse requires both full ordered
  // operands and the same operation. Keep each checked value separate
  // from the node indices reclaimed by reset().
  type Value = readonly [bigint, bigint, bigint, boolean];
  type Ratio = readonly [bigint, bigint, bigint, bigint];
  const products: (Value | undefined)[] = [];
  const differences: (Value | undefined)[] = [];
  const reductions: (Ratio | undefined)[] = [];
  // Cache only completed pairs from independent kernels. This scanner always
  // uses MOD. A signed occurrence still needs its own node, height, and pivot.
  // A newly allocated scope, a failed runtime or the size cap forces a miss.
  const images = new Map<bigint, number>();
  let owner: symbol | undefined, epoch = 0;
  // Only the original checked solution is shared by all RHS tests in
  // this pass. Derive its support lazily, once per scan.
  let occupied: number | undefined;

  // Each scan rewrites active masks, widths and order. Cells outside
  // these masks cannot be read. A memoized value contains no node ids.
  function reset() {
    if (next > 2) cache.fill(undefined, 2, next);
    next = 2;
    occupied = undefined;
  }

  // Word expansion depends only on the input. The modular fold is owned
  // by the kernel. Recheck its result directly on the original integer.
  function fold(x: bigint, word: KernelApi['fn'][string]): number {
    const high = x < WORD ? 0 : fold(x >> 64n, word);
    const r = word(high, BigInt.asUintN(64, x));
    if (typeof r !== 'number' || !Number.isInteger(r) || r < 0 || r >= MOD || Object.is(r,-0)) invalid();
    return r;
  }

  function initial(x: bigint, v: number): number {
    if (!api) {
      if (rattleOnly) throw unavailable;
      return Number.isSafeInteger(v) ? v % MOD : Number(x % BIG_MOD);
    }
    const neg = x < 0n, magnitude = neg ? -x : x;
    const r = fold(magnitude, api.fn.shadow_word);
    if (owner && epoch === kernelFailureEpoch()) {
      const hit = images.get(magnitude);
      if (hit !== undefined) {
        if (r !== hit) invalid();
        return neg ? -r : r;
      }
    }
    const expected = originalResidue(magnitude,MOD);
    if (expected === undefined) throw unavailable;
    if (r !== expected) invalid();
    if (owner && epoch === kernelFailureEpoch() && images.size < 2048) images.set(magnitude, r);
    return neg ? -r : r;
  }

  // Rounding a positive integer to Number cannot put it below a power
  // of two that it reached. Infinity also falls into the last bucket.
  function input(x: bigint): number {
    const v = Number(x);
    if (v === 1 || v === -1) return v;
    const id = next++, a = Math.abs(v);
    height[id] = a < 2 ** 32 ? 32 - Math.clz32(a)
      : a < 2 ** 64 ? 64 : a < 2 ** 128 ? 128 : a < 2 ** 192 ? 192
      : a < 2 ** 256 ? 256 : a < 2 ** 384 ? 384 : a < 2 ** 512 ? 512 : INPUT_BITS;
    residues[id] = initial(x, v);
    cache[id] = x;
    return id;
  }

  function exact(x: bigint): number {
    if (x === 1n || x === -1n) return Number(x);
    const id = next++;
    height[id] = (x < 0n ? -x : x).toString(16).length * 4;
    residues[id] = initial(x, Number(x));
    cache[id] = x;
    return id;
  }

  // Each column adds at most a product and a difference on any path.
  // Including negations, read nests at most 4 * MAX_N + 2 calls.
  // Zero residues, GCDs and conservative bounds can force exact reads.
  function read(id: number): bigint {
    if (id < 0) return -read(-id);
    const saved = cache[id];
    if (typeof saved === 'bigint') return saved;
    const a = read(left[id]), b = read(right[id]);
    if (!api) {
      if (rattleOnly) throw unavailable;
      return cache[id] = saved === null ? a - b : a * b;
    }
    const minus = saved === null;
    const table = minus ? differences : products;
    const slot = (residue(left[id]) * 37 ^ residue(right[id]) * 103 ^ height[id] * 73)
      & (minus ? 511 : 4095);
    const prior = table[slot];
    const small = height[id] <= 63;
    if (prior && prior[0] === a && prior[1] === b && prior[3] === small
        && epoch === kernelFailureEpoch()) return cache[id] = prior[2];
    const z = minus ? (small ? smallSub(a, b) : limbSub(a, b))
      : (small ? smallMul(a, b) : limbMul(a, b));
    if (z === undefined || (minus ? wordCheck(a,1n,b,-1n,z) : wordCheck(a,b,0n,0n,z)) !== true) throw unavailable;
    if (height[id] <= 1024) table[slot] = [a, b, z, small];
    return cache[id] = z;
  }

  function residue(id: number): number {
    return id < 0 ? -residues[-id] : residues[id];
  }

  function combine(a: number, b: number, minus: boolean) {
    const id = next++;
    left[id] = a;
    right[id] = b;
    cache[id] = minus ? null : undefined;
    const x = height[Math.abs(a)], y = height[Math.abs(b)];
    const r = residue(a), s = residue(b);
    if (api) {
      const u = ((r < 0 ? MOD + r : r) << 16) | x, v = ((s < 0 ? MOD + s : s) << 16) | y;
      const code = decision(api.fn.shadow_pair(u,v,+minus),api.fn.confirm_pair(u,v,+minus),MAX_PAIR);
      if (!code) throw overflow;
      // Both source nodes have positive heights. A pair needs at least
      // two bits, even for the difference of two unit references.
      const bits = code & 65535;
      if (bits < 2 || bits > TERM_BITS) invalid();
      height[id] = bits;
      residues[id] = code >>> 16;
    } else {
      if (rattleOnly) throw unavailable;
      const h = minus ? Math.max(x, y) + 1 : x + y;
      const m = (minus ? r - s : r * s) % MOD;
      if (h > TERM_BITS) throw overflow;
      height[id] = h;
      residues[id] = m;
    }
    return id;
  }

  function product(a: number, b: number): number {
    if (a === 1 || a === -1) return a * b;
    if (b === 1 || b === -1) return b * a;
    return combine(a, b, false);
  }

  function difference(a: number, b: number, k: number, n: number, live: number,
    verified?: readonly bigint[]): number {
    const id = combine(a, b, true);
    // Even identical references pay the product and difference bounds.
    if (residues[id] !== 0) return id;
    if (a === b) return 0;
    // One support word covers this whole row. At the RHS, every
    // coefficient has already been updated, in ascending column order.
    // The checked equation is preserved by u*row - v*pivot. If no
    // surviving coefficient sees a nonzero numerator, d*rhs = 0 and
    // d > 0. A modular collision alone never authorizes this step.
    if (verified && k === n && n <= SUPPORT_LIMIT && api && typeof api.fn.shadow_zero === 'function') {
      if (occupied === undefined) {
        occupied = 0;
        for (let i = 0; i < n; i++) if (verified[i] !== 0n) occupied |= 1 << i;
      }
      const code = decision(api.fn.shadow_zero(n,k,live,occupied),
        api.fn.review_shadow_zero(n,k,live,occupied),1);
      if (code === 1) return 0;
    }
    return read(id) === 0n ? 0 : id;
  }

  function gcd(a: bigint, b: bigint): bigint {
    if (a < 0n) a = -a;
    if (b < 0n) b = -b;
    if (api) {
      const g = orderedGcd(a, b);
      if (g === null) throw unavailable;
      return g ?? 0n;
    }
    if (rattleOnly) throw unavailable;
    // Preserve input order and the final zero check of rationalGcd.
    for (let steps = 0; steps < GCD_CHECKS - 1 && b; steps++) {
      const r = a % b;
      a = b;
      b = r;
    }
    return b ? 0n : a;
  }

  // A and B are nonzero. Reduce them together, never sorting the
  // original gcd arguments. For words, even the worst Euclidean trace
  // fits the 4096-check budget. The second export proves coprimality.
  function reduced(u: number, v: number): Ratio | undefined {
    const a = read(u), b = read(v);
    const slot = (residue(u) * 37 ^ residue(v) * 103) & 2047;
    const prev = reductions[slot];
    if (api && prev && prev[0] === a && prev[1] === b && epoch === kernelFailureEpoch()) return prev;
    let x = a, y = b;
    if (api && a < WORD && a > -WORD && b < WORD && b > -WORD) {
      const pair = smallReduce(a, b < 0n ? -b : b);
      if (!pair) throw unavailable;
      x = pair[0];
      y = b < 0n ? -pair[1] : pair[1];
      if (!x || !y || (a < 0n) !== (x < 0n) || wordCheck(a,y,-b,x,0n) !== true) invalid();
    } else {
      const g = gcd(a, b);
      if (!g) return;
      if (g !== 1n) {
        if (api) {
          const pair = batchExactDivide([a, b], g);
          if (!pair) throw unavailable;
          [x, y] = pair;
          if (wordCheck(x,g,0n,0n,a) !== true || wordCheck(y,g,0n,0n,b) !== true) invalid();
        } else {
          if (rattleOnly) throw unavailable;
          x = a / g;
          y = b / g;
        }
      }
    }
    const result: Ratio = [a, b, x, y];
    if (api && Math.max(height[Math.abs(u)], height[Math.abs(v)]) <= 1024) reductions[slot] = result;
    return result;
  }

  function rowAction(z: number, slow: boolean, measured: boolean, fn?: KernelApi['fn']): number {
    const bits = height[Math.abs(z)];
    if (!fn) {
      if (rattleOnly) throw unavailable;
      return referenceBound(bits,slow,measured);
    }
    // Only the exact pass may request one measurement of a cell.
    return decision(fn.shadow_bound(bits,+slow,+measured),
      fn.review_shadow_bound(bits,+slow,+measured),slow && !measured ? 2 : 1);
  }

  function scan({ end, index, values }: BasisEntries, rhs: readonly bigint[], reduce: boolean,
    verified?: readonly bigint[]): Forward {
    let rank: Forward = 2;
    const n = end.length, stride = n + 1, words = (n >>> 5) + 1;
    if (!n || n > MAX_N || values.length + n + next > CAPACITY) return 0;
    const native = api;
    const fn = native?.fn;
    const lease = native?.workspace(n);
    const keys = lease ? new Uint8Array(lease.buffer,Number(lease.ptr),n) : staged;
    schedules.fill(0);
    masks.fill(0, 0, n * words);
    for (let i = 0, k = 0; i < n; i++) {
      const base = i * words, row = i * stride;
      order[i] = i;
      widths[i] = end[i] - k;
      for (; k < end[i]; k++) {
        const j = index[k];
        masks[base + (j >>> 5)] |= 1 << (j & 31);
        cells[row + j] = input(values[k]);
      }
      if (rhs[i]) {
        masks[base + (n >>> 5)] |= 1 << (n & 31);
        cells[row + n] = input(rhs[i]);
        widths[i]++;
      }
    }
    for (let j = 0; j < n; j++) {
      const first = j >>> 5, mark = 1 << (j & 31);
      // Ties use the first logical row, even after earlier row swaps.
      // Affected physical rows read only themselves and the fixed pivot.
      let count = 0;
      for (let k = j; k < n; k++) {
        const i = order[k];
        if (!(masks[i * words + first] & mark)) continue;
        positions[count] = k;
        keys[count] = staged[count] = 2 * widths[i] + +(residues[Math.abs(cells[i * stride + j])] === 0);
        hits[count++] = i;
      }
      if (!count) return 0;
      let code: number;
      if (native && fn && lease) {
        // A mutation must not become the reviewer's input, even when the
        // returned position and the rank bit would have stayed the same.
        const size = sizes[count];
        const ticket = fn.shadow_pivot(lease.ptr,size);
        for (let l = 0; l < count; l++) if (keys[l] !== staged[l]) invalid();
        code = decision(ticket,fn.review_shadow_pivot(lease.ptr,size),32767);
        if (native.memory.buffer !== lease.buffer) invalid();
        for (let l = 0; l < count; l++) if (keys[l] !== staged[l]) invalid();
      } else {
        if (rattleOnly) throw unavailable;
        code = referencePivot(staged,count);
      }
      const pos = ((code - 2) & 255) >>> 1;
      if (pos >= count || (code >>> 8) !== (staged[pos] >>> 1) || ((code ^ staged[pos]) & 1)) invalid();
      if (code & 1) rank = 1;
      const selected = positions[pos];
      const pivot = order[selected];
      order[selected] = order[j];
      order[j] = pivot;
      // Include singletons. Only the zero test matters for signed nodes.
      // If p is nonzero modulo the prime, so is p / gcd(p, f).
      // Every elimination then preserves rank over this field.
      if (count === 1) continue;
      const head = pivot * stride, support = pivot * words, p = cells[head + j];
      masks[support + first] &= ~mark;
      for (let h = 0; h < count; h++) {
        const i = hits[h];
        if (i === pivot) continue;
        // Two quotients plus two products, one difference and one
        // possible exact remeasurement per cell.
        if (next + 2 + 4 * stride > CAPACITY) return 0;
        const base = i * words, row = i * stride;
        let u = p, v = cells[row + j];
        // Omitting the positive common factor preserves support. The
        // smaller operand then bounds the ordered Euclidean step count.
        const iu = Math.abs(u), iv = Math.abs(v), hp = height[iu], hf = height[iv];
        const action = fn ? decision(fn.shadow_ratio(hp,hf,+reduce),
          fn.review_shadow_ratio(hp,hf,+reduce,iu,iv),reduce ? 2 : 1)
          : rattleOnly ? 0 : referenceRatio(hp,hf,iu,iv,reduce);
        if (!action) return 0;
        if (action === 2) {
          const pair = reduced(u, v);
          if (!pair) return 0;
          // Keep the existing nodes and their heights if gcd = 1.
          if (pair[0] !== pair[2]) {
            u = exact(pair[2]);
            v = exact(pair[3]);
          }
        }
        masks[base + first] &= ~mark;
        let width = 0;
        for (let word = first; word < words; word++) {
          const x = masks[base + word], y = masks[support + word];
          let bits = x | y, live = bits, start = -8, schedule = 0;
          while (bits) {
            const bit = bits & -bits, column = 31 - Math.clz32(bit), k = 32 * word + column;
            bits ^= bit;
            let source: number, z: number;
            if (fn) {
              // A window starts at the first outstanding live column. Both
              // masks are still the originals, even after a cancellation.
              // Keep ascending order and charge each surviving node as before.
              if (column >= start + 8) {
                start = column;
                const a = (x >>> start) & 255, b = (y >>> start) & 255;
                const key = a | (b << 8), slot = (key ^ (key >>> 6) ^ (key >>> 12)) & 63;
                const prior = schedules[slot];
                if ((prior >>> 16) === key && epoch === kernelFailureEpoch()) {
                  schedule = prior & 65535;
                } else {
                  schedule = decision(fn.shadow_update(a,b),fn.review_shadow_update(a,b),65535);
                  schedules[slot] = (key << 16) | schedule;
                }
              }
              source = (schedule >>> (2 * (column - start))) & 3;
            } else {
              if (rattleOnly) throw unavailable;
              source = referenceUpdate(x & bit ? 1 : 0,y & bit ? 1 : 0);
            }
            if (!source) invalid();
            if (source === 1) z = product(u, cells[row + k]);
            else if (source === 2) z = -product(v, cells[head + k]);
            else {
              const a = product(u, cells[row + k]), b = product(v, cells[head + k]);
              z = difference(a, b, k, n, live, verified);
              if (!z) {
                live ^= bit;
                continue;
              }
            }
            const action = rowAction(z, reduce, false, fn);
            if (!action) return 0;
            if (action === 2) {
              z = exact(read(z));
              if (!rowAction(z, reduce, true, fn)) return 0;
            }
            cells[row + k] = z;
            width++;
          }
          masks[base + word] = live;
        }
        widths[i] = width;
      }
    }
    return rank;
  }

  // Retry from the original rows with exact GCDs if omitted divisions
  // made the first bound too large. Either pass may decline.
  function run(entries: BasisEntries, rhs: readonly bigint[], kernel?: KernelApi,
    verified?: readonly bigint[]): Forward {
    api = kernel;
    // Direct calls have no shared scope. Never carry checked arithmetic
    // across components, requests or a kernel failure. A hit still pays
    // every pivot, height check and node allocation in the original scan.
    const token = scopeToken(), now = kernelFailureEpoch();
    if (!token || token !== owner || epoch !== now) {
      owner = token;
      epoch = now;
      products.length = differences.length = reductions.length = 0;
      images.clear();
    }
    try {
      let slow = false;
      for (;;) {
        let rank: Forward = 0, missing = false;
        try {
          rank = scan(entries, rhs, slow, slow ? undefined : verified);
        } catch (error) {
          if (error === unavailable) missing = true;
          else if (error !== overflow) throw error;
        } finally {
          reset();
        }
        const command = forwardAction(api?.fn,slow,rank,missing);
        if (command !== 3) return command as Forward;
        slow = true;
      }
    } finally {
      api = undefined;
    }
  }

  // The compatibility scan uses the same arena even when rt.call is
  // unavailable. A nested read must not overwrite the outer masks or ids.
  let scanning = false;
  return (entries, rhs, verified) => {
    if (scanning) return 0;
    scanning = true;
    try {
      const answer = rt.call(kernel => run(entries, rhs, kernel, verified));
      return answer ?? (rattleOnly ? 0 : run(entries, rhs));
    } finally {
      scanning = false;
    }
  };
}

/** Called only on validated CSR in the synchronous, non-reentrant sparseWide runtime. */
export function boundedForward(entries: BasisEntries, rhs: readonly bigint[]): boolean {
  return rankedForward(entries, rhs) !== 0;
}

export function rankedForward(entries: BasisEntries, rhs: readonly bigint[]): Forward {
  scanner ??= createScanner();
  return scanner(entries, rhs);
}

// For the private CSR and decoded answer of sparseWide only. An
// arbitrary caller of rankedForward cannot supply a support witness.
export function verifiedForward(entries: BasisEntries, rhs: readonly bigint[],
  answer: { numerators: readonly bigint[]; denominator: bigint }): Forward | 'wide' {
  // Retain exactly the coordinates checked by the residual, for this call only.
  const small = rattleOnly && rhs.length <= SUPPORT_LIMIT;
  if (small) {
    entries = { end: [...entries.end], index: [...entries.index], values: [...entries.values] };
    rhs = [...rhs];
    answer = { numerators: [...answer.numerators], denominator: answer.denominator };
  }
  const checked = verifySparseRadix(entries, rhs, answer);
  if (checked !== true) return checked === 'wide' ? 'wide' : 0;
  scanner ??= createScanner();
  return scanner(entries, rhs, small ? answer.numerators : undefined);
}

// This compares original integer systems, never a search key or a reduced
// modulus. The fixed-width envelope is optional. Larger systems run cold.
export type SparseOriginal = { entries: BasisEntries; rhs: readonly bigint[] };
const S128 = 1n << 127n, MIN128 = -S128;
function encodeBasis(words: BigUint64Array, { entries, rhs }: SparseOriginal) {
  const { end, index, values } = entries;
  let p = 0;
  words[p++] = BigInt(end.length);
  words[p++] = BigInt(index.length);
  for (let i = 0; i < end.length; i++) words[p++] = BigInt(end[i]);
  for (let i = 0; i < index.length; i++) words[p++] = BigInt(index[i]);
  for (const row of [values, rhs]) for (let i = 0; i < row.length; i++) {
    const x = row[i];
    if (x < MIN128 || x >= S128) return false;
    words[p++] = x;
    words[p++] = x >> 64n;
  }
  return p === words.length;
}

function sameValues<T>(a: ArrayLike<T>, b: ArrayLike<T>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Each auxiliary solver has a private Wasm endpoint. A bad optional
// equality receipt must only disable reuse on that endpoint.
const replayState = kernelScratch(() => ({ broken: false }));
/** Both inputs come from checkedBasis. Independently compare all original
 * values as well as checking the kernel's full-length equality receipt. */
export function replaySparseSystem(old: SparseOriginal, current: SparseOriginal) {
  const state = replayState();
  if (state.broken) return false;
  const a = old.entries, b = current.entries;
  const count = 2 + 3 * (b.end.length + b.index.length);
  if (count > 4096 || !sameValues(old.rhs, current.rhs) || !sameValues(a.end, b.end)
      || !sameValues(a.index, b.index) || !sameValues(a.values, b.values)) return false;
  return rt.call(({ memory, fn, workspace }) => {
    if (typeof fn.replay_basis !== 'function') return false;
    const { buffer, ptr } = workspace(16 * count);
    const xs = new BigUint64Array(buffer, Number(ptr), count);
    const ys = new BigUint64Array(buffer, Number(ptr) + 8 * count, count);
    if (!encodeBasis(xs, old) || !encodeBasis(ys, current)) return false;
    const left = new Uint32Array(buffer, Number(ptr), count * 2);
    const right = new Uint32Array(buffer, Number(ptr) + 8 * count, count * 2);
    const source = left.slice();
    const length = BigInt(count);
    try {
      const code = fn.replay_basis(ptr, length, ptr + 8n * length, length);
      if (code === count && memory.buffer === buffer && sameValues(left, source) && sameValues(right, source)) return true;
    } catch (error) {
      if (isLegacySolveBlocked(error)) throw error;
    }
    // Disable only the optional receipt. Preserve the original shadow
    // audit for the cold path, including this very equation.
    state.broken = true;
    return false;
  }) === true;
}
