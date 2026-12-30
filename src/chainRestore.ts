import type { FanStep } from './fanRestore';
import { rattleOnly } from './rt/execution';
import { recoveryPlannerEnabled, restoreBegin, restoreLift, restoreScale, restoreFinish } from './rt/recoverplan';
import { originalRay, originalConflict } from './originalWitness';
import * as exactInt from './rt/replayInteger';
import { witnessDirection } from './rt/radixcheck';
import type { Proposal } from './freePair';
import { exactQuotient, gcdInteger as gcd, multiplyInteger as mul } from './rt/extendedInteger';

// Dense indices immediately before this deletion. The verified pivot
// row imposes x = l*t and y = k*t. The child stores t at index y-1.
export type ChainStep = { row: number; x: number; y: number; l: bigint; k: bigint; column: bigint[] };

const input = 1n << 4096n, intermediate = 1n << 8192n, output = 1n << 16384n;
const fits = (x: bigint, bound: bigint) => typeof x === 'bigint' && -bound < x && x < bound;
function vector(v: bigint[], n: number, bound: bigint, nonnegative = false) {
  if (!Array.isArray(v) || v.length !== n) return false;
  for (const x of v) if (!fits(x,bound) || (nonnegative && x < 0n)) return false;
  return true;
}

function validBasis(basis: number[], m: number, n: number, steps: number) {
  if (!Array.isArray(basis) || basis.length !== m) return false;
  for (const [i,j] of basis.entries()) {
    if (!Number.isInteger(j) || j < 0 || j >= n+m || basis.indexOf(j) !== i) return false;
    if (j !== n+i && --steps < 0) return false;
  }
  return true;
}

// Both alternatives are homogeneous. Reduce an oversized vector only
// by a positive common divisor verified against every coordinate.
function compact(v: bigint[]) {
  if (v.every(x => fits(x,output))) return true;
  let d = 0n;
  for (const x of v) {
    d = gcd(d,x);
    if (d === 1n) return false;
  }
  if (d <= 1n) return false;
  for (let i = 0; i < v.length; i++) {
    const q = exactQuotient(v[i],d);
    if (q === undefined || !fits(q,output) || exactInt.mul(q, d) !== v[i]) return false;
    v[i] = q;
  }
  return true;
}

/** Undo a checked chain. A basis is still a proposal for the original
 * primal and dual verifier. Check any additional witness here as well. */
function referenceChainRestore(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    steps: readonly ChainStep[], result: Proposal): Proposal | undefined {
  if (!Array.isArray(A) || !Array.isArray(c) || !Array.isArray(steps) || !result ||
      !Number.isInteger(limit) || limit < 1 || limit > 16 ||
      !Number.isInteger(result.steps) || result.steps < 0 || !steps.length ||
      steps.length + result.steps > limit) return;
  const m = A.length, n = c.length, r = m-steps.length, s = n-steps.length;
  if (m > 24 || n > 32 || r < 1 || s < 1 || !vector(b,m,input,true) || !vector(c,n,input) ||
      !validBasis(result.basis,r,s,result.steps)) return;
  for (const row of A) if (!vector(row,n,input)) return;
  if (result.ray !== undefined && (result.conflict !== undefined || !vector(result.ray,s,output,true))) return;
  if (result.conflict !== undefined && !vector(result.conflict,r,output)) return;
  const basis = result.basis.slice();
  const ray = result.ray?.slice(), conflict = result.conflict?.slice();
  for (let i = steps.length-1; i >= 0; i--) {
    if (!steps[i]) return;
    const { row, x, y, k, l, column } = steps[i];
    const rows = m-i, cols = n-i;
    if (!Number.isInteger(row) || row < 0 || row >= rows ||
        !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= y || y >= cols ||
        !fits(k,intermediate) || !fits(l,intermediate) || k <= 0n || l <= 0n ||
        !vector(column,rows,intermediate) || !column[row]) return;

    // Artificial columns follow the physical ones in row order. Restore
    // both the deleted physical column and the missing artificial row.
    for (let h = 0; h < basis.length; h++) {
      const id = basis[h];
      if (id < cols-1) basis[h] = id < x ? id : id+1;
      else {
        const old = id-(cols-1);
        basis[h] = cols + (old < row ? old : old+1);
      }
    }
    basis.splice(row,0,x);
    if (ray) {
      const t = ray[y-1];
      ray[y-1] = mul(k,t);
      ray.splice(x,0,mul(l,t));
      if (!compact(ray)) return;
    }
    if (conflict) {
      // Make the x-column dual sum zero. Then k times the lifted y sum
      // equals |pivot| times the child sum. The deleted RHS is zero.
      const pivot = column[row], scale = pivot < 0n ? -pivot : pivot;
      conflict.splice(row,0,0n);
      const sum = witnessDirection(column,conflict);
      for (let h = 0; h < rows; h++) conflict[h] = mul(conflict[h],scale);
      conflict[row] = pivot < 0n ? sum : -sum;
      if (!compact(conflict)) return;
    }
  }

  const charge = steps.length + result.steps;
  if (!validBasis(basis,m,n,charge)) return;
  if (ray) {
    if (!originalRay(A,c,ray)) return;
    return { basis, steps: charge, ray };
  }
  if (conflict) {
    if (!originalConflict(A,b,n,conflict)) return;
    return { basis, steps: charge, conflict };
  }
  return { basis, steps: charge };
}

