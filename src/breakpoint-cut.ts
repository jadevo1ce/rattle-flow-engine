import type { Graph, Mat, Recipe } from './linsolve';
import { legacyCalculation } from './rt/execution';
import { fanout } from './rt/cutcontrol';
import { spillDepth } from './rt/spill';
import { stronglyConnectedComponents } from './diagnostics/stronglyConnected';
import {
  boundaryPriorities, regionBases, regionFlows, regionHeights, regionLayer, regionParents, regionSeeds, variableRegions,
} from './rt/regions';

export interface BreakpointSupplyGroup {
  id: string;
  material: Mat;
  regionId: string;
  regionDriverIds: string[];
  producerDriverIds: string[];
  recipients: { regionId: string; regionDriverIds: string[]; consumerDriverIds: string[] }[];
}

export interface BreakpointCutPlan {
  layers: BreakpointSupplyGroup[][];
}

const compareId = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

function hasFlow(recipe: Recipe, material: Mat, direction: 'input' | 'output'): boolean {
  const gross = recipe.materialFlows?.[material]?.[direction] ?? 0;
  const net = recipe.rates[material] ?? 0;
  return gross > 0 || (direction === 'input' ? net < 0 : net > 0);
}

function hasVariableConsumption(driver: Graph['drivers'][number], material: Mat): boolean {
  if (driver.fixedCount == null || driver.fixedCountOrigin === 'solver') return true;
  const inputRate = (recipe: Recipe) => recipe.materialFlows?.[material]?.input
    ?? Math.max(0, -(recipe.rates[material] ?? 0));
  const first = inputRate(driver.recipes[0]);
  return driver.recipes.some((recipe) => inputRate(recipe) !== first);
}

/**
 * Pure topology for the one-way discovery of breakpoint supply objectives.
 * Removing a breakpoint's material incidence only separates planning regions;
 * it does not remove a conservation equation or invent an external input.
 * A driver and its recipes, ordinary shared materials and virtual pool ledgers
 * remain together, including ports whose gross flow has a zero net coefficient.
 */
