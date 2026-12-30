import { wasm } from './causal.generated';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('causal', wasm);
const maxWords = 0x0800_0000;

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error('Invalid causal receipt');
}

// The adapter compares immutable words. Native validators interpret flags,
// routes and actions.
function sameBytes(source: Uint32Array | BigUint64Array, actual: Uint32Array | BigUint64Array) {
  check(source.byteLength === actual.byteLength);
  const a = new Uint32Array(source.buffer, source.byteOffset, source.byteLength / 4);
  const b = new Uint32Array(actual.buffer, actual.byteOffset, actual.byteLength / 4);
  for (let i = 0; i < a.length; i++) check(a[i] === b[i]);
}

function paired(value: unknown, review: unknown, limit: number) {
  check(typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < limit
    && !Object.is(value, -0) && Object.is(value, review));
  return value;
}

interface Entry {
  readonly target?: unknown;
  readonly provenance: ReadonlySet<string>;
}

interface Region { readonly regionId: string }
interface Sender { readonly target?: { readonly recipients: readonly Region[] } }

interface Context {
  readonly activeIds: readonly string[];
}

// The planner inserts entries in stable ID order. Revisions are fixed for
// this entire snapshot, so equal active ID tuples also have equal signatures.
export function causalSnapshot(snapshot: ReadonlyMap<string, Entry>) {
  if (!rt.enabled || !snapshot.size || snapshot.size > maxWords) return undefined;
  const ids = [...snapshot.keys()];
  const index = new Map(ids.map((id, i) => [id, i]));
  let count = 0;
  for (const [id, entry] of snapshot) {
    if (!entry.provenance.has(id)) return undefined;
    count += entry.provenance.size - 1;
  }
  if (2 * count + ids.length > maxWords) return undefined;

  // Each edge is source in the high word, ancestor in the low word.
  // Self edges are redundant because a vertex is seeded before expansion.
  // Keep immutable rows too. Dependencies include self in its original
  // position, even when callbacks have since replaced or cleared a target.
  let edges: BigUint64Array, rows: Uint32Array, offsets: Uint32Array, inactive: Uint8Array;
  try {
    edges = new BigUint64Array(count);
    rows = new Uint32Array(count + ids.length);
    offsets = new Uint32Array(ids.length + 1);
    inactive = new Uint8Array(ids.length);
  } catch {
    // The caller controls whether a reference walk is permitted.
    return undefined;
  }
  let at = 0, cursor = 0;
  for (let i = 0; i < ids.length; i++) {
    const entry = snapshot.get(ids[i]);
    if (!entry) return undefined;
    inactive[i] = +!entry.target;
    const src = BigInt(i) << 32n;
    for (const parent of entry.provenance) {
      const dst = index.get(parent);
      if (dst === undefined) return undefined;
      rows[cursor++] = dst;
      if (i !== dst) edges[at++] = src | BigInt(dst);
    }
    offsets[i + 1] = cursor;
  }
  if (at !== edges.length || cursor !== rows.length) return undefined;

  // A closed set alone can include an unrelated cycle. Both traversals
  // receive the original seeds and independently prove a least extension.
  function expand(api: KernelApi, ptr: bigint, mp: bigint, graph: BigUint64Array, marks: Uint32Array) {
    const initial = marks.slice(), n = BigInt(ids.length);
    const packet = new BigUint64Array(api.memory.buffer, Number(ptr), graph.length);
    const args = [ptr, BigInt(count), mp, n, n + 1n] as const;
    check(api.fn.expand(...args) === 1 && marks.buffer === api.memory.buffer);
    sameBytes(graph, packet);
    const answer = marks.slice();
    marks.set(initial);
    check(api.fn.review_expand(...args) === 1 && marks.buffer === api.memory.buffer);
    sameBytes(graph, packet);
    sameBytes(answer, marks);
  }

  function close(seeds: readonly string[], targetsOnly: boolean): string[] | undefined {
    if (seeds.length === 0) return [];
    return rt.call(api => {
      const { ptr, buffer } = api.workspace(edges.byteLength + ids.length * 4);
      const mp = ptr + BigInt(edges.byteLength);
      new BigUint64Array(buffer, Number(ptr), count).set(edges);
      const marks = new Uint32Array(buffer, Number(mp), ids.length);
      marks.fill(0);
      for (const id of seeds) {
        const i = index.get(id);
        if (i === undefined) return undefined;
        marks[i] = 1;
      }
      if (targetsOnly) {
        for (let i = 0; i < ids.length; i++) if (inactive[i]) marks[i] = 2;
      }
      expand(api, ptr, mp, edges, marks);
      const reached: string[] = [];
      for (let i = 0; i < ids.length; i++) if (marks[i] === 1) reached.push(ids[i]);
      return reached;
    });
  }

  // Every closure is over this snapshot. Do not retain a Wasm view across
  // calls to variable-recipient predicates, target signatures or probes.
  const cones = new Map<string, readonly string[]>();
  function ancestry(id: string): readonly string[] | undefined {
    const cached = cones.get(id);
    if (cached) return cached;
    const result = close([id], false);
    if (result) cones.set(id, Object.freeze(result));
    return result;
  }

  // Start at every group in the receiving region and traverse the transpose
  // of the ancestry graph. All dependent senders are now blocked together,
  // even if an intermediate group no longer has a live cap.
  function sourcePicker(groups: ReadonlyMap<string, Region>, senders: ReadonlyMap<string, Sender>) {
    const regions = new Map<string, number>();
    const areas: number[] = [];
    let slots = 0;
    for (const id of ids) {
      const group = groups.get(id);
      if (!group) return undefined;
      if (!regions.has(group.regionId)) regions.set(group.regionId, regions.size);
      areas.push(regions.get(group.regionId)!);
      slots += senders.get(id)?.target?.recipients.length ?? 0;
    }
    if (slots === 0) return () => [];
    if (2 * (slots + count) + ids.length > maxWords) return undefined;
    let data: BigUint64Array;
    try {
      data = new BigUint64Array(slots + count);
    } catch {
      return undefined;
    }
    for (let i = 0; i < count; i++) {
      data[i] = (edges[i] >> 32n) | ((edges[i] & 0xffff_ffffn) << 32n);
    }
    const destinations = new Set<number>();
    let routes = 0;
    for (let i = 0; i < ids.length; i++) {
      const target = senders.get(ids[i])?.target;
      if (!target) continue;
      const src = BigInt(i) << 32n;
      for (const recipient of target.recipients) {
        const region = regions.get(recipient.regionId);
        if (region !== undefined) {
          if (routes >= slots) return undefined;
          destinations.add(region);
          data[count + routes++] = src | BigInt(region);
        }
      }
    }
    const selected = new Map<number, readonly string[]>();
    return (regionId: string): readonly string[] | undefined => {
      const area = regions.get(regionId);
      if (area === undefined) return undefined;
      if (!destinations.has(area)) return [];
      const cached = selected.get(area);
      if (cached) return cached;
      const result = rt.call(api => {
        const { ptr, buffer } = api.workspace(data.byteLength + ids.length * 4);
        new BigUint64Array(buffer, Number(ptr), data.length).set(data);
        const mp = ptr + BigInt(data.byteLength);
        const marks = new Uint32Array(buffer, Number(mp), ids.length);
        for (let i = 0; i < ids.length; i++) marks[i] = Number(areas[i] === area);
        const n = BigInt(ids.length);
        expand(api, ptr, mp, data, marks);
        const blocked = marks.slice();
        const args = [ptr + BigInt(count * 8), BigInt(routes), area, mp, n] as const;
        const submitted = new BigUint64Array(buffer, Number(ptr), data.length);
        check(api.fn.choose(...args) === undefined && marks.buffer === api.memory.buffer);
        sameBytes(data, submitted);
        const answer = marks.slice();
        marks.set(blocked);
        check(api.fn.review_choose(...args) === undefined && marks.buffer === api.memory.buffer);
        sameBytes(data, submitted);
        sameBytes(answer, marks);
        const sources: string[] = [];
        for (let i = 0; i < ids.length; i++) if (answer[i] === 2) sources.push(ids[i]);
        return sources;
      });
      if (result) selected.set(area, Object.freeze(result));
      return result;
    };
  }

  // The compressed membership decision is independent of iteration order.
  // Decode new IDs in first-encounter order so provenance remains observable
  // in precisely the same order as the snapshot's nested sets.
  function dependencies(old: ReadonlySet<string>, active: readonly string[],
    priorCertain: boolean, nextCertain: boolean, same: boolean) {
    if (!active.length) return new Set(old);
    let size = 0;
    for (const id of active) {
      const i = index.get(id);
      if (i === undefined) return undefined;
      size += offsets[i + 1] - offsets[i];
    }
    if (size + ids.length > maxWords) return undefined;
    return rt.call(api => {
      const { ptr, buffer } = api.workspace((size + ids.length) * 4);
      const mp = ptr + BigInt(size * 4);
      const parents = new Uint32Array(buffer, Number(ptr), size);
      const marks = new Uint32Array(buffer, Number(mp), ids.length);
      marks.fill(0);
      for (const id of old) {
        const i = index.get(id);
        if (i === undefined) return undefined;
        marks[i] = 1;
      }
      let cursor = 0;
      for (const id of active) {
        const i = index.get(id);
        if (i === undefined) return undefined;
        for (let k = offsets[i]; k < offsets[i + 1]; k++) parents[cursor++] = rows[k];
      }
      if (cursor !== size) return undefined;
      const ordered = parents.slice(), initial = marks.slice();
      const args = [ptr, BigInt(size), mp, BigInt(ids.length), +priorCertain, +nextCertain, +same] as const;
      check(api.fn.dependencies(...args) === undefined && marks.buffer === api.memory.buffer);
      sameBytes(ordered, parents);
      const answer = marks.slice();
      marks.set(initial);
      check(api.fn.review_dependencies(...args) === undefined && marks.buffer === api.memory.buffer);
      sameBytes(ordered, parents);
      sameBytes(answer, marks);
      // Both passes decide membership. Preserve the earlier insertion
      // order of this snapshot when materializing the public set.
      const result = new Set(old);
      for (const i of ordered) if (answer[i] === 2) result.add(ids[i]);
      return result;
    });
  }

  function batches<C extends Context>(ready: readonly C[]): C[][] | undefined {
    const words = ready.reduce((size, c) => size + c.activeIds.length + 1, 0);
    if (ready.length + words > maxWords) return undefined;
    return rt.call(api => {
      const { ptr, buffer } = api.workspace((ready.length + words) * 4);
      const base = ptr + BigInt(ready.length * 4);
      const offsets = new Uint32Array(buffer, Number(ptr), ready.length);
      const table = new Uint32Array(buffer, Number(base), words);
      let cursor = 0;
      for (let i = 0; i < ready.length; i++) {
        offsets[i] = cursor;
        for (const id of ready[i].activeIds) {
          const code = index.get(id);
          if (code === undefined) return undefined;
          table[cursor++] = code;
        }
        table[cursor++] = 0xffff_ffff;
      }
      if (cursor !== words) return undefined;
      const byOffset = new Map<number, C[]>();
      const starts = offsets.slice(), packed = table.slice();
      for (let i = 0; i < starts.length; i++) {
        const start = starts[i];
        const length = (starts[i + 1] ?? words) - start;
        const args = [ptr, BigInt(i), base, BigInt(words), base + BigInt(start * 4), BigInt(length), start] as const;
        const leader = api.fn.leader(...args);
        check(typeof leader === 'number' && Number.isInteger(leader) && leader >= 0 && !Object.is(leader, -0)
          && leader <= start && table.buffer === api.memory.buffer);
        check(api.fn.check_leader(...args, leader) === 1 && table.buffer === api.memory.buffer);
        if (leader === start) byOffset.set(start, [ready[i]]);
        else {
          const batch = byOffset.get(leader);
          if (!batch) return undefined;
          batch.push(ready[i]);
        }
      }
      sameBytes(starts, offsets);
      sameBytes(packed, table);
      return [...byOffset.values()];
    });
  }
  return { ancestry, sourcePicker, dependencies, activeIds: (seeds: readonly string[]) => close(seeds, true), batches };
}

