import * as exactInt from './replayInteger';
import { wasm } from './widepivot.generated';
import { runtime } from './runtime';

const rt = runtime('widepivot', wasm);
const maxRows = 4, maxColumns = 8;
const proofStart = maxRows * (maxColumns + 1) + maxColumns;
export const widePivotEnabled = () => rt.enabled;

type Vector = readonly bigint[];
type Matrix = readonly Vector[];
type Proposal = { basis: number[]; ray?: bigint[]; conflict?: bigint[]; steps: number };

function invalid(reason: string): never {
  throw new Error('Invalid wide pivot ' + reason);
}

function dot(a: Vector, b: Vector) {
  let value = 0n;
  for (let i = 0; i < a.length; i++) value = exactInt.fuse(value, 1n, a[i], b[i]);
  return value;
}

// A basis has at most four rows. Its cofactors are determinants of order 0..3.
function minor(rows: Matrix) {
  const [a, b, c] = rows;
  if (!a) return 1n;
  if (!b) return a[0];
  if (!c) return exactInt.fuse(a[0], b[1], a[1], -b[0]);
  return exactInt.fuse(exactInt.fuse(a[0], exactInt.fuse(b[1], c[2], b[2], -c[1]), a[1], -(exactInt.fuse(b[0], c[2], b[2], -c[0]))), 1n, a[2], exactInt.fuse(b[0], c[1], b[1], -c[0]));
}

// Derive D B⁻¹ from the original integers, with D = |det B|. This checks
// the proposed basis even if a module returns a valid but unrelated ray.
function check(A: Matrix, b: Vector, c: Vector, { basis, steps, ray, conflict }: Proposal) {
  const m = A.length, n = c.length;
  let changed = 0;
  for (let i = 0; i < m; i++) {
    const k = basis[i];
    if (k >= n + m || basis.indexOf(k) !== i) invalid('basis');
    if (k !== n + i && ++changed > steps) invalid('count');
  }
  const B = A.map((row, i) => basis.map(j => j < n ? row[j] : j === n + i ? 1n : 0n));
  const inverse = basis.map((_, i) => {
    const rows = B.map(row => row.filter((_, k) => k !== i));
    return rows.map((_, j) => {
      const x = minor(rows.filter((_, k) => k !== j));
      return (i + j) % 2 ? -x : x;
    });
  });
  let d = dot(inverse[0], B.map(row => row[0]));
  if (!d) invalid('singular basis');
  if (d < 0n) {
    d = -d;
    for (const row of inverse) for (let i = 0; i < m; i++) row[i] = -row[i];
  }

  const dual = Array<bigint>(m).fill(0n);
  for (let i = 0; i < m; i++) {
    const id = basis[i], row = inverse[i], x = dot(row, b);
    if (x < 0n || (!conflict && id >= n && x !== 0n)) invalid('primal');
    const cost = conflict ? (id >= n ? 1n : 0n) : (id < n ? c[id] : 0n);
    for (let k = 0; k < m; k++) dual[k] = exactInt.fuse(dual[k], 1n, row[k], cost);
  }
  for (let j = 0; j < n; j++) {
    const column = A.map(row => row[j]);
    for (let i = 0; i < m; i++) {
      if (!conflict && basis[i] >= n && dot(inverse[i], column)) invalid('artificial row');
    }
    if (!ray && dot(dual, column) > (conflict ? 0n : exactInt.mul(d, c[j]))) invalid('price');
    if (conflict && dot(conflict, column) > 0n) invalid('conflict column');
  }
  if (conflict) {
    if (dual.some(y => y > d) || dot(dual, b) <= 0n || dot(conflict, b) <= 0n) invalid('conflict');
  }
  if (ray) {
    if (ray.some(x => x < 0n) || dot(ray, c) >= 0n || A.some(row => dot(row, ray))) invalid('ray');
  }
}