export function buildBreakpointCutPlan(graph: Graph): BreakpointCutPlan {
  const breakpointMaterials = new Set(graph.boundaries
    .filter((boundary) => boundary.balanceBreakpoint)
    .map((boundary) => boundary.material));
  if (breakpointMaterials.size === 0 || graph.drivers.length === 0) return { layers: [] };

  const drivers = [...graph.drivers].sort((left, right) => compareId(left.id, right.id));
  const driverById = new Map(drivers.map((driver) => [driver.id, driver]));
  // Defer only the incidence unions. Keep the original producer/consumer
  // indexing, including gross flow, and never join across a breakpoint.
  const ordinaryEdges: number[] = [];
  const producerIndices = new Map<Mat, Set<number>>();
  const consumerIndices = new Map<Mat, Set<number>>();
  const firstDriverByMaterial = new Map<Mat, number>();
  const register = (material: Mat, index: number, input: boolean, output: boolean) => {
    if (!input && !output) return;
    for (const [active, target] of [[input, consumerIndices], [output, producerIndices]] as const) {
      if (!active) continue;
      const members = target.get(material) ?? new Set<number>();
      members.add(index);
      target.set(material, members);
    }
    if (breakpointMaterials.has(material)) return;
    const first = firstDriverByMaterial.get(material);
    if (first == null) firstDriverByMaterial.set(material, index);
    else ordinaryEdges.push(first, index);
  };
  const flows = regionFlows(drivers);
  if (flows) {
    flows.forEach((ports, index) => {
      for (const [material, flags] of ports) register(material, index, !!(flags & 1), !!(flags & 2));
    });
  } else {
    legacyCalculation('breakpoint.flows', () => {
      drivers.forEach((driver, index) => {
        for (const recipe of driver.recipes) {
          const materials = new Set([...Object.keys(recipe.rates), ...Object.keys(recipe.materialFlows ?? {})]);
          for (const material of materials) {
            register(material, index, hasFlow(recipe, material, 'input'), hasFlow(recipe, material, 'output'));
          }
        }
      });
    });
  }

  // regionParents returns the final root tag for every driver. Only the
  // comparison implementation needs to walk a parent forest.
  const parent = regionParents(drivers.length, ordinaryEdges) ?? legacyCalculation('breakpoint.parents', () => {
    const parents = drivers.map((_, index) => index);
    const root = (index: number) => {
      let current = index;
      while (parents[current] !== current) current = parents[current];
      while (parents[index] !== index) {
        const next = parents[index];
        parents[index] = current;
        index = next;
      }
      return current;
    };
    for (let i = 0; i < ordinaryEdges.length; i += 2) {
      const first = root(ordinaryEdges[i]), second = root(ordinaryEdges[i + 1]);
      if (first !== second) parents[Math.max(first, second)] = Math.min(first, second);
    }
    return parents.map((_, index) => root(index));
  });

  const membersByRoot = new Map<number, string[]>();
  drivers.forEach((driver, index) => {
    const region = parent[index];
    const members = membersByRoot.get(region) ?? [];
    members.push(driver.id);
    membersByRoot.set(region, members);
  });
  const regionIdByRoot = new Map([...membersByRoot].map(([region, members]) => [
    region, `breakpoint-region:${JSON.stringify(members)}`,
  ]));
  const membersByRegionId = new Map([...membersByRoot].map(([region, members]) => [regionIdByRoot.get(region)!, members]));
  const regionOf = (index: number) => regionIdByRoot.get(parent[index])!;
  const regionIds = [...regionIdByRoot.values()].sort(compareId);
  const byRegion = (indices: ReadonlySet<number> | undefined): Map<string, string[]> => {
    const result = new Map<string, string[]>();
    for (const index of indices ?? []) {
      const region = regionOf(index);
      const members = result.get(region) ?? [];
      members.push(drivers[index].id);
      result.set(region, members);
    }
    for (const members of result.values()) members.sort(compareId);
    return result;
  };

  const groups: BreakpointSupplyGroup[] = [];
  const adjacency = new Map(regionIds.map((region) => [region, new Set<string>()]));
  for (const material of [...breakpointMaterials].sort(compareId)) {
    const producers = byRegion(producerIndices.get(material));
    const consumers = byRegion(consumerIndices.get(material));
    if (!producers.size || !consumers.size) continue;
    // A driver can have several recipes and a region can contain several
    // consumers. Count each region once, including zero-net gross ports.
    const areas = [...new Set([...producers.keys(), ...consumers.keys()])].sort(compareId);
    const changing = variableRegions(consumers, driverById, material)
      ?? legacyCalculation('breakpoint.variableConsumption', () => new Set([...consumers].filter(([, ids]) =>
        ids.some(id => hasVariableConsumption(driverById.get(id)!, material))).map(([id]) => id)));
    const eligible = fanout(areas.map(id => +producers.has(id) | (+changing.has(id) << 1)));
    const sinks = areas.filter(id => consumers.has(id));
    for (let i = 0; i < areas.length; i++) {
      if (!eligible[i]) continue;
      const regionId = areas[i];
      const producerDriverIds = producers.get(regionId)!;
      const recipients: BreakpointSupplyGroup['recipients'] = [];
      for (const recipient of sinks) {
        if (recipient === regionId) continue;
        recipients.push({
          regionId: recipient, regionDriverIds: membersByRegionId.get(recipient)!,
          consumerDriverIds: consumers.get(recipient)!,
        });
        // Fixed consumers share real material but do not create an edge
        // that can activate another group or close a planning cycle.
        if (changing.has(recipient)) adjacency.get(regionId)!.add(recipient);
      }
      groups.push({
        id: `breakpoint-supply:${JSON.stringify([material, regionId])}`,
        material, regionId, regionDriverIds: membersByRegionId.get(regionId)!, producerDriverIds, recipients,
      });
    }
  }
  if (groups.length === 0) return { layers: [] };
  for (const [region, next] of adjacency) adjacency.set(region, new Set([...next].sort(compareId)));

  const supplyRoots = new Set<string>();
  const demandRoots = new Set<string>();
  drivers.forEach((driver, index) => {
    if (driver.fixedCount != null && driver.fixedCountOrigin !== 'solver') supplyRoots.add(regionOf(index));
  });
  const priorities = boundaryPriorities(graph.boundaries) ?? legacyCalculation('breakpoint.priorities', () =>
    Uint8Array.from(graph.boundaries, (boundary) =>
      (boundary.maximizeImport && (boundary.maxImport ?? boundary.fixedValue ?? 0) > 0 ? 1 : 0)
      | ((boundary.minExport ?? -(boundary.fixedValue ?? 0)) > 0 ? 2 : 0)));
  for (const [i, boundary] of graph.boundaries.entries()) {
    if (priorities[i] & 1) {
      for (const index of consumerIndices.get(boundary.material) ?? []) supplyRoots.add(regionOf(index));
    }
    if (priorities[i] & 2) {
      for (const index of producerIndices.get(boundary.material) ?? []) demandRoots.add(regionOf(index));
    }
  }

  const components = stronglyConnectedComponents(adjacency, 'breakpoint')
    .map((members) => members.sort(compareId))
    .sort((left, right) => compareId(left[0], right[0]));
  const componentByRegion = new Map<string, number>();
  components.forEach((members, index) => members.forEach((region) => componentByRegion.set(region, index)));
  const anchors = regionSeeds(components, supplyRoots, demandRoots) ?? legacyCalculation('breakpoint.seeds', () =>
    components.map((members) => {
      const supplied = members.filter((region) => supplyRoots.has(region));
      return supplied.length > 0 ? supplied : members.filter((region) => demandRoots.has(region));
    }));

  // A rootless cycle has no driver. Like an all-seed component, it
  // belongs to a single probe layer. For other components, removing
  // cross-component edges lets one FIFO serve all the independent SCCs.
  const local = new Map<string, Set<string>>();
  const roots = new Set<string>();
  components.forEach((members, component) => {
    const seeds = anchors[component];
    if (seeds.length === 0 || seeds.length === members.length) return;
    for (const region of seeds) roots.add(region);
    for (const region of members) {
      local.set(region, new Set([...adjacency.get(region)!].filter((next) => componentByRegion.get(next) === component)));
    }
  });
  const reached = local.size ? spillDepth(local, roots) : new Map<string, number>();
  // Any seed reaches every member of its SCC. A short receipt cannot
  // justify treating an omitted member as a new root.
  const offsets = reached?.size === local.size ? reached : legacyCalculation('breakpoint.offsets', () => {
    const result = new Map<string, number>();
    const pending = [...roots];
    for (const region of pending) result.set(region, 0);
    for (let cursor = 0; cursor < pending.length; cursor++) {
      const region = pending[cursor];
      for (const next of local.get(region)!) {
        if (result.has(next)) continue;
        result.set(next, result.get(region)! + 1);
        pending.push(next);
      }
    }
    return result;
  });
  const heights = regionHeights(components, offsets) ?? legacyCalculation('breakpoint.heights', () =>
    components.map(members => members.reduce((height, id) => Math.max(height, offsets.get(id) ?? 0), 0)));

  const downstream = components.map(() => new Set<number>());
  const indegree = components.map(() => 0);
  for (const [region, nextRegions] of adjacency) {
    const from = componentByRegion.get(region)!;
    for (const next of nextRegions) {
      const to = componentByRegion.get(next)!;
      if (from === to || downstream[from].has(to)) continue;
      downstream[from].add(to);
      indegree[to]++;
    }
  }
  const bases = regionBases(heights, downstream, indegree) ?? legacyCalculation('breakpoint.bases', () => {
    const bases = components.map(() => 0);
    const ready = indegree.flatMap((degree, index) => degree === 0 ? [index] : []);
    for (let cursor = 0; cursor < ready.length; cursor++) {
      const component = ready[cursor];
      for (const next of [...downstream[component]].sort((left, right) => left - right)) {
        // Finish every layer of an upstream SCC before probing the next SCC.
        // A downstream demand pin therefore never jumps ahead of real supply.
        bases[next] = Math.max(bases[next], bases[component] + heights[component] + 1);
        if (--indegree[next] === 0) ready.push(next);
      }
    }
    return bases;
  });

  const layers: BreakpointSupplyGroup[][] = [];
  for (const group of groups) {
    const start = bases[componentByRegion.get(group.regionId)!];
    const offset = offsets.get(group.regionId) ?? 0;
    const layer = regionLayer(start, offset, componentByRegion.size)
      ?? legacyCalculation('breakpoint.layer', () => start + offset);
    (layers[layer] ??= []).push(group);
  }
  // Recipients can point back to an earlier layer. They remain valid final
  // consumers, but must not trigger another discovery pass for its source cap.
  return { layers: layers.filter(Boolean).map((layer) => layer.sort((left, right) => compareId(left.id, right.id))) };
}
