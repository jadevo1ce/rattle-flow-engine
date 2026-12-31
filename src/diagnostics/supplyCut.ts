import {
  diagnosticAdd as addRational, compareRational, divideRational, multiplyRational, negateRational, rationalFromIntegers,
  rationalFromNumber, rationalParts, diagnosticSubtract as subtractRational, type SourceRational,
} from '../rt/sourceArithmetic';
import { flowKernelEnabled } from '../flow-kernel';
import type { DriverNode, Graph, Recipe } from '../linsolve';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import { matchesSourceRhs, mixedApproximation } from '../rt/mixedLocks';
import { exactSupplyCut, Search, supplyCutPlan, supplySearch } from '../rt/supplycut';
import { legacyBoundaryFlowMaterials } from '../source-encoding';
import { boundaryRow, rates, recipeFields, type Options } from './countGap';

type Condition = { processNodeId: string; kind: 'fixed' | 'capacity'; count: number; exact: SourceRational };
export interface SupplyCut {
  kind: 'supply-cut';
  demandMaterialId: string;
  demand: number;
  possibleDemand: number;
  supplyMaterialId?: string;
  supply?: number;
  requiredSupply?: number;
  processNodeIds: string[];
  conditions: Condition[];
  exact: {
    demand: SourceRational;
    possibleDemand: SourceRational;
    weight: SourceRational;
    bound: SourceRational;
    supply?: SourceRational;
    requiredSupply?: SourceRational;
  };
}

const zero = rationalFromIntegers(0n)!;
export type Material = {
  id: string;
  amount: SourceRational;
  terms: Map<DriverNode,Map<Recipe,SourceRational>>;
};
type Rate = { output: SourceRational; input: SourceRational };
type Group = { driver: DriverNode; condition?: Condition; rates: Rate[] };

export function conditionOf(driver: DriverNode): Condition | undefined {
  const {fixedCount,exactFixedCount,fixedCountOrigin,capCount,id} = driver;
  const cap = capCount != null && Number.isFinite(capCount) && capCount >= 0 ? rationalFromNumber(capCount) : undefined;
  if (fixedCount != null && !(rattleOnly && driver.sourceCountUnavailable)
      && (fixedCountOrigin === undefined || fixedCountOrigin === 'user')
      && Number.isFinite(fixedCount) && fixedCount >= 0) {
    const exact = exactFixedCount === undefined ? rationalFromNumber(fixedCount) : exactFixedCount;
    if (exact && matchesSourceRhs(fixedCount,exact) && (!cap || compareRational(exact,cap) !== 1))
      return { processNodeId:id, kind:'fixed', count:fixedCount, exact };
  }
  if (cap && capCount != null) return { processNodeId:id, kind:'capacity', count:capCount, exact:cap };
}

