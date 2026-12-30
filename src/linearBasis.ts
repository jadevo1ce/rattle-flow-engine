import { legacyCalculation, rattleOnly } from './rt/execution';
import {
  lockedDirection, lockedOrientation, witnessAction, witnessGate, witnessRow, witnessTest,
} from './rt/recoverplan';
import { multiplyInteger } from './rt/extendedInteger';
import { witnessDirection } from './rt/radixcheck';
import { direction } from './rt/pivotcheck';
import { proposalRows } from './rt/rowplan';

type Matrix = readonly (readonly bigint[])[];

// This is a proposal only. Reduction modulo one integer can hide a
// nonzero minor. Neither an omitted row nor a short list proves anything
// about feasibility, rank over the reals or the sign of an objective.
export function basisProposal(rows: Matrix): number[] {
  if (!rows.length || !rows[0].length) return [];
  const selected = proposalRows(rows);
  if (selected) return selected;
  return legacyCalculation('lp.basisProposal', () => {
    const modulus = 2147483647n;
    const cols = rows[0].length;
    const keep: number[] = [], pivots: { i: number; row: bigint[] }[] = [];
    for (const [k,source] of rows.entries()) {
      const row = source.map(x => x % modulus);
      for (const { i, row: p } of pivots) {
        const c = row[i];
        if (!c) continue;
        for (let j = 0; j < cols; j++) row[j] = (row[j] * p[i] - c * p[j]) % modulus;
      }
      const i = row.findIndex(x => x !== 0n);
      if (i < 0) continue;
      keep.push(k);
      pivots.push({ i, row });
      if (keep.length === cols) break;
    }
    return keep;
  });
}

type Solve = (a: bigint[][], b: bigint[]) =>
  { numerators: bigint[]; denominator: bigint } | null | undefined;

// For a candidate row outside the basis, solve on selected columns,
// then test the dependence on *every* column. Only a zero left-hand side
// with a nonzero right-hand side contradicts the full system.
// A caller projecting out possible slacks can require an additional
// check on the complete original system before accepting a dependency.
export function equationWitness(
  A: Matrix, b: readonly bigint[], solve: Solve,
  accept?: ((weights: bigint[], target: bigint) => boolean) | { separate: (weights: bigint[]) => boolean },
): bigint[] | undefined {
  const m = A.length, n = A[0]?.length ?? 0;
  if (!m || b.length !== m || A.some(row => row.length !== n)) return;
  const rows = basisProposal(A);
  if (rows.length >= m) return;
  const columns = Array.from({length:n}, (_,j) => rows.map(i => A[i][j]));
  const selected = basisProposal(columns);
  if (selected.length !== rows.length) return;
  const matrix = selected.map(j => columns[j]);
  const used = new Uint8Array(m);
  for (const i of rows) used[i] = 1;
  let cursor = 0, accepted: bigint[] | undefined;
  for (;;) {
    const step = witnessRow(used,cursor,accepted !== undefined);
    if (!step || step.action === witnessAction.stop) return;
    if (step.action === witnessAction.accept) return accepted;
    const i = cursor;
    cursor = step.next;
    if (step.action === witnessAction.skip) continue;
    const coeff = solve(matrix, selected.map(j => A[i][j]));
    const prepare = witnessGate(0,coeff?.denominator,coeff?.numerators.length ?? 0,rows.length);
    if (prepare === undefined) return;
    if (!coeff || prepare !== witnessTest.prepare) continue;
    const weights = Array<bigint>(m).fill(0n);
    weights[i] = -coeff.denominator;
    rows.forEach((index, k) => { weights[index] = coeff.numerators[k]; });
    const target = witnessDirection(weights,b);
    const test = witnessGate(1,target,coeff.numerators.length,rows.length);
    if (test === undefined) return;
    // Check every column of the proposal first. A projected dependency
    // must still pass a second, independent check on all original columns.
    const dependent = test === witnessTest.verify && (rattleOnly
      ? direction(3,[b,...columns.map((_,j) => A.map(row => row[j]))],weights)
      : columns.every((_,j) => weights.reduce((s, w, k) => s + w*A[k][j], 0n) === 0n));
    if (typeof accept === 'object') {
      const action = lockedDirection(target, !!dependent);
      if (action === undefined) return;
      if (!dependent || action === lockedOrientation.reject) continue;
      const oriented = action === lockedOrientation.forward ? weights : weights.map(w => multiplyInteger(w, -1n));
      if (accept.separate(oriented)) accepted = oriented;
    } else if (dependent && (!accept || accept(weights, target))) accepted = weights;
  }
}