// Each slot is a sign word (zero, positive, negative) and a little-endian
// magnitude. The input and certificate slots are disjoint.
function put(mem: Uint32Array, w: number, slot: number, x: bigint) {
  let at = slot * w;
  mem[at++] = x < 0n ? 2 : x > 0n ? 1 : 0;
  if (x < 0n) x = -x;
  while (x) {
    mem[at++] = Number(x & 0xffff_ffffn);
    x >>= 32n;
  }
  mem.fill(0, at, (slot + 1) * w);
}

function read(mem: Uint32Array, w: number, slot: number) {
  const start = slot * w, sign = mem[start];
  let x = 0n;
  for (let k = start + w - 1; k > start; k--) x = (x << 32n) | BigInt(mem[k]);
  if (sign > 2 || (sign === 0) !== (x === 0n)) invalid('encoding');
  return sign === 2 ? -x : x;
}

// Use the same capacity test for the host replay, even with Wasm disabled.
export function widePivotWidth(A: Matrix, b: Vector, c: Vector): number | undefined {
  if (!Array.isArray(A) || !Array.isArray(b) || !Array.isArray(c)) return;
  const m = A.length, n = c.length;
  if (!m || m > maxRows || !n || n > maxColumns || b.length !== m) return;
  // Keep the admission ceiling independent of the staging layout.
  const bound = 1n << BigInt(Math.floor((8192 - 12) / (2 * m)));
  function bits(row: Vector, rhs: bigint) {
    if (!Array.isArray(row) || row.length !== n || typeof rhs !== 'bigint' || rhs < 0n || rhs >= bound) return;
    let peak = rhs;
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (typeof x !== 'bigint' || x <= -bound || x >= bound) return;
      if (x > peak) peak = x;
      else if (x < -peak) peak = -x;
    }
    return peak.toString(2).length; // Zero also reserves one bit for an artificial unit.
  }
  const price = bits(c, 0n);
  if (!price) return;
  let sum = 0;
  for (let i = 0; i < m; i++) {
    const row = bits(A[i], b[i]);
    if (!row) return;
    sum += row;
  }
  // Each determinant product uses one entry per row. Ratios need room
  // for 2*(4!)² products, prices and conflict margins for at most 6*4!.
  return 1 + Math.ceil(Math.max(2 * sum + 12, sum + price + 9) / 32);
}

/** Two-phase proposal on the integerized problem. A capacity refusal leaves
 * the kernel enabled. The LP caller rechecks against the source equations. */
export function widePivot(A: Matrix, b: Vector, c: Vector, limit: number): Proposal | undefined {
  if (!rt.enabled || !Number.isInteger(limit) || limit < 0 || limit > 16) return;
  const w = widePivotWidth(A, b, c);
  if (w === undefined) return;
  const m = A.length, n = c.length;
  return rt.call(({ fn, memory, workspace }) => {
    const size = 136 * w;
    const { ptr, buffer } = workspace(4 * (size + m));
    const ids = ptr + BigInt(4 * size);
    const mem = new Uint32Array(buffer, Number(ptr), size);
    let slot = 0;
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) put(mem, w, slot++, A[i][j]);
      put(mem, w, slot++, b[i]);
    }
    for (let j = 0; j < n; j++) put(mem, w, slot++, c[j]);
    mem.fill(0xffff_ffff, proofStart * w, (proofStart + maxColumns) * w);
    new Uint32Array(buffer, Number(ids), m).fill(0xffff_ffff);
    const code = fn.wide_pivot(ptr, BigInt(size), ids, BigInt(m), BigInt(n), BigInt(w), BigInt(limit));
    if (code === 0) return;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 51) invalid('status');
    const kind = Math.floor((code - 1) / 17), steps = (code - 1) % 17;
    if (steps > limit) invalid('budget');
    const basis = Array.from(new Uint32Array(memory.buffer, Number(ids), m));
    const result: Proposal = { basis, steps };
    if (kind) {
      const out = new Uint32Array(memory.buffer, Number(ptr), size);
      const proof = Array.from({ length: kind === 1 ? n : m }, (_, i) => read(out, w, proofStart + i));
      if (kind === 1) result.ray = proof;
      else result.conflict = proof;
    }
    check(A, b, c, result);
    return result;
  });
}