export function materials(graph: Graph, options: Options, network = false) {
  if (!Array.isArray(graph?.drivers) || !Array.isArray(graph.boundaries)
      || typeof options?.canvasMaterialIds?.has !== 'function' || typeof options.canvasProcessIds?.has !== 'function'
      || (options.excludedMaterials != null && typeof options.excludedMaterials.has !== 'function')
      || (options.exactVerification != null && typeof options.exactVerification !== 'boolean')) return;
  const exact = rattleOnly || options.exactVerification !== false || (flowKernelEnabled &&
    (graph.boundaries.some(b => b?.authoredLimit)
      || graph.drivers.some(d => d?.exactFixedCount != null && d.fixedCountOrigin !== 'solver')));
  const blocked = new Set(['Heat']), closed = new Set<string>(), internal = new Set<string>();
  for (const list of [graph.strictClosedMaterials,graph.mustProcessMaterials]) {
    if (list != null && !Array.isArray(list)) return;
    for (const key of list ?? []) closed.add(key);
  }
  for (const group of [graph.breakpointSupplies,graph.breakpointSupplyQueries,
    graph.breakpointSupplyFailures,graph.breakpointSupplyNumericFallbacks]) {
    if (group != null && !Array.isArray(group)) return;
    for (const entry of group ?? []) {
      if (typeof entry?.material !== 'string') return;
      blocked.add(entry.material);
    }
  }
  const raw = new Set<string>(), seen = new Set<string>();
  const rows = new Map<string,NonNullable<ReturnType<typeof boundaryRow>>>();
  for (const b of graph.boundaries) {
    if (typeof b?.material !== 'string') return;
    const id = b.material;
    if (seen.has(id)) { rows.delete(id); continue; }
    seen.add(id);
    if ((b.fixedValue != null || b.maxImport != null || b.minExport != null) && !b.exactLimit) raw.add(id);
    if (!id || id in Object.prototype || blocked.has(id) || closed.has(id) || options.excludedMaterials?.has(id)
        || !options.canvasMaterialIds.has(id)) continue;
    const row = boundaryRow(b,exact);
    if (row) rows.set(id,row);
    else if (b.maxImport === 0 && b.fixedValue == null && b.minExport == null && !b.balanceBreakpoint
        && !b.minimizeImport && !b.surplusPolicy && !b.exportOnly && b.directionOrigin !== 'solver'
        && b.directionOrigin !== 'model' && (b.exactLimit ? compareRational(b.exactLimit,zero) === 0 : !b.authoredLimit))
      rows.set(id,{supply:true,amount:zero,terms:[]});
    else if (network && b.exportOnly === true && !b.importOnly && !b.balanceBreakpoint && !b.surplusPolicy
        && !b.minimizeImport && !b.maximizeImport && !b.authoredLimit && b.exactLimit == null
        && b.maxImport == null && b.minExport == null && b.fixedValue == null
        && (b.directionOrigin === undefined || b.directionOrigin === 'model' || b.directionOrigin === 'user')) {
      internal.add(id);
      rows.set(id,{supply:true,amount:zero,terms:[]});
    }
  }
  if (![...rows.values()].some(row => !row.supply)) return;

  const ids = new Set<string>();
  for (const driver of graph.drivers) {
    if (!driver?.id || typeof driver.id !== 'string' || ids.has(driver.id)
        || !Array.isArray(driver.recipes) || !driver.recipes.length) return;
    ids.add(driver.id);
    for (const recipe of driver.recipes) {
      const fields = recipeFields(recipe);
      if (!fields) return;
      if (recipe.materialFlows && Object.values(recipe.materialFlows).some(flow =>
          !flow || !Number.isFinite(flow.input) || !Number.isFinite(flow.output))) return;
      for (const [key,valid] of fields) {
        if (!valid || !options.canvasProcessIds.has(driver.id) || driver.reportRangeFor != null ||
            (recipe.materialFlows && Object.hasOwn(recipe.materialFlows,key))) {
          rows.delete(key);
          blocked.add(key);
          continue;
        }
        // An absent boundary on the active graph cannot import. An
        // integer trial may add an export-only spill, so only net >= 0
        // survives. Never infer this from an unrecognized boundary.
        if (network && key && !(key in Object.prototype) && !seen.has(key) && !blocked.has(key)
            && !rows.has(key) && options.canvasMaterialIds.has(key) && !options.excludedMaterials?.has(key)) {
          internal.add(key);
          rows.set(key,{supply:true,amount:zero,terms:[]});
        }
        rows.get(key)?.terms.push({driver,recipe});
      }
    }
  }

  const legacy = legacyBoundaryFlowMaterials(graph,raw);
  const demands: Material[] = [], supplies: Material[] = [], intermediates: Material[] = [];
  for (const [id,row] of rows) {
    const values = rates(id,row.terms,legacy.has(id),exact);
    if (!values || values.some(value => !value)) continue;
    const terms: Material['terms'] = new Map();
    let positive = false, negative = false;
    for (const [i,{driver,recipe}] of row.terms.entries()) {
      const rate = values[i]!;
      const num = BigInt(rate.numerator);
      if (!num) continue;
      if (num < 0n) negative = true;
      else positive = true;
      if (!terms.has(driver)) terms.set(driver,new Map());
      terms.get(driver)!.set(recipe,rate);
    }
    if (internal.has(id)) {
      if (positive && negative && (seen.has(id) ||
          row.terms.some(({recipe}) => Object.prototype.propertyIsEnumerable.call(recipe.rates,id))))
        intermediates.push({id,amount:zero,terms});
    } else if (row.supply ? negative : positive) (row.supply ? supplies : demands).push({id,amount:row.amount,terms});
  }
  return {demands,supplies,intermediates};
}

function groups(demand: Material, supply?: Material): Group[] {
  const drivers = new Set(demand.terms.keys());
  if (supply) for (const driver of supply.terms.keys()) drivers.add(driver);
  return [...drivers].map(driver => {
    const outputs = demand.terms.get(driver), inputs = supply?.terms.get(driver);
    // A missing rate is zero. Omitting even a single alternative recipe
    // could underestimate the production possible at a fixed total.
    const rates = driver.recipes.map(recipe => ({
      output:outputs?.get(recipe) ?? zero, input:inputs?.get(recipe) ?? zero,
    }));
    return {driver,condition:conditionOf(driver),rates};
  });
}

