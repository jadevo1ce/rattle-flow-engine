import type { FlowDiagnostic } from './contract';
import type { Graph, SolverConstraintRef } from '../linsolve';
import { flowKernelEnabled } from '../flow-kernel';
import {
  blockCount, blockDriver, blockPort, blockRate, blockRequired, blockRoot, blockTrace, blockWalk, blockWitness,
  noPredecessor,
} from '../rt/causal';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import { matchesSourceRhs } from '../rt/mixedLocks';
import { kernelFailureEpoch, withRepairKernels } from '../rt/runtime';
import { recipeFields } from './countGap';

type Options = {
  canvasMaterialIds: ReadonlySet<string>;
  canvasProcessIds: ReadonlySet<string>;
  excludedMaterials?: ReadonlySet<string>;
};
type Driver = Graph['drivers'][number];
type Material = { id: string; vertex: number; producers: number[]; consumers: number[]; uncertain: boolean };

/** A closed, positive-only material row forces its producing recipes to zero.
 * The proof is optional. A declined receipt cannot report infeasibility
 * or latch the required breakpoint solver's causal workspace off. */
export function analyzeProcessingBlockers(graph: Graph, options: Options): FlowDiagnostic[] {
  if (!graph.mustProcessMaterials?.length || !graph.strictClosedMaterials?.length) return [];
  if (!rattleOnly && !flowKernelEnabled)
    return legacyCalculation('diagnostics.processing', () => referenceBlockers(graph, options));
  const epoch = kernelFailureEpoch();
  try {
    const result = withRepairKernels(() => processingProof(graph, options));
    return result && kernelFailureEpoch() === epoch ? result : [];
  } catch {
    return [];
  }
}

