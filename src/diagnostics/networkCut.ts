import { rankSupports } from '../rt/rankdiag';
import {
  diagnosticAdd as addRational, compareRational, divideRational, multiplyRational, negateRational, rationalFromIntegers,
  diagnosticSubtract as subtractRational, type SourceRational as Q,
} from '../rt/sourceArithmetic';
import type { DriverNode, Graph, Recipe } from '../linsolve';
import { mixedApproximation } from '../rt/mixedLocks';
import { networkColumns, networkFirst, networkSearch } from '../rt/networkcut';
import type { Options } from './countGap';
import { conditionOf, materials, processBound, type Material, type SupplyCut } from './supplyCut';

import { compareRational as checkValue } from '../rt/replayRational';

type Kind = 'demand' | 'supply' | 'internal';
export interface NetworkCut {
  kind: 'network-cut';
  demandMaterialId: string;
  demand: number;
  possibleDemand: number;
  processNodeIds: string[];
  conditions: SupplyCut['conditions'];
  /** Each original inequality is net production >= exact. In particular
   * an import cap S contributes a negative right hand side -S. */
  rows: {
    materialNodeId:string; kind:Kind; minimum:number; exact:Q; weight:Q;
    requiredSupply?:number; exactRequiredSupply?:Q;
  }[];
  exact: { demand:Q; possibleDemand:Q; bound:Q };
}

const zero = rationalFromIntegers(0n)!, one = rationalFromIntegers(1n)!;
type Row = Material & { kind:Kind; minimum:Q; index:number };
type State = Map<Row,Q>;
type Resources = { work:number; pairs:number; failed?:boolean };

// A declined search is not a normal end-of-queue or a spent budget.
// Do not expose proposals buffered before an unverified transition.
const unavailable = Symbol('network search unavailable');
function step(...args:Parameters<typeof networkSearch>) {
  const result = networkSearch(...args);
  if (!result) throw unavailable;
  return result;
}

function tag(x:Q) {
  return x.numerator === '0' ? 0 : x.numerator[0] === '-' ? 1 : 2;
}

// Also used before a search, during replay of a submitted certificate.
function reserve(budget:Resources, cost:number) {
  const reply = networkSearch(4,budget.work,cost);
  if (!reply) {
    budget.failed = true;
    return false;
  }
  budget.work = reply[0] === 1 ? -reply[2] : reply[2];
  return reply[0] === 2;
}

type Group = { driver:DriverNode; condition?:ReturnType<typeof conditionOf> };

function combine(state: State, budget: Resources) {
  const groups = new Map<DriverNode,Group>();
  const position = new Map<DriverNode,number>();
  const columns: [number,Q][][] = [[]];
  const multipliers: [number,Q][] = [];
  for (const [row,weight] of state) {
    const i = multipliers.length;
    multipliers.push([i,weight]);
    columns[0].push([i,row.minimum]);
    for (const driver of row.terms.keys()) if (!groups.has(driver)) {
      if (!reserve(budget,driver.recipes.length)) return;
      groups.set(driver,{driver,condition:conditionOf(driver)});
      position.set(driver,columns.length);
      for (const recipe of driver.recipes) columns.push([]);
    }
  }
  // Include a zero column for every unused alternative. A driver total
  // constrains the sum over recipes, not the output of one chosen route.
  for (const [i,row] of [...state.keys()].entries()) for (const [driver,terms] of row.terms) {
    const start = position.get(driver)!;
    if (!reserve(budget,driver.recipes.length)) return;
    for (const [j,recipe] of driver.recipes.entries()) {
      const value = terms.get(recipe);
      if (value) columns[start+j].push([i,value]);
    }
  }
  // The signed RHS is column zero. Preserve the exact occurrence order,
  // including absent alternatives and repeated row indices.
  const values = networkColumns(multipliers,columns);
  if (values === null) budget.failed = true;
  if (!values) return;
  return {groups:[...groups.values()],target:values[0],weighted:values.slice(1)};
}

