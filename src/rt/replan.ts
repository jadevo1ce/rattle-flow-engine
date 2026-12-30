import { receiptWord } from './replayReceipt';
import { replanIdOrder } from './branchplan';
import { wordCheck } from './wordcheck';
import type { DriverNode, Graph, Mat, SolveIntCoreOptions, SolveResult } from '../linsolve';
import { deriveBreakpointResidualPlan } from '../breakpoint-residual';
import { readReceipt } from '../flowReceipt';
import { legacyCalculation, rattleOnly } from './execution';
import { sourceApproximation } from './mixedLocks';
import { multiplyRational, rationalFromNumber, subtractRational, type SourceRational } from './sourceArithmetic';
import { nodeLimit } from './treecontrol';
import { smallAdd } from './smallint';
import { wasm } from './replan.generated';
import { runtime } from './runtime';

const rt = runtime('replan', wasm);
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

// Validate the actual decision, not just its discriminant. Return the
// kernel word, and never call a solver from inside a workspace transaction.
function checked<T extends number | bigint | undefined>(actual: unknown, expected: T, field: string): T {
  if (!Object.is(actual, expected)) throw new Error('Invalid replan ' + field);
  return actual as T;
}

function scalar(first: unknown, replay: unknown, label: string) {
  if (typeof first !== 'number' || !Object.is(first,replay)) throw new Error('Invalid replan ' + label);
  return first;
}

function distinct(first: unknown, replay: unknown) {
  if (first === replay) throw new Error('Missing independent replan verifier');
}

// An agreeing pair outside the field's domain is still a damaged packet.
// In particular a launch word above 2 must never fall through to a solve.
function decision(field: string, last: number, first: unknown, replay: unknown) {
  const code = receiptWord('replan ' + field, first, replay);
  if (code > last) throw new Error('Invalid replan ' + field);
  return code;
}

// Distinct terminals, not distinct paths, determine eligibility. Keep this
// decision before launch so an ineligible plan never reserves a budget slot.
export function residualReady(supplies: number, targets: number): boolean {
  const result = count(supplies) && count(targets) ? rt.call(({ fn }) => {
    const a = BigInt(supplies), b = BigInt(targets);
    distinct(fn.ready,fn.review_ready);
    return decision('ready',1,fn.ready(a, b),fn.review_ready(a, b)) === 1;
  }) : undefined;
  return result ?? legacyCalculation('replan.ready', () => supplies > 0 && targets === 1);
}

// The two sides are independent. A crossed interval must reach the original
// feasibility check intact, including a frozen integer outside a branch.
export function intersectBound(lower: boolean, inherited: number, local: number): number {
  const result = rt.call(({ fn }) => {
    distinct(fn.bound,fn.review_bound);
    const value = scalar(fn.bound(+lower, inherited, local),
      fn.review_bound(+lower, inherited, local), 'bound');
    // Even signed-zero ties and NaNs must name an input endpoint.
    if (!Object.is(value, inherited) && !Object.is(value, local)) throw new Error('Invalid replan endpoint');
    return value;
  });
  return result ?? legacyCalculation('replan.bound', () =>
    lower ? Math.max(inherited, local) : Math.min(inherited, local));
}

// Use the original order of additions, even if two targets share a column.
// The LP minimizes this cost, hence a positive coefficient for imports.
export function residualObjective(
  size: number, inputs: ReadonlyMap<Mat, number>, outputs: ReadonlyMap<Mat, number>,
  targets: ReadonlySet<Mat>, scale: number,
): number[] {
  const objective = rt.call(api => {
    if (!count(size) || size > 0x2000_0000 / 8) return undefined;
    const { ptr, buffer } = api.workspace(size * 8);
    new Float64Array(buffer, Number(ptr), size).fill(0);
    const columns: [bigint,bigint][] = [];
    for (const material of targets) {
      const input = inputs.get(material), output = outputs.get(material);
      if ((input != null && (!count(input) || input >= size))
        || (output != null && (!count(output) || output >= size))) return undefined;
      columns.push([BigInt(input ?? size), BigInt(output ?? size)]);
    }
    const n = BigInt(size);
    if (columns.length) distinct(api.fn.terminal,api.fn.review_terminal);
    for (const [input,output] of columns)
      checked(api.fn.terminal(ptr,n,input,output,scale),undefined,'terminal status');
    const row = Array.from(new Float64Array(api.memory.buffer, Number(ptr), size));
    new Float64Array(api.memory.buffer, Number(ptr), size).fill(0);
    for (const [input,output] of columns)
      checked(api.fn.review_terminal(ptr,n,input,output,scale),undefined,'terminal replay');
    const replay = new Float64Array(api.memory.buffer, Number(ptr), size);
    for (let j = 0; j < size; j++) checked(row[j],replay[j],'terminal row');
    return row;
  });
  if (objective) return objective;
  return legacyCalculation('replan.objective', () => {
    const row = new Array<number>(size).fill(0);
    for (const material of targets) {
      const input = inputs.get(material), output = outputs.get(material);
      if (input != null) row[input] += scale;
      if (output != null) row[output] -= scale;
    }
    return row;
  });
}

