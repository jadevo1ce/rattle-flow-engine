import { legacyCalculation, rattleOnly } from './execution';
import { branchIdOrder } from './branchplan';
import { limbSign } from './limbadd';
import { smallCompare } from './smallint';
import type { Boundary, DriverNode, SolveResult } from '../linsolve';
import { runtime } from './runtime';
import { wasm } from './spill.generated';

const rt = runtime('spill', wasm);
// A serial receipt is required only for the participating component.
// Its failure must not retire the integer branch and publication reader.
const serial = runtime('spill.serial', wasm);
const maxBytes = 0x2000_0000;
const u32 = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
const i32 = (x: unknown): x is number => typeof x === 'number' && Object.is(x, x | 0);
const flag = (code: unknown) => code === 1 ? true : code === 0 ? false : undefined;

function checked(code: unknown, replay: unknown) {
  return Object.is(code, replay) && !Object.is(code,-0) ? flag(code) : undefined;
}

function sameInput(first: ArrayLike<unknown>, next: ArrayLike<unknown>) {
  if (next.length !== first.length) throw new Error('Detached spill packet');
  for (let i=0; i<first.length; i++)
    if (!Object.is(first[i],next[i])) throw new Error('Changed spill packet');
}

// Preserve the first occurrence, including a zero exchange. Index only
// the prefix needed so a declined probe never reads later rows. Repeated
// targets and roundable IDs otherwise rescan the entire source each time.
function firstLookup<T>(rows: readonly T[], name: (row: T) => string, requests: number) {
  if (requests <= 8) return (key: string) => rows.find(row => name(row) === key);
  const first = new Map<string, T>();
  let cursor = 0;
  return (key: string) => {
    const hit = first.get(key);
    if (hit !== undefined) return hit;
    while (cursor < rows.length) {
      const row = rows[cursor++], id = name(row);
      if (!first.has(id)) first.set(id, row);
      if (id === key) return row;
    }
  };
}

// Keep the priority and both fees in their original binary64 form. A
// missing fee has no numeric default for serial equivalence. Rattle
// decides eligibility, groups the pair, then checks the full permutation,
// its inverse and the class assigned to every source position.
export function spillPrices(boundaries: ReadonlyMap<string, Boundary>): number[] | undefined {
  const n = boundaries.size, bytes = 44 * n;
  if (!serial.enabled || bytes > maxBytes) return;
  const packet = new Uint32Array(8 * n);
  const data = new Float64Array(packet.buffer);
  const presence = (x: number | null | undefined) => x === undefined ? 1 : x === null ? 2 : 0;
  let i = 0;
  for (const [material, b] of boundaries) {
    const { penalty, penaltyIn, exportPriority } = b;
    if ((penalty != null && typeof penalty !== 'number') ||
        (penaltyIn != null && typeof penaltyIn !== 'number')) return;
    data[4 * i] = typeof exportPriority === 'number' ? exportPriority : 5;
    data[4 * i + 1] = penalty ?? 0;
    data[4 * i + 2] = penaltyIn ?? 0;
    packet[8 * i + 6] = +(b.directionOrigin === 'solver') | +(b.exportOnly === true) << 1
      | +material.startsWith('pool:') << 2 | Number(!!b.importOnly) << 3 | Number(!!b.balanceBreakpoint) << 4
      | Number(!!b.maximizeImport) << 5 | +(b.maxImport != null) << 6 | +(b.minExport != null) << 7
      | +(b.fixedValue != null) << 8 | +(b.priority != null) << 9
      | presence(penalty) << 10 | presence(penaltyIn) << 12;
    i++;
  }
  if (i !== n) return;
  return serial.call(({ fn, workspace, memory }) => {
    if (fn.spill_prices === fn.review_spill_prices) throw new Error('Aliased spill prices');
    const { ptr, buffer } = workspace(bytes);
    const input = new Uint32Array(buffer, Number(ptr), packet.length);
    const out = new Uint32Array(buffer, Number(ptr) + packet.byteLength, 3 * n);
    input.set(packet);
    out.fill(0xffff_ffff);
    const count = BigInt(n);
    const args = [ptr, count, ptr + BigInt(32 * n), count, ptr + BigInt(36 * n), count,
      ptr + BigInt(40 * n), count] as const;
    const intact = () => {
      if (memory.buffer !== buffer) throw new Error('Detached spill prices');
      sameInput(packet, input);
    };
    const code = fn.spill_prices(...args);
    intact();
    if (code !== 1 && code !== 2) throw new Error('Invalid spill price status');
    const saved = out.slice();
    if (fn.review_spill_prices(...args) !== code) throw new Error('Invalid spill price review');
    intact();
    sameInput(saved, out);
    // No serial preference is possible with fewer than two automatic exits.
    return code === 1 ? [] : Array.from(saved.subarray(2 * n));
  });
}