type Combined = NonNullable<ReturnType<typeof combine>>;
function evidence(primary: Row, state: State, {groups,target,weighted}: Combined): NetworkCut | undefined {
  const proof = processBound(groups,weighted,target);
  if (!proof) return;
  // y0 = 1. Holding all other rows fixed gives D <= B - (sum(y*b) - D).
  const other = subtractRational(target,primary.minimum);
  const possible = other && subtractRational(proof.bound,other);
  const limit = possible && mixedApproximation(possible);
  if (!possible || limit == null || compareRational(possible,primary.minimum) !== -1) return;
  const rows: NetworkCut['rows'] = [];
  const shortfall = subtractRational(primary.minimum,possible);
  for (const [row,weight] of state) {
    const minimum = mixedApproximation(row.minimum);
    if (minimum == null) return;
    const entry: NetworkCut['rows'][number] = {materialNodeId:row.id,kind:row.kind,minimum,exact:row.minimum,weight};
    // Relax this cap alone. Meeting the threshold need not make the
    // entire model feasible, nor may several such relaxations be added.
    if (row.kind === 'supply' && shortfall) {
      const increase = divideRational(shortfall,weight);
      const required = increase && addRational(row.amount,increase);
      const hint = required && mixedApproximation(required);
      if (required && hint != null) {
        entry.requiredSupply = hint;
        entry.exactRequiredSupply = required;
      }
    }
    rows.push(entry);
  }
  return {
    kind:'network-cut',demandMaterialId:primary.id,demand:rows[0].minimum,possibleDemand:limit,
    processNodeIds:groups.map(group => group.driver.id),conditions:proof.conditions,rows,
    exact:{demand:primary.minimum,possibleDemand:possible,bound:proof.bound},
  };
}

type Incidences = Map<Recipe,Map<Row,Q>>;
function addWeight(state: State, row: Row, extra: Q) {
  const prev = state.get(row);
  const value = prev ? addRational(prev,extra) : extra;
  if (!value) return;
  const next = new Map(state);
  next.set(row,value);
  return next;
}

function determinant(a: Q,b: Q,c: Q,d: Q) {
  const ad = multiplyRational(a,d), bc = multiplyRational(b,c);
  return ad && bc && subtractRational(ad,bc);
}

// Eliminate two net rates simultaneously. This also permits returns
// along a cycle, where eliminating only one column would reopen another.
function together(a: Q,b: Q,c: Q,d: Q, first: Q,second: Q) {
  const det = determinant(a,b,c,d);
  if (!det || step(8,0,tag(det))[0] === 1) return;
  const x = determinant(b,d,first,second), y = determinant(first,second,a,c);
  const u = x && divideRational(x,det), v = y && divideRational(y,det);
  if (u && v && step(8,1,tag(u),tag(v))[0] === 2) return [u,v] as const;
}

