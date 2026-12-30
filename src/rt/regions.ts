import { legacyCalculation } from './execution';
import type { Boundary, DriverNode, Mat } from '../linsolve';
import { wasm } from './regions.generated';
import { runtime } from './runtime';

const rt = runtime('regions', wasm);
export const regionsEnabled = () => rt.enabled;

// The vertex numbering follows Map insertion, including materials introduced
// between drivers. Each adjacency row follows Set insertion, without sorting.
export function regionComponents(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
): string[][] | undefined {
  if (!rt.enabled) return undefined;
  const n = adjacency.size;
  if (!n) return [];
  let words = 4 * n; // start/end pairs, one-based owner tags and traversal order
  for (const neighbors of adjacency.values()) words += neighbors.size;
  if (!Number.isSafeInteger(words) || words > 0x0800_0000) return undefined;
  return rt.call(api => {
    if (typeof api.fn.components !== 'function') return undefined;
    const names = [...adjacency.keys()];
    const index = new Map(names.map((name, i) => [name, i]));
    const { ptr, buffer } = api.workspace(words * 4);
    const rowPtr = ptr;
    const ownerPtr = rowPtr + BigInt(8 * n);
    const orderPtr = ownerPtr + BigInt(4 * n);
    const edgePtr = orderPtr + BigInt(4 * n);
    const rows = new Uint32Array(buffer, Number(rowPtr), n * 2);
    const edges = new Uint32Array(buffer, Number(edgePtr), words - 4 * n);
    let offset = 0;
    let row = 0;
    for (const neighbors of adjacency.values()) {
      rows[row++] = offset;
      for (const neighbor of neighbors) {
        const id = index.get(neighbor);
        if (id == null) return undefined;
        edges[offset++] = id;
      }
      rows[row++] = offset;
    }
    if (row !== rows.length || offset !== edges.length) return undefined;
    new Uint32Array(buffer, Number(ownerPtr), n).fill(0);
    new Uint32Array(buffer, Number(orderPtr), n).fill(n);
    const size = BigInt(n);
    const packet = [rowPtr, size, edgePtr, BigInt(offset), ownerPtr, size, orderPtr, size] as const;
    const count = api.fn.components(...packet);
    // A short traversal supplies no partition for this solve. It must not
    // disable the next independent traversal or the other region exports.
    if (typeof count === 'bigint' && count >= 0n && count < size) return undefined;
    if (count !== size) throw new Error('Invalid component count');

    // Check the read-only input before using the returned order as a witness.
    // Rebind after the call because memory.grow may detach the original views.
    const memory = api.memory.buffer;
    const spans = new Uint32Array(memory, Number(rowPtr), n * 2);
    const ids = new Uint32Array(memory, Number(edgePtr), offset);
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const neighbors = adjacency.get(names[i]);
      if (!neighbors || spans[2 * i] !== cursor) throw new Error('Invalid component row');
      for (const name of neighbors) {
        if (ids[cursor++] !== index.get(name)) throw new Error('Invalid component edge');
      }
      if (spans[2 * i + 1] !== cursor) throw new Error('Invalid component row');
    }
    if (cursor !== offset) throw new Error('Invalid component edges');

    const owners = new Uint32Array(memory, Number(ownerPtr), n);
    const order = new Uint32Array(memory, Number(orderPtr), n);
    const byVertex = owners.slice(), visits = order.slice();
    owners.fill(0);
    order.fill(n);
    if (api.fn.review_components(...packet) !== size) throw new Error('Invalid component count');
    const read = (ptr: bigint, length: number) => new Uint32Array(api.memory.buffer, Number(ptr), length);
    const tags = read(ownerPtr, n), replay = read(orderPtr, n);
    if (!byVertex.every((x, i) => x === tags[i]) || !visits.every((x, i) => x === replay[i])) {
      throw new Error('Invalid component order');
    }
    const groups: string[][] = [];
    const seen = new Uint8Array(n);
    let root = 0;
    for (const v of visits) {
      if (v >= n || seen[v]) throw new Error('Invalid component order');
      seen[v] = 1;
      if (byVertex[v] !== root) {
        if (byVertex[v] !== v + 1 || byVertex[v] < root) throw new Error('Invalid component owner');
        root = byVertex[v];
        groups.push([]);
      }
      if (!root) throw new Error('Invalid component root');
      groups[groups.length - 1].push(names[v]);
    }
    return groups;
  });
}