export function spillScale(input: number, output: number): number | undefined {
  return serial.call(({ fn }) => {
    if (fn.spill_scale === fn.review_spill_scale) throw new Error('Aliased spill scale');
    const result = fn.spill_scale(input, output);
    if (typeof result !== 'number' || !Number.isFinite(result) || !(result > 0) ||
        !Object.is(result, fn.review_spill_scale(input, output))) throw new Error('Invalid spill scale');
    return result;
  });
}

// Supply targets are strictly positive. If actual <= target, the maximum
// in pareto's tolerance is target. Above target both tests always pass.
// The final (1,0) provides a strict improvement, leaving the conjunction
// of weak comparisons, including equality at the tolerance boundary.
export function spillSatisfied(
  externals: readonly { material: string; value: number }[],
  targets: readonly { material: string; target: number }[],
): boolean | undefined {
  const n = targets.length, bytes = 16 * (n + 1);
  if (bytes > maxBytes) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (fn.pareto === fn.review_pareto) throw new Error('Aliased spill target review');
    const lookup = firstLookup(externals, e => e.material, n);
    const { ptr, buffer } = workspace(bytes);
    const pairs = new Float64Array(buffer, Number(ptr), 2 * (n + 1));
    for (let i = 0; i < n; i++) {
      const { material, target } = targets[i];
      const actual = lookup(material)?.value ?? 0;
      if (!(target > 0) || !Number.isFinite(target) || !Number.isFinite(actual)) return;
      pairs[2 * i] = actual;
      pairs[2 * i + 1] = target;
    }
    pairs[2 * n] = 1;
    pairs[2 * n + 1] = 0;
    const saved = pairs.slice();
    const answer = fn.pareto(ptr, BigInt(n+1));
    sameInput(saved,new Float64Array(memory.buffer,Number(ptr),saved.length));
    const replay = fn.review_pareto(ptr, BigInt(n+1));
    sameInput(saved,new Float64Array(memory.buffer,Number(ptr),saved.length));
    return checked(answer,replay);
  });
}

export function spillVent(boundary: boolean, closed: boolean, rate: number) {
  return rt.call(({ fn }) => {
    if (fn.vent === fn.review_vent) throw new Error('Aliased spill vent');
    return checked(fn.vent(+boundary, +closed, rate), fn.review_vent(+boundary, +closed, rate));
  });
}

export function spillBranch(lower: boolean, vent: boolean, rate: number) {
  return rt.call(({ fn }) => {
    if (fn.branch === fn.review_branch) throw new Error('Aliased spill branch');
    return checked(fn.branch(+lower, +vent, rate), fn.review_branch(+lower, +vent, rate));
  });
}

