import { originalRay, originalConflict } from './originalWitness';
import { witnessPoint } from './rt/radixcheck';
import type { Primal, Proposal } from './freePair';
import { colFoldPlan } from './rt/colfold';

type Solve = (A: bigint[][], b: bigint[], c: bigint[], limit: number, primal?: Primal) => Proposal | undefined;
const cap = 1n << 8192n, bound = 1n << 16384n, low = -bound;
const within = (x: bigint) => typeof x === 'bigint' && x > low && x < bound;

function valid(ids: number[], m: number, n: number) {
  if (!Array.isArray(ids) || ids.length !== m) return false;
  for (let i = 0; i < m; i++) {
    const j = ids[i];
    if (!Number.isInteger(j) || j < 0 || j >= n+m || ids.indexOf(j) !== i) return false;
  }
  return true;
}

/** Deleting dominated positive multiples needs no pivot. Call the child
 * exactly once and lift its certificate with the original row order. */
export function columnFold(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    primal: Primal | undefined, solve: Solve): Proposal | undefined {
  if (!Array.isArray(A) || !Array.isArray(b) || b.length !== A.length || b.length > 24) {
    return solve(A,b,c,limit,primal);
  }
  for (const x of b) {
    if (typeof x !== 'bigint' || x <= -cap || x >= cap) return solve(A,b,c,limit,primal);
  }
  const rep = colFoldPlan(A,c,true);
  if (!rep || rep.every((k,j) => k === j)) return solve(A,b,c,limit,primal);
  const m = A.length, n = c.length;
  const kept = rep.filter((k,j) => k === j), r = kept.length;
  const matrix = A.map(row => kept.map(j => row[j]));
  const cost = kept.map(j => c[j]);

  // Even without an outer callback, check feasibility in the original
  // equations. Deleted variables are zero in the lifted basic point.
  let reports = 0;
  let point: { ids: number[]; rhs: bigint[]; d: bigint } | undefined;
  const read: Primal = (ids,table,d) => {
    if (++reports !== 1 || !valid(ids,m,r) || !within(d) || d <= 0n ||
        !Array.isArray(table) || table.length !== m) return;
    const x = Array<bigint>(n).fill(0n), rhs: bigint[] = [];
    for (let i = 0; i < m; i++) {
      if (!Array.isArray(table[i])) return;
      const v = table[i][r+m], j = ids[i];
      if (!within(v) || v < 0n || (j >= r && v)) return;
      if (j < r) x[kept[j]] = v;
      rhs.push(v);
    }
    if (witnessPoint(A,b,x,d) !== 0) return;
    point = {ids:ids.slice(),rhs,d};
  };
  const answer = solve(matrix,b.slice(),cost,limit,read);
  if (!answer || !valid(answer.basis,m,r) || !Number.isInteger(answer.steps) ||
      answer.steps < 0 || answer.steps > limit) return;
  const {steps,conflict} = answer;
  const basis = answer.basis.map(j => j < r ? kept[j] : n+j-r);
  if (conflict !== undefined) {
    if (reports || answer.ray !== undefined || !Array.isArray(conflict) || conflict.length !== m) return;
    for (const x of conflict) if (!within(x)) return;
    if (!originalConflict(A,b,n,conflict)) return;
    return {basis,steps,conflict:conflict.slice()};
  }
  if (!point || reports !== 1 || point.ids.some((j,i) => j !== answer.basis[i])) return;
  const result: Proposal = {basis,steps};
  if (answer.ray !== undefined) {
    if (!Array.isArray(answer.ray) || answer.ray.length !== r) return;
    const ray = Array<bigint>(n).fill(0n);
    for (let j = 0; j < r; j++) {
      const v = answer.ray[j];
      if (!within(v) || v < 0n) return;
      ray[kept[j]] = v;
    }
    if (!originalRay(A,c,ray)) return;
    result.ray = ray;
  }
  if (primal) {
    // Free-pair recovery reads only the scaled RHS at the original offset.
    const table = point.rhs.map(value => {
      const row = new Array<bigint>(n+m+1);
      row[n+m] = value;
      return row;
    });
    primal(basis.slice(),table,point.d);
  }
  return result;
}