function processingProof(graph: Graph, options: Options): FlowDiagnostic[] | undefined {
  const closed = new Set(graph.strictClosedMaterials);
  const boundaries = new Map<string, Graph['boundaries'][number]>();
  for (const boundary of graph.boundaries) {
    if (!boundaries.has(boundary.material)) boundaries.set(boundary.material, boundary);
  }
  const materials = new Map<string, Material>();
  const produced = new Set<Material>(), consumed = new Set<Material>();
  const recipes: { driver: Driver; inputs: Material[]; outputs: Material[] }[] = [];
  const groups: { driver: Driver; role: number; members: number[] }[] = [];
  const counts: number[] = [];
  const ids = new Set<string>();
  let entries = 0;
  for (const driver of graph.drivers) {
    if (!driver.id || ids.has(driver.id) || recipes.length + driver.recipes.length > 512
      || driver.sourceCountUnavailable || (driver.fixedCountOrigin !== undefined &&
        driver.fixedCountOrigin !== 'user' && driver.fixedCountOrigin !== 'solver')) return;
    ids.add(driver.id);
    const { fixedCount, capCount, exactFixedCount } = driver;
    if ((fixedCount != null && (!Number.isFinite(fixedCount) || fixedCount < 0))
      || (capCount != null && (!Number.isFinite(capCount) || capCount < 0))
      || (exactFixedCount !== undefined && (fixedCount == null || !matchesSourceRhs(fixedCount, exactFixedCount)))) return;
    const role = blockDriver(fixedCount, capCount, driver.fixedCountOrigin === 'solver',
      options.canvasProcessIds.has(driver.id));
    if (role === undefined) return;
    const members: number[] = [];
    groups.push({ driver, role, members });
    for (const recipe of driver.recipes) {
      const index = recipes.length, inputs: Material[] = [], outputs: Material[] = [];
      const fields = recipeFields(recipe);
      if (!fields || recipe.sourceRateUnavailable) return;
      recipes.push({ driver, inputs, outputs });
      members.push(index);
      counts.push(role === 0 ? 0 : 1);
      for (const [id, valid] of fields) {
        if (!valid || !id || id in Object.prototype) return;
        if (!Object.prototype.propertyIsEnumerable.call(recipe.rates, id)) {
          if (Object.hasOwn(recipe.rates, id) || recipe.exactRates?.[id] || recipe.projectionRates?.[id]) return;
          continue;
        }
        const net = recipe.rates[id], gross = recipe.materialFlows?.[id];
        if (++entries > 8192 || !Number.isFinite(net)) return;
        if (options.excludedMaterials?.has(id)) continue;
        if (gross !== undefined && (!gross || !Number.isFinite(gross.input) || !Number.isFinite(gross.output)
          || gross.input < 0 || gross.output < 0)) return;
        const side = blockRate(net, gross?.input ?? 0, gross?.output ?? 0);
        if (side === undefined || (recipe.requiresExactRates && side !== 0 && !recipe.exactRates?.[id])
          || (recipe.exactRates?.[id] !== undefined && !matchesSourceRhs(net, recipe.exactRates[id]))
          || (recipe.projectionRates?.[id] !== undefined && !matchesSourceRhs(net, recipe.projectionRates[id]))) return;
        if (side === 0) continue;
        let row = materials.get(id);
        if (!row) {
          row = { id, vertex: -1, producers: [], consumers: [], uncertain: false };
          materials.set(id, row);
        }
        if (side === 3) row.uncertain = true;
        if (side === 1) { produced.add(row); row.producers.push(index); outputs.push(row); }
        if (side === 2) { consumed.add(row); row.consumers.push(index); inputs.push(row); }
      }
    }
  }

  const roots = new Map<string, number[]>();
  for (const id of graph.mustProcessMaterials ?? []) {
    const row = materials.get(id);
    if (!row) continue;
    const live = blockCount(row.producers.map(index => counts[index]), false);
    if (!live) return;
    const selected = blockRoot(closed.has(id), options.canvasMaterialIds.has(id), row.uncertain,
      row.consumers.length, live.count);
    if (selected === undefined) return;
    if (selected) {
      roots.set(id, row.producers);
      for (const index of row.producers) counts[index] = 0;
    }
  }
  if (!roots.size) return [];

  // Keep the original first-occurrence order for the initial FIFO and
  // the per-recipe order for output incidences. An uncertain row never
  // gets a vertex, including when just one of its rates was ambiguous.
  const rows = [...new Set([...produced, ...consumed])].filter(row => !row.uncertain);
  const deliveries: { row: Material; role: number; limit: number }[] = [];
  const seeds: number[] = [], imports = new Set<Material>();
  for (const row of rows) {
    const id = row.id, boundary = boundaries.get(id);
    if (boundary && (closed.has(id) || boundary.directionOrigin === 'solver'
      || [boundary.balanceBreakpoint, boundary.exportOnly, boundary.importOnly]
        .some(flag => flag !== undefined && typeof flag !== 'boolean')
      || [boundary.maxImport, boundary.minExport, boundary.fixedValue].filter(n => n != null).length > 1
      || (boundary.authoredLimit && !boundary.exactLimit))) return;
    const kind = boundary?.maxImport != null ? 1 : boundary?.minExport != null ? 2 :
      boundary?.fixedValue != null ? 3 : 0;
    const raw = boundary?.maxImport ?? boundary?.minExport ?? boundary?.fixedValue ?? 0;
    if (!Number.isFinite(raw) || ((kind === 1 || kind === 2) && raw < 0)) return;
    const port = blockPort(!!boundary, !!boundary?.balanceBreakpoint, !!boundary?.exportOnly,
      options.canvasMaterialIds.has(id), kind, raw);
    if (!port || (boundary?.exactLimit && (!kind || !matchesSourceRhs(port.limit, boundary.exactLimit)))) return;
    const available = blockCount(row.producers.map(index => counts[index]), port.allowed);
    if (!available) return;
    row.vertex = counts.length;
    counts.push(available.count);
    if (port.allowed) imports.add(row);
    if (available.seed) seeds.push(row.vertex);
    if (port.role === 2) deliveries.push({ row, ...port });
  }

  const outputs = recipes.map(recipe => recipe.outputs.flatMap(row => row.uncertain ? [] : [row.vertex]));
  const walk = blockWalk([...outputs, ...rows.map(row => row.consumers)], counts, seeds);
  if (!walk) return;

  // The first unavailable input is the predecessor of a stopped recipe.
  // A stopped material needs every producer. Keep root pins distinct from
  // their material vertices so cycles cannot supply their own evidence.
  const forward = Array.from({ length: counts.length + roots.size }, (): number[] => []);
  const backward = forward.map((): number[] => []);
  function link(from: number, to: number) { forward[from].push(to); backward[to].push(from); }
  const pins = new Map<string, number>();
  for (const [id, producers] of roots) {
    const pin = counts.length + pins.size;
    pins.set(id, pin);
    for (const i of producers) link(pin, i);
  }
  for (const [i, recipe] of recipes.entries()) {
    const parent = walk.parent(i);
    if (walk.remaining(i) !== 0) continue;
    if (counts[i] === 0) {
      if (parent !== noPredecessor || walk.stamps[i] !== noPredecessor) return;
      walk.stamps[i] = 0;
      continue;
    }
    if (!recipe.inputs.some(row => row.vertex === parent)
      || !blockWitness(true, false, walk.stamps[i], [walk.stamps[parent]])) return;
    link(parent, i);
  }
  for (const row of rows) {
    if (walk.remaining(row.vertex) !== 0) continue;
    if (!blockWitness(false, imports.has(row), walk.stamps[row.vertex], row.producers.map(i => walk.stamps[i]))) return;
    for (const i of row.producers) link(i, row.vertex);
  }
  const reached = blockTrace(forward, [...pins.values()]);
  if (!reached) return;
  const constraints: SolverConstraintRef[] = [], confirmed: number[] = [];
  for (const { driver, role, members } of groups) {
    // A mandatory consumer can have several independently blocked inputs.
    const causes = [...members, ...members.flatMap(i => recipes[i].inputs.flatMap(row => row.uncertain ? [] : [row.vertex]))];
    const publish = blockRequired(role, members.map(walk.remaining), causes.map(i => reached[i]));
    if (publish === undefined) return;
    if (publish) {
      confirmed.push(...causes);
      constraints.push({ id: `driver:${driver.id}:fixed-count`, kind: 'fixed-process-count',
        driverId: driver.id, value: driver.fixedCount!, origin: 'user' });
    }
  }
  for (const { row, role, limit } of deliveries) {
    // A breakpoint can supply the consumers, but delivering a positive
    // net amount still requires at least one producing recipe.
    const publish = blockRequired(role, row.producers.map(walk.remaining), row.producers.map(i => reached[i]));
    if (publish === undefined) return;
    if (publish) {
      confirmed.push(...row.producers);
      constraints.push({ id: `boundary:${row.id}:fixed`, kind: 'fixed-boundary',
        material: row.id, value: limit, origin: 'user' });
    }
  }
  if (!confirmed.length) return [];
  const accepted = blockTrace(backward, confirmed);
  if (!accepted) return;
  const implicated = [...pins].flatMap(([id, pin]) => accepted[pin] === 1 ? [id] : []);
  return report(implicated, constraints, roots, recipes, options);
}

