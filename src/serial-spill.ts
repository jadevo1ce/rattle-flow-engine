import type { Boundary, DriverNode, Graph, Mat, Recipe } from './linsolve';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { sccPlan } from './rt/scc';
import { stronglyConnectedComponents } from './diagnostics/stronglyConnected';
import { serialPlan, serialPlanEnabled, serialPorts } from './rt/phaseplan';
import { spillPrices, spillScale } from './rt/spill';
import { grossRate } from './rt/supply';

const FLOW_TOL = 1e-9;

/**
 * A preference to move an automatic surplus through one unambiguous converter.
 * Each objective has its own unit (equivalent converter scale). Its target is
 * zero, not a weight to trade against another material or another chain.
 */
export interface SerialSpillObjective {
  driverId: string;
  upstream: Mat;
  downstream: Mat;
  inputRate: number;
  outputRate: number;
  coefficients: ReadonlyMap<Mat, number>;
}

type MaterialFlow = { input: number; output: number };

function recipeMaterials(recipe: Recipe) {
  const keys = Object.keys(recipe.rates);
  return recipe.materialFlows ? new Set([...keys, ...Object.keys(recipe.materialFlows)]) : keys;
}

function materialFlow(recipe: Recipe, material: Mat): MaterialFlow {
  const net = recipe.rates[material] ?? 0;
  return recipe.materialFlows?.[material]
    ?? { input: Math.max(0, -net), output: Math.max(0, net) };
}

// Preserve an explicit gross pair, including a simultaneous return.
// A net-only recipe uses the same signed projection as the core LP.
function serialFlow(recipe: Recipe, material: Mat): MaterialFlow | undefined {
  const measured = recipe.materialFlows?.[material];
  if (measured != null) return measured;
  const input = grossRate(recipe, material, 'input');
  if (input === undefined) return;
  const output = grossRate(recipe, material, 'output');
  if (output !== undefined) return { input, output };
}

function recipeFlows(recipe: Recipe): Map<Mat, MaterialFlow> {
  const flows = new Map<Mat, MaterialFlow>();
  for (const material of recipeMaterials(recipe)) flows.set(material, materialFlow(recipe, material));
  return flows;
}

function ordinary(driver: DriverNode) {
  return !driver.id.endsWith(':pool') && driver.recipes.length === 1 && driver.recipes[0].priority == null;
}

function convertible(driver: DriverNode) {
  return ordinary(driver) && !driver.discrete && driver.fixedCount == null && driver.capCount == null
    && !Object.keys(driver.edgePriority ?? {}).length;
}

