import type { ComponentResult, ComputationGraph } from '../contract';
import { orderWindow } from './activity';
import { rattleOnly } from './execution';
import { type OrderWitness, verifyOrderWitness, withWitnessKernels } from './orderWitness';
import { orderProjection, orderProjectionIntact } from './orderProjection';
import { certifyOrderSlice, orderRankLimit } from './orderSlice';
import { kernelFailureEpoch, withOrderKernels } from './runtime';

// This optional proof can only waive the extra import ambiguity mask.
// The main solve already supplied a complete point and its receipts.
export function certifyOrder(graph: ComputationGraph, result: ComponentResult, witness?: OrderWitness): boolean | undefined {
  const complete = result.status === 'determined' && result.verification?.complete === true
    && result.integerSearch?.complete === true;
  if (!rattleOnly || !complete) return false;
  const epoch = kernelFailureEpoch();
  const projection = witness
    ? withWitnessKernels(witness, () => orderProjection(graph, result, witness))
    : withOrderKernels(() => orderProjection(graph, result));
  if (kernelFailureEpoch() !== epoch) return;
  if (!projection) return false;
  const { models, dims, ranks, rows } = projection;
  const ready = Number.isSafeInteger(ranks) && ranks > 0 && ranks <= orderRankLimit
    && Array.isArray(models) && models.length === 2 * dims;
  // The projection emits both open sides of every integer coordinate,
  // in order. A missing cut must never count as an empty box.
  let verified = 0;
  const proven = orderWindow(projection, complete, ready, index => {
    if (index !== verified || !Object.hasOwn(models, index)) return;
    const model = models[index];
    if (model?.variables.length !== dims || model.constraints.length !== rows) return;
    const empty = certifyOrderSlice(model, projection, index);
    if (empty === true) verified++;
    return empty;
  });
  if (proven === true && (verified !== 2 * dims || verified !== models.length)) return;
  if (orderProjectionIntact(projection) && (!witness || verifyOrderWitness(witness,graph,result))
      && kernelFailureEpoch() === epoch) return proven;
}
