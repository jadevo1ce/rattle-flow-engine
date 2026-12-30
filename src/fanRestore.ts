import { nativeRestore } from './chainRestore';
import { rattleOnly } from './rt/execution';
import { originalRay, originalConflict } from './originalWitness';
import * as exactInt from './rt/replayInteger';
import { witnessDirection } from './rt/radixcheck';
import type { Proposal } from './freePair';
import { exactQuotient, gcdInteger as gcd } from './rt/extendedInteger';

// Indices and column are dense before deletion. The nonnegative weights
// correspond to child columns, with x omitted.
export type FanStep = { row: number; x: number; column: bigint[]; weights: bigint[] };

const input = 1n << 4096n, intermediate = 1n << 8192n, output = 1n << 16384n;
const fits = (x: bigint, bound: bigint) => typeof x === 'bigint' && -bound < x && x < bound;
function vector(v: bigint[], size: number, bound: bigint, nonnegative = false) {
  if (!Array.isArray(v) || v.length !== size) return false;
  for (const x of v) if (!fits(x,bound) || (nonnegative && x < 0n)) return false;
  return true;
}

function validBasis(ids: number[], m: number, n: number, limit: number) {
  if (!Array.isArray(ids) || ids.length !== m) return false;
  for (const [i,j] of ids.entries()) {
    if (!Number.isInteger(j) || j < 0 || j >= n+m || ids.indexOf(j) !== i) return false;
    if (j !== n+i && --limit < 0) return false;
  }
  return true;
}

// The new coordinate is an integer combination of existing coordinates.
// If it exceeds the limit, divide the entire homogeneous witness by a
// positive common factor, checked independently before accepting it.
function insert(v: bigint[], at: number, value: bigint) {
  if (!fits(value,output)) {
    let d = 0n;
    for (const x of v) {
      d = gcd(d,x);
      if (d === 1n) return false;
    }
    if (d <= 1n) return false;
    const reduced = exactQuotient(value,d);
    if (reduced === undefined || !fits(reduced,output) || exactInt.mul(reduced, d) !== value) return false;
    for (let i = 0; i < v.length; i++) {
      const q = exactQuotient(v[i],d);
      if (q === undefined || exactInt.mul(q, d) !== v[i]) return false;
      v[i] = q;
    }
    value = reduced;
  }
  v.splice(at,0,value);
  return true;
}

/** Reverse a verified sequence of zero-RHS unit pivots. The original LP
 * verifier still has to certify the basis, including a feasible base for
 * a ray. Both kinds of homogeneous witness are checked on this table. */
function referenceFanRestore(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    steps: readonly FanStep[], result: Proposal): Proposal | undefined {
  if (!Array.isArray(A) || !Array.isArray(c) || !Array.isArray(steps) || !steps.length ||
      !Number.isInteger(limit) || limit < 1 || limit > 16 || !result ||
      !Number.isInteger(result.steps) || result.steps < 0 || steps.length + result.steps > limit) return;
  const m = A.length, n = c.length, r = m-steps.length, s = n-steps.length;
  if (m > 24 || n > 32 || r < 1 || s < 2 || !vector(b,m,input,true) || !vector(c,n,input) ||
      !validBasis(result.basis,r,s,result.steps)) return;
  for (const row of A) if (!vector(row,n,input)) return;
  if (result.ray !== undefined && (result.conflict !== undefined || !vector(result.ray,s,output,true))) return;
  if (result.conflict !== undefined && !vector(result.conflict,r,output)) return;

  const basis = result.basis.slice();
  const ray = result.ray?.slice(), conflict = result.conflict?.slice();
  for (let i = steps.length-1; i >= 0; i--) {
    if (!steps[i]) return;
    const { row, x, column, weights }: FanStep = steps[i];
    const rows = m-i, cols = n-i;
    if (!Number.isInteger(row) || row < 0 || row >= rows ||
        !Number.isInteger(x) || x < 0 || x >= cols ||
        !vector(column,rows,intermediate) || (column[row] !== 1n && column[row] !== -1n) ||
        !vector(weights,cols-1,intermediate,true) || weights.filter(Boolean).length < 2) return;

    // Restore the deleted physical column and the artificial column for
    // this row. The order of every surviving basic variable is preserved.
    for (const [h,id] of basis.entries()) {
      if (id < cols-1) basis[h] = id < x ? id : id+1;
      else {
        const old = id-(cols-1);
        basis[h] = cols + (old < row ? old : old+1);
      }
    }
    basis.splice(row,0,x);
    if (ray && !insert(ray,x,witnessDirection(weights,ray))) return;
    if (conflict) {
      // Make the eliminated column orthogonal to the lifted row vector.
      // Its unit pivot is its own inverse.
      const sum = witnessDirection(column.filter((_,j) => j !== row),conflict);
      if (!insert(conflict,row,column[row] < 0n ? sum : -sum)) return;
    }
  }

  const charge = steps.length + result.steps;
  if (!validBasis(basis,m,n,charge)) return;
  if (ray) {
    if (!originalRay(A,c,ray)) return;
    return { basis, steps:charge, ray };
  }
  if (conflict) {
    if (!originalConflict(A,b,n,conflict)) return;
    return { basis, steps:charge, conflict };
  }
  return { basis, steps:charge };
}

export function fanRestore(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    steps: readonly FanStep[], result: Proposal): Proposal | undefined {
  const proposal = nativeRestore(1,A,b,c,limit,steps,result);
  if (proposal !== null) return proposal;
  return rattleOnly ? undefined : referenceFanRestore(A,b,c,limit,steps,result);
}