function* steps(primary: Row, state: State, all: Incidences, {groups,weighted}: Combined, budget: Resources,
    alternatives: boolean) {
  const current = new Map<Recipe,Q>();
  // Preserve occurrence order even if a recipe object is shared. The
  // blocker is the first occurrence; rates use the last map entry.
  const order: Recipe[] = [], tags: number[] = [];
  for (const {driver,condition} of groups) for (const recipe of driver.recipes) {
    const value = weighted[order.length];
    order.push(recipe);
    current.set(recipe,value);
    tags.push(condition ? 3 : tag(value));
  }
  const index = networkFirst(tags);
  if (index === undefined) throw unavailable;
  const first = index ? order[index-1] : undefined;

  // Bounded alternatives can switch at an intersection even when
  // neither rate vanishes there. Visit each unordered pair once.
  if (alternatives && !first) for (const {driver,condition} of groups) {
    if (!condition) continue;
    const routes = driver.recipes;
    let i = 1, j = 0;
    for (;;) {
      const [action,nextI,left,nextJ] = step(7,Math.max(0,budget.pairs),i,j,routes.length);
      if (action === 1) break;
      budget.pairs = action === 2 ? -left : left;
      if (action === 2) break;
      const a = routes[i], b = routes[j];
      i = nextI;
      j = nextJ;
      const wa = current.get(a)!, wb = current.get(b)!;
      if (step(8,0,Number(compareRational(wa,wb) !== 0))[0] === 1) continue;
      const ra = all.get(a), rb = all.get(b);
      for (const row of new Set([...(ra?.keys() ?? []),...(rb?.keys() ?? [])])) {
        const [visit,,work] = step(8,3,budget.work,Number(row === primary));
        budget.work = visit === 1 ? -work : work;
        if (visit === 1) return;
        if (visit === 2) continue;
        const delta = subtractRational(rb?.get(row) ?? zero,ra?.get(row) ?? zero);
        if (!delta || step(8,0,tag(delta))[0] === 1) continue;
        const rise = subtractRational(wa,wb);
        const amount = rise && divideRational(rise,delta);
        if (!amount || step(8,1,tag(amount),2)[0] !== 2) continue;
        const next = addWeight(state,row,amount);
        if (next) yield next;
      }
    }
  }
  // A positive free column has to be removed in every finite bound.
  // With no such obstruction, a tighter bound may still follow by
  // using a second demand, a return flow or a different capacity.
  for (const recipe of first ? [first] : current.keys()) {
    const value = current.get(recipe)!;
    if (step(8,0,tag(value))[0] === 1) continue;
    const rates = all.get(recipe)!;
    for (const [u,a] of rates) {
      const [action,,work] = step(5,budget.work,tag(value),tag(a),Number(u === primary),
        Number(!!first),Math.max(0,budget.pairs));
      budget.work = action === 1 ? -work : work;
      if (action === 1) return;
      if (action === 2) continue;
      const neg = negateRational(value);
      const delta = neg && divideRational(neg,a);
      const single = delta && step(8,1,tag(delta),2)[0] === 2 && addWeight(state,u,delta);
      if (single) yield single;
      if (action !== 4) continue;
      for (const col of u.terms.values()) for (const [other,c] of col) {
        const route = step(8,2,Math.max(0,budget.pairs),Number(other === recipe))[0];
        if (route === 1) break;
        if (route === 2) continue;
        const second = current.get(other) ?? zero;
        for (const [v,d] of all.get(other)!) {
          const [probe,,left] = step(6,budget.pairs,tag(d),Number(v === u),Number(v === primary));
          budget.pairs = probe === 1 ? -left : left;
          if (probe === 1) break;
          if (probe === 2) continue;
          const pair = together(a,rates.get(v) ?? zero,c,d,value,second);
          const start = pair && addWeight(state,u,pair[0]);
          const next = start && addWeight(start,v,pair[1]);
          if (next) yield next;
        }
      }
    }
  }
}

function prepare(graph: Graph, options: Options) {
  const data = materials(graph,options,true);
  if (!data?.demands.length || data.demands.length + data.supplies.length + data.intermediates.length < 2) return;
  const all: Incidences = new Map(), rows = new Map<string,Row>();
  let index = 0;
  for (const [kind,items] of [['demand',data.demands],['supply',data.supplies],['internal',data.intermediates]] as const) {
    for (const material of items) {
      const minimum = kind === 'supply' ? negateRational(material.amount) : material.amount;
      if (!minimum) continue;
      const row = {...material,kind,minimum,index:index++};
      rows.set(row.id,row);
      for (const terms of row.terms.values()) for (const [recipe,rate] of terms) {
        if (!all.has(recipe)) all.set(recipe,new Map());
        all.get(recipe)!.set(row,rate);
      }
    }
  }

  const canImproveMargin = data.demands.length > 1 || graph.drivers.some(driver =>
    driver.fixedCountOrigin !== 'solver' && driver.fixedCount != null &&
    Number.isFinite(driver.fixedCount) && driver.fixedCount > 0);
  return {all,rows,canImproveMargin};
}

type System = NonNullable<ReturnType<typeof prepare>>;
function search(system:System, roots:Row[], budget:Resources, collect?:(cut:NetworkCut) => void) {
  const pending = collect && new Array<NetworkCut>();
  try {
    const result = explore(system,roots,budget,pending);
    if (collect) pending!.forEach(collect);
    return result;
  } catch (error) {
    if (error !== unavailable) throw error;
  }
}

