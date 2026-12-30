import * as replay from '../rt/replayRational';
import { cross } from '../rt/replayInteger';
import {
  diagnosticAdd as addRational, compareRational, divideRational, multiplyRational, negateRational,
  rationalFromIntegers, rationalFromNumber, diagnosticSubtract as subtractRational, type SourceRational,
} from '../rt/sourceArithmetic';
import type { DriverNode, Graph } from '../linsolve';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import { exactFlowChainPlan, flowChainPlan, flowChainReplay, FlowOp, type FlowReply } from '../rt/flowchain';
import { mixedApproximation } from '../rt/mixedLocks';
import { chainLinear } from './chainLinear';
import {
  differences, encodable, limitOf, readFlowSources, type FixedFlowOptions, type FixedFlows,
} from './fixedFlows';

type Q = SourceRational;
type Sources = NonNullable<ReturnType<typeof readFlowSources>>;
type Fact = FixedFlows['ports'][number];
type Count = {
  processNodeId: string; count: number; exact: Q;
  materialNodeIds: string[]; fixedProcessNodeIds: string[]; deliveryMaterialNodeIds: string[];
  method?: 'linear';
  linear?: { processNodeIds: string[]; pivotMaterialNodeIds: string[] };
};
export type FlowChain = FixedFlows & { counts: Count[] };
const zero = rationalFromIntegers(0n)!;

// A strict internal row is closed before search. An ordinary intermediate
// can later spill. The UI's intent alone does not disable that outlet.
function targetFor(data: Sources, id: string): Q | undefined {
  if (data.uncertain.has(id)) return;
  const b = data.bounds.get(id);
  if (!b) return data.strict.has(id) ? zero : undefined;
  if (data.strict.has(id) || b.surplusPolicy !== 'all' || b.balanceBreakpoint || b.minimizeImport ||
      (b.directionOrigin !== undefined && b.directionOrigin !== 'user' && b.directionOrigin !== 'model') ||
      [b.importOnly,b.exportOnly,b.authoredLimit].some(x => x !== undefined && typeof x !== 'boolean')) return;
  const pin = limitOf(b,data.exact);
  if (pin) {
    // Full processing clears the delivery slack, leaving exactly the
    // reserved output. A positive import cap still permits partial use.
    if (pin.numerator === '0') return zero;
    if (!b.importOnly && compareRational(pin,zero) === -1) return negateRational(pin);
    return;
  }
  if (b.exportOnly && !b.importOnly && [b.fixedValue,b.maxImport,b.minExport,b.exactLimit,b.authoredLimit]
    .every(x => x === undefined)) return zero;
}

type Line = {
  id: string; fixed?: Q; seeds: string[];
  terms: { driver: DriverNode; rate?: Q }[];
};
type Equation = {
  id: string; fixed: Q; seeds: string[]; target: Q;
  terms: { driver: DriverNode; rate: Q }[];
};

// A caller-supplied fact is only a reference. Check its signed value
// against the same source representation used for the original driver.
function factsByMaterial(facts: FixedFlows) {
  const index = new Map<string,Map<string,Fact | undefined>>();
  for (const fact of facts.ports) {
    if (!fact) continue;
    const { materialNodeId:id, processNodeId:key } = fact;
    let row = index.get(id);
    if (!row) { row = new Map(); index.set(id,row); }
    row.set(key,row.has(key) ? undefined : fact);
  }
  return index;
}

export function prepareFlowEquations(data: Sources, facts: FixedFlows) {
  const index = factsByMaterial(facts);
  const lines: Line[] = [], equations: Equation[] = [];
  const blocked = new Set<DriverNode>();
  for (const { id, ports } of data.materials.values()) {
    const target = targetFor(data,id), usable = encodable(ports,data.bounds.has(id));
    const line: Line = { id, fixed:zero, seeds:[], terms:[] };
    for (const { driver, status, count, rates } of ports) {
      if (status === 3 || !rates.every(rate => rate && (!rate.scaled || usable))) {
        line.fixed = undefined;
        continue;
      }
      // An absent entry in any recipe is a zero. All nonzero rates
      // must coincide over every allowed split before using a total.
      const first = rates[0]!.value;
      const rate = rates.every(x => compareRational(x!.value,first) === 0) &&
        (rates.length === driver.recipes.length || first.numerator === '0') ? first : undefined;
      const known = index.get(id)?.get(driver.id);
      if (status === 0 && rate?.numerator !== '0') {
        if (driver.fixedCountOrigin === 'solver' || index.get(id)?.has(driver.id)) {
          line.fixed = undefined;
          continue;
        }
        line.terms.push({driver,rate});
        continue;
      }
      const value = status === 0 || status === 1 ? zero : count && rate && multiplyRational(count,rate);
      if (!value || !known || known.net !== mixedApproximation(value) || replay.compareRational(known.exact,value) !== 0) {
        line.fixed = undefined;
        continue;
      }
      if (line.fixed) line.fixed = addRational(line.fixed,value);
      if (status !== 0 && rates.some(x => x!.value.numerator !== '0')) line.seeds.push(driver.id);
    }
    lines.push(line);
    if (!target) continue;
    if (!line.fixed || line.terms.some(t => !t.rate)) {
      // Never choose one of two competing equalities merely because
      // another endpoint in the second row could not be certified.
      for (const port of ports) if (port.status === 0 &&
          port.rates.some(rate => rate?.value.numerator !== '0')) blocked.add(port.driver);
    } else if (line.terms.length) {
      equations.push({ id, target, fixed:line.fixed, seeds:line.seeds,
        terms:line.terms.map(({driver,rate}) => ({driver,rate:rate!})) });
    }
  }
  return { lines, equations, blocked };
}

