import { originalRay, originalConflict } from './originalWitness';
import { witnessDirection, witnessPoint, witnessSide } from './rt/radixcheck';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { multiplyInteger } from './rt/extendedInteger';
import { firstPair, freePairPlan } from './rt/freepair';
import type { widePivot } from './rt/widepivot';

export type Proposal = NonNullable<ReturnType<typeof widePivot>>;
export type Primal = (ids: number[], table: bigint[][], denominator: bigint) => void;
export type PivotChild = (A: bigint[][], b: bigint[], c: bigint[], limit: number,
  primal: Primal) => Proposal | undefined;
type Supports = (A: bigint[][], b: bigint[], c: bigint[]) => boolean;

const bound = 1n << 16384n, floor = -bound;
const within = (v: bigint) => typeof v === 'bigint' && v > floor && v < bound;

function validBasis(ids: number[], m: number, n: number) {
  if (!Array.isArray(ids) || ids.length !== m) return false;
  for (let i = 0; i < m; i++) {
    const j = ids[i];
    if (!Number.isInteger(j) || j < 0 || j >= n+m || ids.indexOf(j) !== i) return false;
  }
  return true;
}

/** Remove Lx + a(u-v) = b, with a > 0. The reduced objective is the
 * original times a, less the constant c[u]*b. Null leaves the original
 * budget intact. Once the child starts, failure consumes the attempt. */
export function freePair(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    child: PivotChild, supports: Supports): Proposal | null | undefined {
  const m = A.length, n = c.length;
  if (m < 2 || m > 12 || n < 3 || n > 20 || b.length !== m || (m <= 4 && n <= 8) ||
      !Number.isInteger(limit) || limit < 1 || limit > 16) return null;
  const plan = freePairPlan(A,c);
  // No child has run yet. A missing reduction can leave the original
  // system and full pivot allowance to the block kernel.
  if (plan === undefined && rattleOnly) return null;
  const pair = plan === undefined ? legacyCalculation('exactPivot.freePair', () => {
    const selected = firstPair(A,c);
    if (!selected) return null;
    const {row,u,v} = selected;
    const cost = c.map((x,j) => j === u || j === v ? 0n : A[row][u]*x - c[u]*A[row][j]);
    return { ...selected, cost };
  }) : plan;
  if (!pair) return null;
  const {row:i,u,v} = pair;
  const row = A[i], a = row[u];
  const cols = c.map((_,j) => j).filter(j => j !== u && j !== v);
  const rows = b.map((_,k) => k).filter(k => k !== i);
  const M = rows.map(k => cols.map(j => A[k][j]));
  const rhs = rows.map(k => b[k]);
  const cost = cols.map(j => pair.cost[j]);
  if (!supports(M,rhs,cost)) return null;

  // Only the final column of the child tableau is required. Check that
  // the reported point solves every retained equation in the source.
  let reports = 0;
  let point: { ids: number[]; side: number } | undefined;
  const primal: Primal = (ids,table,d) => {
    if (++reports !== 1 || !validBasis(ids,rows.length,cols.length) ||
        !within(d) || d <= 0n || !Array.isArray(table) || table.length !== rows.length) return;
    // Copy only the supported physical variables. Evaluate every original
    // residual before publishing the side of the eliminated free pair.
    const x = Array<bigint>(n).fill(0n);
    for (const [k,j] of ids.entries()) {
      if (!Array.isArray(table[k])) return;
      const value = table[k][rows.length+cols.length];
      if (!within(value) || value < 0n || (j >= cols.length && value !== 0n)) return;
      if (j < cols.length) x[cols[j]] = value;
    }
    const side = witnessPoint(A,b,x,d,i);
    if (side === 1 || side === 2) point = { ids:ids.slice(), side:side === 1 ? u : v };
  };
  const result = child(M,rhs,cost,limit-1,primal);
  if (!result || !validBasis(result.basis,rows.length,cols.length) ||
      !Number.isInteger(result.steps) || result.steps < 0 || result.steps >= limit) return;
  const steps = result.steps+1;
  const basis = b.map((_,k) => n+k);
  for (const [k,j] of result.basis.entries()) {
    basis[rows[k]] = j < cols.length ? cols[j] : n+rows[j-cols.length];
  }

  if (result.conflict !== undefined) {
    if (reports || result.ray !== undefined || !Array.isArray(result.conflict) ||
        result.conflict.length !== rows.length) return;
    const conflict = result.conflict.slice();
    conflict.splice(i,0,0n);
    for (const y of conflict) if (!within(y)) return;
    if (!originalConflict(A,b,n,conflict)) return;
    return { basis, steps, conflict };
  }
  if (!point || reports !== 1 || point.ids.some((j,k) => j !== result.basis[k])) return;
  basis[i] = point.side;
  if (result.ray === undefined) return { basis, steps };

  // The direction uses the homogeneous row. Its sign may differ from
  // the side used by the feasible point, even at a zero basic value.
  if (!Array.isArray(result.ray) || result.ray.length !== cols.length) return;
  const ray = c.map(() => 0n);
  for (const [k,x] of result.ray.entries()) {
    if (!within(x) || x < 0n) return;
    const j = cols[k];
    ray[j] = rattleOnly ? multiplyInteger(a,x) : a*x;
  }
  const r = witnessDirection(cols.map(j => row[j]),result.ray,true);
  if (witnessSide(r) === 1) ray[u] = r;
  else ray[v] = -r;
  if (!originalRay(A,c,ray)) return;
  return { basis, steps, ray };
}