// One row for each port occurrence, including duplicates across recipes.
// Flag bits: explicit supply, vent candidate, output demand, fixed consumer.
export function spillDirections(
  rows: readonly (readonly [number, number])[], breakpoint: boolean,
): { supply: boolean; masks: Uint8Array } | undefined {
  if (!Array.isArray(rows) || typeof breakpoint !== 'boolean') return;
  const n = rows.length, bytes = 17 * n;
  const rates = rt.enabled && bytes <= maxBytes ? new Float64Array(2 * n) : undefined;
  const words = rates && new Uint32Array(rates.buffer);
  const validPort = (row: readonly [number, number]) => Array.isArray(row) && row.length === 2
    && typeof row[0] === 'number' && u32(row[1]) && row[1] <= 15;
  if (!words) {
    // Reject malformed requests without entering the disabled policy.
    for (const row of rows) if (!validPort(row)) return;
    return legacyCalculation('integer.directions', () => replay());
  }

  // Historical comparator, excluded from the strict execution path.
  function replay() {
    const masks = new Uint8Array(n);
    let consumed = 0, produced = 0;
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      const rate = row[0], flags = row[1];
      // Only the spill test uses a tolerance. Even the smallest nonzero
      // flow still determines which way to try rounding first.
      if (rate < 0) consumed |= flags;
      if (rate > 0) produced |= flags;
      if (flags & 2) masks[i] = rate > 1e-9 ? 1 : rate < -1e-9 ? 2 : 0;
    }
    const supply = breakpoint || !!(consumed & 1) || (!!(consumed & 2) && !(produced & 12));
    return { supply, masks };
  }
  if (!rates) return;
  for (let i=0; i<n; i++) {
    const row = rows[i];
    if (!validPort(row)) return;
    rates[2*i] = row[0];
    words[4*i+2] = row[1];
  }
  const checked = rt.call(api => {
    if (typeof api.fn.directions !== 'function') return;
    if (api.fn.directions === api.fn.review_directions) throw new Error('Aliased spill directions');
    const { ptr, buffer } = api.workspace(bytes);
    const count = BigInt(n), out = ptr + 16n * count;
    new Uint32Array(buffer, Number(ptr), words.length).set(words);
    new Uint8Array(buffer, Number(out), n).fill(255);
    const args = [ptr,count,+breakpoint,out,count] as const;
    const packet = () => {
      sameInput(words,new Uint32Array(api.memory.buffer,Number(ptr),words.length));
      return new Uint8Array(api.memory.buffer,Number(out),n);
    };
    const code = api.fn.directions(...args);
    const after = packet();
    if (code === 0) return;
    if (code !== 1 && code !== 2) throw new Error('Invalid branch priority');
    const masks = after.slice();
    after.fill(255);
    if (code !== api.fn.review_directions(...args)) throw new Error('Invalid branch priority');
    sameInput(masks,packet());
    return { supply: code === 2, masks };
  });
  if (checked !== undefined) return checked;
  return legacyCalculation('integer.directions', () => replay());
}

// A port may be hidden only after certification on the full optimal face.
// The last bit is strict value === 0, including signed zero.
export function spillVisible(
  temporary: boolean, certifiedZero: boolean, determined: boolean, zero: boolean,
): boolean | undefined {
  if (typeof temporary !== 'boolean' || typeof certifiedZero !== 'boolean'
      || typeof determined !== 'boolean' || typeof zero !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (fn.visible === fn.review_visible) throw new Error('Aliased spill visibility');
    const args = [+temporary,+certifiedZero,+determined,+zero] as const;
    const visible = checked(fn.visible(...args),fn.review_visible(...args));
    if (visible === undefined) throw new Error('Invalid spill visibility');
    return visible;
  });
}

export function spillReopen(conflict: boolean, ordinary: boolean, active: number, possible: number) {
  if (!u32(active) || !u32(possible)) return undefined;
  return rt.call(({ fn }) => {
    if (fn.reopen === fn.review_reopen) throw new Error('Aliased spill reopen');
    return checked(fn.reopen(+conflict, +ordinary, active, possible),
      fn.review_reopen(+conflict, +ordinary, active, possible));
  });
}

// The fixed-net certificate bounds the numerator to 4096 bits. A short
// integer comparison and the multiword reader both preserve exact zero.
// Missing sign evidence cannot become an assumed positive or negative net.
export function spillContradicts(
  deficit: boolean, net: bigint, exportOnly: boolean, importOnly: boolean, closed: boolean,
) {
  if (typeof net !== 'bigint') return;
  return rt.call(({ fn }) => {
    if (fn.contradicts === fn.review_contradicts) throw new Error('Aliased spill contradiction');
    const sign = rattleOnly ? smallCompare(net, 0n) ?? limbSign(net) : net < 0n ? -1 : net > 0n ? 1 : 0;
    if (sign === undefined) return;
    const args = [+deficit, +(sign === -1), +(sign === 1), +exportOnly, +importOnly, +closed] as const;
    return checked(fn.contradicts(...args), fn.review_contradicts(...args));
  });
}

