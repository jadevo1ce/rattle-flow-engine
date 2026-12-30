import * as exactInt from './replayInteger';
import { limbGcd, fullGcd } from './limbgcd';
import { limbExactDivide } from './limbdiv';
import { limbFuse } from './limbfuse';
import { legacyCalculation, rattleOnly } from './execution';
import type { ChainStep } from '../chainRestore';
import { withPivotPrices } from './pricepivot';
import { wasm } from './chainpivot.generated';
import { checkedPivots } from './pivotReceipt';
import { runtime } from './runtime';

const rt = runtime('chainpivot', wasm);
const bound = 1n << 4096n, lower = -bound;
const wide = 1n << 8192n, minimum = -wide;
const abs = (x: bigint) => x < 0n ? -x : x;
type Plan = { A: bigint[][]; b: bigint[]; c: bigint[]; steps: ChainStep[] };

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
  throw new Error('Invalid chain_pivot receipt');
}

// Independent comparison implementation. Unreachable in strict builds.
function replay(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | undefined {
  const rows = b.map((_,i) => i), cols = c.map((_,j) => j);
  const table = A.map(row => row.slice());
  table.push(c.slice());
  const steps: ChainStep[] = [];
  scan: while (steps.length < limit && rows.length > 1 && cols.length > 1) {
    for (let row = 0; row < rows.length; row++) {
      const h = rows[row];
      if (b[h]) continue;
      const pivot = table[h];
      let x = -1, y = -1;
      for (let j = 0; j < cols.length; j++) if (pivot[cols[j]]) {
        if (x < 0) x = j;
        else if (y < 0) y = j;
        else { y = -1; break; }
      }
      if (y < 0) continue;
      const u = cols[x], v = cols[y], a = pivot[u], d = pivot[v];
      if ((a < 0n) === (d < 0n)) continue;
      const g = exactInt.gcd(a,d);
      const l = exactInt.quot(abs(d), g), k = exactInt.quot(abs(a), g);
      steps.push({row,x,y,l,k,column:rows.map(i => table[i][u])});
      // The last row is the price vector. Use the same substitution as
      // in every equality, including the pivot row which becomes zero.
      for (let i = 0; i < table.length; i++) {
        const line = table[i];
        if (!line[u] && (!line[v] || k === 1n)) continue;
        const next = !line[v] && l === 1n ? line[u]
          : exactInt.fuse(l, line[u], k, line[v]);
        if (next === undefined) return;
        if (next <= minimum || next >= wide) return;
        line[u] = 0n;
        line[v] = next;
      }
      rows.splice(row,1);
      cols.splice(x,1);
      continue scan;
    }
    break;
  }

  if (!steps.length) return null;
  const compact = (i: number) => cols.map(j => table[i][j]);
  return {A:rows.map(compact), b:rows.map(i => b[i]), c:compact(A.length), steps};
}

// The first eligible pair depends only on sign, zero support and row
// order. Ask the narrow kernel for ONE step on this projection. Contract
// the actual limbs, then project again: cancellation changes the support.
// False means no usable kernel receipt. Undefined is the original width
// stop after a checked arithmetic result and must not spend another step.
function contract(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | false | undefined {
  const rows = A.map(row => row.slice()), rhs = b.slice(), price = c.slice();
  const steps: ChainStep[] = [];
  while (steps.length < limit && rows.length > 1 && price.length > 1) {
    const signs = rows.map(line => line.map(z => z < 0n ? -1n : z > 0n ? 1n : 0n));
    const selected = chainPivotPlan(signs,rhs,price.map(() => 0n),1);
    if (selected === undefined) return false;
    if (selected === null) break;
    const {row,x,y} = selected.steps[0], pivot = rows[row];
    const u = abs(pivot[x]), v = abs(pivot[y]);
    const g = limbGcd(u,v);
    if (!g) return false;
    const l = limbExactDivide(v,g), k = limbExactDivide(u,g);
    if (!l || !k) return false;
    // Divisibility alone would accept a proper divisor of the gcd.
    // Require the two returned scale factors to be relatively prime.
    // Use the isolated wide checker so checking coprimality cannot
    // consume another primary contraction or a division budget.
    if ((rattleOnly ? fullGcd(l,k) : exactInt.gcd(l,k)) !== 1n) return false;
    steps.push({row,x,y,l,k,column:rows.map(line => line[x])});
    rows.splice(row,1);
    rhs.splice(row,1);
    for (const line of [...rows,price]) {
      if (line[x] || line[y]) {
        const next = limbFuse(l,line[x],k,line[y]);
        if (next === undefined) return false;
        if (next <= minimum || next >= wide) return;
        line[y] = next;
      }
      line.splice(x,1);
    }
  }
  return steps.length ? {A:rows,b:rhs,c:price,steps} : null;
}

export function exactChainPlan(A: bigint[][], b: bigint[], c: bigint[], limit: number) {
  if (!valid(A,b,c,limit)) return;
  if (rt.enabled) {
    const plan = contract(A,b,c,limit);
    if (plan !== false) return plan;
  }
  // No certified contraction. Return a miss to the recovery scheduler
  // without entering the independent compatibility scan.
  if (rattleOnly) return;
  return legacyCalculation('rt.chainpivot.replay', () => replay(A,b,c,limit));
}

/** Null means the validated scan made no progress. Undefined asks the
 * caller to run the full-width scan without trusting a partial proposal. */
export function chainPivotPlan(A: bigint[][], b: bigint[], c: bigint[], limit: number): Plan | null | undefined {
  if (!rt.enabled || !valid(A,b,c,limit)) return;
  return rt.call(api => withPivotPrices(c,price => checkedPivots<ChainStep>(api,A,b,price,limit,{
    width: 32, invalid,
    pivot: (...args) => api.fn.chain_pivot(...args),
    review: (...args) => api.fn.chain_review(...args),
    check: (...args) => api.fn.chain_check(...args),
    restore({row,x,column,cols,trace}) {
      const y = cols.indexOf(trace.getUint32(8,true));
      if (y <= x) invalid();
      return {row,x,y,l:trace.getBigInt64(16,true),k:trace.getBigInt64(24,true),column};
    },
  })));
}