function explore({all,canImproveMargin}:System, roots:Row[], budget:Resources, pending?:NetworkCut[]) {
  const queue = roots.map(row => new Map([[row,one]]));
  const visited = new Set<string>(), expanded = new Set<string>();
  let best: NetworkCut | undefined, size = 0x7fffffff, cursor = 0;
  for (;;) {
    const state = queue[cursor];
    const [action,nextCursor] = step(0,cursor,queue.length,Math.max(0,budget.work),state?.size ?? 0,size);
    if (action === 1) return best;
    cursor = nextCursor;
    if (action === 2) continue;
    const primary = state.keys().next().value!;
    const combined = combine(state,budget);
    if (budget.failed) throw unavailable;
    if (!combined) continue;
    if (action === 4) {
      const cut = evidence(primary,state,combined);
      if (cut) {
        const offer = (tie:number) => step(1,state.size,cut.conditions.length,size,
          Number(!!pending),Number(canImproveMargin),tie);
        let reply = offer(Number(best?.demandMaterialId === cut.demandMaterialId));
        if (reply[0] === 6)
          reply = offer(compareRational(cut.exact.possibleDemand,best!.exact.possibleDemand) === -1 ? 2 : 0);
        if (reply[0] === 3) return cut;
        if (reply[0] === 2) {
          size = reply[1];
          best = cut;
        }
        if (reply[0] === 4 || reply[0] === 5) pending!.push(cut);
        if (reply[0] === 5) continue;
      }
    }
    // Exact proof precedes the cycle guard: matching sign patterns
    // prune only exploration, never the independently checked bound.
    const signs = combined.weighted.map(tag).join('');
    const shape = primary.index+':'+[...state.keys()].map(row => row.index).join(',')+':'+signs;
    if (step(2,state.size,size,queue.length,Number(canImproveMargin),
        tag(combined.target),Number(expanded.has(shape)))[0] === 1) continue;
    expanded.add(shape);
    for (const next of steps(primary,state,all,combined,budget,!!pending)) {
      const key = primary.index+':'+[...next].map(([row,w]) =>
        row.index+'='+w.numerator+'/'+w.denominator).sort().join(',');
      const push = step(3,next.size,size,queue.length,Number(visited.has(key)))[0];
      if (push === 1) continue;
      visited.add(key);
      queue.push(next);
      if (push === 3) break;
    }
  }
}

/** A bounded search for a local upper bound on one delivery. A candidate
 * is evidence only after checking every active process and alternative.
 * Exhaustion, a singular intersection or an open row proves nothing. */
export function networkCut(graph: Graph, options: Options): NetworkCut | undefined {
  const system = prepare(graph,options);
  if (system) return search(system,[...system.rows.values()].filter(row => row.kind === 'demand'),
    {work:65536,pairs:4096});
}

function sameThreshold(a?: Q,b?: Q) {
  return a === undefined || b === undefined ? a === b : checkValue(a,b) === 0;
}

// Replay the supplied witness on this graph. In particular a cached
// bound from another set of recipes must not seed a second diagnosis.
function replay(system: System, demand: Row, base: SupplyCut | NetworkCut, budget: Resources) {
  if (checkValue(base.exact?.demand,demand.amount) !== 0) return;
  const state: State = new Map();
  if (base.kind === 'supply-cut') {
    state.set(demand,one);
    if (base.supplyMaterialId != null) {
      const supply = system.rows.get(base.supplyMaterialId);
      if (supply?.kind !== 'supply' || checkValue(base.exact.weight,zero) !== 1 ||
          !base.exact.supply || checkValue(base.exact.supply,supply.amount) !== 0) return;
      state.set(supply,base.exact.weight);
    } else if (checkValue(base.exact.weight,zero) !== 0 || base.exact.supply !== undefined) return;
  } else {
    if (base.rows.length > 96 || base.rows[0]?.materialNodeId !== demand.id) return;
    for (const item of base.rows) {
      const row = system.rows.get(item?.materialNodeId);
      if (!row || row.kind !== item.kind || state.has(row) || checkValue(item.exact,row.minimum) !== 0 ||
          checkValue(item.weight,zero) !== 1 || (row === demand && checkValue(item.weight,one) !== 0)) return;
      state.set(row,item.weight);
    }
  }
  const combined = combine(state,budget);
  const cut = combined && evidence(demand,state,combined);
  if (!cut || checkValue(cut.exact.possibleDemand,base.exact.possibleDemand) !== 0 ||
      checkValue(cut.exact.bound,base.exact.bound) !== 0 ||
      cut.demand !== base.demand || cut.possibleDemand !== base.possibleDemand ||
      cut.conditions.length !== base.conditions.length || cut.processNodeIds.length !== base.processNodeIds.length) return;
  if (base.kind === 'supply-cut') {
    const inlet = cut.rows[1];
    if (base.supply !== (inlet ? -inlet.minimum : undefined) || base.requiredSupply !== inlet?.requiredSupply ||
        !sameThreshold(base.exact.requiredSupply,inlet?.exactRequiredSupply)) return;
  } else {
    for (const [index,row] of cut.rows.entries()) {
      const source = base.rows[index];
      if (source.minimum !== row.minimum || source.requiredSupply !== row.requiredSupply ||
          !sameThreshold(source.exactRequiredSupply,row.exactRequiredSupply)) return;
    }
  }
  const processes = new Set(base.processNodeIds);
  const retained = new Map<string,SupplyCut['conditions'][number]>();
  for (const c of base.conditions) {
    if (!c) return;
    retained.set(c.processNodeId,c);
  }
  if (!cut.processNodeIds.every(id => processes.has(id))) return;
  for (const condition of cut.conditions) {
    const original = retained.get(condition.processNodeId);
    if (original?.kind !== condition.kind || original.count !== condition.count ||
        checkValue(original.exact,condition.exact) !== 0) return;
  }
  return cut;
}

