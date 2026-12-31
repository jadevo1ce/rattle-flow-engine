import { chargePlan } from './certcontrol';
import { sparseTrial } from './certcontrol';
import { kernelFailureEpoch } from './runtime';
import { sparseWide } from './sparsewide';

const regular = 1n << 96n, extended = 1n << 78n;
type Budget = { operations: number; exhausted?: boolean; limits: { operations: number }; mixedRhs?: unknown };

// Only rational consumers opt in. The raw determinant API and partial
// elimination prefixes keep their existing order. A minor of dimension
// k <= n < 128 has at most k^k terms, each smaller than bound^k.
// Even n+1 products of two minors fit the 16384-bit intermediate cap
// in both width bands (OrdinaryBasis.narrow-width and extended-width).
export function ordinaryBasis(matrix: bigint[][], rhs: bigint[], budget: Budget, audit: boolean) {
  const n = matrix.length;
  if (budget.mixedRhs || budget.exhausted || n < 24 || n > 96 || rhs.length !== n) return;
  const bound = n <= 79 ? regular : extended, lower = -bound;
  const fits = (value: bigint) => typeof value === 'bigint' && lower < value && value < bound;
  const epoch = kernelFailureEpoch();
  const start = budget.operations, limit = budget.limits.operations;
  const end: number[] = [], index: number[] = [], values: bigint[] = [];
  const target = rhs.slice();
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    if (row?.length !== n || !fits(target[i])) return;
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (x === 0n) continue;
      if (!fits(x)) return;
      index.push(j);
      values.push(x);
    }
    end.push(index.length);
  }
  const charge = sparseTrial(n, index.length, start, limit, audit);
  if (!charge) return;
  // sparseWide checks the rank, growth bound, positive primitive tuple
  // and each original equation independently of the proposing solve.
  const result = sparseWide({ end, index, values }, target, 1n << 16384n);
  if (!result || epoch !== kernelFailureEpoch() || matrix.length !== n || rhs.length !== n) return;
  // Recheck the compressed input (including omitted zeros) after Wasm.
  for (let i = 0, k = 0; i < n; i++) {
    const row = matrix[i];
    if (row?.length !== n || target[i] !== rhs[i]) return;
    for (let j = 0; j < n; j++) {
      if (row[j] !== (k < end[i] && index[k] === j ? values[k++] : 0n)) return;
    }
    if (k !== end[i]) return;
  }
  if (budget.operations !== start || budget.limits.operations !== limit || budget.exhausted || budget.mixedRhs) return;
  budget.operations = chargePlan(start, limit, charge).total;
  return result;
}