// Only the isolated, kernel-disabled reference profile runs this implementation.
function referenceBlockers(graph: Graph, options: Options): FlowDiagnostic[] {
  const closed = new Set(graph.strictClosedMaterials ?? []);
  const candidates = (graph.mustProcessMaterials ?? []).filter(id => closed.has(id)
    && options.canvasMaterialIds.has(id) && !options.excludedMaterials?.has(id));
  if (!candidates.length) return [];
  const recipes = graph.drivers.flatMap(driver => driver.recipes.map(recipe => ({ driver, recipe })));
  if (recipes.length > 512) return [];
  const producers = new Map<string, number[]>(), consumers = new Map<string, number[]>();
  const uncertain = new Set<string>();
  let entries = 0;
  for (let index = 0; index < recipes.length; index++) {
    for (const [material, rate] of Object.entries(recipes[index].recipe.rates)) {
      if (++entries > 8192 || !Number.isFinite(rate)) return [];
      if (rate === 0 || options.excludedMaterials?.has(material)) continue;
      const gross = recipes[index].recipe.materialFlows?.[material];
      if (Math.abs(rate) <= 1e-10 * Math.max(1, (gross?.input ?? 0) + (gross?.output ?? 0))) uncertain.add(material);
      const map = rate > 0 ? producers : consumers;
      if (!map.has(material)) map.set(material, []);
      map.get(material)!.push(index);
    }
  }
  // Net-zero self returns can carry a floating-point remainder. They do not
  // prove a forced shutdown; leave those rows to the ordinary solver.
  for (const material of uncertain) { producers.delete(material); consumers.delete(material); }
  const disabled = new Map<number, Set<string>>();
  for (let index = 0; index < recipes.length; index++) {
    const { driver } = recipes[index];
    if (driver.fixedCount === 0 || driver.capCount === 0) disabled.set(index, new Set());
  }
  const roots = new Map<string, number[]>();
  for (const material of candidates) {
    if (uncertain.has(material)) continue;
    const positive = producers.get(material) ?? [];
    if (!positive.length || consumers.get(material)?.length
      || positive.every(index => disabled.has(index))) continue;
    roots.set(material, positive);
    for (const index of positive) {
      if (!disabled.has(index)) disabled.set(index, new Set());
      disabled.get(index)!.add(material);
    }
  }
  if (!roots.size) return [];
  // First boundary per material is the kernel's normalization contract.
  const boundaries = new Map<string, Graph['boundaries'][number]>();
  for (const boundary of graph.boundaries) if (!boundaries.has(boundary.material)) boundaries.set(boundary.material, boundary);
  const canImport = (material: string) => {
    if (closed.has(material)) return false;
    const boundary = boundaries.get(material);
    if (!boundary) return false;
    // A planning breakpoint may still authorize a later conditional input.
    if (boundary.balanceBreakpoint) return true;
    const limit = boundary.maxImport ?? (boundary.minExport != null ? -boundary.minExport : boundary.fixedValue);
    return !boundary.exportOnly && (limit == null || limit > 0);
  };
  const available = new Map([...producers].map(([material, indices]) => [material,
    indices.filter(index => !disabled.has(index)).length]));
  const pending = [...new Set([...producers.keys(), ...consumers.keys()])]
    .filter(material => !canImport(material) && (available.get(material) ?? 0) === 0);
  const unavailableReasons = (material: string) => new Set((producers.get(material) ?? [])
    .flatMap(index => [...(disabled.get(index) ?? [])]));
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const material = pending[cursor];
    const reasons = unavailableReasons(material);
    for (const index of consumers.get(material) ?? []) {
      if (disabled.has(index)) continue;
      disabled.set(index, new Set(reasons));
      for (const [output, rate] of Object.entries(recipes[index].recipe.rates)) {
        if (rate <= 0 || uncertain.has(output) || options.excludedMaterials?.has(output)) continue;
        const count = (available.get(output) ?? 0) - 1;
        available.set(output, count);
        if (count === 0 && !canImport(output)) pending.push(output);
      }
    }
  }
  const implicated = new Set<string>();
  const constraints: SolverConstraintRef[] = [];
  for (const driver of graph.drivers) {
    if (!(driver.fixedCount != null && driver.fixedCount > 0) || driver.fixedCountOrigin === 'solver'
      || !options.canvasProcessIds.has(driver.id)) continue;
    const indices = recipes.flatMap((entry, index) => entry.driver === driver ? [index] : []);
    if (!indices.length || indices.some(index => !disabled.has(index))) continue;
    const reasons = new Set(indices.flatMap(index => [...disabled.get(index)!]));
    // A mandatory consumer can be blocked independently by several inputs.
    for (const index of indices) for (const [material, rate] of Object.entries(recipes[index].recipe.rates)) {
      if (rate < 0 && !options.excludedMaterials?.has(material) && !canImport(material)
        && (available.get(material) ?? 0) === 0) for (const reason of unavailableReasons(material)) reasons.add(reason);
    }
    if (!reasons.size) continue;
    for (const reason of reasons) implicated.add(reason);
    constraints.push({ id: `driver:${driver.id}:fixed-count`, kind: 'fixed-process-count',
      driverId: driver.id, value: driver.fixedCount, origin: 'user' });
  }
  for (const boundary of boundaries.values()) {
    const demand = boundary.minExport ?? Math.max(0, -(boundary.fixedValue ?? 0));
    if (!(demand > 0) || options.excludedMaterials?.has(boundary.material)
      || (available.get(boundary.material) ?? 0) > 0 || !options.canvasMaterialIds.has(boundary.material)) continue;
    const reasons = unavailableReasons(boundary.material);
    if (!reasons.size) continue;
    for (const reason of reasons) implicated.add(reason);
    constraints.push({ id: `boundary:${boundary.material}:fixed`, kind: 'fixed-boundary',
      material: boundary.material, value: -demand, origin: 'user' });
  }
  return report(implicated, constraints, roots, recipes, options);
}

function report(implicated: Iterable<string>, constraints: SolverConstraintRef[], roots: Map<string, number[]>,
  recipes: { driver: Driver }[], options: Options): FlowDiagnostic[] {
  const materials = [...implicated].sort();
  if (!materials.length) return [];
  constraints.sort((left, right) => left.id.localeCompare(right.id));
  return [{
    id: `solver.processing-blocked:${materials.join('|')}`, code: 'solver.processing-blocked',
    source: 'solver', severity: 'error', blocking: true,
    subjects: materials.map(nodeId => ({ nodeId, role: 'cause' })),
    evidence: [{ kind: 'constraints', constraints }, ...materials.map(materialNodeId => ({
      kind: 'processing-blocker' as const, materialNodeId,
      producerDriverIds: [...new Set(roots.get(materialNodeId)!.map(index => recipes[index].driver.id))]
        .filter(id => options.canvasProcessIds.has(id)).sort(),
    }))],
    checks: materials.map(nodeId => ({ nodeId, setting: 'all', confidence: 'confirmed' })),
    remedies: [],
  }];
}