// A continuous subproblem can report zero visits. Never impose the
// one-node minimum used by branch enumeration. Two safe counts fit i64
// even when their sum rounds on conversion back to the public number.
function charge(previous: number, reported: number): number {
  if (count(previous) && count(reported) && !(Object.is(previous, -0) && Object.is(reported, -0))) {
    const left = BigInt(previous), right = BigInt(reported);
    const total = smallAdd(left, right);
    if (total !== undefined && wordCheck(left, 1n, right, 1n, total) === true) return Number(total);
  } else {
    // Preserve binary64 addition for non-counts and paired negative
    // zeros. Only the input slot is present, so no subtraction follows.
    const total = rt.call(({ fn, memory, workspace }) => {
      distinct(fn.terminal,fn.review_terminal);
      const { ptr, buffer } = workspace(8);
      new Float64Array(buffer, Number(ptr), 1)[0] = previous;
      checked(fn.terminal(ptr, 1n, 0n, 1n, reported), undefined, 'charge status');
      const value = new Float64Array(memory.buffer, Number(ptr), 1)[0];
      new Float64Array(memory.buffer, Number(ptr), 1)[0] = previous;
      checked(fn.review_terminal(ptr, 1n, 0n, 1n, reported), undefined, 'charge replay');
      return checked(value, new Float64Array(memory.buffer, Number(ptr), 1)[0], 'charge');
    });
    if (total !== undefined) return total;
  }
  return legacyCalculation('replan.charge', () => previous + reported);
}

function available(limit: number, base: number, spent: number): number {
  if (count(limit) && count(base) && count(spent)) {
    const left = rt.call(({ fn }) => {
      const budget = BigInt(limit), prior = BigInt(base), used = BigInt(spent);
      distinct(fn.available,fn.review_available);
      const remaining = fn.available(budget, prior, used);
      if (typeof remaining !== 'bigint' || remaining < 0n || remaining > budget
          || fn.review_available(budget,prior,used) !== remaining) throw new Error('Invalid replan budget');
      return remaining;
    });
    if (left !== undefined) return Number(left);
  }
  return legacyCalculation('replan.available', () => Math.max(0, Math.max(0, limit - base) - spent));
}

// Only compatibility runs may replay a declined pure decision. No nested
// solve or budget charge is repeated when a later receipt fails.
const Action = { Keep: 0, Pending: 1, Ambiguous: 2, Settle: 3, Retry: 4, Audit: 5 } as const;
function launch(ready: boolean, left: number) {
  const action = count(left) ? rt.call(({ fn }) => {
    distinct(fn.launch,fn.review_launch);
    const code = decision('launch',2,fn.launch(+ready,BigInt(left)),fn.review_launch(+ready,BigInt(left)));
    if (code === 2 && (!ready || left === 0)) throw new Error('Unfunded replan launch');
    return code;
  }) : undefined;
  return action ?? legacyCalculation('replan.launch', () => !ready ? 0 : left === 0 ? 1 : 2);
}

function statusOf(result: SolveResult) {
  return result.status === 'determined' ? 1 : result.status === 'underdetermined' ? 2 : 0;
}