// A broken search receipt invalidates this diagnosis, including any
// previously retained candidate. Only this private refusal is caught.
const missing = Symbol('supply search');
function step(phase: number, x = 0, y = 0, z = 0, t = 0) {
  const decision = supplySearch(phase,x,y,z,t);
  if (!decision) throw missing;
  return decision;
}

function compare(a: SourceRational, b: SourceRational) {
  const result = compareRational(a,b);
  if (result == null) throw missing;
  return result + 1;
}

function crossing(a: Rate, b?: Rate) {
  const delta = subtractRational(b?.input ?? zero,a.input);
  if (!delta || delta.numerator === '0') return;
  const rise = b ? subtractRational(a.output,b.output) : a.output;
  return rise && divideRational(rise,delta);
}

const sign = (w: SourceRational) => w.numerator === '0' ? 1 : w.numerator.startsWith('-') ? 0 : 2;

// The network search has its own work ledger and does not share the
// per-material-pair duplicate set.
export function crossingWeight(a: Rate,b?: Rate) {
  const w = crossing(a,b);
  if (w && supplySearch(Search.weight,sign(w))?.[0] === 1) return w;
}

function* slopes(rows: Group[], budget: { intersections:number }) {
  const tried = new Set<string>();
  for (const phase of [Search.zero, Search.crossing]) {
    for (const {condition,rates} of rows) {
      const single = phase === Search.zero;
      const count = single || condition ? rates.length : 0;
      let j = single ? 0 : 1, k = 0;
      while (true) {
        const [run,next,other,left] = step(phase,count,j,k,budget.intersections);
        if (!run) break;
        budget.intersections = left;
        const weight = crossing(rates[j],single ? undefined : rates[k]);
        j = next;
        k = other;
        if (!weight) continue;
        const key = weight.numerator+'/'+weight.denominator;
        if (!step(Search.weight,sign(weight),+tried.has(key))[0]) continue;
        tried.add(key);
        yield weight;
      }
    }
  }
}

type Pin = { condition: Condition; value: SourceRational };

// Merge contiguous runs. The kernel chooses which pin to pop and
// breaks ties in favor of the earlier driver, including exact ties.
function orderedPins(pins: Pin[]) {
  if (pins.length < 2) return pins;
  let out = new Array<Pin>(pins.length);
  for (let width = 1; width < pins.length; width *= 2) {
    for (let start = 0; start < pins.length; start += 2*width) {
      const middle = Math.min(start+width,pins.length), end = Math.min(middle+width,pins.length);
      let l = start, r = middle;
      for (let i = start; i < end; i++) {
        const order = l < middle && r < end ? compare(pins[l].value,pins[r].value) : 1;
        const [take] = step(Search.merge,middle-l,end-r,order);
        out[i] = take === 1 ? pins[l++] : pins[r++];
      }
    }
    [pins,out] = [out,pins];
  }
  return pins;
}

// Weighted coefficients in driver order, one for every recipe including
// zero alternatives. The contributions bound the entire nonnegative mix.
export function processBound(rows: Pick<Group,'driver'|'condition'>[], weighted: SourceRational[], target: SourceRational) {
  try {
    return evaluate(rows,weighted,target);
  } catch (error) {
    if (error !== missing) throw error;
  }
}

function evaluate(rows: Pick<Group,'driver'|'condition'>[], weighted: SourceRational[], target: SourceRational) {
  const values: [bigint,bigint][] = [];
  const ends = new Uint32Array(rows.length), modes = new Uint32Array(rows.length);
  for (const [i,{condition,driver}] of rows.entries()) {
    for (let j = 0; j < driver.recipes.length; j++) {
      const parts = rationalParts(weighted[values.length]);
      if (!parts) return;
      values.push([parts.numerator,parts.denominator]);
    }
    ends[i] = values.length;
    modes[i] = condition ? condition.kind === 'fixed' ? 2 : 1 : 0;
  }
  if (weighted.length !== values.length) return;
  const plan = supplyCutPlan(values,ends,modes) ?? (rattleOnly ? undefined
    : legacyCalculation('diagnostics.supplyCut', () => exactSupplyCut(values,ends,modes)));
  if (!plan) return;
  const conditions: Condition[] = [], optional: {condition:Condition; value:SourceRational}[] = [];
  let bound = zero;
  for (const [i,branch] of plan.branches.entries()) {
    if (branch === 3) return;
    if (!branch) continue;
    const condition = rows[i].condition!;
    const maximum = weighted[plan.indices[i]];
    const value = multiplyRational(maximum,condition.exact);
    if (!value) return;
    const [action] = step(Search.contribution,+(sign(maximum) === 0),+(value.numerator !== '0'));
    if (action === 2) optional.push({condition,value});
    if (action === 1) {
      const sum = addRational(bound,value);
      if (!sum) return;
      bound = sum;
      conditions.push(condition);
    }
  }
  // A negative fixed term can be relaxed to zero. Stop at the first
  // strictly separating prefix, without paying for an unused suffix.
  const pins = orderedPins(optional);
  for (let i = 0; ; i++) {
    const [action] = step(Search.prefix,pins.length-i,compare(bound,target));
    if (!action) return;
    if (action === 1) return {bound,conditions};
    const {condition,value} = pins[i];
    const sum = addRational(bound,value);
    if (!sum) return;
    bound = sum;
    conditions.push(condition);
  }
}