const actions = ['keep', 'probe', 'clear', 'retry', 'withdraw'] as const;
const schedules = ['done', 'refresh', 'pending', 'run'] as const;

interface DispatchContext {
  readonly group: { readonly id: string };
  readonly root: boolean;
  readonly variable: boolean;
  readonly signature: string;
}
interface DispatchState {
  readonly inputSignature?: string;
  readonly target?: unknown;
  readonly failed: boolean;
}

/** One call per snapshot. All host callbacks have finished building the
 * contexts. Never return a view into scratch memory to the planner. */
export function causalDispatch(
  contexts: readonly DispatchContext[], state: ReadonlyMap<string, DispatchState>, exhausted: boolean,
) {
  const n = contexts.length;
  if (!rt.enabled || 2 * n > maxWords) return undefined;
  return rt.call(api => {
    if (typeof api.fn.dispatch !== 'function') return undefined;
    const { ptr, buffer } = api.workspace(n * 8);
    const out = ptr + BigInt(n * 4);
    const rows = new Uint32Array(buffer, Number(ptr), n);
    for (let i = 0; i < n; i++) {
      const context = contexts[i];
      const entry = state.get(context.group.id);
      if (!entry) return undefined;
      rows[i] = (context.root ? 1 : 0) | (context.variable ? 2 : 0)
        | (entry.inputSignature === context.signature ? 4 : 0)
        | (entry.inputSignature === 'inactive' ? 8 : 0)
        | (entry.target ? 16 : 0) | (entry.failed ? 32 : 0);
    }
    const request = rows.slice();
    const response = new Uint32Array(buffer, Number(out), n);
    response.fill(0xffff_ffff);
    const args = [ptr, BigInt(n), out, BigInt(n), +exhausted] as const;
    const answer = api.fn.dispatch(...args);
    check(api.memory.buffer === buffer);
    sameBytes(request, rows);
    const result = response.slice();
    const code = paired(answer, api.fn.inspect_dispatch(...args), schedules.length);
    check(api.memory.buffer === buffer);
    sameBytes(request, rows);
    sameBytes(result, response);
    const decisions: (typeof actions)[number][] = [];
    for (const action of result) {
      check(action < actions.length);
      decisions.push(actions[action]);
    }
    return { actions: decisions, schedule: schedules[code] };
  });
}