function review(proposing: boolean, candidate: SolveResult, left: number) {
  const status = statusOf(candidate);
  const complete = candidate.integerSearch?.complete;
  const search = complete === false ? 2 : complete === true ? 1 : 0;
  const verified = candidate.verification?.complete === true;
  const missing = proposing && (
    candidate.scales.some(scale => scale.indeterminateReason === 'numeric-range-unavailable')
    || candidate.externals.some(entry => entry.indeterminateReason === 'numeric-range-unavailable')
    || candidate.edges.some(edge => edge.indeterminateReason === 'numeric-range-unavailable'
      || edge.materialFlow?.input.indeterminateReason === 'numeric-range-unavailable'
      || edge.materialFlow?.output.indeterminateReason === 'numeric-range-unavailable')
  );
  const basis = !proposing && !verified && !!candidate.verification?.issues.some(issue =>
    ['primal-infeasible', 'singular-basis', 'negative-reduced-cost'].includes(issue.reason));
  const expected = () => {
    if (complete === false) return Action.Pending;
    if (candidate.status === 'conflict') return Action.Keep;
    if (proposing) {
      if (complete !== true || !verified || missing) return Action.Keep;
      return candidate.status === 'determined' ? Action.Settle : Action.Ambiguous;
    }
    if (basis && left > 0) return Action.Retry;
    return verified && candidate.status === 'determined' ? Action.Audit : Action.Keep;
  };
  const action = count(left) ? rt.call(({ fn }) => {
    distinct(fn.review,fn.inspect_review);
    const args = [+proposing,status,search,+verified,+missing,+basis,BigInt(left)] as const;
    const code = decision('review',proposing ? Action.Settle : Action.Audit,fn.review(...args),fn.inspect_review(...args));
    if ((!proposing && (code === Action.Settle || code === Action.Ambiguous))
        || (code === Action.Retry && left === 0)) throw new Error('Invalid replan phase');
    return code;
  }) : undefined;
  return action ?? legacyCalculation('replan.review', () => expected());
}

const Kind = { Recipe: 0, Import: 1, Source: 2, Target: 3, Path: 4, OtherCut: 5 } as const;
type Kind = typeof Kind[keyof typeof Kind];

function approveChanges(kinds: Kind[], before: number[], after: number[], tol: number): boolean {
  const expected = () => {
    let active = false, improved = false;
    for (let i = 0; i < kinds.length; i++) {
      const a = before[i], b = after[i];
      switch (kinds[i]) {
        case Kind.Recipe: if (Math.abs(a - b) > tol) return false; break;
        case Kind.Import: if (b > a + tol) return false; break;
        case Kind.Source:
          if (b > a + tol) return false;
          active = b < a - tol;
          improved ||= active;
          break;
        case Kind.Target: if (active && b <= a + tol) return false; break;
        case Kind.Path: if (active && b > a + tol) return false; break;
        case Kind.OtherCut: if (b < a - tol) return false; break;
      }
    }
    return improved;
  };
  const accepted = rt.call(api => {
    const size = kinds.length;
    if (size !== before.length || size !== after.length || size * 20 > 0x2000_0000) return undefined;
    const { ptr, buffer } = api.workspace(size * 20);
    const start = Number(ptr);
    new Float64Array(buffer, start, size).set(before);
    new Float64Array(buffer, start + size * 8, size).set(after);
    new Uint32Array(buffer, start + size * 16, size).set(kinds);
    const n = BigInt(size);
    const args = [ptr + 16n * n, n, ptr, n, ptr + 8n * n, n, tol] as const;
    function intact(buffer: ArrayBufferLike) {
      const numbers = new Float64Array(buffer, start, 2 * size);
      const tags = new Uint32Array(buffer, start + 16 * size, size);
      for (let i = 0; i < size; i++) {
        checked(numbers[i], before[i], 'audit before');
        checked(numbers[i + size], after[i], 'audit after');
        checked(tags[i], kinds[i], 'audit kind');
      }
    }
    distinct(api.fn.audit,api.fn.review_audit);
    const code = api.fn.audit(...args);
    intact(api.memory.buffer);
    const replay = api.fn.review_audit(...args);
    intact(api.memory.buffer);
    return decision('audit',1,code,replay) === 1;
  });
  if (accepted !== undefined) return accepted;
  return legacyCalculation('replan.audit', () => expected());
}