type Sparse = { x: number; a: Q }[][];
type Solution = { values: Q[]; linear?: Count['linear'] };

// The comparison build retains its original cutoffs and order of
// rational operations. No strict diagnostic calls these references.
function referenceChainAdmissible(driver: DriverNode, value: Q) {
  if (compareRational(value,zero) === -1 || mixedApproximation(value) == null) return false;
  if (driver.discrete !== undefined && typeof driver.discrete !== 'boolean') return false;
  if (driver.discrete && (value.denominator !== '1' || !Number.isSafeInteger(Number(value.numerator)))) return false;
  if (driver.capCount === undefined) return true;
  const cap = rationalFromNumber(driver.capCount);
  return !!cap && compareRational(value,cap) !== 1;
}

// Compress only the columns and rows left by the single-unknown pass.
// Keep their relative order so the pivot witness names original materials.
function referenceChainCoupled(rows: Equation[], sparse: Sparse, drivers: DriverNode[], values: Q[]): Count['linear'] {
  const slots = new Map<number,number>();
  for (let i = 0; i < drivers.length; i++) if (!values[i]) slots.set(i,slots.size);
  if (slots.size < 2 || slots.size > 32) return;
  const matrix: Q[][] = [], materials: string[] = [];
  for (const [i,row] of rows.entries()) {
    if (!sparse[i].some(t => slots.has(t.x))) continue;
    if (matrix.length >= 64) return;
    const equation = Array<Q>(slots.size).fill(zero);
    let rhs = subtractRational(row.target,row.fixed);
    for (const { x, a } of sparse[i]) {
      const j = slots.get(x);
      if (j !== undefined) equation[j] = a;
      else {
        const term = multiplyRational(a,values[x]);
        rhs = rhs && term && subtractRational(rhs,term);
      }
    }
    if (!rhs) return;
    equation.push(rhs);
    matrix.push(equation);
    materials.push(row.id);
  }
  const solution = chainLinear(matrix);
  if (!solution) return;
  const processNodeIds: string[] = [];
  for (const [x,j] of slots) {
    const value = solution.values[j];
    if (!referenceChainAdmissible(drivers[x],value)) return;
    values[x] = value;
    processNodeIds.push(drivers[x].id);
  }
  return { processNodeIds, pivotMaterialNodeIds:solution.pivots.map(i => materials[i]) };
}

function referenceChainReplay(rows: Equation[], sparse: Sparse, drivers: DriverNode[],
                              steps: Uint32Array): Solution | undefined {
  const values: Q[] = [];
  for (let i = 0; i < steps.length; i += 2) {
    const r = steps[i], j = steps[i+1];
    let rhs = subtractRational(rows[r].target,rows[r].fixed), divisor: Q | undefined;
    for (const { x, a } of sparse[r]) {
      if (x === j) { divisor = a; continue; }
      const term = values[x] && multiplyRational(a,values[x]);
      rhs = rhs && term && subtractRational(rhs,term);
    }
    const value = rhs && divisor && divideRational(rhs,divisor);
    if (!value || !referenceChainAdmissible(drivers[j],value)) return;
    values[j] = value;
  }
  let linear: Count['linear'];
  if (steps.length !== drivers.length*2) {
    linear = referenceChainCoupled(rows,sparse,drivers,values);
    if (!linear) return;
  }
  for (const [i,row] of rows.entries()) {
    let sum: Q | undefined = row.fixed;
    for (const { x, a } of sparse[i]) {
      const term = replay.multiplyRational(a,values[x]);
      sum = sum && term && replay.addRational(sum,term);
    }
    if (!sum || replay.compareRational(sum,row.target) !== 0) return;
  }
  return { values, linear };
}

// Comparisons use 1/2/3 for less/equal/greater. A missing comparison
// never looks like equality. Cap code 0 means the model set no cap.
function comparison(order: number | undefined) {
  return order == null ? 0 : order + 2;
}