export const causalAction = (
  root: boolean, variable: boolean, same: boolean, inactive: boolean, target: boolean, failed: boolean,
) => rt.call(({ fn }) => {
  const args = [+root, +variable, +same, +inactive, +target, +failed] as const;
  return actions[paired(fn.action(...args), fn.review_action(...args), actions.length)];
});

export const causalSchedule = (ready: boolean, withdrew: boolean, exhausted: boolean) =>
  rt.call(({ fn }) => {
    const args = [+ready, +withdrew, +exhausted] as const;
    return schedules[paired(fn.schedule(...args), fn.review_schedule(...args), schedules.length)];
  });

export const causalPermits = (ancestor: boolean, variable: boolean) => rt.call(({ fn }) => {
  return paired(fn.permits(+ancestor, +variable), fn.review_permits(+ancestor, +variable), 2) === 1;
});

const binary64 = new DataView(new ArrayBuffer(8));
const outcomes = ['empty', 'cap', 'failed'] as const;

export function causalOutcome(reported: boolean, present: boolean, value: number) {
  if (!rt.enabled || typeof value !== 'number') return undefined;
  return rt.call(({ fn }) => {
    binary64.setFloat64(0, value);
    const args = [+reported, +present, binary64.getBigUint64(0)] as const;
    return outcomes[paired(fn.classify(...args), fn.review_classify(...args), outcomes.length)];
  });
}