type Frame = { row: number; x: number; y: number; column: bigint[]; coefficients: bigint[] };
const sign = (x: bigint) => x === 0n ? 0 : x > 0n ? 1 : 2;

// Snapshot the dense data before entering Wasm. The coefficient classes
// travel with exactly the integers used by the arithmetic operations.
function freezeFrames(family: 0 | 1, entries: readonly (ChainStep | FanStep)[], rows: number) {
  const frames: Frame[] = [];
  for (let i = entries.length-1; i >= 0; i--) {
    const step = entries[i];
    if (!step) return;
    const {row,x,column} = step;
    if (!vector(column,rows-i,intermediate)) return;
    if (family === 0) {
      const {y,k,l} = step as ChainStep;
      if (!fits(k,intermediate) || !fits(l,intermediate)) return;
      frames.push({row,x,y,column:column.slice(),coefficients:[k,l]});
    } else {
      const {weights} = step as FanStep;
      if (!Array.isArray(weights) || weights.length > 31 || !vector(weights,weights.length,intermediate)) return;
      frames.push({row,x,y:0,column:column.slice(),coefficients:weights.slice()});
    }
  }
  return frames;
}

// The over-width bitmap describes coordinates, not a common divisor.
// The verifier chooses every GCD and exact division index, including
// the fan's skipped operand and its first quotient. One command per
// operation plus a terminal decision bounds a complete trace.
function rescale(op: number, position: number, v: bigint[]) {
  let wide = 0;
  for (let i = 0; i < v.length; i++) if (!fits(v[i],output)) wide |= 1 << i;
  let d = 0n, tag = 0;
  for (let cursor = 0; cursor <= 2*v.length; cursor++) {
    const next = restoreScale(op,position,v.length,cursor,wide >>> 0,tag);
    if (!next) return;
    const [what,i] = next;
    if (what === 0) return false;
    if (what === 1) return true;
    if (what === 2) {
      d = gcd(d,v[i]);
      tag = d === 0n ? 0 : d > 1n ? 2 : 1;
    } else {
      const q = exactQuotient(v[i],d);
      tag = Number(q !== undefined && fits(q,output) && exactInt.mul(q,d) === v[i]);
      if (q !== undefined) v[i] = q;
    }
  }
  return false;
}