type Bounds = ReadonlyMap<string, { min?: number; max?: number }>;

// One triple per occurrence of a closed candidate, including alternative recipes.
// A missing limit is never fixed, even when the other endpoint is infinite.
export function spillDomain(
  roundable: readonly string[], drivers: readonly DriverNode[], bounds: Bounds,
  candidates: ReadonlySet<string>, open: ReadonlySet<string>,
) {
  if (!rt.enabled) return undefined;
  return rt.call(api => {
    if (api.fn.domain === api.fn.review_domain) throw new Error('Aliased spill domain');
    const lookup = firstLookup(drivers, d => d.id, roundable.length);
    const rows: number[] = [];
    for (const id of roundable) {
      const b = bounds.get(id);
      const driver = lookup(id);
      for (const recipe of driver?.recipes ?? []) for (const [material, rate] of Object.entries(recipe.rates)) {
        if (!candidates.has(material) || open.has(material)) continue;
        if ((rows.length + 3) * 8 > maxBytes) return undefined;
        rows.push(b?.min ?? -Infinity, b?.max ?? Infinity, rate);
      }
    }
    const { ptr, buffer } = api.workspace(rows.length * 8);
    new Float64Array(buffer, Number(ptr), rows.length).set(rows);
    const result = api.fn.domain(ptr, BigInt(rows.length / 3));
    sameInput(rows,new Float64Array(api.memory.buffer,Number(ptr),rows.length));
    const review = api.fn.review_domain(ptr,BigInt(rows.length / 3));
    sameInput(rows,new Float64Array(api.memory.buffer,Number(ptr),rows.length));
    return checked(result,review);
  });
}

// Seed the FIFO in source order and submit the whole adjacency table once.
// A row is [start, end) in the flat target array. Distance zero means unseen.
export function spillDepth(
  downstream: ReadonlyMap<string, ReadonlySet<string>>, roots: ReadonlySet<string>,
): Map<string, number> | undefined {
  return rt.call(api => {
    if (!roots.size) return new Map<string, number>();
    if (api.fn.reach === api.fn.review_reach) throw new Error('Aliased spill reach');
    const ids = new Map<string, number>();
    const index = (name: string) => {
      if (!ids.has(name)) ids.set(name, ids.size);
    };
    for (const root of roots) index(root);
    let edgeCount = 0;
    for (const [name, outputs] of downstream) {
      index(name);
      edgeCount += outputs.size;
      for (const target of outputs) index(target);
    }
    const n = ids.size, bytes = (4 * n + edgeCount) * 4;
    if (bytes > maxBytes) return undefined;
    const { ptr, buffer } = api.workspace(bytes);
    const size = BigInt(n), depthPtr = ptr + 8n * size;
    const queuePtr = depthPtr + 4n * size, edgePtr = queuePtr + 4n * size;
    const ranges = new Uint32Array(buffer, Number(ptr), 2 * n);
    const edges = new Uint32Array(buffer, Number(edgePtr), edgeCount);
    const depth = new Uint32Array(buffer, Number(depthPtr), n);
    const queue = new Uint32Array(buffer, Number(queuePtr), n);
    const names = [...ids.keys()];
    let end = 0;
    for (let i = 0; i < n; i++) {
      ranges[2 * i] = end;
      const outputs = downstream.get(names[i]);
      if (outputs) for (const target of outputs) edges[end++] = ids.get(target)!;
      ranges[2 * i + 1] = end;
    }
    depth.fill(0, roots.size);
    depth.fill(1, 0, roots.size);
    for (let i = 0; i < roots.size; i++) queue[i] = i;
    const adj = ranges.slice(), edgesBefore = edges.slice();
    const args = [ptr,size,edgePtr,BigInt(edgeCount),depthPtr,size,queuePtr,size,roots.size] as const;
    const reached = api.fn.reach(...args);
    if (api.memory.buffer !== buffer || typeof reached !== 'number' || !u32(reached)
        || reached < roots.size || reached > n) return;
    sameInput(adj,ranges);
    sameInput(edgesBefore,edges);
    const order = queue.slice(0,reached), distances = depth.slice();
    depth.fill(0,roots.size);
    depth.fill(1,0,roots.size);
    queue.fill(0xffff_ffff);
    for (let i=0; i<roots.size; i++) queue[i] = i;
    if (api.fn.review_reach(...args) !== reached || api.memory.buffer !== buffer) return;
    sameInput(adj,ranges);
    sameInput(edgesBefore,edges);
    sameInput(order,queue.subarray(0,reached));
    sameInput(distances,depth);
    const result = new Map<string, number>();
    for (const index of order) {
      if (index >= n || !distances[index] || result.has(names[index])) return;
      result.set(names[index],distances[index]-1);
    }
    return result;
  });
}