export const causalRevise = (same: boolean, previous: number, next: number) => rt.call(({ fn }) => {
  if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(next) || next < 0) return undefined;
  const args = [+same, BigInt(previous), BigInt(next)] as const;
  return paired(fn.revise(...args), fn.review_revise(...args), 2) === 1;
});

export function causalAllowance(batches: number, calls: number, limit: number) {
  if (!rt.enabled || !Number.isInteger(limit) || limit < 0
    || !Number.isSafeInteger(calls) || calls < 0 || !Number.isSafeInteger(batches) || batches < 0) return undefined;
  // Encode the limit exactly whenever possible. Rattle certifies that
  // saturating a larger value cannot truncate the remaining batch.
  const clamped = limit > Number.MAX_SAFE_INTEGER;
  return rt.call(({ fn }) => {
    const args = [BigInt(batches), BigInt(calls), BigInt(clamped ? Number.MAX_SAFE_INTEGER : limit)] as const;
    const take = fn.allowance(...args);
    const review = fn.review_allowance(...args, +clamped);
    check(Array.isArray(review) && review.length === 2
      && typeof take === 'bigint' && take >= 0n && take <= args[0] && take === review[1]
      && Object.is(review[0], Number(!clamped || take === args[0])));
    return review[0] === 1 ? Number(take) : undefined;
  });
}