// The original scale test runs in audit. A change smaller than its
// tolerance can still move an unrelated material by a visible amount.
// Check each column before aggregation, including both sides of a gross
// transfer. A pair of exact receipts may differ even at the same display
// value. Without that pair compare both represented binary64 amounts.
function protectedPortChanges(
  recipe: DriverNode['recipes'][number], before: SolveResult['scales'][number],
  after: SolveResult['scales'][number], changes: number[],
): boolean {
  const first = readReceipt(before)?.quantity, second = readReceipt(after)?.quantity;
  if (first && second ? first.numerator === second.numerator && first.denominator === second.denominator
      : Object.is(before.value, after.value)) return true;
  const a = first && second ? first : rationalFromNumber(before.value);
  const b = first && second ? second : rationalFromNumber(after.value);
  const change = a && b && subtractRational(b, a);
  if (!change) return false;
  // Round the change once. Comparing the rounded endpoints could lose
  // the entire difference, and the existing audit accepts equality at tol.
  const append = (rate: number, source?: SourceRational) => {
    const unit = source ?? rationalFromNumber(rate);
    const flow = unit && multiplyRational(change, unit);
    const rounded = flow && sourceApproximation(flow);
    if (rounded == null) return false;
    changes.push(rounded);
    return true;
  };
  for (const [material, rate] of Object.entries(recipe.rates)) {
    if (!append(rate, recipe.exactRates?.[material])) return false;
  }
  for (const { input, output } of Object.values(recipe.materialFlows ?? {})) {
    if (!append(input) || !append(output)) return false;
  }
  return true;
}

// Preserve filter order while avoiding a separate full scan for each driver.
function byDriver(scales: SolveResult['scales']) {
  const rows = new Map<string, SolveResult['scales']>();
  for (const scale of scales) {
    const row = rows.get(scale.driver);
    if (row) row.push(scale);
    else rows.set(scale.driver, [scale]);
  }
  return rows;
}

function driverDomain(drivers: DriverNode[], eligible: Set<string>) {
  const domain = rt.call(({ fn }) => {
    const protectedDrivers: DriverNode[] = [], decisions: DriverNode[] = [];
    if (drivers.length) distinct(fn.driver_role,fn.review_driver_role);
    for (const driver of drivers) {
      const onPath = eligible.has(driver.id), discrete = !!driver.discrete;
      const fixed = driver.fixedCount != null, temporary = driver.fixedCountOrigin === 'solver';
      const args = [+onPath,+discrete,+fixed,+temporary] as const;
      const role = decision('driver role',2,fn.driver_role(...args),fn.review_driver_role(...args));
      if (role === 0) protectedDrivers.push(driver);
      else if (role === 2) decisions.push(driver);
    }
    return { protectedDrivers, decisions };
  });
  return domain ?? legacyCalculation('replan.driverRole', () => ({
    protectedDrivers: drivers.filter(driver => !eligible.has(driver.id)),
    decisions: drivers.filter(driver => eligible.has(driver.id) && driver.discrete
      && (driver.fixedCount == null || driver.fixedCountOrigin === 'solver')),
  }));
}