type Metric = readonly [number, number];
type Probe = { material: string; depth: number; result: SolveResult };

export function spillBetter(left: Metric, right: Metric) {
  return rt.call(({ fn }) => {
    if (fn.better === fn.review_better) throw new Error('Aliased spill comparison');
    return checked(fn.better(...left, ...right), fn.review_better(...left, ...right));
  });
}

// -1 represents a verified tie or an empty frontier.
export function spillChoice(
  probes: readonly Probe[], leaves: readonly string[], supplyMetric: (result: SolveResult) => Metric,
): number | undefined {
  const n = probes.length, width = leaves.length;
  if (!rt.enabled || n > 12 || !u32(width)) return undefined;
  const cells = n * width, bytes = 28 * n + 8 * cells;
  if (bytes > maxBytes || new Set(probes.map(p => p.material)).size !== n) return undefined;
  return rt.call(api => {
    // Pack each metric and each leaf only once. The two frontiers and the
    // deepest unique-ID election run in Rattle without a call per comparison.
    const { ptr, buffer } = api.workspace(bytes);
    const length = BigInt(n), valuesPtr = ptr + 16n * length, rowsPtr = valuesPtr + 8n * BigInt(cells);
    // Keep the source outside Wasm so even a partial validation cannot
    // modify the surrounding scores, rows or exchanges.
    const source = new ArrayBuffer(bytes);
    const scores = new Float64Array(source, 0, 2 * n);
    const values = new Float64Array(source, scores.byteLength, cells);
    const rows = new Uint32Array(source, scores.byteLength + values.byteLength, 3 * n);
    function review(input: Uint32Array, args: readonly [bigint,bigint,bigint,bigint,bigint,bigint,number]) {
      if (api.fn.choose === api.fn.review_choose) throw new Error('Aliased spill choice');
      if (api.memory.buffer !== buffer) return;
      const packet = new Uint32Array(buffer,Number(ptr),input.length);
      packet.set(input);
      const id = api.fn.choose(...args);
      if (api.memory.buffer !== buffer) return;
      sameInput(input,packet);
      const replay = api.fn.review_choose(...args);
      if (api.memory.buffer !== buffer) return;
      sameInput(input,packet);
      if (i32(id) && Object.is(id,replay)) return id;
    }
    for (let i = 0; i < n; i++) {
      const { result, depth } = probes[i];
      if (!u32(depth) || depth === 0xffff_ffff) return undefined;
      rows[3 * i] = i + 1;
      rows[3 * i + 1] = i * width;
      rows[3 * i + 2] = depth + 1;
      const metric = supplyMetric(result);
      scores[2 * i] = metric[0];
      scores[2 * i + 1] = metric[1];
      if (!width) continue;
      // Keep the first exchange, including its original sign. Each
      // reader checks the entire table before comparing leaf production.
      const first = new Map<string, number>();
      for (const external of result.externals) {
        if (!first.has(external.material)) first.set(external.material, external.value);
      }
      for (let j = 0; j < width; j++) {
        const value = first.get(leaves[j]) ?? 0, k = i * width + j;
        values[k] = value;
        if (!Number.isFinite(value)) {
          // Stop before requesting the next metric on a bad exchange.
          // With no probes checked_choose can return only zero (valid)
          // or u32::MAX (invalid), still checked from this raw word.
          const word = new Uint32Array(source, values.byteOffset + 8*k, 2);
          if (review(word,[ptr,0n,ptr,0n,ptr,1n,1]) !== 0) return;
        }
      }
    }
    const args = [rowsPtr,length,ptr,length,valuesPtr,BigInt(cells),width] as const;
    const id = review(new Uint32Array(source),args);
    // u32::MAX arrives as -1. Only a checked zero denotes a tie.
    if (id === undefined || id < 0 || id > n) return;
    return id - 1;
  });
}

