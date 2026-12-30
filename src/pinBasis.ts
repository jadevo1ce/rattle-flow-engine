import { legacyCalculation, rattleOnly } from './rt/execution';
import { pinSolve } from './rt/blockpivot';
import type { Proposal } from './freePair';
import { exactPinChoose, exactPinPlan, pinAdmitted, pinCharge, pinChoose, pinPlan } from './rt/pinbasis';

const abs = (x: bigint) => x < 0n ? -x : x;

/** Solve a square core of order at most two after substituting fixed
 * coordinates. Every other row has its own pair of opposite columns.
 * No iterative pivot is attempted if these checks fail. */
export function pinBasis(A: bigint[][], b: bigint[], c: bigint[], left: number): Proposal | undefined {
  const ready = pinAdmitted(A,b,c,left,false);
  if (ready === false) return;
  // This probe is optional. A missing structural receipt leaves the
  // original pivot budget intact for the next recovery strategy.
  const plan = pinPlan(A,left) ?? (rattleOnly ? undefined
    : legacyCalculation('pinBasis.plan', () => exactPinPlan(A,left)));
  if (!ready || !plan) return;
  const steps = pinCharge(A,c,plan);
  if (!steps) return;
  const packet = pinSolve(A,b,plan);
  const signs = packet === undefined
    ? legacyCalculation('pinBasis.cramer', () => compatibility(A,b,plan))
    : packet;
  if (!signs) return;
  const basis = pinChoose(plan,signs) ?? (rattleOnly ? undefined
    : legacyCalculation('pinBasis.choose', () => exactPinChoose(plan,signs)));
  if (basis) return {basis,steps};
}

function compatibility(A: bigint[][], b: bigint[], plan: Uint8Array) {
  const m = b.length, n = plan.length-3*m;
  const rows: number[] = [], cols: number[] = [];
  let scale = 1n;
  for (let j = 0; j < n; j++) if (!plan[3*m+j]) cols.push(j);
  for (let i = 0; i < m; i++) {
    const kind = plan[3*i], f = plan[3*i+1]-1;
    if (!kind) rows.push(i);
    else if (kind === 1) scale *= abs(A[i][f]);
  }

  const values = Array<bigint>(n).fill(0n);
  for (let i = 0; i < m; i++) if (plan[3*i] === 1) {
    const j = plan[3*i+1]-1;
    values[j] = b[i]*(scale/A[i][j]);
  }
  function residual(i: number) {
    let r = scale*b[i];
    for (let j = 0; j < n; j++) if (values[j] && A[i][j]) r -= A[i][j]*values[j];
    return r;
  }

  // The fixed block is diagonal. Cramer's rule on the remaining core
  // only needs its determinant and up to two column replacements.
  if (rows.length) {
    const [i,k] = rows, [x,y] = cols;
    let det = A[i][x], tx = residual(i), ty = 0n;
    if (rows.length === 2) {
      const s = residual(k);
      ty = det*s - A[k][x]*tx;
      tx = A[k][y]*tx - A[i][y]*s;
      det = det*A[k][y] - A[i][y]*A[k][x];
    }
    if (!det) return;
    const factor = abs(det);
    scale *= factor;
    for (let j = 0; j < n; j++) values[j] *= factor;
    values[x] = det < 0n ? -tx : tx;
    if (rows.length === 2) values[y] = det < 0n ? -ty : ty;
  }
  if (values.some(x => x < 0n)) return;

  // A selected port has value r/(scale*A[i][j]) >= 0. Each selected
  // column occurs only in its own row, so this completes a nonsingular
  // basis. At zero choose the positive column. The LP verifier still
  // certifies the restored basis against the original equations.
  const signs = new Uint8Array(m);
  for (let i = 0; i < m; i++) if (plan[3*i] === 2) {
    const r = residual(i);
    signs[i] = r < 0n ? 2 : r > 0n ? 1 : 0;
  }
  return signs;
}
