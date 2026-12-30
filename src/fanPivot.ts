import { fanRestore } from './fanRestore';
import type { Proposal } from './freePair';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { exactFanOrder, fanOrder } from './rt/fanorient';
import { exactFanPlan, fanPivotPlan } from './rt/fanpivot';
import { reduction, reductionOrder } from './rt/recoverplan';

type Child = (A: bigint[][], b: bigint[], c: bigint[], limit: number) => Proposal | undefined;
type Supports = (A: bigint[][], b: bigint[], c: bigint[]) => boolean;

/** The two-column pass supplies either the original table or a reduced
 * table still outside the child solver's limits. Charge each further row
 * against the remaining allowance before the sole child attempt. */
export function fanPivot(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    child: Child, supports: Supports): Proposal | undefined {
  const plan = reductionOrder('fan',limit,
    left => fanPivotPlan(A,b,c,left), left => exactFanPlan(A,b,c,left), supports);
  if (plan?.action !== reduction.child || !plan.table) return;
  const reduced = plan.table;
  // Reversing a zero-RHS equality can change the phase-I pivot order.
  // Use one orientation and one budget, with no retry after a decline.
  let planRows = fanOrder(reduced.A,reduced.b,reduced.c);
  if (!planRows) {
    if (rattleOnly) return;
    planRows = legacyCalculation('rt.fanorient.directions', () => exactFanOrder(reduced.A,reduced.b,reduced.c));
  }
  const flips = planRows?.some(Boolean) ? planRows : undefined;
  const matrix = flips ? reduced.A.map((row,i) => flips[i] ? row.map(x => -x) : row) : reduced.A;
  const result = child(matrix,reduced.b,reduced.c,plan.left);
  if (!result) return;
  if (!flips || result.conflict === undefined) return fanRestore(A,b,c,limit,reduced.steps,result);

  // A dual certificate is indexed by rows. Undo their signs before
  // restoring the deleted equations. Basis and ray coordinates keep
  // their original column order.
  const y = result.conflict;
  if (!Array.isArray(y) || y.length !== flips.length) return;
  for (const x of y) if (typeof x !== 'bigint') return;
  const conflict = y.map((x,i) => flips[i] ? -x : x);
  return fanRestore(A,b,c,limit,reduced.steps,{...result,conflict});
}
