import type { BreakpointResidualPlan, ResidualSupplyCandidate } from '../breakpoint-residual';
import type { DriverNode, Graph, Mat, SolveResult } from '../linsolve';
import { wasm } from './residual.generated';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('residual', wasm);

interface Participant {
  driver: DriverNode;
  ports: number;
  input: number;
  output: number;
  scale: number;
  edge?: SolveResult['edges'][number];
  evidence: number;
}

type Paths = { targets: Set<Mat>; materials: Set<Mat>; drivers: Set<string> };

function invalid(part: string): never {
  throw new Error('Invalid residual ' + part);
}

// The adapter can reject a missing, detached or inconsistent packet.
// Rattle owns both the numeric decisions and the graph proof.
function checked(value: unknown, replay: unknown, part: string) {
  if (typeof value !== 'number' || !Object.is(value,replay)) invalid(part);
  return value;
}

function same(a: Uint32Array, b: Uint32Array, part: string) {
  if (a.length !== b.length) invalid(part);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) invalid(part);
}

function arg(array: Uint32Array | Float64Array) {
  return [BigInt(array.byteOffset), BigInt(array.length)] as const;
}

// Admission, traversal and summation run sequentially in one instance. No
// typed view survives another workspace reservation. For an admission batch
// the reviewer reads the proposed masks and regenerates its own rate words.
function packet(api: KernelApi, count: number, stride: number, input: boolean, output: boolean) {
  const fields = count * stride, rawCount = input ? count : 0, rateCount = output ? count : 0;
  const inputWords = rawCount * 2 + fields;
  const { ptr, buffer } = api.workspace(4 * (inputWords + count + rateCount * 2));
  const rates = new Float64Array(buffer, Number(ptr), rateCount);
  const raw = new Float64Array(buffer, Number(ptr) + rates.byteLength, rawCount);
  const rows = new Uint32Array(buffer, raw.byteOffset + raw.byteLength, fields);
  const masks = new Uint32Array(buffer, rows.byteOffset + rows.byteLength, count);
  const original = new Uint32Array(buffer, raw.byteOffset, inputWords);
  function verify(write: () => unknown, review: () => unknown) {
    const inputs = original.slice();
    const intact = () => {
      if (api.memory.buffer !== buffer) invalid('admission workspace');
      same(inputs, original, 'admission inputs');
    };
    masks.fill(0xffff_ffff);
    rates.fill(-1);
    if (write() !== 1) invalid('admission');
    intact();
    const published = masks.slice();
    const magnitudes = rates.slice();
    rates.fill(-2);
    if (review() !== 1) invalid('admission review');
    intact();
    same(published, masks, 'admission masks');
    for (let i = 0; i < rateCount; i++) checked(magnitudes[i], rates[i], 'admission rate');
  }
  return { raw, rows, masks, rates, verify };
}

function terminals(api: KernelApi, graph: Graph, result: SolveResult) {
  const { rows, masks, verify } = packet(api, graph.boundaries.length, 4, false, false);
  const seen = new Set<Mat>();
  graph.boundaries.forEach((b, i) => {
    const p = i * 4;
    rows[p] = +seen.has(b.material);
    seen.add(b.material);
    rows[p + 1] = +!!b.balanceBreakpoint;
    rows[p + 2] = +!!b.exportOnly;
    rows[p + 3] = +!!b.minimizeImport;
  });
  const args = [...arg(rows), ...arg(masks), +(result.status === 'determined'),
    +(result.verification?.complete === true)] as const;
  verify(() => api.fn.residual_terminals(...args), () => api.fn.review_residual_terminals(...args));
  const targets = new Set<Mat>();
  for (let i = 0; i < masks.length; i++) if (masks[i]) targets.add(graph.boundaries[i].material);
  return targets;
}

