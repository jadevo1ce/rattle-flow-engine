import { compileSourceBoundary } from '../exact/sourceBoundary';
import { compileSourceBalance } from '../exact/sourceRational';
import {
  compareRational, divideRational, multiplyRational, negateRational,
  rationalFromIntegers, rationalFromNumber, rationalParts, type SourceRational,
} from '../rt/sourceArithmetic';
import { flowKernelEnabled } from '../flow-kernel';
import type { Boundary, DriverNode, Graph, Recipe } from '../linsolve';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import { countGapPlan, exactCountGap, wideCountGap } from '../rt/countgap';
import { rationalApproximation } from '../rt/replayRational';
import { matchesSourceRhs, sourceApproximation } from '../rt/mixedLocks';
import { legacyBoundaryFlowMaterials } from '../source-encoding';

export interface CountGap {
  kind: 'integer-gap';
  processNodeId: string;
  supplyMaterialId: string;
  demandMaterialId: string;
  minimum: number;
  maximum: number;
  supply: number;
  demand: number;
  requiredSupply: number;
  /** Local threshold if an editor replaces a legacy pin with a sourced one. */
  editedSupply?: SourceRational;
  possibleDemand: number;
  exact: {
    supply: SourceRational;
    demand: SourceRational;
    consumption: SourceRational;
    production: SourceRational;
    requiredSupply: SourceRational;
    possibleDemand: SourceRational;
  };
}

export interface Options {
  canvasMaterialIds: ReadonlySet<string>;
  canvasProcessIds: ReadonlySet<string>;
  excludedMaterials?: ReadonlySet<string>;
  exactVerification?: boolean;
}

type Term = { driver: DriverNode; recipe: Recipe };
type Row = { supply: boolean; amount: SourceRational; terms: Term[] };
type Limit = { material: string; amount: SourceRational; rate: SourceRational; count: SourceRational };
type Interval = { lower?: Limit; upper?: Limit };

export function boundaryRow(b: Boundary, exact: boolean): Row | undefined {
  if (b.balanceBreakpoint || b.minimizeImport || b.surplusPolicy ||
      b.directionOrigin === 'solver' || b.directionOrigin === 'model') return;
  const declared = [b.fixedValue,b.maxImport,b.minExport].filter(x => x != null);
  if (declared.length !== 1 || !Number.isFinite(declared[0])) return;
  const limit = b.maxImport ?? (b.minExport != null ? -b.minExport : b.fixedValue);
  if (!limit || !Number.isFinite(limit) || (b.maxImport != null && b.maxImport <= 0)
      || (b.minExport != null && !(b.minExport > 0))) return;
  const supply = limit > 0;
  if (supply ? b.exportOnly : b.importOnly || b.maximizeImport) return;
  let value = b.exactLimit;
  if (value != null) {
    if (!matchesSourceRhs(limit,value) ||
        (!compileSourceBoundary(limit,value) && !(b.authoredLimit && (flowKernelEnabled || exact)))) return;
  } else {
    if (b.authoredLimit) return;
    value = rationalFromNumber(limit);
  }
  const amount = value && (supply ? value : negateRational(value));
  if (amount) return {supply,amount,terms:[]};
}

// The LP discovers rows from enumerable rates and boundaries, then
// reads every recipe by material name, including non-enumerable data.
// An accessor cannot attest to the value used during the solve.
export function recipeFields(recipe: Recipe) {
  if (!recipe || typeof recipe !== 'object') return;
  const fields = new Map<string,boolean>();
  for (const field of ['rates','exactRates','projectionRates','materialFlows']) {
    const descriptor = Object.getOwnPropertyDescriptor(recipe,field);
    if (!descriptor && field !== 'rates' && !(field in recipe)) continue;
    if (!descriptor || !Object.hasOwn(descriptor,'value')) return;
    const table = descriptor.value;
    if (table === undefined && field !== 'rates') continue;
    if (!table || typeof table !== 'object') return;
    const proto = Object.getPrototypeOf(table);
    if (proto !== Object.prototype && proto !== null) return;
    for (const key of Object.getOwnPropertyNames(table)) {
      const entry = Object.getOwnPropertyDescriptor(table,key);
      if (!entry) return;
      const data = Object.hasOwn(entry,'value');
      // Legacy incidence walks enumerable entries across materials.
      if (!data && entry.enumerable) return;
      fields.set(key,data && fields.get(key) !== false);
    }
  }
  return fields;
}