// The bounded serial command can decline a long path even when the graph
// fits its input limits. Compute connectivity once on the full graph, then
// give serial_spill disjoint local views with the same nomination and hits.
function projectedSpills(
  drivers: DriverNode[], eligible: number[], prices: number[], edges: number[],
): Uint32Array | undefined {
  const order = new Uint32Array(2 * drivers.length);
  if (!edges.length) return order;
  // Connectivity uses driver IDs. Participation uses object identity, so
  // two aliases of the same object contribute their incidences only once.
  const first = new Map<DriverNode, number>();
  drivers.forEach((driver, i) => { if (!first.has(driver)) first.set(driver, i); });
  const vertices = new Map<string, number>(), materials = new Map<number, number>();
  const graph: number[][] = [];
  function vertex<K>(ids: Map<K, number>, id: K) {
    let v = ids.get(id);
    if (v == null) {
      v = graph.length;
      ids.set(id, v);
      graph.push([]);
    }
    return v;
  }

  // Both Rattle counters saturate at the second incidence. Keep its
  // original flags too, including nonordinary participants.
  const ports = new Map<number, number[]>(), hits = new Map<number, number[]>();
  function add(rows: Map<number, number[]>, key: number, edge: number) {
    const row = rows.get(key);
    if (!row) rows.set(key, [edge]);
    else if (row.length < 2) row.push(edge);
  }
  let arcs = 0;
  for (let k = 0; k < edges.length; k += 3) {
    const i = edges[k], j = edges[k + 1], flags = edges[k + 2];
    if (first.get(drivers[i]) !== i) continue;
    const d = vertex(vertices, drivers[i].id), m = vertex(materials, j);
    for (let side = 0; side < 2; side++) if (flags & (1 << side)) {
      add(ports, 2 * i + side, k);
      add(hits, 2 * j + side, k);
      if (side) graph[d].push(m);
      else graph[m].push(d);
      arcs++;
    }
  }
  const offsets = new Uint32Array(graph.length + 1), targets = new Uint32Array(arcs);
  for (let i = 0; i < graph.length; i++) {
    targets.set(graph[i], offsets[i]);
    offsets[i + 1] = offsets[i] + graph[i].length;
  }
  const components = sccPlan(offsets, targets);
  if (!components) return;
  const component = new Uint32Array(graph.length);
  let at = 0;
  components.ends.forEach((end, id) => {
    while (at < end) component[components.members[at++]] = id;
  });

  // Each driver contributes at most four ports with four adjacent hits
  // apiece. A 64-driver batch has at most 1280 edges. External producers
  // and consumers use separate one-way vertices, so even two scans per
  // candidate fit the original propagation budget.
  for (let start = 0; start < drivers.length; start += 64) {
    const batch = eligible.slice(start, start + 64), other = batch.length;
    batch.push(0, 0);
    const localPrices: number[] = [], localEdges: number[] = [], original: number[] = [];
    const put = (driver: number, material: number, side: number, k: number) => {
      localEdges.push(driver, material, (1 << side) | (edges[k + 2] & 4));
      original.push(k / 3 + 1);
    };
    for (let i = 0; i < other; i++) {
      const driver = first.get(drivers[start + i])!;
      // A nominated converter supplies the forward path u -> d -> v.
      // Its reverse path exists precisely when u and v share an SCC.
      // Assign equal local material IDs in that case so the kernel sees
      // a self-loop. Distinct drivers never share local material IDs.
      const labels = new Map<number, number>();
      for (let side = 0; side < 2; side++) for (const k of ports.get(2 * driver + side) ?? []) {
        const j = edges[k + 1], id = component[materials.get(j)!];
        let material = labels.get(id);
        if (material == null) {
          material = localPrices.length;
          labels.set(id, material);
          localPrices.push(prices[j]);
        }
        put(i, material, side, k);
        for (let bit = 0; bit < 2; bit++) for (const h of hits.get(2 * j + bit) ?? []) {
          if (edges[h] !== driver) put(other + bit, material, bit, h);
        }
      }
    }
    const plan = serialPlan(batch, localPrices, localEdges);
    if (!plan) return;
    for (let j = 0; j < 2 * other; j++) if (plan[j]) order[2 * start + j] = original[plan[j] - 1];
  }
  return order;
}

