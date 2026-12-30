import { legacyCalculation, rattleOnly } from './rt/execution';
import type { Proposal } from './freePair';
import { pinBasis } from './pinBasis';
import { exactPinPortsLift, exactPinPortsPlan, pinPortsLift, pinPortsPlan } from './rt/pinports';
import { pinAdmitted } from './rt/pinbasis';

/** Give a private column a temporary opposite column. The fixed and
 * core coordinates solved by pinBasis are unique, so a one-sided port
 * also has the same value at every original feasible point. Changing
 * its price adds a constant and preserves all original price differences. */
export function pinPorts(A: bigint[][], b: bigint[], c: bigint[], left: number): Proposal | undefined {
  const ready = pinAdmitted(A,b,c,left,true);
  if (ready === false) return;
  const plan = pinPortsPlan(A,left) ?? (rattleOnly ? undefined
    : legacyCalculation('pinPorts.plan', () => exactPinPortsPlan(A,left)));
  if (!ready || !plan) return;
  const m = b.length, n = c.length;
  const cost = c.slice(), rhs = b.slice();
  for (let i = 0; i < m; i++) if (plan[3*i]) {
    cost[plan[3*i]-1] = 1n;
    cost.push(1n);
  }

  // Orient the original column positively so a zero residual also
  // selects the original variable. Both sides of an equation change sign.
  const rows = A.map((row,i) => {
    const original = plan[3*i], flip = plan[3*i+1] === 2;
    const line = flip ? row.map(x => -x) : row.slice();
    if (flip) rhs[i] = -rhs[i];
    while (line.length < cost.length) line.push(0n);
    if (original) line[plan[3*i+2]-1] = -line[original-1];
    return line;
  });
  const result = pinBasis(rows,rhs,cost,left);
  if (!result) return;
  // Lifting only checks the proposed indices. It cannot select a basis.
  // Every temporary column must be nonbasic and therefore zero.
  // Without this check, its flow could mask a negative original value.
  const ok = pinPortsLift(plan,n,result.basis) ??
    (rattleOnly ? undefined : exactPinPortsLift(plan,n,result.basis));
  if (ok) return result;
}
