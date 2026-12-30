import { solveFinite } from './finite-kernel';
import { flowKernelEnabled } from './flow-kernel';
import { finitePolicy } from './rt/frontier';
import { legacyCalculation, rattleOnly } from './rt/execution';

// A safe subdomain of A x = b, x >= 0, with integral recipe-group sums.
// Never replace integrality of a sum by integrality of every summand.
// A single remaining column with coefficient +/-1 in an integral row
// is itself integral (e.g. an inventory slack).
function numericPolicy(
  A: number[][], b: number[], c: number[], groups: number[][], budget: number,
) {
  const n = c.length;
  if (!n || n > 64 || !A.length || A.length > 128 || b.length !== A.length
    || !Number.isSafeInteger(budget) || budget <= 0) return;
  const small = (v: number) => Number.isInteger(v) && Math.abs(v) <= 65535;
  if (!b.every(small) || !c.every(small) || A.some(row => row.length !== n || !row.every(small))) return;
  const integral = new Set<number>();
  for (const group of groups) {
    if (group.some(j => !Number.isInteger(j) || j < 0 || j >= n)) return;
    if (group.length === 1) integral.add(group[0]);
  }
  while (integral.size < n) {
    const before = integral.size;
    for (const row of A) {
      let last = -1;
      for (let j = 0; j < n; j++) {
        if (!row[j] || integral.has(j)) continue;
        if (last >= 0) { last = -1; break; }
        last = j;
      }
      if (last >= 0 && Math.abs(row[last]) === 1) integral.add(last);
    }
    if (before === integral.size) return;
  }
  // A same-sign equation bounds each nonzero term independently. A missing
  // ceiling must trigger fallback, never an artificial cap on a real variable.
  const upper = c.map(() => Infinity);
  for (let i = 0; i < A.length; i++) {
    const row = A[i];
    if (!(b[i] >= 0 && row.every(v => v >= 0)) && !(b[i] <= 0 && row.every(v => v <= 0))) continue;
    for (let j = 0; j < n; j++) if (row[j]) upper[j] = Math.min(upper[j], Math.floor(b[i] / row[j]));
  }
  const spent = upper.reduce((product, cap) => product * (cap + 1), 1);
  if (spent > Math.min(4096, budget)) return;
  return { upper, spent };
}

export function finiteProposal(
  A: number[][], b: number[], c: number[], groups: number[][], budget: number,
) {
  if (!flowKernelEnabled) return;
  let plan = finitePolicy(A, b, c, groups, budget);
  // A completed rejection always hands the full budget to mixed search.
  // In a strict build a missing policy receipt does the same.
  if (plan === undefined) {
    if (rattleOnly) return;
    plan = legacyCalculation('integer.finitePolicy', () => numericPolicy(A, b, c, groups, budget));
  }
  if (!plan) return;
  const { upper, spent } = plan;
  const rows = A.map((coefficients, i) => ({ coefficients, low: b[i], high: b[i] }));
  const result = solveFinite({ upper, rows, goals: [c] }, spent);
  if (result?.status !== 'optimal') return;
  return { spent, x: result.counts, value: result.costs[0] };
}