function incidence(api: KernelApi, drivers: DriverNode[], materials: Set<Mat>, surpluses: Map<Mat, number>) {
  // A declared gross pair replaces the net entry even if either side is zero.
  // A material present only on a hidden port must have rows of its own.
  const ports: Array<{ driver: DriverNode; material: Mat; kind: number; rate: number }> = [];
  for (const driver of drivers) for (const recipe of driver.recipes) {
    for (const material of new Set([...Object.keys(recipe.rates), ...Object.keys(recipe.materialFlows ?? {})])) {
      const gross = recipe.materialFlows?.[material];
      if (gross) {
        ports.push({ driver, material, kind: 1, rate: gross.input },
          { driver, material, kind: 2, rate: gross.output });
      } else {
        ports.push({ driver, material, kind: 0, rate: recipe.rates[material] ?? 0 });
      }
    }
  }
  const { raw, rows, masks, rates, verify } = packet(api, ports.length, 3, true, true);
  ports.forEach(({ driver, kind, rate }, i) => {
    raw[i] = rate;
    rows[3 * i] = kind;
    rows[3 * i + 1] = driver.recipes.length;
    rows[3 * i + 2] = +driver.id.endsWith(':pool');
  });
  const args = [...arg(raw), ...arg(rows), ...arg(masks), ...arg(rates)] as const;
  verify(() => api.fn.residual_ports(...args), () => api.fn.review_residual_ports(...args));

  const arcs: Array<{ material: Mat; id: string; output: boolean }> = [];
  const participants = new Map<Mat, Map<string, Participant>>();
  for (let i = 0; i < ports.length; i++) {
    const code = masks[i];
    if (!code) continue;
    const { driver, material } = ports[i];
    materials.add(material);
    if (code & 4) arcs.push({ material, id: driver.id, output: false });
    if (code & 8) arcs.push({ material, id: driver.id, output: true });
    if (!surpluses.has(material)) continue;
    let source = participants.get(material);
    if (!source) participants.set(material, source = new Map());
    let row = source.get(driver.id);
    if (!row) {
      row = { driver, ports: 0, input: 0, output: 0, scale: NaN, evidence: 0 };
      source.set(driver.id, row);
    }
    // A driver may be both a producer and a consumer. Recipe alternatives
    // share the ID, but Rattle never freezes their individual magnitudes.
    row.ports |= code;
    if (code & 1) row.input = rates[i];
    if (code & 2) row.output = rates[i];
  }
  return { arcs, participants };
}

function bindEvidence(api: KernelApi, result: SolveResult, participants: Map<Mat, Map<string, Participant>>) {
  const scales = new Map<string, SolveResult['scales']>();
  for (const scale of result.scales) {
    const list = scales.get(scale.driver);
    if (list) list.push(scale);
    else scales.set(scale.driver, [scale]);
  }
  for (const edge of result.edges) {
    const row = participants.get(edge.material)?.get(edge.driver);
    if (row) row.edge ??= edge;
  }
  const entries = [...participants.values()].flatMap(source => [...source.values()]);
  const { raw, rows, masks, verify } = packet(api, entries.length, 10, true, false);
  entries.forEach((row, i) => {
    const { driver, edge } = row;
    const observations = scales.get(driver.id);
    const p = 10 * i;
    raw[i] = row.scale = observations?.[0].value ?? NaN;
    rows[p] = driver.recipes.length;
    rows[p + 1] = +!!driver.discrete;
    rows[p + 2] = +(driver.fixedCount != null);
    rows[p + 3] = +(driver.fixedCountOrigin === 'solver');
    rows[p + 4] = observations?.length ?? 0;
    rows[p + 5] = +!!observations?.[0].determined;
    rows[p + 6] = +!!edge?.determined;
    rows[p + 7] = +!!edge?.materialFlow;
    rows[p + 8] = +!!edge?.materialFlow?.input.determined;
    rows[p + 9] = +(edge?.dir === 'in');
  });
  const args = [...arg(raw), ...arg(rows), ...arg(masks)] as const;
  verify(() => api.fn.residual_evidence(...args), () => api.fn.review_residual_evidence(...args));
  entries.forEach((row, i) => { row.evidence = masks[i]; });
}