function plannedSpills(graph: Graph, boundaries: Map<Mat, Boundary>): SerialSpillObjective[] | undefined {
  if (!serialPlanEnabled() || (!rattleOnly && (graph.drivers.length > 192 || boundaries.size > 512))) return;
  if (boundaries.size < 2) return [];
  const names = [...boundaries.keys()];
  const prices = spillPrices(boundaries);
  if (!prices) return;
  if (!prices.length) return [];
  const ids = new Map(names.map((material, i) => [material, i]));

  let alias = false;
  const seen = new Set<string>(), eligible: number[] = [], edges: number[] = [];
  const raw: number[] = [], tags: number[] = [], materials: Mat[] = [], ends: number[] = [];
  for (const driver of graph.drivers) {
    // Connectivity uses IDs. Participant uniqueness uses object identity.
    if (seen.has(driver.id)) {
      if (!rattleOnly) return;
      alias = true;
    }
    seen.add(driver.id);
    // Record each fact separately. An ordinary neighbor need not itself
    // be an adjustable converter, and priorities are local to each port.
    const flags = Number(driver.id.endsWith(':pool')) | Number(driver.recipes.length !== 1) << 1
      | Number(!!driver.discrete) << 3 | Number(driver.fixedCount != null) << 4
      | Number(driver.capCount != null) << 5 | Number(!!Object.keys(driver.edgePriority ?? {}).length) << 6;
    for (const recipe of driver.recipes) for (const material of recipeMaterials(recipe)) {
      const flow = serialFlow(recipe, material);
      if (flow === undefined) return;
      const { input, output } = flow;
      if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
        return rattleOnly ? [] : undefined;
      }
      raw.push(input, output);
      tags.push(flags | Number(recipe.priority != null) << 2 | Number(driver.edgePriority?.[material] != null) << 7);
      materials.push(material);
    }
    ends.push(tags.length);
  }
  const masks = serialPorts(raw, tags);
  if (!masks) return;
  // Compact inactive rows only after review. Keep the raw pair index
  // for restoring original magnitudes on direct and projected routes.
  const kept: number[] = [];
  let k = 0;
  for (let i = 0; i < ends.length; i++) {
    eligible.push(k < ends[i] ? masks[k] >> 3 : 0);
    for (; k < ends[i]; k++) {
      if (!(masks[k] & 3)) continue;
      if (!rattleOnly && kept.length === 8192) return;
      const material = materials[k];
      let j = ids.get(material);
      if (j === undefined) {
        if (!rattleOnly && names.length === 512) return;
        j = names.length;
        ids.set(material, j);
        names.push(material);
        prices.push(0);
      }
      edges.push(i, j, masks[k] & 7);
      kept.push(k);
    }
  }
  const direct = alias ? undefined : serialPlan(eligible, prices, edges);
  const plan = direct ?? (rattleOnly && serialPlanEnabled()
    ? projectedSpills(graph.drivers, eligible, prices, edges) : undefined);
  if (!plan) return;
  const objectives: SerialSpillObjective[] = [];
  for (let i = 0; i < eligible.length; i++) {
    const a = plan[2 * i] - 1, b = plan[2 * i + 1] - 1;
    if (a < 0) continue;
    const upstream = names[edges[3 * a + 1]], downstream = names[edges[3 * b + 1]];
    const inputRate = raw[2 * kept[a]], outputRate = raw[2 * kept[b] + 1];
    const coefficient = spillScale(inputRate, outputRate);
    if (coefficient === undefined) return;
    objectives.push({
      driverId: graph.drivers[i].id, upstream, downstream, inputRate, outputRate,
      coefficients: new Map([[upstream, coefficient]]),
    });
  }
  return objectives;
}

function isAutomaticSpill(boundary: Boundary | undefined): boundary is Boundary {
  return !!boundary
    && boundary.directionOrigin === 'solver'
    && boundary.exportOnly === true
    && !boundary.importOnly
    && !boundary.balanceBreakpoint
    && !boundary.maximizeImport
    && boundary.maxImport == null
    && boundary.minExport == null
    && boundary.fixedValue == null
    && boundary.priority == null
    && (boundary.exportPriority ?? 5) === 1;
}

/**
 * Finds narrow serial preferences; the caller enables them only in breakpoint
 * settlement, after locking the existing source/sink priorities and before the
 * small machine-cost objective.
 *
 * These are structural candidates, not certified preferences. The caller must
 * first verify the local direction: increase this converter, reduce its input
 * spill, and increase its output spill, leaving every other process unchanged.
 * It must preserve the existing business-optimal face and not increase the
 * non-machine costs. Otherwise zero could be achieved by redistributing an
 * upstream shared resource instead of advancing this converter.
 *
 * The returned array has no ordering semantics. Accept only a jointly feasible,
 * certified set of zero targets. If targets conflict, do not pick a subset by
 * array order or add their coefficients into a cross-chain weighted objective.
 * This helper neither closes any boundary nor fixes a process to an earlier
 * representative value.
 */
export function serialSpillObjectives(graph: Graph): SerialSpillObjective[] {
  const boundaryByMaterial = new Map<Mat, Boundary>();
  for (const boundary of graph.boundaries) {
    // Match solveMinMax's first-boundary-wins convention.
    if (!boundaryByMaterial.has(boundary.material)) boundaryByMaterial.set(boundary.material, boundary);
  }

  const planned = plannedSpills(graph, boundaryByMaterial);
  return planned ?? legacyCalculation('serial.spill', () => legacySpills(graph, boundaryByMaterial));
}