function support(cut: NetworkCut) {
  const inputs = cut.rows.filter(row => row.kind === 'supply').map(row => row.materialNodeId).sort();
  const facts = new Set(cut.rows.map(row => row.kind+':'+row.materialNodeId));
  for (const item of cut.conditions) facts.add(item.kind+':'+item.processNodeId);
  return {cut,key:JSON.stringify(inputs),count:inputs.length,facts};
}

// Discover possible input supports without re-solving. Every step
// grows through a participating process. A positive contribution to
// a free recipe forces its sole negative row to have positive weight.
function alternativeInput(system: System, demand: Row, inputs: Set<string>) {
  const reached = new Set([demand]), drivers = new Set<DriverNode>();
  for (const row of reached) {
    if (row.kind === 'supply' && !inputs.has(row.id)) return true;
    for (const driver of row.terms.keys()) if (!drivers.has(driver)) {
      drivers.add(driver);
      for (const recipe of driver.recipes) for (const next of system.all.get(recipe)?.keys() ?? [])
        reached.add(next);
    }
  }
  if (inputs.size < 2) return false;
  const forced = new Set([demand]), missing = new Set(inputs), checked = new Set<Recipe>();
  for (const row of forced) {
    missing.delete(row.id);
    if (!missing.size) return false;
    for (const [driver,terms] of row.terms) {
      if (conditionOf(driver)) continue;
      for (const [recipe,value] of terms) {
        if (checked.has(recipe) || BigInt(value.numerator) <= 0n) continue;
        checked.add(recipe);
        let sole: Row | undefined;
        for (const [other,rate] of system.all.get(recipe)!) {
          if (BigInt(rate.numerator) >= 0n) continue;
          if (sole) { sole = undefined; break; }
          sole = other;
        }
        if (sole) forced.add(sole);
      }
    }
  }
  return true;
}

/** Other independently verified limits on the same delivery. The input
 * groups can overlap or share count assumptions. Each bound must hold,
 * but satisfying all reported bounds does not certify feasibility. */
export function additionalCuts(graph: Graph, options: Options, primary: SupplyCut | NetworkCut): NetworkCut[] {
  if (!Array.isArray(graph?.boundaries) || !Array.isArray(primary?.conditions) ||
      !Array.isArray(primary.processNodeIds) || (primary.kind !== 'supply-cut' &&
        (primary.kind !== 'network-cut' || !Array.isArray(primary.rows)))) return [];
  const inputs = primary.kind === 'supply-cut'
    ? (primary.supplyMaterialId == null ? [] : [primary.supplyMaterialId])
    : primary.rows.filter(row => row?.kind === 'supply').map(row => row.materialNodeId);
  // With zero or one available inlet a second nonempty set is often
  // impossible. Avoid rebuilding or searching a long single-source line.
  if (!graph.boundaries.some(b => (typeof b?.maxImport === 'number' ||
      (typeof b?.fixedValue === 'number' && b.fixedValue > 0)) &&
      (inputs.length !== 1 || inputs[0] !== b.material))) return [];

  const system = prepare(graph,options);
  const demand = system?.rows.get(primary.demandMaterialId);
  if (!system || demand?.kind !== 'demand') return [];
  if (!alternativeInput(system,demand,new Set(inputs))) return [];
  const budget = {work:32768,pairs:2048};
  const initial = replay(system,demand,primary,budget);
  if (!initial) return [];
  const offers: ReturnType<typeof support>[] = [];
  search(system,[demand],budget,cut => { offers.push(support(cut)); });
  return rankSupports(support(initial), offers).map(i => offers[i - 1].cut);
}
