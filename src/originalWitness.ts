import { rattleOnly } from './rt/execution';
import { direction } from './rt/pivotcheck';

type Vector = readonly bigint[];
type Matrix = readonly Vector[];

// A lifted basis remains a proposal. Check the actual source coefficients,
// never the reduced objective or the subset of rows used by its child.
// The bound on rows and columns for these four reductions fits direction.
export function originalRay(A: Matrix, c: Vector, ray: Vector) {
  if (ray.length !== c.length || A.some(row => row.length !== c.length) || ray.some(x => x < 0n)) return false;
  if (rattleOnly) return direction(2,[c,...A],ray) === true;
  const dot = (a: Vector) => a.reduce((s,x,i) => s+x*ray[i],0n);
  return dot(c) < 0n && A.every(row => dot(row) === 0n);
}

export function originalConflict(A: Matrix, b: Vector, n: number, weights: Vector) {
  if (!Number.isInteger(n) || n < 0 || n > 192 || A.length !== weights.length || b.length !== weights.length
      || A.some(row => row.length !== n)) return false;
  const columns = Array.from({length:n},(_,j) => A.map(row => row[j]));
  if (rattleOnly) return direction(1,[b,...columns],weights) === true;
  const dot = (a: Vector) => a.reduce((s,x,i) => s+x*weights[i],0n);
  return dot(b) > 0n && columns.every(col => dot(col) <= 0n);
}
