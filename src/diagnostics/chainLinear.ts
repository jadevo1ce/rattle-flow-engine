import { flowKernelEnabled } from '../flow-kernel';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import {
  divideRational, multiplyRational, rationalFromIntegers,
  rationalParts, subtractRational, type SourceRational,
} from '../rt/replayRational';
import { chainCoordinates, chainLinearPlan, exactChainLinearPlan } from '../rt/chainlinear';

import { rationalGcd, rationalFromIntegers as normalized } from '../rt/sourceArithmetic';
import { multiplyInteger, quotientInteger } from '../rt/extendedInteger';

const product = rattleOnly ? multiplyInteger : (a: bigint,b: bigint) => a*b;
const quotient = rattleOnly ? quotientInteger : (a: bigint,b: bigint) => a/b;

type Q = SourceRational;
const limit = 1n << 4096n;

// Clear denominators and divide by the positive content of the entire
// augmented row. Neither operation changes the equations or their rank.
function primitive(row: readonly Q[], width: number) {
  const parts = [];
  let scale = 1n;
  for (let j = 0; j < width; j++) {
    const part = rationalParts(row[j]);
    if (!part) return;
    const divisor = rationalGcd(scale,part.denominator);
    if (!divisor) return;
    scale = product(quotient(scale,divisor),part.denominator);
    if (scale >= limit) return;
    parts.push(part);
  }
  const integers = parts.map(p => product(p.numerator,quotient(scale,p.denominator)));
  let content = 0n;
  for (const x of integers) {
    const divisor = rationalGcd(content,x);
    if (divisor == null) return;
    content = divisor;
    if (content === 1n) break;
  }
  return content > 1n ? integers.map(x => quotient(x,content)) : integers;
}

// Compatibility reference only. Production row order and residuals are
// driven by the native scheduler in rt/chainlinear.
function residual(row: bigint[], values: Q[], start: number) {
  const n = row.length-1;
  let rhs = rationalFromIntegers(row[n]);
  for (let j = start; rhs && j < n; j++) {
    if (row[j] === 0n) continue;
    const a = rationalFromIntegers(row[j]);
    const term = a && multiplyRational(a,values[j]);
    rhs = term && subtractRational(rhs,term);
  }
  return rhs;
}

/** Solve only full column rank systems. Pivots are indices in the
 * original augmented equations and witness uniqueness of the result. */
export function chainLinear(rows: readonly (readonly Q[])[]): { values: Q[]; pivots: number[] } | undefined {
  if (!Array.isArray(rows)) return;
  const m = rows.length;
  if (m < 2 || m > 64) return;
  const input: bigint[][] = [];
  for (let i = 0; i < m; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) return;
    const width = row.length;
    if (width < 3 || width > 33 || width > m+1 || (i && width !== input[0].length)) return;
    const integers = primitive(row,width);
    if (!integers) return;
    input.push(integers);
  }
  const n = input[0].length-1;
  const plan = chainLinearPlan(input) ?? exactChainLinearPlan(input);
  if (!plan) return;
  if (flowKernelEnabled) {
    const result = chainCoordinates(input,plan);
    if (result !== false) return result;
  }
  return legacyCalculation('diagnostics.chainLinear.backsolve', () => {
    const { matrix, swaps } = plan;
    for (let i = n; i < matrix.length; i++) if (matrix[i][n] !== 0n) return;
    const order = input.map((_,i) => i);
    for (let i = 0; i < n; i++) {
      const r = swaps[i];
      [order[i],order[r]] = [order[r],order[i]];
    }
    const values: Q[] = [];
    for (let i = n-1; i >= 0; i--) {
      const row = matrix[i];
      const rhs = residual(row,values,i+1), pivot = rationalFromIntegers(row[i]);
      const value = rhs && pivot && divideRational(rhs,pivot);
      if (!value) return;
      values[i] = value;
    }
    for (const row of input) if (residual(row,values,0)?.numerator !== '0') return;
    return { values,pivots:order.slice(0,n) };
  });
}