function legacySpills(graph: Graph, boundaryByMaterial: Map<Mat, Boundary>): SerialSpillObjective[] {
  const flowByDriver = new Map<DriverNode, Map<Mat, MaterialFlow>[]>();
  const producers = new Map<Mat, Set<DriverNode>>();
  const consumers = new Map<Mat, Set<DriverNode>>();
  const adjacency = new Map<string, Set<string>>();
  const materialKey = (material: Mat) => `material\u0000${material}`;
  const driverKey = (driver: DriverNode) => `driver\u0000${driver.id}`;
  const link = (from: string, to: string) => {
    const next = adjacency.get(from) ?? new Set<string>();
    next.add(to);
    adjacency.set(from, next);
    if (!adjacency.has(to)) adjacency.set(to, new Set());
  };
  const addParticipant = (map: Map<Mat, Set<DriverNode>>, material: Mat, driver: DriverNode) => {
    const rows = map.get(material) ?? new Set<DriverNode>();
    rows.add(driver);
    map.set(material, rows);
  };
  for (const driver of graph.drivers) {
    const recipes = driver.recipes.map(recipeFlows);
    flowByDriver.set(driver, recipes);
    for (const flows of recipes) for (const [material, flow] of flows) {
      if (!Number.isFinite(flow.input) || !Number.isFinite(flow.output)
        || flow.input < 0 || flow.output < 0) return [];
      if (flow.input > FLOW_TOL) {
        addParticipant(consumers, material, driver);
        link(materialKey(material), driverKey(driver));
      }
      if (flow.output > FLOW_TOL) {
        addParticipant(producers, material, driver);
        link(driverKey(driver), materialKey(material));
      }
    }
  }

  const componentByNode = new Map<string, number>();
  stronglyConnectedComponents(adjacency).forEach((component, index) => {
    component.forEach((node) => componentByNode.set(node, index));
  });
  const isOrdinaryParticipant = (driver: DriverNode, material: Mat) => (
    ordinary(driver) && driver.edgePriority?.[material] == null
  );
  const hasUniqueParticipants = (material: Mat) => {
    const sources = producers.get(material);
    const sinks = consumers.get(material);
    return sources?.size === 1 && sinks?.size === 1
      && [...sources, ...sinks].every((driver) => isOrdinaryParticipant(driver, material));
  };

  const objectives: SerialSpillObjective[] = [];
  for (const driver of graph.drivers) {
    // A capacity or fixed count can block the local transfer; a recipe choice,
    // co-input, or coproduct may compete with another route. Leave those alone.
    if (!convertible(driver)) continue;
    const flows = flowByDriver.get(driver)![0];
    const inputs = [...flows].filter(([, flow]) => flow.input > FLOW_TOL);
    const outputs = [...flows].filter(([, flow]) => flow.output > FLOW_TOL);
    if (inputs.length !== 1 || outputs.length !== 1) continue;
    const [upstream, input] = inputs[0];
    const [downstream, output] = outputs[0];
    if (upstream === downstream || upstream.startsWith('pool:') || downstream.startsWith('pool:')) continue;
    const upstreamBoundary = boundaryByMaterial.get(upstream);
    const downstreamBoundary = boundaryByMaterial.get(downstream);
    if (!isAutomaticSpill(upstreamBoundary) || !isAutomaticSpill(downstreamBoundary)) continue;
    // Do not override differently priced exits, including custom solver graphs.
    if (upstreamBoundary.penalty !== downstreamBoundary.penalty
      || upstreamBoundary.penaltyIn !== downstreamBoundary.penaltyIn) continue;
    if (!hasUniqueParticipants(upstream) || !hasUniqueParticipants(downstream)) continue;
    if (componentByNode.get(materialKey(upstream)) === componentByNode.get(materialKey(downstream))) continue;

    objectives.push({
      driverId: driver.id,
      upstream,
      downstream,
      inputRate: input.input,
      outputRate: output.output,
      coefficients: new Map([[upstream, 1 / input.input]]),
    });
  }
  return objectives;
}