function applyWitness(op: number, position: number, src: number, frame: Frame, v: bigint[]) {
  const {column,coefficients} = frame;
  if (op === 2) {
    const t = v[src];
    v[src] = mul(coefficients[0],t);
    v.splice(position,0,mul(coefficients[1],t));
  } else if (op === 3 || op === 4) {
    const factor = op === 4 ? -column[position] : column[position];
    v.splice(position,0,0n);
    const sum = witnessDirection(column,v);
    for (let i = 0; i < v.length; i++) v[i] = mul(v[i],factor);
    v[position] = op === 4 ? sum : -sum;
  } else if (op === 5) {
    v.splice(position,0,witnessDirection(coefficients,v));
  } else if (op === 6 || op === 7) {
    const others = column.filter((_,i) => i !== position);
    const sum = witnessDirection(others,v);
    v.splice(position,0,op === 7 ? sum : -sum);
  } else return false;
  return rescale(op,position,v);
}

// A null result means that a native call was unavailable. Only the
// isolated comparison build may then run its reference implementation.
// An ordinary rejected proposal is final in either mode.
export function nativeRestore(family: 0 | 1, A: bigint[][], b: bigint[], c: bigint[], limit: number,
    steps: readonly (ChainStep | FanStep)[], result: Proposal): Proposal | null | undefined {
  if (!recoveryPlannerEnabled()) return null;
  if (!Array.isArray(A) || A.length > 24 || !Array.isArray(c) || c.length > 32 ||
      !Array.isArray(steps) || steps.length > 16 || !result || !Array.isArray(result.basis) ||
      result.basis.length > 24 || !vector(b,A.length,input,true) || !vector(c,c.length,input)) return;
  const matrix: bigint[][] = [];
  for (const row of A) {
    if (!vector(row,c.length,input)) return;
    matrix.push(row.slice());
  }
  const frames = freezeFrames(family,steps,matrix.length);
  if (!frames) return;
  const rhs = b.slice(), costs = c.slice();
  const {ray,conflict} = result;
  let basis = result.basis.slice();
  if (ray !== undefined && (!Array.isArray(ray) || ray.length > 32 || !vector(ray,ray.length,output,true))) return;
  if (conflict !== undefined && !vector(conflict,basis.length,output)) return;
  const v = (ray ?? conflict)?.slice();
  const flags = Number(ray !== undefined) + 2*Number(conflict !== undefined);
  const start = restoreBegin(family,matrix.length,costs.length,limit,frames.length,result.steps,flags,basis);
  if (!start) return null;
  const [mode,cols,charge] = start;
  if (!mode || (ray !== undefined && v?.length !== cols)) return;
  let n = cols;
  for (const frame of frames) {
    const {row,x,y,column,coefficients} = frame;
    const pivot = column[row];
    if (typeof pivot !== 'bigint') return;
    const category = sign(pivot) + (pivot > 1n || pivot < -1n ? 2 : 0);
    const next = restoreLift(mode,n,row,x,y,category,basis,coefficients.map(sign));
    if (!next) return null;
    const [op,position,src,width] = next.packet;
    if (!op) return;
    basis = next.basis;
    n = width;
    if (op !== 1) {
      if (!v) return;
      const accepted = applyWitness(op,position,src,frame,v);
      if (accepted === undefined) return null;
      if (!accepted) return;
    }
  }
  const finish = restoreFinish(mode,n,charge,basis);
  if (finish === undefined) return null;
  if (finish === 1 && !v) return {basis,steps:charge};
  if (finish === 2 && ray && v && originalRay(matrix,costs,v)) return {basis,steps:charge,ray:v};
  if (finish === 3 && conflict && v && originalConflict(matrix,rhs,costs.length,v))
    return {basis,steps:charge,conflict:v};
}

export function chainRestore(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    steps: readonly ChainStep[], result: Proposal): Proposal | undefined {
  const proposal = nativeRestore(0,A,b,c,limit,steps,result);
  if (proposal !== null) return proposal;
  return rattleOnly ? undefined : referenceChainRestore(A,b,c,limit,steps,result);
}