// The immutable rate / flag / depth packet is separate from Wasm memory.
// Review reads the proposed transcript in place. Reject a changed input,
// a rewritten answer (even if repaired), an alias, or a missing receipt.
function spillReceipt(
  operation: 'spill_incidence' | 'spill_screen' | 'spill_schedule',
  packet: Float64Array | Uint32Array, leaf = false,
) {
  return rt.call(({ fn, memory, workspace }) => {
    const n = packet.length, wide = operation === 'spill_schedule';
    const bytes = packet.byteLength + n * (wide ? 4 : 1);
    if (bytes > maxBytes) return;
    const { ptr, buffer } = workspace(bytes);
    const out = ptr + BigInt(packet.byteLength), size = BigInt(n);
    const source = new Uint32Array(packet.buffer, packet.byteOffset, packet.byteLength / 4);
    const input = new Uint32Array(buffer, Number(ptr), source.length);
    input.set(source);
    const answer = wide ? new Uint32Array(buffer, Number(out), n) : new Uint8Array(buffer, Number(out), n);
    answer.fill(0xffff_ffff);
    function invoke(review: boolean) {
      switch (operation) {
        case 'spill_incidence':
          if (fn.spill_incidence === fn.review_spill_incidence) return;
          return review ? fn.review_spill_incidence(ptr, size, out, size)
            : fn.spill_incidence(ptr, size, out, size);
        case 'spill_screen':
          if (fn.spill_screen === fn.review_spill_screen) return;
          return review ? fn.review_spill_screen(ptr, size, +leaf, out, size)
            : fn.spill_screen(ptr, size, +leaf, out, size);
        case 'spill_schedule':
          if (fn.spill_schedule === fn.review_spill_schedule) return;
          return review ? fn.review_spill_schedule(ptr, size, out, size)
            : fn.spill_schedule(ptr, size, out, size);
      }
    }
    if (invoke(false) !== 1 || memory.buffer !== buffer) return;
    sameInput(source, input);
    const saved = answer.slice();
    if (invoke(true) !== 1 || memory.buffer !== buffer) return;
    sameInput(source, input);
    sameInput(saved, answer);
    return saved;
  });
}

function referenceIncidence(rates: Float64Array) {
  return Uint8Array.from(rates, x => x > 1e-7 ? 1 : x < -1e-7 ? 2 : 0);
}

// Keep occurrences in recipe order. The same material can be both
// produced and consumed, but recipes never acquire cross-recipe edges.
export function spillIncidence(drivers: readonly DriverNode[]) {
  const names: string[] = [], values: number[] = [], ends: number[] = [];
  for (const driver of drivers) for (const recipe of driver.recipes) {
    for (const [material, rate] of Object.entries(recipe.rates)) {
      names.push(material);
      values.push(rate);
    }
    ends.push(names.length);
  }
  const rates = Float64Array.from(values);
  const roles = spillReceipt('spill_incidence', rates)
    ?? legacyCalculation('integer.spillIncidence', () => referenceIncidence(rates));
  const produced = new Set<string>(), consumed = new Set<string>();
  const downstream = new Map<string, Set<string>>();
  let start = 0;
  for (const end of ends) {
    const inputs: string[] = [], outputs: string[] = [];
    for (; start < end; start++) {
      const name = names[start];
      if (roles[start] === 1) { produced.add(name); outputs.push(name); }
      if (roles[start] === 2) { consumed.add(name); inputs.push(name); }
    }
    for (const name of inputs) {
      let next = downstream.get(name);
      if (!next) downstream.set(name, next = new Set());
      for (const output of outputs) next.add(output);
    }
  }
  return { produced, consumed, downstream };
}

function referenceScreen(bits: Uint32Array, leaf: boolean) {
  return Uint8Array.from(bits, row => +((row & 2) !== 0 && Boolean(row & 1) !== leaf));
}