// One allocation per batch, reused across arbitrarily many drivers. The
// writable count cell is disjoint from every input row, even for zero rows.
// null is a policy rejection. Only undefined replays the numeric operation.
function materialize(
  drivers: DriverNode[], rows: ReturnType<typeof byDriver>, frozen: boolean, tol: number,
): Map<string, number> | null {
  const counts = rt.call(({ fn, workspace, memory }) => {
    if (drivers.length) distinct(fn.materialize,fn.review_materialize);
    let width = 1;
    for (const { id } of drivers) width = Math.max(width, rows.get(id)?.length ?? 0);
    if ((width + 1) * 8 > 0x2000_0000) return undefined;
    const { ptr, buffer } = workspace((width + 1) * 8);
    const out = ptr + BigInt(width * 8);
    let data = new Float64Array(buffer, Number(ptr), width + 1);
    const result = new Map<string, number>();
    for (const driver of drivers) {
      const row = rows.get(driver.id) ?? [];
      let known = true;
      for (let i = 0; i < row.length; i++) {
        data[i] = row[i].value;
        if (!row[i].determined) known = false;
      }
      const pinned = driver.fixedCount != null && driver.fixedCountOrigin !== 'solver';
      const args = [ptr, BigInt(row.length), out, 1n, +frozen,
        +known, Number(!!driver.discrete), +pinned, tol] as const;
      // Distinct sentinels ensure a missing store cannot appear to match.
      data[width] = -0.25;
      const first = fn.materialize(...args);
      if (memory.buffer !== data.buffer) data = new Float64Array(memory.buffer, Number(ptr), width + 1);
      for (let i = 0; i < row.length; i++) checked(data[i],row[i].value,'count input');
      const value = data[width];
      if (value === -0.25) throw new Error('Missing replan count');
      data[width] = 0.25;
      const code = decision('count',2,first,fn.review_materialize(...args));
      if (code === 1 && (!frozen || !pinned)) throw new Error('Invalid replan pin');
      if (memory.buffer !== data.buffer) data = new Float64Array(memory.buffer, Number(ptr), width + 1);
      for (let i = 0; i < row.length; i++) checked(data[i],row[i].value,'count replay input');
      checked(data[width],value,'rounded count');
      if (code === 0) return null;
      if (code === 2) result.set(driver.id, data[width]);
    }
    return result;
  });
  if (counts !== undefined) return counts;
  return legacyCalculation('replan.materialize', () => {
    const result = new Map<string, number>();
    for (const driver of drivers) {
      const row = rows.get(driver.id) ?? [];
      if (frozen && (!row.length || row.some(s => !s.determined || !Number.isFinite(s.value)))) return null;
      const raw = row.reduce((sum, scale) => sum + scale.value, 0);
      const nearest = Math.round(raw);
      if (!frozen && !Number.isFinite(raw)) return null;
      if ((!frozen || driver.discrete) && Math.abs(raw - nearest) > tol) return null;
      if (frozen && driver.fixedCount != null && driver.fixedCountOrigin !== 'solver') continue;
      if (frozen && !driver.discrete) return null;
      result.set(driver.id, nearest);
    }
    return result;
  });
}

// The last observation of a material wins. Keep signed raw observations
// until after this projection, including NaN and either zero.
function externalFlows(entries: SolveResult['externals']) {
  const mapped = rt.call(({ fn }) => {
    const inputs = new Map<Mat, number>(), outputs = new Map<Mat, number>();
    if (entries.length) distinct(fn.flow,fn.review_flow);
    for (const entry of entries) {
      const { material, value } = entry;
      inputs.set(material, scalar(fn.flow(value, 0), fn.review_flow(value, 0), 'input'));
      outputs.set(material, scalar(fn.flow(value, 1), fn.review_flow(value, 1), 'output'));
    }
    return { inputs, outputs };
  });
  if (mapped) return mapped;
  return legacyCalculation('replan.externalFlows', () => {
    const inputs = new Map<Mat, number>(), outputs = new Map<Mat, number>();
    for (const entry of entries) {
      inputs.set(entry.material, Math.max(0, entry.value));
      outputs.set(entry.material, Math.max(0, -entry.value));
    }
    return { inputs, outputs };
  });
}

type ResidualFinishOutcome = {
  result?: SolveResult;
  exploredNodes: number;
  pending: boolean;
  reason?: 'node-budget';
};

// The child search has already classified its stop. In particular a gap in
// integer coverage has no budget reason, even at the last allowed node.
function interrupted(result: SolveResult, exploredNodes: number): ResidualFinishOutcome {
  return { result, exploredNodes, pending: true, reason: result.integerSearch?.reason };
}

type ColumnOrder = { order: ArrayLike<number>; inverse: ArrayLike<number> };
const trivialOrders: ColumnOrder[] = [{ order: [], inverse: [] }, { order: [0], inverse: [0] }];

function privateOrder(rows: readonly { id: string }[]): ColumnOrder {
  if (rows.length < 2) return trivialOrders[rows.length];
  const ids = rows.map(row => row.id);
  return replanIdOrder(ids) ?? legacyCalculation('replan.order', () => {
    const order = ids.map((_, i) => i).sort((i, j) => ids[i] < ids[j] ? -1 : ids[i] > ids[j] ? 1 : 0);
    const inverse: number[] = [];
    order.forEach((original, i) => { inverse[original] = i; });
    return { order, inverse };
  });
}

