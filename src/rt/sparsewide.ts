import { prepareWideFace } from './wideFace';
import type { BasisEntries } from './exactbasis';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { rattleOnly } from './execution';
import { limbPrimitive } from './limbgcd';
import { limbPanel } from './limbfuse';
import { verifiedForward } from './sparsecheck';
import { sparseRank } from './sparseaudit';
import { runtime } from './runtime';
import { rankedForward } from './sparseBounds';
import { wasm } from './sparsewide.generated';

const rt = runtime('sparsewide', wasm);
const WORDS = 40, CELL = 4 * (WORDS + 1), TAG = 4 * WORDS;
const BOUND = 1n << 1280n, MIN_LIMIT = 1n << 16384n;
type Solution = { numerators: bigint[]; denominator: bigint };

// Only the header and the active little-endian prefix are significant.
// A zero cell can retain all 40 words from a previous solve.
function put(view: DataView, pos: number, x: bigint): boolean {
  if (typeof x !== 'bigint') return false;
  let tag = 0;
  if (x) {
    const negative = x < 0n;
    const magnitude = negative ? -x : x;
    if (magnitude >= BOUND) return false;
    if (magnitude < 0x1_0000_0000_0000_0000n) {
      view.setBigUint64(pos, magnitude, true);
      tag = magnitude < 0x1_0000_0000n ? 1 : 2;
    } else tag = writeMagnitude(view, pos, magnitude);
    if (negative) tag += 64;
  }
  view.setUint32(pos + TAG, tag, true);
  return true;
}

function pack(view: DataView, { end, index, values }: BasisEntries, rhs: readonly bigint[]) {
  const n = rhs.length, stride = (n + 1) * CELL;
  // Zero the headers at a fixed stride. A missing coefficient needs no payload.
  for (let pos = TAG; pos < n * stride; pos += CELL) view.setUint32(pos, 0, true);
  for (let i = 0, k = 0; i < n; i++) {
    const stop = end[i];
    if (!Number.isInteger(stop) || stop < k || stop > values.length) return false;
    const base = i * stride;
    let column = 0;
    for (; k < stop; k++) {
      const j = index[k];
      if (!Number.isInteger(j) || j < column || j >= n) return false;
      const x = values[k];
      if (!x || !put(view, base + j * CELL, x)) return false;
      column = j + 1;
    }
    if (!put(view, base + n * CELL, rhs[i])) return false;
  }
  return true;
}

function header(view: DataView, pos: number): number | undefined {
  const tag = view.getUint32(pos + TAG, true);
  if (!tag) return 0;
  const width = tag > 64 ? tag - 64 : tag;
  if (width > WORDS || !view.getUint32(pos + 4 * (width - 1), true)) return;
  return tag;
}

// This kernel owns the row flags and full content snapshot synchronously.
// A nested solve is declined by rt.call before touching either buffer.
const seen = new Uint8Array(96);
const saved = new Uint32Array(97 * (WORDS + 1));

function decode(view: DataView, n: number, order: number, widths: number, out: number): Solution | undefined {
  seen.fill(0, 0, n);
  const numerators = new Array<bigint>(n);
  for (let i = 0; i < n; i++) {
    const row = view.getUint32(order + 4 * i, true);
    const width = view.getUint32(widths + 4 * i, true);
    if (row >= n || seen[row] || !width || width > n + 1 - i) return;
    seen[row] = 1;
    if (!header(view, (row * (n + 1) + i) * CELL)) return;
    const pos = out + i * CELL, tag = header(view, pos);
    if (tag === undefined) return;
    const magnitude = tag ? readMagnitude(view, pos, tag % 64) : 0n;
    numerators[i] = tag > 64 ? -magnitude : magnitude;
  }
  const pos = out + n * CELL, tag = header(view, pos);
  if (!tag || tag > WORDS) return;
  return { numerators, denominator: readMagnitude(view, pos, tag) };
}

const P = 32749, BP = 32749n;
function residue(x: bigint): number {
  const v = Number(x);
  return Number.isSafeInteger(v) ? v % P : Number(x % BP);
}

