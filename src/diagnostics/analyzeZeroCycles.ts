import type { FlowDiagnostic } from './contract';
import { fitsCycleActivityProbeBudget, probeCycleActivity, type Graph, type SolveResult } from '../linsolve';
import { activityMark, activityTicket, Mark } from '../rt/activity';
import { legacyCalculation, rattleOnly } from '../rt/execution';
import { rtDot } from '../rt/reduction';
import { spillDepth } from '../rt/spill';
import { stronglyConnectedComponents } from './stronglyConnected';

/** Diagnose only a completed, inactive cycle reached by an actual supply.
 * Queries retain the final permitted surplus outlets, never integer-plan locks
 * or previous objective equalities. A failed/budgeted proof remains silent. */
export function analyzeZeroCycles(graph: Graph, result: SolveResult, options: {
  canvasMaterialIds: ReadonlySet<string>;
  canvasProcessIds: ReadonlySet<string>;
  maxProbes?: number;
  integerBudget?: number;
  proofBudget?: { remaining: number };
}): FlowDiagnostic[] {
  if (result.status === 'conflict' || result.integerSearch?.complete === false
    || result.verification?.complete !== true) return [];
  if (!fitsCycleActivityProbeBudget(graph)) return [];
  const terms = new Map<string, number[]>();
  for (const scale of result.scales) {
    if (!scale.determined || !Number.isFinite(scale.value) || scale.indeterminateReason) return [];
    const group = terms.get(scale.driver);
    if (group) group.push(scale.value);
    else terms.set(scale.driver, [scale.value]);
  }
  const scales = new Map<string, number>();
  for (const [id, row] of terms) {
    const value = row.length === 1 ? row[0] : rtDot(row, new Array<number>(row.length).fill(1))
      ?? legacyCalculation('activity.sum', () => row.reduce((total, x) => total + x, 0));
    scales.set(id, value);
  }
  const materialKey = (id: string) => `m:${id}`, driverKey = (id: string) => `d:${id}`;
  const adjacency = new Map<string, Set<string>>();
  const link = (from: string, to: string) => {
    if (!adjacency.has(from)) adjacency.set(from, new Set());
    if (!adjacency.has(to)) adjacency.set(to, new Set());
    adjacency.get(from)!.add(to);
  };
  for (const driver of graph.drivers) for (const recipe of driver.recipes) {
    for (const [material, rate] of Object.entries(recipe.rates)) {
      if (rate < 0) link(materialKey(material), driverKey(driver.id));
      if (rate > 0) link(driverKey(driver.id), materialKey(material));
    }
  }
  const supplyRoots: string[] = [];
  for (const driver of graph.drivers) if (driver.fixedCount != null && driver.fixedCountOrigin !== 'solver'
    && activityMark(Mark.Fixed, true, driver.fixedCount, scales.get(driver.id) ?? 0)) supplyRoots.push(driverKey(driver.id));
  const unusedInputs: string[] = [];
  for (const boundary of graph.boundaries) if (boundary.surplusPolicy !== 'hold'
    && (boundary.maximizeImport || (boundary.penaltyIn ?? 0) < 0)) {
    const used = result.externals.find(external => external.material === boundary.material)?.value ?? 0;
    if (activityMark(Mark.Import, true, used, boundary.maxImport ?? boundary.fixedValue ?? 0)) {
      unusedInputs.push(materialKey(boundary.material));
    }
  }
  const reachFrom = (roots: string[]) => {
    if (!roots.length) return new Set<string>();
    if (rattleOnly) {
      const depth = spillDepth(adjacency, new Set(roots));
      if (depth) return new Set(depth.keys());
    }
    return legacyCalculation('activity.reach', () => {
      const reached = new Set<string>(), pending = [...roots];
      for (let index = 0; index < pending.length; index++) {
        const key = pending[index];
        if (reached.has(key)) continue;
        reached.add(key);
        for (const next of adjacency.get(key) ?? []) pending.push(next);
      }
      return reached;
    });
  };
  const supplyReach = reachFrom(supplyRoots);
  // A source already consumed by another branch does not request that every
  // optional cycle run. Start only from an actual unused output or input goal.
  const boundaryByMaterial = new Map(graph.boundaries.map(boundary => [boundary.material, boundary]));
  const unusedOutputs = result.externals.filter(external => {
    const boundary = boundaryByMaterial.get(external.material);
    if (boundary?.balanceBreakpoint || boundary?.surplusPolicy === 'hold') return false;
    const delivered = boundary?.minExport ?? Math.max(0, -(boundary?.fixedValue ?? 0));
    return activityMark(Mark.Output, supplyReach.has(materialKey(external.material)), external.value, delivered);
  }).map(external => materialKey(external.material));
  const reached = reachFrom([...unusedOutputs, ...unusedInputs]);
  if (!reached.size) return [];
  const drivers = new Map(graph.drivers.map(driver => [driverKey(driver.id), driver]));
  const materials = new Map([...adjacency.keys()].filter(key => key.startsWith('m:')).map(key => [key, key.slice(2)]));
  const declared = new Set(graph.boundaries.map(boundary => boundary.material));
  const closed = new Set(graph.strictClosedMaterials ?? []);
  // A zero on the optimal face can hide an outlet that permits a positive
  // feasible plan. The activity probe drops objectives, so restore it here.
  const permitted = new Set(result.activitySpills);
  for (const { material, value } of result.externals) if (!declared.has(material)) {
    if (activityMark(Mark.Illicit, true, value)) return [];
    permitted.add(material);
  }
  const outlets = [...permitted];
  if (outlets.some(material => closed.has(material) || declared.has(material))) return [];
  const domain: Graph = { ...graph, boundaries: [...graph.boundaries, ...outlets.map(material => ({
    material, exportOnly: true, directionOrigin: 'solver' as const,
  }))] };
  let remaining = options.maxProbes ?? 3;
  const diagnostics: FlowDiagnostic[] = [];
  const componentKey = (component: string[]) => component.filter(key => {
    const driver = drivers.get(key);
    return driver ? options.canvasProcessIds.has(driver.id)
      : options.canvasMaterialIds.has(materials.get(key) ?? '');
  }).sort().join('|');
  const components = stronglyConnectedComponents(adjacency, 'activity')
    .map(component => component.sort()).sort((left, right) => componentKey(left).localeCompare(componentKey(right)));
  for (const component of components) {
    const members = component.flatMap(key => drivers.has(key) ? [drivers.get(key)!] : []);
    const [action, local, pool] = activityTicket({
      multi: component.length >= 2, reached: component.some(key => reached.has(key)),
      populated: !!members.length,
      blocked: members.some(driver => !activityMark(Mark.Idle,
        scales.has(driver.id) && driver.fixedCount !== 0 && driver.capCount !== 0, scales.get(driver.id) ?? 0)),
      visible: members.some(driver => options.canvasProcessIds.has(driver.id)),
    }, remaining, options.proofBudget?.remaining);
    if (action === 0) continue;
    remaining = local;
    if (options.proofBudget && !Object.is(pool, options.proofBudget.remaining)) options.proofBudget.remaining = pool;
    if (action === 1) break;
    const driverIds = members.map(driver => driver.id).sort();
    if (probeCycleActivity(domain, driverIds, options.integerBudget) !== 'zero-only') continue;
    const materialIds = component.flatMap(key => materials.has(key) ? [materials.get(key)!] : []);
    const visibleDrivers = driverIds.filter(id => options.canvasProcessIds.has(id));
    const visibleMaterials = materialIds.filter(id => options.canvasMaterialIds.has(id)).sort();
    diagnostics.push({
      id: `solver.cycle-zero-only:${visibleDrivers.join('|')}`,
      code: 'solver.cycle-zero-only', source: 'solver', severity: 'error', blocking: true,
      subjects: [...visibleDrivers.map(nodeId => ({ nodeId, role: 'cause' as const })),
        ...visibleMaterials.map(nodeId => ({ nodeId, role: 'cycle-member' as const }))],
      evidence: [{ kind: 'cycle', materialNodeIds: visibleMaterials, driverIds: visibleDrivers }],
      remedies: [],
    });
  }
  return diagnostics.sort((left, right) => left.id.localeCompare(right.id));
}