function describe(driver: DriverNode, value: Q, out: FlowReply) {
  const parts = replay.rationalParts(value);
  if (!parts) return;
  const magnitude = parts.numerator < 0n ? -parts.numerator : parts.numerator;
  out.x = comparison(compareRational(value,zero));
  out.y = +(mixedApproximation(value) != null);
  out.z = driver.discrete === undefined || driver.discrete === false ? 0 : driver.discrete === true ? 1 : 2;
  out.p = +(parts.denominator === 1n);
  out.q = comparison(cross(magnitude,1n,9007199254740991n,1n));
  if (driver.capCount !== undefined) {
    const cap = rationalFromNumber(driver.capCount);
    out.r = (cap && comparison(compareRational(value,cap))) || 4;
  }
}

// Rattle addresses each individual term. Storage order is stable so a
// coupled pivot always maps back to the material in the source equation.
// A partial result is private until all original rows have been replayed.
function scheduled(rows: Equation[], sparse: Sparse, drivers: DriverNode[],
                   steps: Uint32Array): Solution | false | undefined {
  const values = Array<Q>(drivers.length);
  const slots = new Uint32Array(drivers.length), axes: number[] = [];
  const matrix: Q[][] = [], materials: string[] = [];
  let rhs: Q | undefined, divisor: Q | undefined, equation: Q[] = [];
  let linear: ReturnType<typeof chainLinear>;
  const result = flowChainReplay(rows.length,drivers.length,steps.length/2,(op,i,j,out) => {
    switch (op) {
      case FlowOp.Begin: {
        const r = steps[2*i];
        rhs = subtractRational(rows[r].target,rows[r].fixed);
        divisor = undefined;
        out.x = +(rhs != null);
        out.y = sparse[r].length;
        break;
      }
      case FlowOp.Column:
        out.x = sparse[steps[2*i]][j].x;
        out.y = steps[2*i+1];
        break;
      case FlowOp.Divisor: {
        const row = sparse[steps[2*i]];
        divisor = row[j].a;
        out.x = +(divisor != null);
        out.y = row.length;
        break;
      }
      case FlowOp.Subtract:
      case FlowOp.Reduce: {
        const row = sparse[op === FlowOp.Subtract ? steps[2*i] : i];
        const { x, a } = row[j];
        const term = values[x] && multiplyRational(a,values[x]);
        rhs = rhs && term && subtractRational(rhs,term);
        out.x = +(rhs != null);
        out.y = row.length;
        break;
      }
      case FlowOp.Divide: {
        const value = rhs && divisor && divideRational(rhs,divisor);
        if (value) { values[steps[2*i+1]] = value; out.x = 1; }
        break;
      }
      case FlowOp.Check: {
        const x = steps[2*i+1];
        describe(drivers[x],values[x],out);
        break;
      }
      case FlowOp.Known:
        out.x = +(values[i] != null);
        break;
      case FlowOp.Assign:
        slots[i] = j+1;
        axes[j] = i;
        break;
      case FlowOp.Scan:
      case FlowOp.Locate:
        out.x = slots[sparse[i][j].x];
        out.y = sparse[i].length;
        out.z = matrix.length;
        break;
      case FlowOp.Open:
        equation = Array<Q>(axes.length).fill(zero);
        rhs = subtractRational(rows[i].target,rows[i].fixed);
        out.x = +(rhs != null);
        break;
      case FlowOp.Write: {
        const {x,a} = sparse[i][j];
        equation[slots[x]-1] = a;
        out.x = 1;
        out.y = sparse[i].length;
        break;
      }
      case FlowOp.Append:
        equation.push(rhs!);
        matrix.push(equation);
        materials.push(rows[i].id);
        out.x = matrix.length;
        break;
      case FlowOp.Linear:
        linear = chainLinear(matrix);
        out.x = +(linear != null);
        break;
      case FlowOp.Load: {
        const value = linear?.values[i];
        if (value) { values[axes[i]] = value; out.x = 1; }
        break;
      }
      case FlowOp.CheckLinear:
        describe(drivers[axes[i]],values[axes[i]],out);
        break;
      case FlowOp.Replay:
        rhs = rows[i].fixed;
        out.x = sparse[i].length;
        break;
      case FlowOp.Add: {
        const { x, a } = sparse[i][j];
        const term = replay.multiplyRational(a,values[x]);
        rhs = rhs && term && replay.addRational(rhs,term);
        out.x = +(rhs != null);
        out.y = sparse[i].length;
        break;
      }
      case FlowOp.Equal:
        out.x = comparison(rhs && replay.compareRational(rhs,rows[i].target));
        break;
      default:
        throw new Error('Invalid flow chain command');
    }
  });
  if (!result) return result;
  return { values, linear:linear && {
    processNodeIds: axes.map(x => drivers[x].id),
    pivotMaterialNodeIds: linear.pivots.map(i => materials[i]),
  } };
}