export function residualPlan(graph: Graph, result: SolveResult): BreakpointResidualPlan | undefined {
  if (!rt.enabled) return undefined;
  const driverById = new Map(graph.drivers.map(driver => [driver.id, driver]));
  if (driverById.size !== graph.drivers.length) return undefined;
  return rt.call(api => {
    const { fn, workspace, memory } = api;
    const breakpointMaterials = terminals(api, graph, result);
    if (!breakpointMaterials.size) return { supplies: [], eligibleDriverIds: [] };
    const externalByMaterial = new Map(result.externals.map(e => [e.material, e]));
    const surpluses = new Map<Mat, number>();
    for (const { material, determined, value } of result.externals) {
      const reply = fn.residual_surplus(+determined, value);
      const replay = fn.review_residual_surplus(+determined, value);
      if (!Array.isArray(reply) || reply.length !== 2 || !Array.isArray(replay) || replay.length !== 2)
        invalid('surplus');
      const keep = checked(reply[0], replay[0], 'surplus eligibility');
      const amount = checked(reply[1], replay[1], 'surplus amount');
      if (keep) surpluses.set(material, amount);
    }
    if (!surpluses.size) return { supplies: [], eligibleDriverIds: [] };

    const drivers = [...driverById.keys()].sort();
    const allMaterials = new Set([...breakpointMaterials, ...surpluses.keys()]);
    const { arcs, participants } = incidence(api, drivers.map(id => driverById.get(id)!), allMaterials, surpluses);
    bindEvidence(api, result, participants);
    const materials = [...allMaterials].sort();
    const index = new Map(materials.map((m, i) => [m, i]));
    const nodeIndex = new Map(drivers.map((id, i) => [id, materials.length + i]));
    const n = materials.length + drivers.length;
    const edgeCount = arcs.length;

    // Numeric accumulations and DFS certificate checks never overlap.
    // Reuse their scratch, keeping all slices of each call disjoint.
    const scratchBytes = Math.max(drivers.length * 24, n * 12);
    const bytes = scratchBytes + (4 * edgeCount + 8 * n) * 4;
    if (bytes > 0x2000_0000 || n + edgeCount >= 0xffff_fffd) return undefined;
    const { ptr, buffer } = workspace(bytes);
    let offset = Number(ptr);
    const doubles = () => {
      const slice = new Float64Array(buffer, offset, drivers.length);
      offset += slice.byteLength;
      return slice;
    };
    const words = (len: number) => {
      const slice = new Uint32Array(buffer, offset, len);
      offset += slice.byteLength;
      return slice;
    };
    const values = doubles(), rounded = doubles(), rates = doubles();
    offset = Number(ptr);
    const rank = words(n), via = words(n), child = words(n);
    offset = Number(ptr) + scratchBytes;
    const src = words(edgeCount), dst = words(edgeCount);
    const forwardLink = words(edgeCount), reverseLink = words(edgeCount);
    const forwardHead = words(n), reverseHead = words(n);
    const flags = words(n), cone = words(n), reached = words(n);
    const cursor = words(n), parents = words(n), before = words(n);
    // Pack the graph once. Keep a private snapshot of the immutable
    // words so no Wasm call can change the graph used for validation.
    arcs.forEach(({ id, material, output }, edge) => {
      const driver = nodeIndex.get(id)!, m = index.get(material)!;
      src[edge] = output ? driver : m;
      dst[edge] = output ? m : driver;
    });
    // Index zero ends a list. Prepending in reverse order keeps the original
    // adjacency order. Both directions share the same edge numbers.
    forwardHead.fill(0);
    reverseHead.fill(0);
    for (let i = edgeCount - 1; i >= 0; i--) {
      forwardLink[i] = forwardHead[src[i]];
      reverseLink[i] = reverseHead[dst[i]];
      forwardHead[src[i]] = reverseHead[dst[i]] = i + 1;
    }
    flags.fill(0);
    materials.forEach((m, i) => {
      flags[i] = Number(breakpointMaterials.has(m)) + 2 * Number(surpluses.has(m));
    });
    const data = new Uint32Array(buffer, src.byteOffset, 4 * edgeCount + 3 * n);
    const snapshot = data.slice();
    const original = new Uint32Array(n), published = new Uint32Array(n);
    const reverseMarks = new Uint32Array(n), tree = new Uint32Array(n);
    function intact(reverse: boolean) {
      if (memory.buffer !== buffer) invalid('workspace');
      same(data,snapshot,'topology');
      if (!reverse) same(cone,reverseMarks,'reverse cone');
    }
    function walk(start: number, end: number, reverse: boolean) {
      const [from,to,link,head] = reverse ? [dst,src,reverseLink,reverseHead] : [src,dst,forwardLink,forwardHead];
      const marks = reverse ? cone : reached;
      const init = [...arg(flags),...arg(reverse ? reached : cone)] as const;
      const seed = BigInt(start), goal = BigInt(end), direction = Number(reverse);
      marks.fill(0xffff_ffff);
      if (fn.prepare(...init,...arg(marks),seed,direction) !== undefined) invalid('prepare');
      intact(reverse);
      original.set(marks);
      before.fill(0xffff_ffff);
      if (fn.review_prepare(...init,...arg(before),seed,direction) !== undefined) invalid('prepare replay');
      intact(reverse);
      same(original,before,'prepared colours');
      same(original,marks,'prepare input');
      parents.fill(n);
      cursor.set(head);
      const status = fn.walk(...arg(to),...arg(link),...arg(marks),...arg(cursor),...arg(parents),seed,goal,direction);
      if (typeof status !== 'number' || !Object.is(status,status >>> 0)) invalid('walk');
      intact(reverse);
      same(original,before,'initial colours');
      published.set(marks);
      tree.set(parents);

      // The checker traverses only parent edges. It then proves coverage
      // or an actual gray-chain cycle against every original incidence.
      cursor.set(head);
      rank.fill(0);
      via.fill(edgeCount);
      child.fill(n);
      if (fn.audit_walk(...arg(from),...arg(to),...arg(link),...arg(before),...arg(marks),...arg(parents),
        ...arg(cursor),...arg(rank),...arg(via),...arg(child),seed,goal,direction,status) !== 1) invalid('certificate');
      intact(reverse);
      same(original,before,'review input');
      same(published,marks,'review marks');
      same(tree,parents,'review parents');
      if (status !== 0) return null;
      if (reverse) reverseMarks.set(marks);

      // Only the agreed prefix is visible. Reuse the validator's rank
      // buffer for a second projection, starting with an empty result.
      cursor.fill(n);
      const size = fn.select(...arg(marks),...arg(cursor),seed,goal,direction);
      if (typeof size !== 'number' || !Object.is(size,size >>> 0) || size > n) invalid('selection size');
      intact(reverse);
      same(published,marks,'selection input');
      const result = cursor.slice(0,size);
      rank.fill(n);
      checked(fn.review_select(...arg(marks),...arg(rank),seed,goal,direction),size,'selection count');
      intact(reverse);
      same(published,marks,'selection replay');
      same(result,rank.subarray(0,size),'selection');
      return result;
    }
    const closed = new Set(graph.strictClosedMaterials);
    // Each reduction follows the original sorted driver order. The provisional
    // test and final total use different fallbacks for a missing gross flow.
    const terms = new Float64Array(2 * drivers.length);
    function sum(material: Mat, ids: string[], kind: 'candidate' | 'current' | 'input' | 'output') {
      const weighted = kind === 'input' || kind === 'output';
      for (let i = 0; i < ids.length; i++) {
        const row = participants.get(material)!.get(ids[i])!;
        if (kind === 'input' || kind === 'output') {
          values[i] = row.scale;
          rates[i] = row[kind];
        } else {
          const edge = row.edge!;
          const value = edge.materialFlow?.input.value ?? edge.value;
          values[i] = kind === 'candidate' && !(row.evidence & 16) ? 0 : value;
          rates[i] = 0;
        }
        terms[2 * i] = values[i];
        terms[2 * i + 1] = rates[i];
        // The second slice is output, even for unweighted edge terms.
        rounded[i] = NaN;
      }
      const len = BigInt(ids.length);
      const args = [BigInt(values.byteOffset),len,BigInt(rounded.byteOffset),len,
        BigInt(rates.byteOffset),len,Number(weighted)] as const;
      const inputs = () => {
        if (memory.buffer !== buffer) invalid('workspace');
        for (let i = 0; i < ids.length; i++) {
          checked(values[i],terms[2*i],'value');
          checked(rates[i],terms[2*i+1],'rate');
        }
      };
      const total = fn.accumulate(...args);
      inputs();
      const output = rounded.slice(0,ids.length);
      rounded.fill(NaN,0,ids.length);
      const replay = fn.review_accumulate(...args);
      inputs();
      for (let i = 0; i < ids.length; i++) checked(output[i],rounded[i],'rounded');
      return checked(total,replay,'accumulation');
    }

    // A scalar consumer has a direct input arc from its source. Inside the
    // audited reverse cone that arc alone makes the driver reachable. A
    // hidden consumer has no scalar arcs. Check the provisional roles before
    // paying for a forward DFS, but still require the full cycle certificate.
    // The three input words and one output word per driver fit in the idle
    // accumulation scratch. Only the host copy of the masks survives
    // the walk. Consume it before the next probe or accumulation.
    const probeWords = new Uint32Array(buffer, Number(ptr), 4 * drivers.length);
    const probeSnapshot = new Uint32Array(terms.buffer);
    function probe(source: ReadonlyMap<string, Participant>) {
      const size = source.size;
      const rows = probeWords.subarray(0, 3 * size);
      const masks = probeWords.subarray(3 * size, 4 * size);
      const inputs = probeSnapshot.subarray(0, 3 * size);
      const published = probeSnapshot.subarray(3 * size, 4 * size);
      let i = 0;
      for (const [id, row] of source) {
        inputs[i++] = row.ports;
        inputs[i++] = row.evidence;
        inputs[i++] = reverseMarks[nodeIndex.get(id)!];
      }
      rows.set(inputs);
      masks.fill(0xffff_ffff);
      const args = [...arg(rows), ...arg(masks)] as const;
      if (fn.residual_probe === fn.review_residual_probe) invalid('probe reviewer');
      const action = fn.residual_probe(...args);
      if (!Object.is(action, 0) && action !== 1) invalid('probe status');
      if (memory.buffer !== buffer) invalid('probe workspace');
      same(inputs, rows, 'probe inputs');
      published.set(masks);
      checked(fn.review_residual_probe(...args), action, 'probe review');
      if (memory.buffer !== buffer) invalid('probe workspace');
      same(inputs, rows, 'probe review inputs');
      same(published, masks, 'probe roles');
      return action === 1 ? published : undefined;
    }

    // The seven Boolean arguments identify the entire scalar role call.
    // Reuse only checked replies inside this packet. Each source row still
    // has its own reviewed port and evidence words, including inactive ports.
    const roles = new Map<number, number>();
    function mergedScope(material: Mat, eligible: Set<string>) {
      const producerDriverIds: string[] = [], protectedDriverIds: string[] = [], consumerDriverIds: string[] = [];
      let valid = true;
      for (const [id, row] of participants.get(material) ?? []) {
        const fields = row.evidence & 15;
        const reached = +eligible.has(id);
        const key = (row.ports & 3) | (reached << 2) | (fields << 3);
        let role = roles.get(key);
        if (role === undefined) {
          const args = [(row.ports >> 1) & 1, row.ports & 1, reached, fields & 1,
            (fields >> 1) & 1, (fields >> 2) & 1, fields >> 3] as const;
          role = checked(fn.role(...args), fn.review_role(...args), 'role');
          roles.set(key, role);
        }
        if (role === 8) { valid = false; break; }
        if (role & 1) producerDriverIds.push(id);
        if (role & 2) protectedDriverIds.push(id);
        if (role & 4) consumerDriverIds.push(id);
      }
      const args = [+valid,BigInt(producerDriverIds.length),BigInt(consumerDriverIds.length),1] as const;
      const action = checked(fn.scope_plan(...args),fn.review_scope_plan(...args),'scope');
      return { action, selected: { producerDriverIds, protectedDriverIds, consumerDriverIds } };
    }

    const combined = new Map<Mat, Paths>();
    for (const target of [...breakpointMaterials].sort()) {
      const end = index.get(target)!;
      const frontier = walk(end, end, true);
      if (!frontier) invalid('frontier');
      let candidate: { source: Mat; path: Mat[]; eligible: Set<string> } | undefined;
      for (const start of frontier) {
        const source = materials[start];
        const certified = !!externalByMaterial.get(source)?.determined;
        const live = surpluses.has(source), blocked = closed.has(source);
        if (!checked(fn.frontier(reverseMarks[start], +live, +blocked, +certified),
          fn.review_frontier(reverseMarks[start], +live, +blocked, +certified), 'frontier')) continue;
        const branch = participants.get(source);
        if (!branch) invalid('frontier incidences');
        const masks = probe(branch);
        if (!masks) continue;
        const nodes = walk(start, end, false);
        if (nodes === null) continue;
        const eligible = new Set<string>();
        const path: Mat[] = [];
        for (const node of nodes) {
          if (node < materials.length) path.push(materials[node]);
          else eligible.add(drivers[node - materials.length]);
        }
        // Bind the admitted consumer list to the independent forward
        // certificate. Both an added and an omitted input invalidate it.
        const consumers: string[] = [];
        let i = 0;
        for (const [id, row] of branch) {
          const assigned = !!(masks[i++] & 4);
          if (assigned !== (!!(row.ports & 1) && eligible.has(id))) invalid('probe path');
          if (assigned) consumers.push(id);
        }
        const current = sum(source, consumers, 'candidate');
        const surplus = surpluses.get(source)!;
        const seen = candidate !== undefined;
        const action = checked(fn.propose(current,surplus,+seen),fn.review_propose(current,surplus,+seen),'proposal');
        if (action === 0) continue;
        // Two independent frontiers require joint projection. Drop this target.
        if (action === 2) { candidate = undefined; break; }
        candidate = { source, path, eligible };
      }
      if (!candidate) continue;
      const { source, path, eligible } = candidate;
      const paths = combined.get(source) ?? { targets: new Set<Mat>(), materials: new Set<Mat>(), drivers: new Set<string>() };
      paths.targets.add(target);
      path.forEach(m => paths.materials.add(m));
      eligible.forEach(id => paths.drivers.add(id));
      combined.set(source, paths);
    }

    const supplies: ResidualSupplyCandidate[] = [];
    for (const [material, paths] of [...combined].sort(([a], [b]) => a.localeCompare(b))) {
      // Recompute the frozen set after merging destinations: a consumer on one
      // path may have been protected while considering another path.
      const { action, selected } = mergedScope(material, paths.drivers);
      if (action !== 1) return undefined;
      const current = sum(material, selected.consumerDriverIds, 'current');
      const produced = sum(material, selected.producerDriverIds, 'output');
      const protectedAmount = sum(material, selected.protectedDriverIds, 'input');
      const target = checked(fn.target(produced, protectedAmount), fn.review_target(produced, protectedAmount), 'target');
      if (!checked(fn.improves(current, target), fn.review_improves(current, target), 'improvement')) continue;
      supplies.push({
        id: `integer-residual:${JSON.stringify(material)}`, material, target, ...selected,
        targetMaterials: [...paths.targets].sort(), pathMaterials: [...paths.materials].sort(),
        eligibleDriverIds: [...paths.drivers].sort(),
      });
    }
    intact(true);
    return { supplies, eligibleDriverIds: [...new Set(supplies.flatMap(s => s.eligibleDriverIds))].sort() };
  });
}
