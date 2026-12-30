import * as exactInt from './replayInteger';
import { wasm } from './exactpivot.generated';
import { runtime } from './runtime';

const rt = runtime('exactpivot', wasm);
const bound = 1n << 63n;
const fits = (x: bigint) => typeof x === 'bigint' && x >= -bound && x < bound;

export const exactPivotEnabled = () => rt.enabled;

type Proposal = { basis: number[]; ray?: bigint[]; steps: number };

/** A small two-phase LP proposal. The caller still checks the basis and
 * optimum or ray against the original, unscaled constraints. A normal
 * refusal leaves the kernel enabled. A malformed reply disables it. */
export function exactPivot(
  A: readonly (readonly bigint[])[], b: readonly bigint[], c: readonly bigint[], limit: number,
): Proposal | undefined {
  if (!rt.enabled || !Array.isArray(A) || !Array.isArray(b) || !Array.isArray(c)
      || !Number.isInteger(limit) || limit < 0 || limit > 64) return;
  const m = A.length, n = c.length;
  if (!m || m > 12 || !n || n > 20 || b.length !== m) return;
  for (let i = 0; i < m; i++) {
    const row = A[i];
    if (!Array.isArray(row) || row.length !== n || !fits(b[i]) || b[i] < 0n) return;
    for (let j = 0; j < n; j++) if (!fits(row[j])) return;
  }
  for (let j = 0; j < n; j++) if (!fits(c[j])) return;

  return rt.call(({ fn, memory, workspace }) => {
    const width = n + m + 1, cells = m * width;
    const { ptr, buffer } = workspace(8 * (cells + 2 * n) + 4 * m);
    const cost = ptr + BigInt(8 * cells), ray = cost + BigInt(8 * n);
    const ids = ray + BigInt(8 * n);
    let table = new BigInt64Array(buffer, Number(ptr), cells);
    let indices = new Uint32Array(buffer, Number(ids), m);
    // Rebuild [A I b] even after a failed run touched part of the tableau.
    for (let i = 0; i < m; i++) {
      const start = i * width;
      table.set(A[i], start);
      table.fill(0n, start + n, start + n + m);
      table[start + n + i] = 1n;
      table[start + n + m] = b[i];
      indices[i] = n + i;
    }
    new BigInt64Array(buffer, Number(cost), n).set(c);
    new BigInt64Array(buffer, Number(ray), n).fill(-1n);
    const code = fn.exact_pivot(ptr, BigInt(cells), ids, BigInt(m),
      cost, BigInt(n), ray, BigInt(n), BigInt(limit));
    if (code === 0) return;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 130)
      throw new Error('Invalid exact pivot status');
    const unbounded = code >= 66;
    const steps = code - (unbounded ? 66 : 1);
    if (steps > limit) throw new Error('Invalid exact pivot budget');
    if (buffer !== memory.buffer) {
      table = new BigInt64Array(memory.buffer, Number(ptr), cells);
      indices = new Uint32Array(memory.buffer, Number(ids), m);
    }
    const basis = Array.from(indices);
    const d = table[basis[0]];
    let changed = 0;
    for (let i = 0; i < m; i++) {
      const k = basis[i], row = i * width, rhs = table[row + n + m];
      if (k >= n + m || d <= 0n || rhs < 0n || (k >= n && rhs !== 0n))
        throw new Error('Invalid exact pivot basis');
      if (k !== n + i && ++changed > steps) throw new Error('Invalid exact pivot count');
      for (let j = 0; j < m; j++) {
        if (table[j * width + k] !== (j === i ? d : 0n))
          throw new Error('Invalid exact pivot column');
      }
      if (k >= n) {
        for (let j = 0; j < n; j++) if (table[row + j] !== 0n)
          throw new Error('Invalid exact pivot artificial row');
      }
      let value = 0n;
      for (let j = 0; j < m; j++) {
        const id = basis[j];
        if (id < n) value = exactInt.fuse(value, 1n, A[i][id], table[j * width + n + m]);
      }
      if (value !== exactInt.mul(b[i], d)) throw new Error('Invalid exact pivot primal');
    }
    // A phase-II artificial column has zero cost. The common positive
    // denominator lets us check the sign without a division.
    let improving = false;
    for (let j = 0; j < n; j++) {
      let reduced = exactInt.mul(d, c[j]);
      for (let i = 0; i < m; i++) {
        if (basis[i] < n) reduced = exactInt.fuse(reduced, 1n, c[basis[i]], -table[i * width + j]);
      }
      if (reduced < 0n) { improving = true; break; }
    }
    if (improving !== unbounded) throw new Error('Invalid exact pivot price');
    if (!unbounded) return { basis, steps };

    const direction = Array.from(new BigInt64Array(memory.buffer, Number(ray), n));
    let price = 0n;
    for (let j = 0; j < n; j++) {
      if (direction[j] < 0n) throw new Error('Invalid exact pivot ray');
      price = exactInt.fuse(price, 1n, c[j], direction[j]);
    }
    if (price >= 0n) throw new Error('Invalid exact pivot ray price');
    for (let i = 0; i < m; i++) {
      let residual = 0n;
      for (let j = 0; j < n; j++) residual = exactInt.fuse(residual, 1n, A[i][j], direction[j]);
      if (residual !== 0n) throw new Error('Invalid exact pivot ray residual');
    }
    return { basis, steps, ray: direction };
  });
}