// Interleaved pairs come from ordinary-material incidences only. Each index
// is the position of a driver in the caller's stable ID order.
export function regionParents(driverCount: number, edges: readonly number[]): Uint32Array | undefined {
  if (!rt.enabled || !Number.isSafeInteger(driverCount) || driverCount < 1
      || edges.length % 2 || driverCount + Math.max(edges.length, driverCount) > 0x0800_0000) return undefined;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace((driverCount + Math.max(edges.length, driverCount)) * 4);
    const parent = new Uint32Array(buffer, Number(ptr), driverCount);
    for (let i = 0; i < driverCount; i++) parent[i] = i;
    const edgePtr = ptr + BigInt(driverCount * 4);
    const input = new Uint32Array(buffer, Number(edgePtr), edges.length);
    for (let i = 0; i < edges.length; i++) {
      const index = edges[i];
      if (!Number.isInteger(index) || index < 0 || index >= driverCount) return undefined;
      input[i] = index;
    }
    const count = BigInt(driverCount);
    const packet = [ptr, count, edgePtr, BigInt(edges.length)] as const;
    const intact = () => buffer === api.memory.buffer && input.every((x, i) => x === edges[i]);
    if (api.fn.join_regions(...packet) !== undefined || !intact()) return;
    const forest = parent.slice();
    for (let i = 0; i < driverCount; i++) parent[i] = i;
    const same = () => buffer === api.memory.buffer && forest.every((x, i) => x <= i && parent[i] === x);
    if (api.fn.review_join_regions(...packet) !== undefined || !intact() || !same()) return;
    // Edges have been consumed. Reuse their staging space to receive the
    // least representative for every vertex, without a JS forest walk.
    const result = new Uint32Array(buffer, Number(edgePtr), driverCount);
    result.fill(0xffff_ffff);
    if (api.fn.root_tags(ptr, count, edgePtr, count) !== undefined || !same()) return;
    const labels = result.slice();
    result.fill(driverCount);
    if (api.fn.review_root_tags(ptr, count, edgePtr, count) !== undefined || !same()) return;
    if (labels.every((x, i) => x <= i && result[i] === x && labels[x] === x)) return labels;
  });
}

// Classify all SCCs with one staging allocation. A region that both
// supplies and demands is a supply seed, even if a demand came first.
export function regionSeeds(
  components: readonly string[][],
  supplied: ReadonlySet<string>,
  demanded: ReadonlySet<string>,
): string[][] | undefined {
  if (!rt.enabled || !components.length) return undefined;
  return rt.call(api => {
    const max = components.reduce((n, members) => Math.max(n, members.length), 0);
    if (!max || max > 0x0800_0000) return undefined;
    const { ptr, buffer } = api.workspace(max * 4);
    const flags = new Uint32Array(buffer, Number(ptr), max);
    const selected: string[][] = [];
    for (const members of components) {
      for (let i = 0; i < members.length; i++) {
        const id = members[i];
        flags[i] = supplied.has(id) ? 1 : demanded.has(id) ? 2 : 0;
      }
      const priority = api.fn.seed_priority(ptr, BigInt(members.length));
      const seeds: string[] = [];

      for (let i = 0; i < members.length; i++) {
        const id = members[i];
        const role = supplied.has(id) ? 1 : demanded.has(id) ? 2 : 0;
        if (flags[i] !== role) return undefined;
        if (role && role === priority) seeds.push(id);
      }
      if (priority !== api.fn.review_seed_priority(ptr, BigInt(members.length))) return undefined;
      selected.push(seeds);
    }
    return selected;
  });
}

// Material IDs retain their first occurrence order. Mediate the scalar ABI
// once per graph so a failed call cannot leave a partial incidence map.
export function regionFlows(drivers: readonly DriverNode[]): Map<Mat, number>[] | undefined {
  if (!rt.enabled) return undefined;
  return rt.call(api => {
    const rows: Map<Mat, number>[] = [];
    for (const driver of drivers) {
      const ports = new Map<Mat, number>();
      for (const recipe of driver.recipes) {
        const materials = new Set([...Object.keys(recipe.rates), ...Object.keys(recipe.materialFlows ?? {})]);
        for (const material of materials) {
          const net = recipe.rates[material] ?? 0;
          const gross = recipe.materialFlows?.[material];
          const input = gross?.input ?? 0, output = gross?.output ?? 0;
          if (typeof net !== 'number' || typeof input !== 'number' || typeof output !== 'number') return undefined;
          const mask = api.fn.flow_direction(net, input, output);
          if (typeof mask !== 'number' || mask !== api.fn.review_flow_direction(net, input, output)) return;
          if (mask) ports.set(material, (ports.get(material) ?? 0) | mask);
        }
      }
      rows.push(ports);
    }
    return rows;
  });
}