/** One connected set of previously free drivers. Every original row
 * must agree, including any equations not used to solve for a driver. */
function solve(rows: Equation[]): Count[] | undefined {
  const ids = new Map<DriverNode,number>(), seeds = new Set<string>();
  const deliveries: string[] = [];
  if (rows.length > 1024) return;
  let entries = 0;
  for (const row of rows) {
    if ((entries += row.terms.length) > 16384) return;
    for (const id of row.seeds) seeds.add(id);
    if (row.target.numerator !== '0') deliveries.push(row.id);
    for (const { driver } of row.terms) if (!ids.has(driver)) ids.set(driver,ids.size);
  }
  if ((!seeds.size && !deliveries.length) || ids.size > 512) return;
  const flat: number[] = [], ends = new Uint32Array(rows.length);
  const sparse = rows.map((row,i) => {
    const terms = row.terms.map(t => ({ x:ids.get(t.driver)!, a:t.rate })).sort((a,b) => a.x-b.x);
    for (const t of terms) flat.push(t.x);
    ends[i] = flat.length;
    return terms;
  });
  const indices = Uint32Array.from(flat);
  const steps = flowChainPlan(ends,indices,ids.size) ?? (rattleOnly ? undefined
    : legacyCalculation('diagnostics.flowChain', () => exactFlowChainPlan(ends,indices,ids.size)));
  if (!steps) return;
  const drivers = [...ids.keys()];
  const answer = scheduled(rows,sparse,drivers,steps);
  if (answer === false) return;
  const resolved = answer ?? (rattleOnly ? undefined
    : legacyCalculation('diagnostics.flowChainReplay', () => referenceChainReplay(rows,sparse,drivers,steps)));
  if (!resolved) return;
  const { values, linear } = resolved;
  const materialNodeIds = rows.map(r => r.id), fixedProcessNodeIds = [...seeds];
  return drivers.map(({id},i) => ({
    processNodeId:id, count:mixedApproximation(values[i])!, exact:values[i],
    materialNodeIds, fixedProcessNodeIds, deliveryMaterialNodeIds:deliveries,
    ...(linear ? {method:'linear' as const, linear} : {}),
  }));
}

/** Conditional implications only. Keep the fixed facts separate and
 * never insert these quantities as pins in another solve. */
export function flowChain(graph: Graph, options: FixedFlowOptions, facts: FixedFlows): FlowChain {
  const result: FlowChain = { counts:[], ports:[], totals:[] };
  const data = readFlowSources(graph,options);
  if (!data?.complete || !Array.isArray(facts?.ports) || !Array.isArray(facts.totals)) return result;
  const { lines, equations, blocked } = prepareFlowEquations(data,facts);
  const byDriver = new Map<DriverNode,Equation[]>();
  for (const row of equations) for (const { driver } of row.terms) {
    const list = byDriver.get(driver);
    if (list) list.push(row);
    else byDriver.set(driver,[row]);
  }
  const visited = new Set<Equation>();
  for (const row of equations) {
    if (visited.has(row)) continue;
    const component = [row];
    visited.add(row);
    let invalid = false;
    for (let i = 0; i < component.length; i++) for (const { driver } of component[i].terms) {
      if (blocked.has(driver)) invalid = true;
      const neighbours = byDriver.get(driver);
      if (!neighbours) continue;
      byDriver.delete(driver);
      for (const next of neighbours) if (!visited.has(next)) {
        visited.add(next);
        component.push(next);
      }
    }
    if (!invalid) {
      const counts = solve(component);
      if (counts) result.counts.push(...counts);
    }
  }
  if (!result.counts.length) return result;
  const values = new Map(result.counts.map(c => [c.processNodeId,c.exact]));
  for (const { id, fixed, terms } of lines) {
    if (!terms.length) continue;
    let sum = fixed;
    for (const { driver, rate } of terms) {
      const count = values.get(driver.id);
      const value = count?.numerator === '0' ? zero : count && rate && multiplyRational(count,rate);
      const net = value && mixedApproximation(value);
      if (!value || net == null) { sum = undefined; continue; }
      result.ports.push({processNodeId:driver.id,materialNodeId:id,exact:value,net});
      if (sum) sum = addRational(sum,value);
    }
    const net = sum && mixedApproximation(sum);
    if (sum && net != null) {
      const total = { materialNodeId:id, net, exact:sum };
      if (!data.uncertain.has(id)) differences(total,data.bounds.get(id),data.exact,data.strict.has(id),data.all.has(id));
      result.totals.push(total);
    }
  }
  return result;
}