// One linear packet, boundaries first and then singleton driver groups.
// Group numbers identify the first declaration, even for nonadjacent
// duplicates. The kernel chooses the complete retry order for both lists.
function retryGraph(graph: Graph): Graph {
  const reordered = rt.call(({ fn, memory, workspace }) => {
    const ports = graph.boundaries.length, drivers = graph.drivers.length, size = ports + drivers;
    if (size * 12 > 0x2000_0000) return;
    distinct(fn.retry_order,fn.verify_retry_order);
    const first = new Map<Mat, number>(), labels = new Uint32Array(size);
    for (let i = 0; i < ports; i++) {
      const { material } = graph.boundaries[i];
      const group = first.get(material);
      if (group == null) first.set(material, i);
      labels[i] = group ?? i;
    }
    for (let i = ports; i < size; i++) labels[i] = i;
    const { ptr, buffer } = workspace(size * 12);
    const start = Number(ptr), out = start + size * 4;
    new Uint32Array(buffer, start, size).set(labels);
    new Uint32Array(buffer, out, size * 2).fill(size);
    const n = BigInt(size);
    const args = [ptr, n, ptr + 4n * n, n, ptr + 8n * n, n] as const;
    function intact() {
      const keys = new Uint32Array(memory.buffer, start, size);
      for (let i = 0; i < size; i++) checked(keys[i], labels[i], 'retry label');
    }
    checked(fn.retry_order(...args), 1, 'retry order');
    intact();
    const saved = new Uint32Array(memory.buffer, out, size * 2).slice();
    checked(fn.verify_retry_order(...args), 1, 'retry order certificate');
    intact();
    const live = new Uint32Array(memory.buffer, out, size * 2);
    const nextDrivers: Graph['drivers'] = [], nextPorts: Graph['boundaries'] = [];
    for (let i = 0; i < size; i++) {
      const source = saved[i];
      if (source >= size || saved[size + source] !== i || (i < drivers) !== (source >= ports))
        throw new Error('Invalid replan retry permutation');
      checked(live[i], source, 'retry index');
      checked(live[size + i], saved[size + i], 'retry inverse');
      if (i < drivers) nextDrivers.push(graph.drivers[source - ports]);
      else nextPorts.push(graph.boundaries[source]);
    }
    return { ...graph, drivers: nextDrivers, boundaries: nextPorts };
  });
  return reordered ?? legacyCalculation('replan.retryOrder', () => {
    const ports = new Map<Mat, Graph['boundaries']>();
    for (const b of graph.boundaries) {
      const group = ports.get(b.material);
      if (group) group.push(b);
      else ports.set(b.material, [b]);
    }
    return { ...graph, drivers: [...graph.drivers].reverse(), boundaries: [...ports.values()].reverse().flat() };
  });
}