// Each consumer is checked at most once per material, even if several
// producer regions can reach it. Gross zero is distinct from an absent field.
export function variableRegions(
  consumers: ReadonlyMap<string, string[]>,
  byId: ReadonlyMap<string, DriverNode>,
  material: Mat,
): Set<string> | undefined {
  if (!rt.enabled || !consumers.size) return undefined;
  return rt.call(api => {
    let max = 0;
    for (const ids of consumers.values()) {
      for (const id of ids) max = Math.max(max, byId.get(id)!.recipes.length);
    }
    if (max * 12 > 0x2000_0000) return undefined;
    const { ptr, buffer } = api.workspace(max * 12);
    const flags = ptr + BigInt(max * 8);
    const values = new Float64Array(buffer, Number(ptr), max);
    const gross = new Uint32Array(buffer, Number(flags), max);
    const active = new Set<string>();
    for (const [region, ids] of consumers) {
      for (const id of ids) {
        const driver = byId.get(id)!;
        const recipes = driver.recipes;
        if (!recipes.length) return undefined;
        const fixed = driver.fixedCount != null, solver = driver.fixedCountOrigin === 'solver';
        for (let i = 0; i < recipes.length; i++) {
          const recipe = recipes[i];
          const amount = recipe.materialFlows?.[material]?.input;
          const raw = amount ?? recipe.rates[material] ?? 0;
          if (typeof raw !== 'number') return undefined;
          values[i] = raw;
          gross[i] = Number(amount != null);
        }
        const n = BigInt(recipes.length);
        const args = [ptr, n, flags, n, Number(fixed), Number(solver)] as const;
        const code = api.fn.variable_consumption(...args);
        const intact = () => buffer === api.memory.buffer && recipes.every((recipe, i) => {
          const rate = recipe.materialFlows?.[material]?.input;
          return Object.is(values[i], rate ?? recipe.rates[material] ?? 0) && gross[i] === Number(rate != null);
        });
        if (!intact() || code !== api.fn.review_variable_consumption(...args) || !intact()) return;
        if (code) {
          active.add(region);
          break;
        }
      }
    }
    return active;
  });
}

// Carry explicit presence bits so zero overrides the legacy signed pin.
export function boundaryPriorities(boundaries: readonly Boundary[]): Uint8Array | undefined {
  if (!rt.enabled) return undefined;
  return rt.call(api => {
    const anchors = new Uint8Array(boundaries.length);
    for (let i = 0; i < boundaries.length; i++) {
      const { maximizeImport, maxImport, minExport, fixedValue } = boundaries[i];
      const args = [
        Number(!!maximizeImport), Number(maxImport != null), maxImport ?? 0,
        Number(minExport != null), minExport ?? 0, fixedValue ?? 0,
      ] as const;
      const code = api.fn.boundary_priority(...args);
      if (typeof code !== 'number' || code !== api.fn.review_boundary_priority(...args)) return;
      anchors[i] = code;
    }
    return anchors;
  });
}

// An SCC contains at most members.length distinct BFS layers. Read the
// source offsets again after each call, including the review. A damaged
// input must not become the starting point for the second calculation.
export function regionHeights(
  components: readonly (readonly string[])[], offsets: ReadonlyMap<string, number>,
): number[] | undefined {
  if (!rt.enabled) return;
  const width = components.reduce((capacity, members) => Math.max(capacity, members.length), 0);
  if (width > 0x0800_0000) return;
  return rt.call(api => {
    const { layer_height: primary, review_layer_height: review } = api.fn;
    if (primary === review || !primary || !review) return;
    const { ptr, buffer } = api.workspace(width * 4);
    const packet = new Uint32Array(buffer, Number(ptr), width);
    const heights: number[] = [];
    for (const members of components) {
      const n = members.length;
      if (!n) return;
      for (let i = 0; i < n; i++) {
        const value = offsets.get(members[i]) ?? 0;
        if (!Number.isInteger(value) || value < 0 || value >= n) return;
        packet[i] = value;
      }
      const intact = () => members.every((id, i) => packet[i] === (offsets.get(id) ?? 0));
      const height = primary(ptr, BigInt(n));
      if (typeof height !== 'number' || !Number.isInteger(height) || height < 0 || height >= n
          || !intact() || !Object.is(height, review(ptr, BigInt(n))) || !intact()) return;
      heights.push(height);
    }
    return heights;
  });
}