// Optional processing diagnostics share the causal module. Each packet
// contains only graph IDs or the original scalar inputs. A rejected
// packet is never converted into a zero count or a missing source.
export const blockRate = (net: number, input: number, output: number) =>
  rt.call(({ fn }) => paired(fn.block_rate(net, input, output),
    fn.review_block_rate(net, input, output), 4));

export function blockDriver(fixed: number | undefined, cap: number | undefined, solver: boolean, visible: boolean) {
  const args = [+(fixed != null), fixed ?? 0, +(cap != null), cap ?? 0, +solver, +visible] as const;
  return rt.call(({ fn }) => paired(fn.block_driver(...args), fn.review_block_driver(...args), 3));
}

const portCommands = [
  { allowed: false, role: 0 }, { allowed: true, role: 0 },
  { allowed: false, role: 2 }, { allowed: true, role: 2 },
] as const;

export function blockPort(present: boolean, breakpoint: boolean, outgoing: boolean, visible: boolean,
  kind: number, raw: number) {
  return rt.call(({ fn }) => {
    const args = [+present, +breakpoint, +outgoing, +visible, kind, raw] as const;
    const first = fn.block_port(...args), replay = fn.review_block_port(...args);
    check(Array.isArray(first) && first.length === 2 && Array.isArray(replay) && replay.length === 2);
    const code = paired(first[0], replay[0], portCommands.length), limit = first[1];
    check(typeof limit === 'number' && Number.isFinite(limit) && Object.is(limit, replay[1]));
    return { ...portCommands[code], limit };
  });
}

export function blockCount(members: number[], allowed: boolean) {
  if (members.length > 512) return;
  return rt.call(({ fn, memory, workspace }) => {
    const packet = Uint32Array.from(members);
    const { ptr, buffer } = workspace(packet.byteLength);
    const data = new Uint32Array(buffer, Number(ptr), packet.length);
    data.set(packet);
    const args = [ptr, BigInt(packet.length), +allowed] as const;
    const first = fn.block_count(...args);
    check(buffer === memory.buffer);
    sameBytes(packet, data);
    const replay = fn.review_block_count(...args);
    check(buffer === memory.buffer);
    sameBytes(packet, data);
    check(Array.isArray(first) && first.length === 2 && Array.isArray(replay) && replay.length === 2);
    return { count: paired(first[0], replay[0], 514), seed: paired(first[1], replay[1], 2) === 1 };
  });
}

export function blockRoot(closed: boolean, visible: boolean, uncertain: boolean, consumers: number, live: number) {
  const args = [+closed, +visible, +uncertain, BigInt(consumers), live] as const;
  return rt.call(({ fn }) => paired(fn.block_root(...args), fn.review_block_root(...args), 2) === 1);
}

export const noPredecessor = 0xffff_ffff;

