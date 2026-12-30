import type { Boundary, Graph } from '../linsolve';
import { fixedMaterialDeficit } from '../rt/amounts';
import { countGapPlan, wideCountGap } from '../rt/countgap';
import { rattleOnly } from '../rt/execution';
import * as replay from '../rt/replayRational';
import { kernelFailureEpoch, withRepairKernels } from '../rt/runtime';
import {
  compareRational, divideRational, multiplyRational, rationalFromNumber, rationalParts,
} from '../rt/sourceArithmetic';
import { boundaryRow, localRows, rates, type Options } from './countGap';

// With one active delivery, the LP slack is n*R-D. 'all' fixes that
// slack to zero. Never turn an unpinned outlet into an equality, or
// infer its exact quantity from the number displayed by the canvas.
function delivery(b: Boundary, exact: boolean) {
  if (!exact || b.authoredLimit !== true || !b.exactLimit || b.minExport == null
      || (b.surplusPolicy != null && b.surplusPolicy !== 'all' && b.surplusPolicy !== 'hold')) return;
  const row = boundaryRow({ ...b, surplusPolicy: undefined }, exact);
  if (row && !row.supply) return { ...row, limit:b.exactLimit, all:b.surplusPolicy === 'all' };
}

function excluded(graph: Graph, options: Options): boolean {
  const data = localRows(graph,options,delivery,1);
  if (!data) return false;
  for (const [key,row] of data.rows) {
    if (row.terms.length !== 1 || data.legacy.has(key)) continue;
    const {driver,recipe} = row.terms[0];
    if (driver.discrete !== true || driver.fixedCount != null || driver.exactFixedCount != null
        || driver.sourceCountUnavailable || driver.recipes.length !== 1 || !options.canvasProcessIds.has(driver.id)
        || !Object.getOwnPropertyDescriptor(recipe.rates,key)?.enumerable
        || recipe.projectionRates?.[key] != null) continue;
    const k = driver.capCount;
    if (k == null ? !row.all : !Number.isSafeInteger(k) || k < 0) continue;
    const rate = rates(key,row.terms,false,true)?.[0];
    if (!rate || !(recipe.rates[key] > 0)) continue;
    const count = divideRational(row.amount,rate);
    const parts = count && rationalParts(count);
    if (!count || !parts || parts.numerator <= 0n) continue;
    // Check the quotient against the original signed pin with a
    // second arithmetic path before using a local exclusion.
    const amount = replay.multiplyRational(count,rate);
    const signed = amount && replay.negateRational(amount);
    if (!signed || replay.compareRational(signed,row.limit) !== 0) continue;
    if (k != null) {
      const cap = rationalFromNumber(k);
      if (cap && compareRational(count,cap) === 1) {
        const net = multiplyRational(cap,rate);
        if (net && fixedMaterialDeficit(net,row.limit) === true) return true;
      }
    }
    if (row.all) {
      const {numerator:p,denominator:q} = parts;
      const gap = countGapPlan(p,q,p,q) ?? wideCountGap(p,q,p,q);
      if (gap?.code === 3) return true;
    }
  }
  return false;
}

// Only a negative filter on an already charged repair trial. Missing
// evidence leaves the complete solver responsible for that same trial.
export function repairExcluded(graph: Graph, options: Options): boolean {
  if (!rattleOnly || !graph.boundaries.some(b => b.authoredLimit && b.minExport != null)) return false;
  const epoch = kernelFailureEpoch();
  try {
    return withRepairKernels(() => excluded(graph,options)) && kernelFailureEpoch() === epoch;
  } catch {
    return false;
  }
}