// net(D) >= D and net(S) >= -S imply net(D) + w*net(S) >= D - w*S.
function prove(rows: Group[], demand: Material, weight: SourceRational, supply?: Material): SupplyCut | undefined {
  const weighted: SourceRational[] = [];
  for (const row of rows) for (const {output,input} of row.rates) {
    const extra = supply && input !== zero ? multiplyRational(weight,input) : zero;
    const rate = extra === zero ? output : extra && addRational(output,extra);
    if (!rate) return;
    weighted.push(rate);
  }
  const credit = supply ? multiplyRational(weight,supply.amount) : zero;
  const target = credit && subtractRational(demand.amount,credit);
  const proof = target && evaluate(rows,weighted,target);
  if (!credit || !proof) return;
  const {bound,conditions} = proof;

  const possible = addRational(bound,credit);
  const d = mixedApproximation(demand.amount), limit = possible && mixedApproximation(possible);
  if (!possible || d == null || limit == null) return;
  const cut: SupplyCut = {
    kind:'supply-cut',demandMaterialId:demand.id,demand:d,possibleDemand:limit,
    processNodeIds:rows.map(row => row.driver.id),conditions,
    exact:{demand:demand.amount,possibleDemand:possible,weight,bound},
  };
  if (supply) {
    const deficit = subtractRational(demand.amount,bound);
    const required = deficit && divideRational(deficit,weight);
    const s = mixedApproximation(supply.amount), need = required && mixedApproximation(required);
    if (!required || s == null || need == null) return;
    cut.supplyMaterialId = supply.id;
    cut.supply = s;
    cut.requiredSupply = need;
    cut.exact.supply = supply.amount;
    cut.exact.requiredSupply = required;
  }
  return cut;
}

/** A local necessary condition, independent of the feasibility of the
 * rest of the model. Only complete, exact row sums yield evidence. */
export function supplyCut(graph: Graph, options: Options): SupplyCut | undefined {
  const model = materials(graph,options);
  if (!model) return;
  try {
    return search(model.demands,model.supplies);
  } catch (error) {
    if (error !== missing) throw error;
  }
}

function search(demands: Material[], supplies: Material[]) {
  let [,work,pairs,intersections] = step(Search.start);
  const budget = {intersections};
  let best: SupplyCut | undefined, size = 0;
  function retain(cut?: SupplyCut) {
    if (!cut) return false;
    const same = best && best.demandMaterialId === cut.demandMaterialId
      && best.supplyMaterialId === cut.supplyMaterialId;
    const relation = same ? (compare(cut.exact.possibleDemand,best!.exact.possibleDemand) === 0 ? 2 : 1) : 0;
    const [action,next,stop] = step(Search.retain,size,cut.conditions.length,+(cut.supplyMaterialId != null),relation);
    if (!action) throw missing;
    if (action === 1) best = cut;
    size = next;
    return !!stop;
  }

  const cost = (rows: Group[]) => rows.reduce((n,row) => n+row.rates.length,0);
  function spend(count: number) {
    const [run,left] = step(Search.vector,work,count);
    if (run) work = left;
    return run;
  }
  for (const demand of demands) {
    const rows = groups(demand);
    if (!spend(cost(rows)) || retain(prove(rows,demand,zero))) return best;
  }
  if (!step(Search.beginPairs,size)[0]) return best;

  for (const demand of demands) for (const supply of supplies) {
    const shared = [...demand.terms.keys()].some(driver => supply.terms.has(driver));
    const [action,left] = step(Search.pair,pairs,+shared);
    if (!action) return best;
    pairs = left;
    if (action === 2) continue;
    const rows = groups(demand,supply);
    const count = cost(rows);
    if (!spend(count)) return best;
    for (const weight of slopes(rows,budget)) {
      if (!spend(count) || retain(prove(rows,demand,weight,supply))) return best;
    }
  }
  return best;
}