// One vertex per recipe or material. Each directed incidence occurs once.
// Both executions start with the same immutable counters and seed queue,
// including a sentinel in every unused slot. Compare parents and queue
// order as well as live counts before returning an owned copy.
export function blockWalk(rows: number[][], counts: number[], seeds: number[]) {
  const size = rows.length;
  if (size !== counts.length || size > 8704 || seeds.length > size) return;
  return rt.call(({ fn, memory, workspace }) => {
    const ranges = new Uint32Array(2 * size);
    const edges: number[] = [];
    for (const [i, row] of rows.entries()) {
      ranges[2 * i] = edges.length;
      for (const v of row) {
        check(Number.isInteger(v) && v >= 0 && v < size);
        edges.push(v);
      }
      ranges[2 * i + 1] = edges.length;
    }
    const immutable = Uint32Array.from([...ranges, ...edges]);
    const initial = new Uint32Array(3 * size).fill(noPredecessor);
    initial.set(seeds, 2 * size);
    for (const [i, count] of counts.entries()) initial[2 * i] = count;
    const { ptr, buffer } = workspace(immutable.byteLength + initial.byteLength);
    const input = new Uint32Array(buffer, Number(ptr), immutable.length);
    const output = new Uint32Array(buffer, Number(ptr) + immutable.byteLength, initial.length);
    const n = BigInt(size);
    const args = [ptr, n, ptr + BigInt(ranges.byteLength), BigInt(edges.length),
      ptr + BigInt(immutable.byteLength), n, ptr + BigInt(immutable.byteLength + 8 * size), n,
      BigInt(seeds.length)] as const;
    input.set(immutable);
    output.set(initial);
    const tail = fn.block_walk(...args);
    check(memory.buffer === buffer && typeof tail === 'bigint' && tail >= BigInt(seeds.length) && tail <= n);
    sameBytes(immutable, input);
    const result = output.slice();
    output.set(initial);
    check(fn.review_block_walk(...args) === tail && memory.buffer === buffer);
    sameBytes(immutable, input);
    sameBytes(result, output);
    const stamps = new Uint32Array(size).fill(noPredecessor);
    for (let i = 0; i < Number(tail); i++) {
      const v = result[2 * size + i];
      check(v < size && stamps[v] === noPredecessor && result[2 * v] === 0);
      stamps[v] = i + 1;
    }
    return { remaining: (i: number) => result[2 * i], parent: (i: number) => result[2 * i + 1], stamps };
  });
}

export function blockWitness(recipe: boolean, allowed: boolean, stamp: number, parents: number[]) {
  return rt.call(({ fn, memory, workspace }) => {
    const packet = Uint32Array.from(parents);
    const { ptr, buffer } = workspace(packet.byteLength);
    const data = new Uint32Array(buffer, Number(ptr), packet.length);
    data.set(packet);
    const args = [+recipe, +allowed, stamp, ptr, BigInt(parents.length)] as const;
    const first = fn.block_witness(...args);
    check(memory.buffer === buffer);
    sameBytes(packet, data);
    const replay = fn.review_block_witness(...args);
    check(memory.buffer === buffer);
    sameBytes(packet, data);
    return paired(first, replay, 2) === 1;
  });
}

// The same least-closure contract is used in both directions. The first
// pass finds requirements with a genuine processing cause. The transpose
// selects only the causes of requirements accepted by blockRequired.
export function blockTrace(rows: number[][], seeds: number[]) {
  return rt.call(({ fn, memory, workspace }) => {
    const words: bigint[] = [];
    for (const [i, row] of rows.entries()) {
      const src = BigInt(i) << 32n;
      for (const dst of row) {
        check(Number.isInteger(dst) && dst >= 0 && dst < rows.length);
        words.push(src | BigInt(dst));
      }
    }
    const edges = BigUint64Array.from(words);
    const initial = new Uint32Array(rows.length);
    for (const seed of seeds) initial[seed] = 1;
    const { ptr, buffer } = workspace(edges.byteLength + initial.byteLength);
    const input = new BigUint64Array(buffer, Number(ptr), edges.length);
    const marks = new Uint32Array(buffer, Number(ptr) + edges.byteLength, rows.length);
    input.set(edges);
    marks.set(initial);
    const n = BigInt(rows.length);
    const args = [ptr, BigInt(edges.length), ptr + BigInt(edges.byteLength), n, n + 1n] as const;
    check(fn.expand(...args) === 1 && memory.buffer === buffer);
    sameBytes(edges, input);
    const result = marks.slice();
    marks.set(initial);
    check(fn.review_expand(...args) === 1 && memory.buffer === buffer);
    sameBytes(edges, input);
    sameBytes(result, marks);
    return result;
  });
}

export function blockRequired(role: number, members: number[], causes: number[]) {
  return rt.call(({ fn, memory, workspace }) => {
    const packet = Uint32Array.from([...members, ...causes]);
    const { ptr, buffer } = workspace(packet.byteLength);
    const data = new Uint32Array(buffer, Number(ptr), packet.length);
    data.set(packet);
    const args = [role, ptr, BigInt(members.length), ptr + BigInt(4 * members.length), BigInt(causes.length)] as const;
    const first = fn.block_required(...args);
    check(memory.buffer === buffer);
    sameBytes(packet, data);
    const replay = fn.review_block_required(...args);
    check(memory.buffer === buffer);
    sameBytes(packet, data);
    return paired(first, replay, 2) === 1;
  });
}
