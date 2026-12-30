import type { LinSol } from '../linsolve';
import { decodeLpRows, packedSeparation } from './dyads';
import { limitFraction, roundShift } from './dyadshift';
import { exactResidual } from './exactbasis';
import { proposalRows } from './rowplan';
import { roundRational } from './qround';
import { withThermalKernels } from './runtime';
import { wordCheckBatch, type WordRelation } from './wordcheck';
import { sparseWide } from './sparsewide';

const limit = 1n << 16384n;

// A tiny nonzero inlet can carry the entire temperature signal. If a
// thresholded sweep discarded it, require evidence in the original binary64
// equations for either a conflict or a fixed temperature. A separator can
// only confirm a conflict, never authorize a candidate temperature.
export function verifyThermalConflict(A: number[][], b: number[], n: number,
    candidate: LinSol): LinSol | undefined {
  const m = A.length;
  if (!n || m > 96 || (m !== n && (candidate.consistent || m !== n + 1))) return;
  const rows = packedSeparation(A, b, n, { operations: 0 }, undefined, m * (n + 2), limit);
  if (!rows) return;

  // Each packed row is its full original equation times a positive
  // power of two. For a square system require a unique solution. With
  // one extra equation, request a separator Aᵀy = 0, bᵀy = 1 instead.
  const primal = m === n;
  const end: number[] = [], index: number[] = [], values: bigint[] = [], rhs: bigint[] = [];
  for (let i = 0; i < m; i++) {
    for (let j = 0; j < m; j++) {
      const c = primal ? rows[i][j] : rows[j][i];
      if (c) { index.push(j); values.push(c); }
    }
    end.push(index.length);
    rhs.push(primal ? rows[i][n] : i === n ? 1n : 0n);
  }
  // sparseWide verifies rank, a positive primitive denominator and
  // every integer equation independently of the mutable Wasm workspace.
  const answer = sparseWide({end,index,values}, rhs, limit);
  if (!answer) return;
  if (!primal) return candidate;

  // A declined optional repair cannot poison the primary arithmetic
  // needed to check a different component.
  return withThermalKernels(() => project(answer.numerators, answer.denominator));
}

// The point can be published only if 1/d, the original unscaled
// numerators and the coordinates n/d all have an exact binary64 image.
// Retain the unscaled check even when the quotient is finite. A
// nearest-even proposal alone cannot certify any of these identities.
function project(numerators: readonly bigint[], d: bigint): LinSol | undefined {
  const input: [bigint,bigint][] = [[1n,d]];
  for (const n of numerators) input.push([n,1n]);
  const first = input.length;
  for (const n of numerators) input.push([n,d]);
  const values: number[] = [];
  for (const [n,q] of input) {
    const x = roundRational(n,q);
    if (x === undefined || !Number.isFinite(x)) return;
    values.push(x);
  }

  // Decode the published words independently. Require p*q - n*r = 0
  // for every decoded p/r and original n/q, including rounded zeros.
  const decoded = decodeLpRows([values])?.[0];
  if (!decoded || decoded.length !== input.length) return;
  const evidence: WordRelation[] = [];
  for (let i = 0; i < input.length; i++) {
    const [n,q] = input[i], part = decoded[i];
    const x = limitFraction(part.coefficient, part.exponent);
    if (!x) return;
    evidence.push([x.numerator,q,-n,x.denominator,0n]);
  }
  if (wordCheckBatch(evidence) !== true) return;
  return { consistent: true, particular: values.slice(first), nullspace: [] };
}

// The floating sweep is a required receipt, not rank evidence. Even with
// no skipped multiplier, rounding an intermediate product can create a
// spurious zero pivot. All decisions here use the original dyadic rows.
export function verifyDenseLinear(A: number[][], b: number[], n: number, lossless: boolean): LinSol | undefined {
  const m = A.length;
  const axes = Array.from({length:n}, (_,j) => j);
  const rows = m && n ? packedSeparation(A, b, n, { operations: 0 }, undefined, m * (n + 2), limit) : [];
  if (!rows) return;
  const columns = axes.map(j => rows.map(row => row[j]));
  const pivots = m && n ? proposalRows(columns) : [];
  if (!pivots) return;
  const selected = pivots.length ? proposalRows(rows.map(row => pivots.map(j => row[j]))) : [];
  if (!selected || selected.length !== pivots.length) return;
  if (!pivots.length) {
    const first = columns.findIndex(column => column.some(x => x !== 0n));
    if (first < 0) {
      const consistent = b.every(x => x === 0);
      return { consistent, particular:axes.map(() => 0),
        nullspace:consistent ? axes.map(j => axes.map(k => +(j === k))) : [] };
    }
    pivots.push(first);
    selected.push(columns[first].findIndex(x => x !== 0n));
  }
  // A column may vanish modulo the proposal prime but not over Q.
  // A nonzero residual on an omitted row gives a strictly larger
  // candidate minor. Verify its rank from scratch before proceeding.
  while (pivots.length <= 96) {
    const result = verifyMinor(rows, axes, columns, pivots, selected, lossless);
    if (!result || 'consistent' in result) return result;
    pivots.push(result.column);
    selected.push(result.row);
  }
}

