import { chainRestore } from './chainRestore';
import { fanPivot } from './fanPivot';
import type { Proposal } from './freePair';
import { chainPivotPlan, exactChainPlan } from './rt/chainpivot';
import { reduction, reductionOrder } from './rt/recoverplan';

type Child = (A: bigint[][], b: bigint[], c: bigint[], limit: number) => Proposal | undefined;
type Supports = (A: bigint[][], b: bigint[], c: bigint[]) => boolean;

/** Contract zero-RHS pairs before the sole child attempt. Each eliminated
 * equality costs one pivot, even when the child needs no further exchanges. */
export function chainPivot(A: bigint[][], b: bigint[], c: bigint[], limit: number,
    child: Child, supports: Supports): Proposal | undefined {
  const plan = reductionOrder('chain',limit,
    left => chainPivotPlan(A,b,c,left), left => exactChainPlan(A,b,c,left), supports);
  if (!plan) return;
  const { action, left, table: reduced } = plan;
  if (action === reduction.fan && reduced === null) return fanPivot(A,b,c,left,child,supports);
  if (!reduced) return;
  const result = action === reduction.child ? child(reduced.A,reduced.b,reduced.c,left)
    : action === reduction.fan ? fanPivot(reduced.A,reduced.b,reduced.c,left,child,supports) : undefined;
  if (result) return chainRestore(A,b,c,limit,reduced.steps,result);
}