export function regionLayer(base: number, offset: number, count: number): number | undefined {
  if (!rt.enabled || ![base, offset, count].every(x => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff)) return;
  return rt.call(({ fn }) => {
    if (!fn.layer_index || !fn.review_layer_index || fn.layer_index === fn.review_layer_index) return;
    const index = fn.layer_index(base, offset);
    if (typeof index !== 'bigint' || index < 0n || index >= BigInt(count)
        || index !== fn.review_layer_index(base, offset)) return;
    return Number(index);
  });
}

// Kahn's queue gives each component its predecessors' final base/height
// pairs. The proved least-layer operation is independent of queue order.
export function regionBases(
  heights: readonly number[],
  downstream: readonly ReadonlySet<number>[],
  indegree: readonly number[],
): number[] | undefined {
  if (!rt.enabled || !heights.length || downstream.length !== heights.length
      || indegree.length !== heights.length) return undefined;
  return rt.call(api => {
    const prior = heights.map(() => [] as number[]);
    for (let i = 0; i < heights.length; i++) {
      if (!Number.isInteger(heights[i]) || heights[i] < 0 || heights[i] > 0xffff_ffff) return undefined;
      for (const next of downstream[i]) {
        if (!prior[next]) return undefined;
        prior[next].push(i);
      }
    }
    let max = 0;
    const ready: number[] = [];
    const pending = [...indegree];
    for (let i = 0; i < heights.length; i++) {
      if (pending[i] !== prior[i].length) return undefined;
      if (!pending[i]) ready.push(i);
      max = Math.max(max, pending[i]);
    }
    if (max * 8 > 0x2000_0000) return undefined;
    const { ptr, buffer } = api.workspace(max * 8);
    const pairs = new Uint32Array(buffer, Number(ptr), max * 2);
    const bases: number[] = [];
    for (let i = 0; i < ready.length; i++) {
      const component = ready[i];
      let n = 0;
      for (const from of prior[component]) {
        pairs[n++] = bases[from];
        pairs[n++] = heights[from];
      }
      const layer = api.fn.layer_base(ptr, BigInt(n));
      if (typeof layer !== 'bigint' || layer < 0n || layer > 0xffff_ffffn
        || !prior[component].every((from, j) =>
          pairs[j * 2] === bases[from] && pairs[j * 2 + 1] === heights[from])
        || layer !== api.fn.review_layer_base(ptr, BigInt(n))) return undefined;
      bases[component] = Number(layer);
      for (const next of downstream[component]) if (!--pending[next]) ready.push(next);
    }
    return ready.length === heights.length ? bases : undefined;
  });
}

type Links = ReadonlyMap<string,ReadonlySet<string>>;

/**
 * Return all starts with a positive-length directed walk to an anchor.
 * For u -> v with anchored v, seed u. Prepending an original edge is
 * exactly one forward step in the reversed graph. In particular an
 * anchored start is not a witness for itself unless a walk returns.
 * All vertex names in the graph layer are prefixed by their namespace.
 */
export function anchoredStarts(edges: Links, anchors: ReadonlySet<string>) {
  if (!edges.size || !anchors.size) return new Set<string>();
  const seed = new Set<string>();
  let root = '';
  while (edges.has(root)) root += '\0';
  const inverse = new Map<string,Set<string>>([[root,seed]]);
  for (const key of edges.keys()) inverse.set(key,new Set());
  for (const [from,neighbors] of edges) for (const to of neighbors) {
    if (anchors.has(to)) seed.add(from);
    inverse.get(to)!.add(from);
  }
  if (!seed.size) return new Set<string>();
  const traversal = regionComponents(inverse);
  if (traversal) return new Set(traversal[0].slice(1));
  return legacyCalculation('component.anchors',() => {
    // Independent forward reference for the comparison build.
    const capable = new Set<string>();
    for (const start of edges.keys()) {
      const seen = new Set([start]);
      walk: for (const v of seen) for (const next of edges.get(v) ?? []) {
        if (anchors.has(next)) { capable.add(start); break walk; }
        seen.add(next);
      }
    }
    return capable;
  });
}
