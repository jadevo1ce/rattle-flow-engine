import {
  rationalFromIntegers, rationalParts, diagnosticSubtract as subtractRational, type SourceRational,
} from '../rt/sourceArithmetic';
import type { Graph } from '../linsolve';
import { mixedApproximation } from '../rt/mixedLocks';
import { diagnosticStepGap } from '../rt/stepgap';
import { readFlowSources, type FixedFlowOptions, type FixedFlows } from './fixedFlows';
import { prepareFlowEquations } from './flowChain';

type Q = SourceRational;
type Equation = ReturnType<typeof prepareFlowEquations>['equations'][number];

export type StepGap = {
  kind: 'step-gap';
  materialNodeId: string;
  processNodeIds: string[];
  fixedProcessNodeIds: string[];
  direction: 'consume' | 'produce';
  all: boolean;
  fixed: number; delivery: number; required: number;
  step: number; lower: number; upper: number;
  exact: { fixed: Q; delivery: Q; required: Q; step: Q; lower: Q; upper: Q; rates: Q[] };
};

function evidence(row: Equation, all: boolean): StepGap | undefined {
  if (!row.terms.length || row.terms.length > 8192) return;
  const rhs = subtractRational(row.target,row.fixed);
  const parts = rhs && rationalParts(rhs);
  if (!parts?.numerator) return;
  const input: [bigint,bigint][] = [[parts.numerator,parts.denominator]];
  for (const { driver, rate } of row.terms) {
    // A discrete total can split freely among recipes. The shared
    // equation builder has already checked equality of every signed
    // rate, including a zero for a recipe without this material.
    if (driver.discrete !== true || (driver.capCount !== undefined &&
        (!Number.isFinite(driver.capCount) || driver.capCount < 0))) return;
    const pair = rationalParts(rate);
    if (!pair) return;
    input.push([pair.numerator,pair.denominator]);
  }
  const plan = diagnosticStepGap(input);
  if (!plan) return;
  const required = rationalFromIntegers(plan.required,plan.scale);
  const step = rationalFromIntegers(plan.step,plan.scale);
  const lower = rationalFromIntegers(plan.lower,plan.scale);
  const upper = rationalFromIntegers(plan.upper,plan.scale);
  if (!required || !step || !lower || !upper) return;
  const exact = {fixed:row.fixed, delivery:row.target, required, step, lower, upper,
    rates:row.terms.map(t => t.rate)};
  const fixed = mixedApproximation(row.fixed), delivery = mixedApproximation(row.target);
  const need = mixedApproximation(required), unit = mixedApproximation(step);
  const lo = mixedApproximation(lower), hi = mixedApproximation(upper);
  if (fixed == null || delivery == null || need == null || unit == null || lo == null || hi == null) return;
  return {
    kind:'step-gap', materialNodeId:row.id, processNodeIds:row.terms.map(t => t.driver.id),
    fixedProcessNodeIds:row.seeds, direction:parts.numerator < 0n ? 'consume' : 'produce', all,
    fixed, delivery, required:need, step:unit, lower:lo, upper:hi, exact,
  };
}

/** Check each original closed equation independently. The adjacent
 * multiples describe a necessary condition, not attainable settings. */
export function stepGaps(graph: Graph, options: FixedFlowOptions, facts: FixedFlows): StepGap[] {
  const data = readFlowSources(graph,options);
  if (!data?.complete || !Array.isArray(facts?.ports) || !Array.isArray(facts.totals)) return [];
  for (const group of [graph.breakpointSupplies,graph.breakpointSupplyQueries,
    graph.breakpointSupplyFailures,graph.breakpointSupplyNumericFallbacks]) {
    if (group !== undefined && (!Array.isArray(group) || group.some(x => typeof x?.material !== 'string'))) return [];
  }
  // Gross legs can be settled separately at breakpoints. Do not infer
  // an integer obstruction from just the net of such a port.
  const gross = new Set<string>();
  for (const driver of graph.drivers) for (const recipe of driver.recipes) {
    if (recipe.materialFlows) for (const id of Object.getOwnPropertyNames(recipe.materialFlows)) gross.add(id);
  }
  const { equations } = prepareFlowEquations(data,facts);
  const gaps: StepGap[] = [];
  for (const row of equations) {
    if (gross.has(row.id)) continue;
    const all = data.all.has(row.id) || data.bounds.get(row.id)?.surplusPolicy === 'all';
    const gap = evidence(row,all);
    if (gap) gaps.push(gap);
    if (gaps.length === 4) break;
  }
  return gaps;
}
