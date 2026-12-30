import type { DriverNode, Graph, Recipe } from '../linsolve';
import {
  lowerSource, sourceCap, sourceMultipliers, sourcePairs, sourceTerms,
  type SourcePort, type SourceRate, type SourceRow,
} from './boxdistance';
import { sourceEnclosed } from './sourceleaf';
import { rationalParts, type SourceRational } from './sourceArithmetic';

export { issueSourceReceipt } from './sourceleaf';

// One exact leaf's source objective. The price vector is in LP scale
// order, before the stage rescaling. Nothing here survives this search.
export interface SourceReceipt {
  objective: object;
  total: SourceRational;
  drivers: readonly DriverNode[];
  fees: readonly number[];
}

function plain(o: object, ...keys: string[]) {
  return !!o && Object.getPrototypeOf(o) === Object.prototype && Object.getOwnPropertyNames(o).every(key => {
    const d = Object.getOwnPropertyDescriptor(o, key);
    return d?.enumerable && 'value' in d && keys.includes(key);
  });
}

// The double is only a proposal. Enclose both it and the source fraction;
// the latter can differ even for a rate displayed as an integer.
function enclosed(v: SourceRational, rate: number, cap?: number) {
  if (!plain(v, 'numerator', 'denominator') || !Object.hasOwn(v, 'numerator') || !Object.hasOwn(v, 'denominator')) return false;
  const parts = rationalParts(v);
  return !!parts && sourceEnclosed(parts.numerator, parts.denominator, rate, cap);
}

function rate(r: Recipe, m: string): readonly [number, number] | undefined {
  for (const table of [r.rates, r.exactRates, r.projectionRates]) {
    if (!table || !(m in table)) continue;
    const own = Object.getOwnPropertyDescriptor(table, m);
    if (!own?.enumerable || !('value' in own)) return;
  }
  const f = r.rates[m] ?? 0, src = r.exactRates?.[m], projection = r.projectionRates?.[m];
  if (Math.abs(f) > 1024 || (!src && r.requiresExactRates && f)) return;
  if (!src && !projection) return [f,0];
  // Verify each original fraction, not just the driver's extrema. These
  // private endpoints are never passed to the cut or the pricing kernel.
  if ((src && !enclosed(src, f)) || (projection && !enclosed(projection, f))) return;
  return [f,1];
}

const priority = (p?: number) => p === undefined || (Number.isInteger(p) && p >= 1 && p <= 9);

// For every alternative of driver i, D_ij <= (out-in)/unit,
// E_ij >= (make-burn)/unit and fee_ij >= fee/unit. Use separate extrema
// so no choice of a cheaper recipe can escape its driver's inequality.
function pair(
  drivers: readonly DriverNode[], fees: readonly number[], bounds: ReadonlyMap<string, { min?: number }>,
  d: string, e: string, upper: number,
) {
  const rows: SourceRow[] = [];
  let column = 0;
  for (const driver of drivers) {
    const rates: SourceRate[] = [];
    for (const recipe of driver.recipes) {
      const input = rate(recipe, d), output = rate(recipe, e);
      if (!input || !output) return false;
      rates.push([input[0], output[0], fees[column++], input[1], output[1]]);
    }
    const terms = sourceTerms(rates);
    if (!terms) return false;
    const fixed = driver.fixedCount != null;
    const min = driver.fixedCount ?? bounds.get(driver.id)?.min ?? 0;
    rows.push([...terms, min, +fixed]);
  }
  const plan = sourceMultipliers(rows);
  return !!plan && lowerSource(rows, plan[0], plan[1], upper);
}

export function sourceCut(
  graph: Graph, bounds: ReadonlyMap<string, { min?: number }>, receipt: SourceReceipt, price: number,
): boolean {
  // Bare user ports and solver-only vents leave all five earlier prices
  // zero. Vents never add an importer or change the source fee schedule.
  if (!plain(receipt, 'objective', 'total', 'drivers', 'fees') || !receipt.objective
    || !Array.isArray(receipt.drivers) || !Array.isArray(receipt.fees)
    || typeof price !== 'number' || !(price > 0 && price < 4096) || graph.breakpointSupplies?.length || !graph.strictClosedMaterials?.length
    || !plain(graph, 'drivers', 'boundaries', 'strictClosedMaterials', 'mustProcessMaterials', 'breakpointSupplies')
    || graph.boundaries.some(b => !plain(b, 'material')) || graph.drivers.length > 192
    || graph.drivers.length !== receipt.drivers.length) return false;
  const upper = sourceCap(price);
  if (upper === undefined || !enclosed(receipt.total, price, upper)) return false;
  const ports = new Set(graph.boundaries.map(b => b.material));
  const closed = new Set(graph.strictClosedMaterials);
  const ids = new Set<string>();
  const fees: number[] = [];
  const materials: string[] = [];
  const candidates: SourcePort[] = [];
  for (const [i, driver] of graph.drivers.entries()) {
    if (!plain(driver, 'id', 'recipes', 'fixedCount', 'exactFixedCount', 'fixedCountOrigin', 'sourceCountUnavailable',
      'capCount', 'discrete', 'edgePriority', 'reportRangeFor')
      || ids.has(driver.id) || !driver.recipes.length || driver.recipes !== receipt.drivers[i]?.recipes
      || driver.id !== receipt.drivers[i].id || driver.sourceCountUnavailable || driver.exactFixedCount
      || driver.fixedCountOrigin === 'solver' || Object.values(driver.edgePriority ?? {}).some(v => !priority(v))) return false;
    ids.add(driver.id);
    const bound = bounds.get(driver.id);
    const lo = bound?.min ?? 0;
    if (lo && (!driver.discrete || driver.fixedCount != null)) return false;
    for (const recipe of driver.recipes) {
      if (!plain(recipe, 'id', 'rates', 'exactRates', 'projectionRates', 'requiresExactRates', 'sourceRateUnavailable',
        'priority', 'phaseOutputs', 'materialFlows')
        || !priority(recipe.priority) || recipe.sourceRateUnavailable || recipe.materialFlows
        || Object.values(recipe.rates).some(v => !Number.isFinite(v))) return false;
      const column = fees.length;
      if (!Object.hasOwn(receipt.fees, column)) return false;
      const c = receipt.fees[column];
      if (!(c >= 0 && Number.isFinite(c))) return false;
      fees.push(c);
      // Only recipes with a bound can have a mandatory consumer. Preserve
      // recipe ordinals and the original order of all their material keys.
      if (bound) for (const key of Object.keys(recipe.rates)) {
        materials.push(key);
        candidates.push([recipe.rates[key], lo, column, ports.has(key) ? 0 : closed.has(key) ? 2 : 1]);
      }
    }
  }
  for (const id of bounds.keys()) if (!ids.has(id)) return false;
  const proposals = sourcePairs(candidates);
  return !!proposals && proposals.some(([d,e]) => pair(graph.drivers, fees, bounds, materials[d], materials[e], upper));
}