export function finishIntegerBreakpointResidual(
  graph: Graph, base: SolveResult, options: SolveIntCoreOptions,
  solve: (g: Graph, options: SolveIntCoreOptions) => SolveResult, tol: number,
): ResidualFinishOutcome | undefined {
  const skip = !!options.skipResidualFinish;
  const hold = graph.boundaries.some(boundary => boundary.surplusPolicy === 'hold');
  const unique = base.status === 'determined';
  const verified = base.verification?.complete === true;
  const complete = base.integerSearch?.complete === true;
  const admitted = rt.call(({ fn }) => {
    const args = [+skip,+hold,+unique,+verified,+complete] as const;
    distinct(fn.eligible,fn.review_eligible);
    return decision('eligibility',1,fn.eligible(...args),fn.review_eligible(...args));
  }) ?? legacyCalculation('replan.eligible', () => +(!skip && !hold && unique && verified && complete));
  if (!admitted || !base.integerSearch) return undefined;

  const plan = deriveBreakpointResidualPlan(graph, base);
  const terminalTargets = new Set(plan.supplies.flatMap(supply => supply.targetMaterials));
  const totalBudget = nodeLimit(options.maxSearchNodes ?? 512);
  const baseExplored = base.integerSearch.exploredNodes;
  const remaining = available(totalBudget, baseExplored, 0);
  // Check the public budget after selecting one terminal, before validating
  // frozen drivers. This order determines whether zero budget is reported.
  const next = launch(residualReady(plan.supplies.length, terminalTargets.size), remaining);
  if (next === 0) return undefined;
  if (next === 1) return { exploredNodes: baseExplored, pending: true, reason: 'node-budget' };
  // A later structural check may keep the base without running another
  // search. Launch still needed strictly more than the base charge.
  options.onReplayConstraint?.('reserve');

  const { decisions, protectedDrivers } = driverDomain(graph.drivers, new Set(plan.eligibleDriverIds));
  if (!decisions.length) return undefined;
  const frozenDriverIds = new Set(plan.supplies.flatMap(supply => supply.producerDriverIds));
  const firstDriver = new Map<string, DriverNode>();
  for (const driver of graph.drivers) if (!firstDriver.has(driver.id)) firstDriver.set(driver.id, driver);
  const frozen: DriverNode[] = [];
  for (const id of frozenDriverIds) {
    const driver = firstDriver.get(id);
    if (!driver) return undefined;
    frozen.push(driver);
  }
  const baseRows = byDriver(base.scales);
  const frozenCounts = materialize(frozen, baseRows, true, tol);
  if (!frozenCounts) return undefined;
  const sourceBounds = new Map<string, { min: number; max: number }>();
  for (const [id, value] of frozenCounts) sourceBounds.set(id, { min: value, max: value });
  const baseExternal = externalFlows(base.externals);
  const residualSourceMaterials = new Set(plan.supplies.map(supply => supply.material));
  const importCaps = new Map<Mat, number>();
  const seenImports = new Set<Mat>();
  for (const boundary of graph.boundaries) {
    if (seenImports.has(boundary.material)) continue;
    seenImports.add(boundary.material);
    if (!boundary.exportOnly) importCaps.set(boundary.material, baseExternal.inputs.get(boundary.material) ?? 0);
  }

  // Retain the checked inverse for the later audit. A repeated label
  // cannot stand in for its original recipe column.
  const sortedColumn = new Map<string, ArrayLike<number>>();
  const residualGraph: Graph = {
    ...graph,
    drivers: Array.from(privateOrder(graph.drivers).order, index => {
      const driver = graph.drivers[index];
      const { order, inverse } = privateOrder(driver.recipes);
      sortedColumn.set(driver.id, inverse);
      return { ...driver, recipes: Array.from(order, i => driver.recipes[i]) };
    }),
    boundaries: [...graph.boundaries],
  };

  // Discover counts in the terminal objective, then certify in the original
  // objective domain. The callback never runs inside a Wasm workspace call.
  // The refinement may eventually be discarded. Its budget checks are
  // then invisible in the reported charge, so require the same allowance.
  options.onReplayConstraint?.('same-budget');
  const proposal = solve(residualGraph, {
    maxSearchNodes: remaining,
    exactVerification: options.exactVerification,
    residualImportCaps: importCaps,
    residualExportTargets: terminalTargets,
    residualDriverBounds: sourceBounds,
    skipResidualFinish: true,
  });
  let refinedExplored = proposal.integerSearch?.exploredNodes ?? 0;
  const proposalAction = review(true, proposal, 0);
  if (proposalAction === Action.Pending) {
    return interrupted(proposal, charge(baseExplored, refinedExplored));
  }
  if (proposalAction === Action.Ambiguous && proposal.integerSearch) {
    const exploredNodes = charge(baseExplored, refinedExplored);
    return {
      result: {
        ...proposal,
        integerSearch: { ...proposal.integerSearch, exploredNodes, nodeBudget: totalBudget },
      },
      exploredNodes,
      pending: false,
    };
  }
  if (proposalAction !== Action.Settle) return undefined;

  const settledCounts = materialize(decisions, byDriver(proposal.scales), false, tol);
  if (!settledCounts) return undefined;
  const certificationBudget = available(totalBudget, baseExplored, refinedExplored);
  if (launch(true, certificationBudget) === 1) {
    return { result: proposal, exploredNodes: charge(baseExplored, refinedExplored), pending: true, reason: 'node-budget' };
  }
  const certificationGraph: Graph = {
    ...residualGraph,
    drivers: residualGraph.drivers.map(driver => settledCounts.has(driver.id)
      ? { ...driver, fixedCount: settledCounts.get(driver.id), exactFixedCount: undefined, fixedCountOrigin: 'user' as const }
      : driver),
  };
  const certificationOptions: SolveIntCoreOptions = {
    maxSearchNodes: certificationBudget,
    exactVerification: options.exactVerification,
    skipResidualFinish: true,
  };
  let refined = solve(certificationGraph, certificationOptions);
  refinedExplored = charge(refinedExplored, refined.integerSearch?.exploredNodes ?? 0);
  const retryBudget = available(totalBudget, baseExplored, refinedExplored);
  let action = review(false, refined, retryBudget);
  if (action === Action.Retry) {
    const retry = solve(retryGraph(certificationGraph), { ...certificationOptions, maxSearchNodes: retryBudget });
    refinedExplored = charge(refinedExplored, retry.integerSearch?.exploredNodes ?? 0);
    const verifiedRetry = retry.verification?.complete === true;
    const take = rt.call(({ fn }) => {
      const args = [statusOf(retry),+verifiedRetry] as const;
      distinct(fn.use_retry,fn.review_use_retry);
      return decision('retry',1,fn.use_retry(...args),fn.review_use_retry(...args));
    }) ?? legacyCalculation('replan.useRetry', () => +(retry.status === 'determined' && verifiedRetry));
    // A rejected point may still carry a mandatory search interruption.
    action = review(false, retry, 0);
    if (take || action === Action.Pending) refined = retry;
    else if (action !== Action.Keep) return undefined;
  }
  const exploredNodes = charge(baseExplored, refinedExplored);
  if (action === Action.Pending) return interrupted(refined, exploredNodes);
  if (action !== Action.Audit) return undefined;

  // Preserve per-recipe identity for independent drivers. Material rows then
  // follow the original import, source, terminal, path and other-cut order.
  const kinds: Kind[] = [], before: number[] = [], after: number[] = [];
  const record = (kind: Kind, a: number, b: number) => {
    kinds.push(kind);
    before.push(a);
    after.push(b);
  };
  const refinedRows = byDriver(refined.scales);
  const portChanges: number[] = [];
  for (const driver of protectedDrivers) {
    const original = baseRows.get(driver.id) ?? [], settled = refinedRows.get(driver.id) ?? [];
    const inverse = sortedColumn.get(driver.id);
    if (!inverse || original.length !== driver.recipes.length || settled.length !== original.length) return undefined;
    for (let i = 0; i < original.length; i++) {
      const scale = original[i], candidate = settled[inverse[i]];
      if (!scale.determined || !candidate?.determined || scale.recipe !== driver.recipes[i].id
          || candidate.recipe !== scale.recipe) return undefined;
      if (rattleOnly && !protectedPortChanges(driver.recipes[i], scale, candidate, portChanges)) return undefined;
      record(Kind.Recipe, scale.value, candidate.value);
    }
  }

  // Keep the permutation-checked scale rows contiguous. The same Rattle
  // move predicate also checks each measured change against zero.
  for (const delta of portChanges) record(Kind.Recipe, 0, delta);
  const refinedExternal = externalFlows(refined.externals);
  for (const [material, cap] of importCaps) {
    record(Kind.Import, cap, refinedExternal.inputs.get(material) ?? 0);
  }
  const output = (flows: ReturnType<typeof externalFlows>, material: Mat) => flows.outputs.get(material) ?? 0;
  // Every supply has a nonempty target set. Launch requires the union to
  // have size one, so the verified terminal reading can be used directly.
  const [terminal] = terminalTargets;
  for (const supply of plan.supplies) {
    record(Kind.Source, output(baseExternal, supply.material), output(refinedExternal, supply.material));
    record(Kind.Target, output(baseExternal, terminal), output(refinedExternal, terminal));
    for (const material of supply.pathMaterials) {
      record(Kind.Path, output(baseExternal, material), output(refinedExternal, material));
    }
  }
  for (const boundary of graph.boundaries) {
    if (!boundary.balanceBreakpoint || !(boundary.exportOnly || boundary.minimizeImport)
      || residualSourceMaterials.has(boundary.material)) continue;
    record(Kind.OtherCut, output(baseExternal, boundary.material), output(refinedExternal, boundary.material));
  }
  if (!approveChanges(kinds, before, after, tol)) return undefined;
  return {
    result: { ...refined, integerSearch: { complete: true, exploredNodes, nodeBudget: totalBudget } },
    exploredNodes,
    pending: false,
  };
}