// Keep the model's distinction between source formulas and old binary
// pins. A rounded rate is never converted to a guessed decimal fraction.
export function rates(material: string, terms: Term[], legacy: boolean, exact: boolean) {
  const numeric: number[] = [], source = new Map<number,SourceRational | undefined>();
  for (const {recipe,driver} of terms) {
    if (rattleOnly && recipe.sourceRateUnavailable) return;
    if (driver.reportRangeFor || (recipe.materialFlows && Object.hasOwn(recipe.materialFlows,material))) return;
    const rate = Object.hasOwn(recipe.rates,material) ? recipe.rates[material] : 0;
    const value = recipe.exactRates?.[material], projected = recipe.projectionRates?.[material];
    if (!Number.isFinite(rate) || (recipe.requiresExactRates && rate && !value)
        || (value != null && !matchesSourceRhs(rate,value))
        || (!exact && projected != null && !matchesSourceRhs(rate,projected))) return;
    if ((!legacy || recipe.phaseOutputs?.includes(material)) && (rate || value != null)) source.set(numeric.length,value);
    numeric.push(rate);
  }

  // The two external columns are always +1 and -1. Only a complete
  // compiled row licenses the use of its source coefficients.
  const row = [...numeric,1,-1];
  if (exact && source.size && !compileSourceBalance(row,source)) return;
  return numeric.map((value,i) => {
    const raw = rationalFromNumber(value);
    if (!raw || (legacy && !terms[i].recipe.phaseOutputs?.includes(material))) return raw;
    const term = source.get(i) ?? raw;
    if (exact) return term;
    // Numeric projection, unscaled fallback and an exact native trial
    // may differ. The largest signed net rate favors feasibility in all three.
    const projected = terms[i].recipe.projectionRates?.[material] ?? raw;
    const best = compareRational(term,raw) === 1 ? term : raw;
    return compareRational(projected,best) === 1 ? projected : best;
  });
}

function tighten(intervals: Map<DriverNode,Interval>, material: string, row: Row,
    legacy: boolean, exact: boolean) {
  const values = rates(material,row.terms,legacy,exact);
  if (!values) return;
  const byDriver = new Map<DriverNode,{ rate: SourceRational; recipes: number }>();
  for (const [i,{driver}] of row.terms.entries()) {
    const rate = values[i];
    if (!rate) return;
    const num = BigInt(rate.numerator);
    // Any other source could supplement the supply or meet part of the
    // demand. Other consumers can only tighten either inequality.
    if (row.supply && num > 0n) return;
    if (row.supply ? num >= 0n : num <= 0n) continue;
    const prior = byDriver.get(driver);
    const best = prior && compareRational(prior.rate,rate) === 1 ? prior.rate : rate;
    byDriver.set(driver,{rate:best,recipes:(prior?.recipes ?? 0)+1});
  }
  if (!row.supply && byDriver.size !== 1) return;
  for (const [driver,{rate,recipes}] of byDriver) {
    const bounds = intervals.get(driver);
    if (!bounds || (row.supply && recipes !== driver.recipes.length)) continue;
    const magnitude = row.supply ? negateRational(rate) : rate;
    const count = magnitude && divideRational(row.amount,magnitude);
    if (!magnitude || !count) continue;
    const bound = {material,amount:row.amount,rate:magnitude,count};
    if (row.supply) {
      if (!bounds.upper || compareRational(count,bounds.upper.count) === -1) bounds.upper = bound;
    } else if (!bounds.lower || compareRational(count,bounds.lower.count) === 1) bounds.lower = bound;
  }
}

function evidence(id: string, lower: Limit, upper: Limit): CountGap | undefined {
  const lo = rationalParts(lower.count), hi = rationalParts(upper.count);
  if (!lo || !hi) return;
  const args = [lo.numerator,lo.denominator,hi.numerator,hi.denominator] as const;
  const gap = countGapPlan(...args) ?? wideCountGap(...args)
    ?? (rattleOnly ? undefined : legacyCalculation('diagnostics.countGap', () => exactCountGap(...args)));
  if (gap?.code !== 3 || gap.minimum > BigInt(Number.MAX_SAFE_INTEGER)) return;
  const minimum = rationalFromIntegers(gap.minimum), maximum = rationalFromIntegers(gap.maximum);
  const need = minimum && multiplyRational(minimum,upper.rate);
  const can = maximum && multiplyRational(maximum,lower.rate);
  if (!need || !can) return;
  const display = rattleOnly ? sourceApproximation : rationalApproximation;
  const supply = display(upper.amount), demand = display(lower.amount);
  const requiredSupply = display(need), possibleDemand = display(can);
  if (supply == null || demand == null || requiredSupply == null || possibleDemand == null) return;
  return {
    kind:'integer-gap', processNodeId:id, supplyMaterialId:upper.material, demandMaterialId:lower.material,
    minimum:Number(gap.minimum), maximum:Number(gap.maximum), supply, demand, requiredSupply, possibleDemand,
    exact:{ supply:upper.amount, demand:lower.amount, consumption:upper.rate, production:lower.rate,
      requiredSupply:need, possibleDemand:can },
  };
}

