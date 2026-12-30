import * as exactInt from './replayInteger';
import { limbFuse } from './limbfuse';
import { legacyCalculation, rattleOnly } from './execution';
import type { FanStep } from '../fanRestore';
import { withPivotPrices } from './pricepivot';
import { wasm } from './fanpivot.generated';
import { checkedPivots } from './pivotReceipt';
import { runtime } from './runtime';

const rt = runtime('fanpivot', wasm);
const bound = 1n << 4096n, lower = -bound;
const wide = 1n << 8192n, minimum = -wide;
type Plan = { A: bigint[][]; b: bigint[]; c: bigint[]; steps: FanStep[] };

function valid(A: bigint[][], b: bigint[], c: bigint[], limit: number) {
  if (!Array.isArray(A) || !Array.isArray(b) || !Array.isArray(c) ||
      A.length < 1 || A.length > 24 || c.length < 1 || c.length > 32 || A.length !== b.length ||
      !Number.isInteger(limit) || limit < 0 || limit > 16) return false;
  for (const d of b) if (typeof d !== 'bigint' || d < 0n || d >= bound) return false;
  for (let i = 0; i <= A.length; i++) {
    const row = i === A.length ? c : A[i];
    if (!Array.isArray(row) || row.length !== c.length) return false;
    for (const x of row) if (typeof x !== 'bigint' || x <= lower || x >= bound) return false;
  }
  return true;
}

function invalid(): never {
  throw new Error('Invalid fan_pivot receipt');
}

// Independent comparison implementation. Unreachable in strict builds.
// A row with at least three nonzeros has at most one isolated sign.
// Markowitz counts only constraint rows. Ties keep the earlier row.
function select(table: bigint[][], b: bigint[], rows: number[], cols: number[]) {
  let best: { row: number; x: number; score: number } | undefined;
  for (let row = 0; row < rows.length; row++) {
    const h = rows[row];
    if (b[h]) continue;
    const line = table[h];
    let pos = 0, neg = 0, p = -1, q = -1;
    for (let j = 0; j < cols.length; j++) {
      const z = line[cols[j]];
      if (!z) continue;
      if (z > 0n) { pos++; p = j; }
      else { neg++; q = j; }
    }
    if (pos+neg < 3 || (pos !== 1 && neg !== 1)) continue;
    const x = pos === 1 ? p : q, col = cols[x];
    if (line[col] !== 1n && line[col] !== -1n) continue;
    let count = 0;
    for (const i of rows) if (table[i][col]) count++;
    const score = (count-1)*(pos+neg-1);
    if (!best || score < best.score) best = {row,x,score};
  }
  return best;
}

function replay(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | undefined {
  const rows = b.map((_,i) => i), cols = c.map((_,j) => j);
  const table = A.map(row => row.slice());
  table.push(c.slice());
  const steps: FanStep[] = [];
  while (steps.length < limit && rows.length > 1 && cols.length > 1) {
    const next = select(table,b,rows,cols);
    if (!next) break;
    const {row,x} = next;
    const h = rows[row], u = cols[x], pivot = table[h];
    const column = rows.map(i => table[i][u]);
    cols.splice(x,1);
    rows.splice(row,1);
    const weights = cols.map(j => pivot[u] < 0n ? pivot[j] : -pivot[j]);
    steps.push({row,x,column,weights});

    // Substitute x = sum(weights[j]*z[j]) in every row and the price
    // vector. In the pivot row the same operation gives exact zeros.
    for (let i = 0; i < table.length; i++) {
      const line = table[i], a = line[u];
      if (!a) continue;
      for (let j = 0; j < cols.length; j++) if (weights[j]) {
        const v = cols[j];
        const z = !line[v] && weights[j] === 1n ? a : exactInt.fuse(line[v], 1n, a, weights[j]);
        if (z === undefined) return;
        if (z <= minimum || z >= wide) return;
        line[v] = z;
      }
      line[u] = 0n;
    }
  }
  if (!steps.length) return null;
  const compact = (i: number) => cols.map(j => table[i][j]);
  return {A:rows.map(compact), b:rows.map(i => b[i]), c:compact(A.length), steps};
}

// A single Markowitz choice uses only sign, support and unit magnitude.
// Project to {-2,-1,0,1,2} and pass limit=1. Project the actual updated
// coefficients before the next choice, never the narrow substitutions.
// False requests compatibility recovery. Undefined is a checked width stop.
function contract(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | false | undefined {
  const rows = A.map(row => row.slice()), rhs = b.slice(), price = c.slice();
  const steps: FanStep[] = [];
  while (steps.length < limit && rows.length > 1 && price.length > 1) {
    const signs = rows.map(line => line.map(z => z < -1n ? -2n : z > 1n ? 2n : z));
    const selected = fanPivotPlan(signs,rhs,price.map(() => 0n),1);
    if (selected === undefined) return false;
    if (selected === null) break;
    const {row,x} = selected.steps[0], pivot = rows[row];
    // Every other nonzero has sign opposite the selected unit.
    const weights = pivot.map(z => z < 0n ? -z : z);
    weights.splice(x,1);
    steps.push({row,x,column:rows.map(line => line[x]),weights});
    rows.splice(row,1);
    rhs.splice(row,1);
    for (const line of [...rows,price]) {
      const a = line[x];
      line.splice(x,1);
      if (!a) continue;
      for (let j = 0; j < line.length; j++) if (weights[j]) {
        const z = limbFuse(a,weights[j],1n,line[j]);
        if (z === undefined) return false;
        if (z <= minimum || z >= wide) return;
        line[j] = z;
      }
    }
  }
  return steps.length ? {A:rows,b:rhs,c:price,steps} : null;
}

export function exactFanPlan(A: bigint[][], b: bigint[], c: bigint[], limit: number) {
  if (!valid(A,b,c,limit)) return;
  if (rt.enabled) {
    const plan = contract(A,b,c,limit);
    if (plan !== false) return plan;
  }
  // No certified contraction. Return a miss to the recovery scheduler
  // without entering the independent compatibility scan.
  if (rattleOnly) return;
  return legacyCalculation('rt.fanpivot.replay', () => replay(A,b,c,limit));
}

/** Null means a complete scan found no row. Undefined asks for a fresh
 * BigInt scan, discarding the entire in-place buffer on any decline. */
export function fanPivotPlan(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | undefined {
  if (!rt.enabled || !valid(A,b,c,limit)) return;
  return rt.call(api => withPivotPrices(c,price => checkedPivots<FanStep>(api,A,b,price,limit,{
    width: 16, invalid,
    pivot: (...args) => api.fn.fan_pivot(...args),
    review: (...args) => api.fn.fan_review(...args),
    check: (...args) => api.fn.fan_check(...args),
    restore({row,x,column,source,cols,at}) {
      // A verified isolated unit has only opposite-signed siblings.
      // Transfer their magnitudes in surviving physical-column order.
      const weights = cols.map(j => {
        const z = at(source,j);
        return z < 0n ? -z : z;
      });
      weights.splice(x,1);
      return {row,x,column,weights};
    },
  })));
}