export function spillScreen(
  materials: ReadonlySet<string>, consumed: ReadonlySet<string>,
  admitted: { has(name: string): boolean }, leaf: boolean,
) {
  const names = [...materials];
  const rows = Uint32Array.from(names, name => +consumed.has(name) | (+admitted.has(name) << 1));
  const keep = spillReceipt('spill_screen', rows, leaf)
    ?? legacyCalculation('integer.spillScreen', () => referenceScreen(rows, leaf));
  return names.filter((_, i) => keep[i] === 1);
}

type Outlet = { name: string; level: number };

function referenceSchedule(outlets: readonly Outlet[]) {
  if (!outlets.length || outlets.length > 12) return [];
  return [...outlets].sort((a, b) => b.level - a.level || a.name.localeCompare(b.name))
    .map(row => row.name);
}

// Trial ties use stable locale order, unlike the UTF-16 closure order.
// Encode that name ordinal only after spill_probe accepts the full set.
// Keep the original order and levels for the independent comparison path.
export function spillSchedule(eligible: readonly string[], depth: ReadonlyMap<string, number>): string[] {
  const original = eligible.map(name => ({ name, level: depth.get(name)! }));
  const rows = [...original].sort((a, b) => a.name.localeCompare(b.name));
  const ranks = rows.every(row => u32(row.level))
    ? spillReceipt('spill_schedule', Uint32Array.from(rows, row => row.level)) : undefined;
  if (ranks) {
    const result: string[] = [];
    for (let i = 0; i < rows.length; i++) {
      const index = ranks[i];
      if (index >= rows.length || result[index] !== undefined) break;
      result[index] = rows[i].name;
      if (i + 1 === rows.length) return result;
    }
  }
  return legacyCalculation('integer.spillSchedule', () => referenceSchedule(original));
}

type ProbeMode = 0 | 1 | 2 | 3;

// The adapter can veto a malformed transition. In the strict build a
// missing answer also refuses the entire affected component.
export function spillProbe(mode: ProbeMode, total: number, cursor: number,
  conflict: boolean, passed: boolean): number {
  const receipt = () => {
    if (conflict || !total) return 0;
    if (!mode) return cursor === 0 && !passed ? 1 : 0;
    if (total > 12 || cursor > total) return 0;
    if (mode === 1) return cursor !== total ? 2 : passed ? 5 : 0;
    return cursor < total && passed ? mode === 2 ? 3 : mode === 3 ? 4 : 0 : 0;
  };
  const code = u32(total) && u32(cursor) && u32(mode)
    ? rt.call(({ fn }) => {
      if (fn.spill_probe === fn.review_spill_probe) throw new Error('Aliased spill probe');
      const answer = fn.spill_probe(mode, total, cursor, +conflict, +passed);
      return typeof answer === 'number' && u32(answer) && answer <= 5
        && Object.is(answer,fn.review_spill_probe(mode,total,cursor,+conflict,+passed)) ? answer : undefined;
    }) : undefined;
  return code ?? legacyCalculation('integer.spillProbe', () => receipt());
}