// Logical columns left of k have already been eliminated. Row swaps
// change the determinant's sign; replacing R by p*R - f*Pivot multiplies
// it by p. A nonzero final product mod P proves the original determinant
// nonzero. Neither division nor primality is required.
// Signed residues satisfy |p*y - f*x| <= 2*(P-1)^2 < 2^31.
// Only reduced remainders, with magnitude < P, enter the i16 table.
function nonsingular(t: Int16Array, m: number): boolean {
  for (let k = 0, a = 0, det = 1; k < m; k++, a += m) {
    if (!t[a + k]) {
      let b = a + m;
      while (b < t.length && !t[b + k]) b += m;
      if (b === t.length) return false;
      for (let j = k; j < m; j++) {
        const v = t[a + j];
        t[a + j] = t[b + j];
        t[b + j] = v;
      }
    }
    const p = t[a + k];
    det = Math.imul(det, p) % P;
    if (!det) return false;
    for (let b = a + m; b < t.length; b += m) {
      const f = t[b + k];
      if (!f) continue;
      for (let j = k + 1; j < m; j++) {
        t[b + j] = (Math.imul(p, t[b + j]) - Math.imul(f, t[a + j])) % P;
      }
    }
  }
  return true;
}

// Expand along a column supported on one row. Its original nonzero
// coefficient need not be invertible or even nonzero modulo P.
function independent(entries: BasisEntries): boolean {
  if (rattleOnly) return sparseRank(entries);
  const { end, index, values } = entries;
  const work = new Uint16Array(end.length * 4);
  const n = end.length, owner = n, queue = n * 2, removed = n * 3;
  for (let i = 0, k = 0; i < n; i++) {
    for (; k < end[i]; k++) {
      const j = index[k];
      work[j]++;
      work[n + j] ^= i;
    }
  }
  let count = 0;
  for (let j = 0; j < n; j++) {
    if (!work[j]) return false;
    if (work[j] === 1) work[queue + count++] = j;
  }
  for (let h = 0; h < count; h++) {
    const j = work[queue + h], i = work[owner + j];
    work[removed + i] = 1;
    for (let k = i ? end[i - 1] : 0; k < end[i]; k++) {
      const l = index[k];
      work[owner + l] ^= i;
      if (--work[l] === 1) work[queue + count++] = l;
      if (!work[l] && l !== j) return false;
    }
  }
  if (count === n) return true;
  // Reuse the degrees as one-based positions of surviving columns.
  let column = 0;
  for (let j = 0; j < n; j++) if (work[j]) work[j] = ++column;
  const m = n - count, t = new Int16Array(m * m);
  for (let i = 0, row = 0; i < n; i++) {
    if (work[removed + i]) continue;
    for (let k = i ? end[i - 1] : 0; k < end[i]; k++) {
      t[row + work[index[k]] - 1] = residue(values[k]);
    }
    row += m;
  }
  return nonsingular(t, m);
}

// A unique solution and a positive primitive common denominator fix the
// exact output tuple, ruling out a spurious multiple of a valid answer.
// A failed check declines this proposal only. The caller retains both the
// old solve and its normal row-verification and budget rules.
function legacySolution(entries: BasisEntries, rhs: readonly bigint[], answer: Solution): boolean {
  const { end, index, values } = entries, n = end.length;
  const { numerators: x, denominator: d } = answer;
  let g = d;
  for (let i = 0; i < n && g > 1n; i++) {
    let y = x[i] < 0n ? -x[i] : x[i];
    while (y) { const r = g % y; g = y; y = r; }
  }
  if (g !== 1n) return false;
  // Verify every equation before considering any growth or rank evidence.
  for (let i = 0, k = 0; i < n; i++) {
    let sum = 0n;
    for (; k < end[i]; k++) {
      const j = index[k];
      if (x[j]) sum += values[k] * x[j];
    }
    if (sum !== rhs[i] * d) return false;
  }
  return true;
}

