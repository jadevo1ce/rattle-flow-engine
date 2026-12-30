import { legacyCalculation, rattleOnly } from './rt/execution';
import { limbFaceRow } from './rt/faceLimb';
import { wideFace } from './rt/sparsewide';
import { compareRational, type SourceRational } from './rt/sourceArithmetic';
import { exactQuantity, type SourceTerms } from './exactQuantity';
import { integerLpRow, lpMin, type LpResult } from './lp';
import { faceLine } from './exactFaceLine';
import {
  faceBatch, faceInsert, faceObjective, faceRank, faceReduction, faceReply, faceReport, faceSupport,
} from './rt/faceplan';
import { faceBasis, faceBasisEnabled, faceQuery, reduceFaceRow } from './rt/facebasis';
import { compileSourceBalance } from './exact/sourceRational';
import { attachSourceBalance, extendMixedRow, mixedApproximation, mixedRightSides } from './rt/mixedLocks';

type Point = readonly (SourceRational | undefined)[];
type Endpoints = { lo: Point | null; hi: Point | null };
type Bound = { fixed: true } | { fixed: false; range: { min: number; max: number } };
type Project = (q: number[], source?: SourceTerms) => Bound | undefined;
const fixed = { fixed: true } as const;
// This identity is issued only by the full-rank command, never by
// a single constant projection or a wrapper around partial blocks.
const pointProject: Project = () => fixed;
export const isPointFace = (project: Project | undefined) => project === pointProject;
const zero = { numerator: '0', denominator: '1' };

function evaluate(q: number[], left: Point | null, right: Point | null, source?: SourceTerms, unordered = false): Bound | undefined {
  let a = left && exactQuantity(q, left, source), b = right && exactQuantity(q, right, source);
  if (a === undefined || b === undefined) return;
  const order = a && b ? compareRational(a, b) : null;
  if (rattleOnly) {
    const command = faceReport(order, unordered);
    if (command === 'fixed') return fixed;
    if (command === 'reverse') [a, b] = [b, a];
    else if (command !== 'forward') return;
  } else if (order !== null) {
    if (order === undefined || (order > 0 && !unordered)) return;
    if (order === 0) return fixed;
    if (order > 0) [a, b] = [b, a];
  }
  const min = a ? mixedApproximation(a) : -Infinity;
  const max = b ? mixedApproximation(b) : Infinity;
  if (min == null || max == null || min > max) return;
  return { fixed: false, range: { min, max } };
}

// A failed component has no certified point. Work on the product of the
// accepted components only. Padding its coordinates with zeros keeps the
// original column indices and exact lock identities. These zeros are never
// offered as a solution of a failed equation.
export function certifiedBlocks(A: number[][], b: number[], n: number, pinned: ReadonlySet<number>, result: LpResult) {
  const coverage = rattleOnly ? faceReply('coverage', result)
    : result.status !== 'optimal' ? 'reject' : result.optimalFaceCertificateComplete ? 'point' : 'partial';
  if (!result.exactValues) return;
  if (coverage === 'point') return certifiedFace(A, b, n, pinned, result.exactValues);
  if (coverage !== 'partial' || !result.unverifiedVariableIndices?.length) return;
  const missing = new Set(result.unverifiedVariableIndices);
  for (const j of missing) if (!Number.isInteger(j) || j < 0 || j >= n) return;
  const forced = new Set(result.forcedZeroIndices);
  const rows: number[][] = [], rhs: number[] = [];
  for (let i = 0; i < A.length; i++) {
    const row = A[i];
    if (rattleOnly) {
      const scope = faceSupport(row, missing, forced);
      if (!scope || scope === 'both') return;
      if (scope === 'selected') continue;
    } else if (row.some((a, j) => a && missing.has(j))) {
      // Only presolve zeros can bridge two otherwise disjoint blocks.
      // A reduced-cost pin or a zero in one representative cannot.
      if (row.some((a, j) => a && !missing.has(j) && !forced.has(j))) return;
      continue;
    }
    rows.push(row);
    rhs.push(b[i]);
  }
  const base = result.exactValues.slice();
  for (const j of missing) base[j] = zero;
  const project = certifiedFace(rows, rhs, n, new Set([...pinned, ...missing]), base);
  if (!project) return;
  return (q: number[], source?: SourceTerms) => {
    if (rattleOnly) {
      if (q.length !== n) return;
      const scope = faceSupport(q, missing, undefined, source);
      if (scope !== 'empty' && scope !== 'ordinary') return;
    } else for (const j of missing) if (q[j] !== 0 || source?.has(j)) return;
    return project(q, source);
  };
}

