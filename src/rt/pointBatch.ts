import type { GlobalModel, Polynomial, Rational } from '../globalTypes';
import { gcdInteger, multiplyInteger, quotientInteger } from './extendedInteger';
import { scaleWideSourceRow } from './sourceWide';
import { lexBatch } from './lexplan';
import { limbPanel } from './limbfuse';
import { batchScaleLimit, rootBatchCoefficients } from './rootbatch';

const limit = 1n << 16384n;

// Both range and point packets have positive denominators. In particular,
// the larger denominator is already the LCM if the smaller divides it.
export function commonUnit(a: bigint, b: bigint) {
  if (a === b || b === 1n) return a;
  if (a === 1n) return b;
  const g = gcdInteger(a,b);
  if (g === b) return a;
  if (g === a) return b;
  return multiplyInteger(a,quotientInteger(b,g));
}

export function scaledNumerator(x: Rational, unit: bigint) {
  if (!x.numerator || x.denominator === unit) return x.numerator;
  return multiplyInteger(x.numerator,quotientInteger(unit,x.denominator));
}

export function reducedValue(n: bigint, d: bigint): Rational {
  if (!n) return {numerator:0n,denominator:1n};
  const g = d === 1n || n === 1n || n === -1n ? 1n : gcdInteger(n,d);
  if (g === 1n) return {numerator:n,denominator:d};
  return {
    numerator:n === g ? 1n : n === -g ? -1n : quotientInteger(n,g),
    denominator:d === g ? 1n : quotientInteger(d,g),
  };
}

// Denominators of unused axes must not force a small row out of the ABI.
// A packet carries the implicit unit D and only the scales it references.
function packet(rows: readonly Polynomial[], point: readonly Rational[], cap: bigint, side?: 1 | 2) {
  const scales = Array<bigint>(point.length + 1).fill(0n);
  let peak = 1n;
  const axes: number[] = [];
  for (const row of rows) for (const t of row) {
    if (!t[0]) continue;
    for (let axis = side ?? 1; axis <= (side ?? 2); axis++) {
      const k = t[axis];
      if (k < 0 || scales[k+1]) continue;
      const b = point[k].denominator;
      if (b >= cap) return;
      if (b > peak) peak = b;
      axes.push(k+1);
      scales[k+1] = b;
    }
  }
  // For nested denominators (in particular dyadic grids), one of the
  // inputs is the LCM. Accept this hypothesis only if scale_factors
  // and multiply_rows certify every quotient and scaled numerator.
  const batch = axes.length >= 8 && axes.some(i => scales[i] !== peak)
    ? scaleWideSourceRow(axes.map(i => point[i-1]),peak)
    : undefined;
  let d = batch ? peak : 1n;
  if (!batch) for (const i of axes) {
    d = commonUnit(d,scales[i]);
    if (d >= cap) return;
  }
  scales[0] = d;
  for (let j = 0; j < axes.length; j++) {
    const i = axes[j], x = point[i-1];
    if (x.numerator <= -cap || x.numerator >= cap) return;
    const n = batch?.[j] ?? scaledNumerator(x,d);
    if (n <= -cap || n >= cap) return;
    scales[i] = n;
  }
  return scales;
}

// A single affine row can still have a denominator wider than a root
// packet, e.g. two constrained withdrawals. Its common scale is D, not D².
// limbPanel subtracts every term after the first, so negate those weights.
function linear(row: Polynomial, point: readonly Rational[]): Rational | undefined {
  if (!row.length || row.length > 193) return;
  const scales = packet([row],point,limit);
  if (!scales) return;
  const xs = row.map(([c],i) => i ? -c : c);
  const ys = row.map(([,i,j]) => scales[Math.max(i,j)+1]);
  const n = limbPanel(xs,ys,limit);
  if (n !== undefined) return { numerator:n, denominator:scales[0] };
}

// In x*y the LCM covering both coordinates may be too wide, even
// though the left and right factors admit separate scales L and R.
// Encode right-side constants as explicit R slots to keep all terms
// in the same units, including coefficients with two implicit units.
function quadratic(row: Polynomial, point: readonly Rational[]): Rational | undefined {
  const scales = packet([row],point,batchScaleLimit,1);
  const right = packet([row],point,batchScaleLimit,2);
  if (!scales || !right) return;
  const ids = new Map<number,number>();
  const terms: Polynomial = row.map(([c,i,j]) => {
    let id = ids.get(j);
    if (id === undefined) {
      id = scales.length-1;
      ids.set(j,id);
      scales.push(right[j+1]);
    }
    return [c,i,id] as const;
  });
  const values = rootBatchCoefficients([terms],scales,new Uint8Array(scales.length));
  if (values) return { numerator:values[0][0], denominator:multiplyInteger(scales[0],right[0]) };
}

/** Null means a checked violation. Undefined is a missing receipt. */
export function replayPointBlocks(model: Pick<GlobalModel,'constraints'|'objectives'>,
  point: readonly Rational[]): Rational[] | null | undefined {
  const rows = model.constraints.map(r => r.terms).concat(model.objectives ?? []);
  const results: Rational[] = [];
  function append(group: readonly Polynomial[]): boolean {
    const scales = packet(group,point,batchScaleLimit);
    if (!scales) {
      // Split only for representation capacity, never to bypass a failure.
      if (group.length === 1) {
        const row = group[0];
        const run = row.some(([,i,j]) => i >= 0 && j >= 0) ? quadratic : linear;
        const value = run(row,point);
        if (!value) return false;
        results.push(value);
        return true;
      }
      const half = group.length >>> 1;
      return append(group.slice(0,half)) && append(group.slice(half));
    }
    // No algebraic role is active. Every row lives in the constant slot.
    const values = rootBatchCoefficients(group,scales,new Uint8Array(scales.length));
    if (!values) return false;
    const d2 = multiplyInteger(scales[0],scales[0]);
    for (const [n] of values) results.push({ numerator:n,denominator:d2 });
    return true;
  }
  if (!rows.length || !append(rows)) return;
  if (model.constraints.length) {
    const verdict = lexBatch(model.constraints.map(({op},i) => {
      const n = results[i].numerator;
      return [op,n,n] as const;
    }),[],false);
    if (!verdict) return;
    if (!verdict.feasible) return null;
  }
  return results.slice(model.constraints.length).map(q => reducedValue(q.numerator,q.denominator));
}