// The positive denominator and all signed coordinates share content 1.
// A missing divisor certificate declines the whole proposal. The common
// case d = 1 needs no Euclidean descent.
function certifiedForward(entries: BasisEntries, rhs: readonly bigint[], answer: Solution) {
  const { numerators: x, denominator: d } = answer;
  if (d !== 1n && !limbPrimitive(x, d)) return 0;
  const checked = verifiedForward(entries, rhs, answer);
  if (checked !== 'wide') return checked;
  // Only the representation limit can select this path. Each panel
  // subtracts at most 96 products from b*d. All prefixes have magnitude
  // < 97*2^2560, and 97*40*40 limb products fit the independent budget.
  const { end, index, values } = entries;
  for (let i = 0, k = 0; i < end.length; i++) {
    const a = [rhs[i]], b = [d];
    for (; k < end[i]; k++) {
      a.push(values[k]);
      b.push(x[index[k]]);
    }
    if (limbPanel(a, b, MIN_LIMIT) !== 0n) return 0;
  }
  return rankedForward(entries, rhs);
}

function acceptSparse(entries: BasisEntries, rhs: readonly bigint[], answer: Solution): boolean {
  if (!rattleOnly && !legacySolution(entries, rhs, answer)) return false;
  // Full modular rank survives singleton peeling. A zero pivot residue
  // needs separate rank evidence, while a failed growth check is final.
  const status = rattleOnly ? certifiedForward(entries, rhs, answer) : rankedForward(entries, rhs);
  return status === 2 || (status === 1 && independent(entries));
}

// A bounded proposal for the already charged mixed LP. The original
// unscaled host snapshots remain authoritative throughout this call.
export function sparseWide(entries: BasisEntries, rhs: readonly bigint[], limit: bigint): Solution | undefined {
  if (!rt.enabled || typeof limit !== 'bigint' || limit < MIN_LIMIT || !Array.isArray(rhs)
    || !Array.isArray(entries?.end) || !Array.isArray(entries.index) || !Array.isArray(entries.values)) return;
  const n = rhs.length;
  if (!n || n > 96 || entries.end.length !== n || entries.index.length > n * n
    || entries.end[n - 1] !== entries.index.length || entries.values.length !== entries.index.length) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.sparse_solve !== 'function') return;
    const stride = (n + 1) * CELL;
    const order = n * stride, widths = order + 4 * n, out = widths + 4 * n;
    const bytes = out + stride;
    const { ptr, buffer } = workspace(bytes);
    const view = new DataView(buffer, Number(ptr), bytes);
    if (!pack(view, entries, rhs)) return;
    // A success code alone cannot reuse an unwritten result slot.
    for (let pos = order; pos < out; pos += 4) view.setUint32(pos, 0xffff_ffff, true);
    for (let pos = out + TAG; pos < bytes; pos += CELL) view.setUint32(pos, 0xffff_ffff, true);
    const len = BigInt(n);
    const code = fn.sparse_solve(ptr, BigInt(order / 4), ptr + BigInt(order), len,
      ptr + BigInt(widths), len, ptr + BigInt(out), BigInt(stride / 4));
    if (code !== 1 || memory.buffer !== buffer) return;
    const answer = decode(view, n, order, widths, out);
    if (rattleOnly && answer && answer.denominator !== 1n) {
      // Do not trust a primitive flag from sparse_solve. Fold the signed
      // slots afresh, then independently repack the decoded magnitudes in
      // limbPrimitive, whose Euclidean descent uses another implementation.
      if (typeof fn.content_one !== 'function') return;
      const cells = new Uint32Array(buffer, Number(ptr) + out, stride / 4);
      saved.set(cells);
      const code = fn.content_one(ptr + BigInt(out), BigInt(cells.length), len + 1n);
      if (code !== 1 || memory.buffer !== buffer) return;
      for (let i = 0; i < cells.length; i++) if (cells[i] !== saved[i]) return;
    }
    // A small solution alone says nothing about intermediate sizes. Check
    // the old pivot and arithmetic budgets on the original coefficients.
    if (answer && acceptSparse(entries, rhs, answer)) return answer;
  });
}

export function wideFace(n: number, live: readonly number[], basis: ReadonlyMap<number, readonly bigint[]>, required = false) {
  return prepareWideFace(rt, put, header, n, live, basis, required);
}