// Given a certified feasible point on A x = b, x >= 0 with all pins zero,
// the differences of any two points satisfy the homogeneous equations.
// Keep an echelon basis of these equations. A dependent row also has the
// correct RHS because the point satisfies every original row. Never infer
// dependence or uniqueness from the floating tableau of the display LP.
export function certifiedFace(
  A: number[][], b: number[], n: number, pinned: ReadonlySet<number>, base?: Point,
): Project | undefined {
  if (!Number.isSafeInteger(n) || n < 0 || A.length !== b.length || !b.every(Number.isFinite)
      || A.some(row => row.length !== n || !row.every(Number.isFinite))
      || [...pinned].some(j => !Number.isInteger(j) || j < 0 || j >= n)) return;
  const pinRows = () => Array.from(pinned, j => {
    const row = new Array<number>(n).fill(0);
    row[j] = 1;
    return row;
  });
  // Without the caller's certified point, first prove feasibility on *all*
  // equations, including dependent rows and pins. Neither full rank nor a
  // recession direction witnesses a nonempty face.
  if (!base) {
    const pins = pinRows();
    const seed = lpMin([...A, ...pins], [...b, ...pins.map(() => 0)], new Array<number>(n).fill(0),
      { certifyOptimalFace: true, retainExactPrimal: true });
    if (rattleOnly ? faceReply('seed', seed) !== 'point' : !seed.optimalFaceCertificateComplete) return;
    if (!seed.exactValues) return;
    base = seed.exactValues;
  }
  if (base.length !== n) return;
  const live = Array.from({ length: n }, (_, j) => j).filter(j => !pinned.has(j));
  const origins = mixedRightSides(A, b);
  const counter = { work: 0 };
  const read = (i: number) => origins.get(i)?.wide?.slice() ?? integerLpRow(A[i]);
  // Reading at most the number of live columns cannot pass the first
  // possible full-rank stop. Reuse those inputs on a wide retry.
  const batch: bigint[][] = [];
  const count = faceBasisEnabled() && faceBatch(n,live.length,A.length,rattleOnly);
  let overlap = rattleOnly;
  if (count) {
    const occupied = new Uint8Array(n);
    for (let i = 0; i < count; i++) {
      const row = read(i);
      if (!row || row.length !== n) return;
      batch.push(row);
      if (!overlap) {
        let first = true;
        for (const j of live) if (row[j]) {
          if (occupied[j]) { overlap = true; break; }
          if (first) { occupied[j] = 1; first = false; }
        }
      }
    }
  }
  const result = overlap && batch.length ? faceBasis(batch, pinned) : undefined;
  const basis = result?.pivots ?? new Map<number, bigint[]>();
  const selected = result?.selected ?? [];
  const wide = wideFace(n, live, basis, rattleOnly);
  const reduceWide = (row: bigint[]) => {
    if (rattleOnly) {
      if (row.length !== n) return false;
      const previous = counter.work;
      const initial = !basis.size;
      let command = faceReduction(0, initial, false);
      if (command === 'limb') {
        const normalized = limbFaceRow(row, pinned, live, basis, counter);
        if (normalized !== undefined) return normalized;
        command = faceReduction(1, initial, counter.work !== previous);
      }
      if (command !== 'wide') return false;
      if (wide?.(row, counter)) return true;
      const retry = faceReduction(2, initial, counter.work !== previous);
      if (!retry) return false;
      if (retry === 'limb') {
        const checked = limbFaceRow(row, pinned, live, basis, counter);
        if (checked !== undefined) return checked;
      } else if (!initial) {
        // This includes the first refused charged step. No second debit.
        return false;
      }
    } else if (wide?.(row, counter)) return true;
    return legacyCalculation('exactFace.reduceFaceRow',
      () => reduceFaceRow(row, pinned, live, basis, counter, n));
  };
  const classify = () => rattleOnly ? faceRank(live.length, basis.size)
    : legacyCalculation('exactFace.rank', () => basis.size === live.length ? 'fixed'
      : live.length === basis.size + 1 ? 'line' : 'general');
  const leading = (row: bigint[]) => rattleOnly ? faceInsert(row, pinned, basis)
    : legacyCalculation('exactFace.leading', () => {
      const column = row.findIndex(x => x !== 0n);
      return column < 0 ? null : { column, flip: row[column] < 0n };
    });
  counter.work = result?.work ?? 0;
  let rank = classify();
  if (!rank) return;
  for (let i = result?.rows.length ?? 0; i < A.length && rank !== 'fixed'; i++) {
    const row = batch[i] ?? read(i);
    if (!row || row.length !== n || !reduceWide(row)) return;
    const pivot = leading(row);
    if (pivot === undefined) return;
    if (!pivot) continue;
    const { column, flip } = pivot;
    if (flip) for (let k = column; k < n; k++) row[k] = -row[k];
    basis.set(column, row);
    selected.push(i);
    rank = classify();
    if (!rank) return;
  }
  if (rank === 'fixed') return pointProject;
  let query: ReturnType<typeof faceQuery> | null;
  function reduce(row: bigint[]) {
    if (faceBasisEnabled() && (rattleOnly || n >= 16) && row.length === n && basis.size) {
      const support = rattleOnly ? faceSupport(row, basis) : undefined;
      if (rattleOnly && !support) return false;
      if (rattleOnly ? support === 'selected' || support === 'both'
          : live.some(j => row[j] !== 0n && basis.has(j))) {
        if (query === undefined) query = faceQuery(n, pinned, basis) ?? null;
        if (query?.(row, counter)) return true;
      }
    }
    return reduceWide(row);
  }
  const line = rank === 'line' ? faceLine(live, basis, base) : undefined;
  // Two finite endpoints already bound every linear functional, even if
  // the extremizers are reversed in the user's units.
  if (line?.lo && line.hi) {
    const { lo, hi } = line;
    return (q, source) => evaluate(q, lo, hi, source, true);
  }

  // Preserve the original row objects, including exact RHS and wide source
  // coefficients. A numerical projection would lose their provenance.
  const rows = selected.map(i => A[i]), rhs = selected.map(i => b[i]);
  const pins = pinRows();
  rows.push(...pins);
  for (const _ of pins) rhs.push(0);
  const endpoints = new Map<string, Endpoints>();
  function minimum(cost: number[], sign: 1 | -1, wide?: bigint[]): Point | null | undefined {
    // If the positive common denominator is too wide for numeric costs,
    // introduce a signed value t=t+−t−. The extra equation binds t to the
    // exact source functional. Its two cost coefficients are exactly ±1.
    let c = sign > 0 ? cost : cost.map(x => -x);
    let matrix = rows, target = rhs;
    if (wide) {
      const lift = [...cost, -1, 1];
      attachSourceBalance(lift, [...wide, -wide[n]]);
      matrix = [...rows.map(row => extendMixedRow(row, [0, 0])), lift];
      target = [...rhs, 0];
      c = [...new Array<number>(n).fill(0), sign, -sign];
    }
    const result = lpMin(matrix, target, c, { certifyOptimalFace: true, retainExactPrimal: true });
    if (rattleOnly) {
      const command = faceReply('minimum', result);
      if (command === 'point') return result.exactValues;
      if (command === 'unbounded') return null;
      if (command !== 'ray') return;
    } else {
      if (result.status === 'optimal' && result.optimalFaceCertificateComplete) return result.exactValues;
      if (result.status !== 'unbounded') return;
      if (result.unboundedCertificateComplete) return null;
    }
    // A numerical ray is only a hint. Prove existence of a direction with
    // A d = 0, d >= 0 and c d = -1, preserving the wide equations.
    const locks = mixedRightSides(matrix, target);
    const homogeneous = matrix.map((values, i) => {
      const row = values.slice(), source = locks.get(i)?.wide;
      if (source) attachSourceBalance(row, source);
      return row;
    });
    const ray = lpMin([...homogeneous, c], [...matrix.map(() => 0), -1],
      new Array<number>(c.length).fill(0), { certifyOptimalFace: true });
    if (rattleOnly ? faceReply('ray', ray) === 'unbounded'
        : ray.status === 'optimal' && ray.optimalFaceCertificateComplete) return null;
  }
  return (q, source) => {
    const compiled = source?.size ? compileSourceBalance([...q, -1], source) : undefined;
    if (source?.size && !compiled) return;
    const wide = compiled?.kind === 'wide' ? compiled.coefficients : undefined;
    const cost = compiled?.kind === 'direct' ? compiled.row.slice(0, n) : q;
    const row = wide ? wide.slice(0, n) : integerLpRow(cost);
    if (!row || !reduce(row)) return;
    const residue = leading(row);
    if (residue === undefined) return;
    if (!residue) return fixed;
    // Two equal primitive residues differ only by positive scaling and
    // an affine constant. The same primal extremizers work for both.
    const reverse = residue.flip;
    const key = (reverse ? row.map(c => -c) : row).join(',');
    let pair = line ?? endpoints.get(key);
    if (!pair) {
      // Elimination has already removed the constant part on this face.
      // A thin residual (e.g. x−y fixed, q=x−y+2^-180 x) may be exactly
      // representable even though the source functional needs a wide lift.
      // Use its order for both searches, and q itself for the final values.
      const mode = rattleOnly ? faceObjective(row, !!wide)
        : !wide ? 'direct' : row.every(x => x > -(1n << 53n) && x < (1n << 53n)) ? 'residue' : 'lift';
      if (!mode) return;
      const objective = mode === 'residue' ? row.map(Number) : cost;
      const lift = mode === 'lift' ? wide : undefined;
      const lo = minimum(objective, 1, lift), hi = minimum(objective, -1, lift);
      if (lo === undefined || hi === undefined) return;
      pair = reverse ? { lo: hi, hi: lo } : { lo, hi };
      endpoints.set(key, pair);
    }
    return reverse ? evaluate(q, pair.hi, pair.lo, source) : evaluate(q, pair.lo, pair.hi, source);
  };
}