// Rebuild incidence on this exact graph. Removing a pin or changing a
// direction can also change which legacy coefficients are admissible.
export function localRows<T extends Row>(graph: Graph, options: Options,
    select: (b: Boundary, exact: boolean) => T | undefined, minimum: number) {
  if (!Array.isArray(graph?.drivers) || !Array.isArray(graph.boundaries)
      || typeof options?.canvasMaterialIds?.has !== 'function' ||
      typeof options.canvasProcessIds?.has !== 'function'
      || (options.excludedMaterials != null && typeof options.excludedMaterials.has !== 'function')
      || (options.exactVerification != null && typeof options.exactVerification !== 'boolean')) return;
  const exact = rattleOnly || options.exactVerification !== false || (flowKernelEnabled &&
    (graph.boundaries.some(b => b?.authoredLimit)
      || graph.drivers.some(d => d?.exactFixedCount != null && d.fixedCountOrigin !== 'solver')));
  const raw = new Set<string>(), seen = new Set<string>(), rows = new Map<string,T>();
  for (const list of [graph.strictClosedMaterials,graph.mustProcessMaterials]) {
    if (list != null && !Array.isArray(list)) return;
  }
  const blocked = new Set(graph.strictClosedMaterials), mustProcess = new Set(graph.mustProcessMaterials);
  for (const group of [graph.breakpointSupplies,graph.breakpointSupplyQueries,graph.breakpointSupplyFailures,
    graph.breakpointSupplyNumericFallbacks]) {
    if (group != null && !Array.isArray(group)) return;
    for (const entry of group ?? []) {
      if (typeof entry?.material !== 'string') return;
      blocked.add(entry.material);
    }
  }
  for (const b of graph.boundaries) {
    if (!b || typeof b.material !== 'string') return;
    const key = b.material;
    if (seen.has(key)) { rows.delete(key); continue; }
    seen.add(key);
    if ((b.fixedValue != null || b.maxImport != null || b.minExport != null) && !b.exactLimit) raw.add(key);
    if (!key || key in Object.prototype || !options.canvasMaterialIds.has(key)
        || options.excludedMaterials?.has(key) || blocked.has(key)) continue;
    // A visible all-processing pin is also listed in mustProcessMaterials.
    // Only a selector that knows the explicit slack rule can admit it.
    if (mustProcess.has(key) && b.surplusPolicy !== 'all') continue;
    const row = select(b,exact);
    if (row) rows.set(key,row);
  }
  if (rows.size < minimum) return;

  const ids = new Set<string>();
  for (const driver of graph.drivers) {
    if (!driver || !driver.id || typeof driver.id !== 'string' || ids.has(driver.id) || !Array.isArray(driver.recipes)) return;
    ids.add(driver.id);
    for (const recipe of driver.recipes) {
      const fields = recipeFields(recipe);
      if (!fields || (recipe.materialFlows && Object.values(recipe.materialFlows).some(x => !x))) return;
      for (const [key,valid] of fields) {
        if (!valid) rows.delete(key);
        else rows.get(key)?.terms.push({driver,recipe});
      }
    }
  }
  return {raw,rows,legacy:legacyBoundaryFlowMaterials(graph,raw),exact};
}

/** Find a pair of necessary bounds on one integer driver total. The
 * thresholds relax one bound at a time and do not certify the full graph. */
export function countGap(graph: Graph, options: Options): CountGap | undefined {
  const data = localRows(graph,options,boundaryRow,2);
  if (!data) return;
  const {raw,rows,legacy,exact} = data;
  const intervals = new Map<DriverNode,Interval>();
  for (const driver of graph.drivers) {
    if (driver.discrete === true && driver.fixedCount == null && driver.exactFixedCount == null
        && driver.capCount == null && options.canvasProcessIds.has(driver.id)) intervals.set(driver,{});
  }
  if (!intervals.size) return;
  for (const [key,row] of rows) tighten(intervals,key,row,legacy.has(key),exact);
  for (const [driver,{lower,upper}] of intervals) if (lower && upper) {
    const witness = evidence(driver.id,lower,upper);
    if (!witness) continue;
    // An old pin attests only to its binary rate. Re-entering it restores
    // the recipe formula when the sole consumer is a one-recipe integer
    // driver: no other legacy pin can reach this row across that driver.
    // Keep the original conflict evidence and numeric guard unchanged.
    const terms = rows.get(upper.material)!.terms;
    if (raw.has(upper.material) && terms.length === 1 && driver.recipes.length === 1
        && terms[0].recipe.exactRates?.[upper.material]) {
      const rate = rates(upper.material,terms,false,true)?.[0];
      const count = rationalFromIntegers(-BigInt(witness.minimum));
      const edited = count && rate && multiplyRational(count,rate);
      if (edited && rationalApproximation(edited) === witness.requiredSupply) witness.editedSupply = edited;
    }
    return witness;
  }
}