function verifyMinor(rows: bigint[][], axes: number[], columns: bigint[][],
    pivots: number[], selected: number[], lossless: boolean):
    LinSol | {column:number; row:number} | undefined {
  const n = axes.length;
  const basis = pivots.map(j => columns[j]);
  const omitted = rows.map((_,i) => i).filter(i => !selected.includes(i));
  const end: number[] = [], index: number[] = [], values: bigint[] = [];
  for (const i of selected) {
    for (let k = 0; k < basis.length; k++) {
      const c = basis[k][i];
      if (c) { index.push(k); values.push(c); }
    }
    end.push(index.length);
  }

  // Modular row selection only proposes a minor. sparseWide certifies
  // its rank and all selected equations. exactResidual independently
  // checks each omitted row against the same rational solution.
  const budget = { operations:0 };
  const solve = (rhs: bigint[]) => {
    const answer = sparseWide({end,index,values}, selected.map(i => rhs[i]), limit);
    if (!answer) return;
    let mismatch: number | undefined;
    for (const i of omitted) {
      const residual = exactResidual(basis, i, rhs[i], answer, budget, Number.MAX_SAFE_INTEGER, limit);
      if (residual === undefined) return;
      if (residual !== 0n) { mismatch = i; break; }
    }
    const numerators = axes.map((): bigint => 0n);
    for (let k = 0; k < basis.length; k++) numerators[pivots[k]] = answer.numerators[k];
    return { mismatch, numerators, denominator:answer.denominator };
  };

  // Each free column has a distinct unit coordinate. Together with
  // the nonsingular minor this proves the complete nullspace and
  // prevents a missed modular pivot from turning a variable into a pin.
  const directions: { numerators: bigint[]; denominator: bigint }[] = [];
  for (const j of axes) if (!pivots.includes(j)) {
    const direction = solve(columns[j].map(c => -c));
    if (!direction) return;
    if (direction.mismatch !== undefined) return { column:j, row:direction.mismatch };
    direction.numerators[j] = direction.denominator;
    directions.push(direction);
  }
  const point = solve(rows.map(row => row[n]));
  if (!point) return;
  // Every point satisfying the selected equations differs from this
  // one by the directions above. None can change a nonzero residual.
  if (point.mismatch !== undefined) return { consistent:false, particular:axes.map(() => 0), nullspace:[] };
  return withThermalKernels(() => {
    const particular = lossless
      ? project(point.numerators, point.denominator)?.particular
      : display(point.numerators, point.denominator);
    if (!particular) return;
    const nullspace: number[][] = [];
    for (const direction of directions) {
      const vector = display(direction.numerators, direction.denominator, true);
      if (!vector) return;
      nullspace.push(vector);
    }
    return { consistent:true, particular, nullspace };
  });
}

// Nearest-even coordinates may be inexact, but rounding a nonzero
// direction to zero would change which coordinates are determined.
function display(numerators: bigint[], d: bigint, direction = false): number[] | undefined {
  const values: number[] = [];
  for (const n of numerators) {
    const x = roundRational(n, d);
    if (x === undefined) return;
    if (!Number.isFinite(x) || (x === 0 && n !== 0n)) {
      if (!direction) return;
      // A kernel direction admits any common positive scale. Sparse
      // cells have at most 1280 bits, so dividing every numerator by
      // 2^512 puts all nonzero coordinates strictly inside binary64.
      const scale = roundShift(1n, 512);
      return scale ? display(numerators, scale) : undefined;
    }
    if (n === 0n && x !== 0) return;
    values.push(x);
  }
  return values;
}