// Name ranks cover the original active set, including protected and
// unreachable entries. Both closing protocols use the same verified
// UTF-16 order. The separate probe schedule keeps its locale ordering.
export function spillOrder(
  active: ReadonlySet<string>, depth: ReadonlyMap<string, number>, supply: string | undefined,
): string[] {
  const plan = rt.call(({ fn, memory, workspace }) => {
    const original = [...active], n = original.length;
    if (n*20 > maxBytes) return;
    const levels = rattleOnly ? new Map(original.map(k => [k,depth.get(k)])) : depth;
    function checkSource() {
      if (rattleOnly && (active.size !== n || original.some(k =>
        !active.has(k) || !Object.is(levels.get(k),depth.get(k))))) throw new Error('Changed outlet source');
    }
    const names = rattleOnly ? branchIdOrder(original) : original.sort();
    if (!names) return;
    checkSource();
    const packet = new Uint32Array(3*n);
    for (let i=0; i<n; i++) {
      const level = levels.get(names[i]);
      if (level !== undefined && !u32(level)) throw new Error('Invalid spill depth');
      packet[3*i] = level ?? 0;
      packet[3*i+1] = i+1;
      packet[3*i+2] = +(level !== undefined) | (names[i] === supply ? 2 : 0);
    }
    const {ptr,buffer} = workspace(n * (n <= 32 ? 12 : 20));
    const rows = new Uint32Array(buffer,Number(ptr),3*n);
    rows.set(packet);
    const count = BigInt(n);
    function intact() {
      if (memory.buffer !== buffer) throw new Error('Detached outlet order');
      sameInput(packet,rows);
    }
    // Keep the single-cursor protocol for small calls. Rattle runs both
    // cursor selection and the linear-time bulk schedule for larger sets.
    if (n <= 32) {
      if (fn.spill_next === fn.review_spill_next) throw new Error('Aliased spill cursor');
      const result: string[] = [];
      let level = 0, rank = 0;
      for (let i=0; i<=n; i++) {
        const answer = fn.spill_next(ptr,count,level,rank);
        intact();
        const replay = fn.review_spill_next(ptr,count,level,rank);
        intact();
        if (!Array.isArray(answer) || !Array.isArray(replay) || answer.length !== 2 || replay.length !== 2
            || !i32(answer[0]) || !i32(answer[1])) throw new Error('Invalid spill key');
        sameInput(answer,replay);
        level = answer[0] >>> 0;
        rank = answer[1] >>> 0;
        if (!rank && !level) { checkSource(); return result; }
        if (!rank || rank > n) throw new Error('Invalid outlet id');
        result.push(names[rank-1]);
      }
      throw new Error('Unterminated spill sequence');
    }
    const out = ptr + BigInt(12*n), inverse = ptr + BigInt(16*n);
    const receipt = new Uint32Array(buffer,Number(out),2*n);
    receipt.fill(0xffff_ffff);
    if (fn.spill_many === fn.spill_verify) throw new Error('Aliased spill schedule');
    const issued = fn.spill_many(ptr,count,out,count,inverse,count);
    intact();
    if (!Array.isArray(issued) || issued.length !== 2 || issued[0] !== 1
        || !i32(issued[1]) || issued[1] < 0 || issued[1] > n) throw new Error('Invalid outlet count');
    const used = issued[1], saved = receipt.slice();
    if (fn.spill_verify(ptr,count,out,BigInt(used),inverse,count) !== 1)
      throw new Error('Invalid outlet receipt');
    intact();
    sameInput(saved,receipt);
    checkSource();
    return Array.from(saved.subarray(0,used),index => names[index]);
  });
  return plan ?? legacyCalculation('integer.spillOrder', () => [...active]
    .filter(name => name !== supply && depth.has(name))
    .sort((a, b) => depth.get(a)! - depth.get(b)! || (a < b ? -1 : a > b ? 1 : 0)));
}

// Always re-read the current point after a successful closure. Repeated
// material keys retain their original insertion order and last cap.
export function spillLimits(
  externals: readonly { material: string; value: number }[],
  importable: ReadonlySet<string>, targets: ReadonlySet<string>,
): Map<string, number> {
  const caps = rt.call(({ fn }) => {
    if (fn.spill_limit === fn.review_spill_limit) throw new Error('Aliased spill limit');
    const out = new Map<string, number>();
    for (const { material, value } of externals) {
      const allowed = importable.has(material), target = targets.has(material);
      const answer = fn.spill_limit(+allowed, +target, value);
      if (!Array.isArray(answer) || answer.length !== 2) throw new Error('Invalid spill limit');
      const keep = answer[0], cap = answer[1];
      const replay = fn.review_spill_limit(+allowed,+target,value);
      if (!Array.isArray(replay) || replay.length !== 2 || !Object.is(keep,replay[0])
          || flag(keep) === undefined || typeof cap !== 'number' || !Object.is(cap,replay[1]))
        throw new Error('Invalid spill cap');
      if (keep) out.set(material, cap);
    }
    return out;
  });
  return caps ?? legacyCalculation('integer.spillLimits', () => new Map(externals
    .filter(e => importable.has(e.material) && !targets.has(e.material))
    .map(e => [e.material, Math.max(0, e.value)])));
}
