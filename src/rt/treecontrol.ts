import { legacyCalculation } from './execution';
import { runtime } from './runtime';
import { wasm } from './treecontrol.generated';

const rt = runtime('treecontrol', wasm);

// Refuse a malformed command without publishing it or advancing the queue.
// The two Wasm entries use the same original arguments. The bridge checks
// the transport, never re-evaluates a search predicate.
function word(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff && !Object.is(x,-0);
}
function packet(a: unknown, b: unknown, size: number): a is (number | bigint)[] {
  if (!Array.isArray(a) || a.length !== size || !Array.isArray(b) || b.length !== size) return false;
  for (let i = 0; i < size; i++) {
    if (!Object.hasOwn(a,i) || !Object.hasOwn(b,i) || !Object.is(a[i],b[i])) return false;
  }
  return true;
}

// Repeated boundaries participate in the signed demand test. Only the
// first occurrence may add this material to the import-cap domain.
export function boundaryRoles(first: boolean, exportOnly: boolean, limit: number | undefined) {
  const decision = rt.call(({ fn }) => {
    if (typeof fn.boundary_roles !== 'function' || typeof fn.review_boundary_roles !== 'function'
        || fn.boundary_roles === fn.review_boundary_roles) return;
    const args = [+first, +exportOnly, +(limit != null), limit ?? 0] as const;
    const raw = fn.boundary_roles(...args);
    if (!Array.isArray(raw) || raw.length !== 2) return;
    const [demand, importable] = raw;
    if (!word(demand) || demand > 1 || !word(importable) || importable > 1) return;
    const replay = fn.review_boundary_roles(...args);
    const saved = [demand, importable];
    if (packet(saved, replay, 2) && packet(saved, raw, 2))
      return { demand: demand === 1, importable: importable === 1 };
  });
  return decision ?? legacyCalculation('integer.boundaryRoles', () => ({
    demand: (limit ?? 0) < 0,
    importable: first && !exportOnly && (limit == null || limit > 0),
  }));
}

// One row per occurrence on a fixed or capped driver, including repeats
// across alternative recipes. IDs are interned within this solve only.
// Rattle supplies both masks so that looking up an ID never rescans ports.
export function branchPorts(
  supply: boolean, vent: boolean, demand: boolean, rows: readonly (readonly [number, number])[],
) {
  const flags = rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.branch_ports !== 'function' || typeof fn.review_branch_ports !== 'function'
        || fn.branch_ports === fn.review_branch_ports) return;
    const n = rows.length, bytes = 16 * n;
    const { ptr, buffer } = workspace(Math.max(16, bytes));
    const view = new DataView(buffer, Number(ptr), bytes);
    for (let i = 0; i < n; i++) {
      const [rate, id] = rows[i];
      if (typeof rate !== 'number' || !word(id)) return;
      view.setFloat64(16*i, rate, true);
      view.setUint32(16*i + 8, id, true);
      view.setUint32(16*i + 12, 0, true);
    }
    const source = new Uint32Array(buffer, Number(ptr), 4*n).slice();
    const intact = () => {
      const current = new Uint32Array(memory.buffer, Number(ptr), source.length);
      return rows.length === n && !source.some((value, i) => value !== current[i]);
    };
    const args = [+supply, +vent, +demand, ptr, BigInt(n)] as const;
    const raw = fn.branch_ports(...args);
    if (!intact() || !Array.isArray(raw) || raw.length !== 3) return;
    const [id, own, other] = raw;
    if (typeof id !== 'number' || !Object.is(id, id | 0) || !word(own) || own > 15 || !word(other) || other > 15) return;
    const replay = fn.review_branch_ports(...args);
    const saved = [id, own, other];
    if (!intact() || !packet(saved, replay, 3) || !packet(saved, raw, 3)) return;
    const original = new DataView(source.buffer);
    for (let i = 0; i < n; i++) {
      if (!Object.is(rows[i][0], original.getFloat64(16*i, true))
          || !Object.is(rows[i][1], original.getUint32(16*i + 8, true))) return;
    }
    return { owner: id >>> 0, own, other };
  });
  return flags ?? legacyCalculation('integer.branchPorts', () => {
    const base = +supply + 2 * +vent + 4 * +demand;
    const first = rows.find(([rate]) => rate < 0);
    const owner = first?.[1] ?? 0;
    const own = base + 8 * +rows.some(([rate, id]) => id !== owner && rate < 0);
    return { owner, own, other: first ? base + 8 : base };
  });
}

export function nodeLimit(request: number): number {
  const limit = rt.call(({ fn }) => {
    const raw = fn.node_limit(request);
    if (typeof raw === 'number' && Object.is(raw, fn.review_node_limit(request))) return raw;
  });
  return limit ?? legacyCalculation('integer.nodeLimit', () => Math.max(0, Math.floor(request)));
}

export function branchSide(lower: boolean, bound: number) {
  const side = rt.call(({ fn }) => {
    const raw = fn.branch_side(+lower, bound);
    if (word(raw) && Object.is(raw, fn.review_branch_side(+lower, bound))) return raw === 1;
  });
  return side ?? legacyCalculation('integer.branchSide', () => lower || !(bound < 0));
}

export enum Gate { Conflict, Preserve, Branch }
export function gate(conflict: boolean, source: boolean, continuous: boolean, discrete: boolean): Gate {
  const result = rt.call(({ fn }) => {
    const args = [+conflict, +source, +continuous, +discrete] as const;
    const raw = fn.gate(...args);
    if (word(raw) && Object.is(raw, fn.review_gate(...args))) return raw;
  });
  return result ?? legacyCalculation('integer.treeGate', () =>
    conflict ? Gate.Conflict : source || continuous || !discrete ? Gate.Preserve : Gate.Branch);
}

export enum Visit { Root, Child, Native }
export enum Admission { Root = 1, Child, Native, Stop }
type Ticket = { action: Admission; used: number; serial: number };

// A denied visit preserves the previous counter. In particular a zero
// charge does not roll an exhausted tree back to zero explored nodes.
export function admit(kind: Visit, spent: number, budget: number, ticket: number): Ticket {
  const entry = rt.call<Ticket | undefined>(({ fn }) => {
    if (!word(kind) || !Number.isSafeInteger(spent) || spent < 0 || !Number.isSafeInteger(budget)
      || budget < 0 || !Number.isSafeInteger(ticket) || ticket < 0) return;
    const args = [kind, BigInt(spent), BigInt(budget), BigInt(ticket)] as const;
    const raw = fn.admit(...args);
    if (!packet(raw, fn.review_admit(...args), 3)) return;
    const [action, used, serial] = raw;
    if (!word(action) || action === 0 || typeof used !== 'bigint' || typeof serial !== 'bigint') return;
    return { action, used: Number(used), serial: Number(serial) };
  });
  return entry ?? legacyCalculation('integer.treeAdmission', () => ({
    action: ticket ? kind + 1 : Admission.Stop,
    used: ticket || spent,
    serial: ticket && kind === Visit.Child ? spent : 0,
  }));
}

export enum Selection { RootGap, BestGap, Leaf, Split }
export function select(covered: boolean, best: boolean, split: boolean): Selection {
  const selection = rt.call(({ fn }) => {
    const args = [+covered, +best, +split] as const;
    const raw = fn.select(...args);
    if (word(raw) && Object.is(raw, fn.review_select(...args))) return raw;
  });
  return selection ?? legacyCalculation('integer.treeSelection', () =>
    covered ? (split ? Selection.Split : Selection.Leaf) : (best ? Selection.BestGap : Selection.RootGap));
}

export enum Exit { Partial = 1, Forward, Finalize, Conflict }
type Report = readonly [Exit, number];
// Indexed by the terminal branching action. Payloads in order are
// root, uncertified candidate, incumbent, deferred relaxation, no result.
const reports = {
  14: [Exit.Partial, 2], 15: [Exit.Partial, 1], 16: [Exit.Partial, 0],
  17: [Exit.Forward, 1], 18: [Exit.Finalize, 2], 19: [Exit.Forward, 0],
  20: [Exit.Conflict, 4], 22: [Exit.Forward, 3],
} as const;
export function finish(action: keyof typeof reports): Report {
  const report = rt.call<Report | undefined>(({ fn }) => {
    if (!word(action)) return;
    const raw = fn.finish(action);
    if (!packet(raw, fn.review_finish(action), 2)) return;
    const [kind, slot] = raw;
    if (word(kind) && kind !== 0 && word(slot)) return [kind, slot];
  });
  return report ?? legacyCalculation('integer.treeFinish', () => reports[action]);
}

// The root and short queues use the order of the initial run followed
// by insertion. Check the permutation before moving any host objects.
// Do not pick a minimum by reduction: tolerance ties are not transitive.
export function popShort<T>(queue: T[], compare: (a: T, b: T) => number): T {
  const n = queue.length;
  if (!rt.enabled || n < 1 || n > 3) return legacyCalculation('integer.shortQueue', () => queue.sort(compare).shift()!);
  const b = n > 1 && compare(queue[1], queue[0]) < 0;
  const c = n > 2 && compare(queue[2], queue[1]) < 0;
  const request = rt.call(({ fn }) => {
    const raw = fn.short_probe(n, +b, +c);
    if (word(raw) && Object.is(raw, fn.review_short_probe(n, +b, +c))) return raw;
  });
  if (request === undefined) return legacyCalculation('integer.shortQueue', () => queue.sort(compare).shift()!);
  const d = request === 1 && compare(queue[2], queue[0]) < 0;
  const order = rt.call<number[] | undefined>(({ fn }) => {
    const args = [n, +b, +c, +d] as const;
    const raw = fn.short_queue(...args);
    if (packet(raw, fn.review_short_queue(...args), 3) && raw.every(word)) return raw;
  });
  if (!order) return legacyCalculation('integer.shortQueue', () => queue.sort(compare).shift()!);
  const first = queue[order[0]];
  const second = n > 1 ? queue[order[1]] : first;
  const third = n > 2 ? queue[order[2]] : first;
  if (n > 1) queue[0] = second;
  if (n > 2) queue[1] = third;
  queue.length = n - 1;
  return first;
}

type Scores = Readonly<{ fairSupply: number; totalSupply: number; main: number }>;

// Called even while priority.queue_at is staging its rows. Use a separate
// runtime and keep the three raw scores only after a bit-exact replay.
export function objective(
  attached: Scores | undefined, breakpoint: boolean, metric: readonly number[], sum: number,
): Scores {
  const fair = attached?.fairSupply ?? 0, total = attached?.totalSupply ?? 0, cost = attached?.main ?? 0;
  const low = metric[0], all = metric[1];
  const scores = rt.call(({ fn }) => {
    const args = [attached ? 1 : 0, +breakpoint, fair, total, low, all, cost, sum] as const;
    const raw = fn.objective(...args);
    if (!packet(raw, fn.review_objective(...args), 3)) return;
    const [fairSupply, totalSupply, main] = raw;
    if (typeof fairSupply === 'number' && typeof totalSupply === 'number' && typeof main === 'number'
      && Number.isFinite(fairSupply) && Number.isFinite(totalSupply) && Number.isFinite(main))
      return { fairSupply, totalSupply, main };
  });
  return scores ?? legacyCalculation('integer.objective', () => ({
    fairSupply: attached && breakpoint ? fair / 1e4 : -low,
    totalSupply: attached && breakpoint ? total / 1e4 : -all,
    main: attached ? cost : sum,
  }));
}

// An audit can request one independent conflict check, or use a fixed
// material contradiction already proved for this same integer vector.
// Run the callback outside rt.call: it can enter another kernel or throw,
// and a failed receipt must never cause the callback to be repeated.
export function vectorAudit(
  fixed: boolean, ordinary: boolean, breakpoint: boolean, counts: readonly (number | undefined)[],
  replay: () => boolean,
): boolean {
  const plan = rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.vector_audit !== 'function') return;
    const n = counts.length;
    const { ptr, buffer } = workspace(Math.max(8, n * 8));
    const frame = new DataView(buffer, Number(ptr), n * 8);
    for (let i = 0; i < n; i++) {
      const x = counts[i];
      frame.setFloat64(8*i, typeof x === 'number' ? x : NaN, true);
    }
    const saved = new Uint8Array(buffer, Number(ptr), n * 8).slice();
    const intact = () => {
      const bytes = new Uint8Array(memory.buffer, Number(ptr), n * 8);
      return counts.length === n && !saved.some((byte,i) => byte !== bytes[i]);
    };
    const args = [+fixed, +ordinary, +breakpoint, ptr, BigInt(n)] as const;
    const raw = fn.vector_audit(...args);
    if (!intact() || !packet(raw, fn.review_vector_audit(...args), 3) || !intact() || !raw.every(word)) return;
    const before = new DataView(saved.buffer);
    for (let i = 0; i < n; i++) {
      const x = counts[i];
      if (!Object.is(before.getFloat64(8*i,true), typeof x === 'number' ? x : NaN)) return;
    }
    const [ask, miss, hit] = raw;
    return { ask, miss, hit };
  });
  if (!plan) return legacyCalculation('integer.vectorAudit', () => {
    if (fixed) return true;
    if (!ordinary || breakpoint) return false;
    for (const x of counts) if (x == null || !Number.isSafeInteger(x) || x < 0) return false;
    return replay() === true;
  });
  return (plan.ask === 1 && replay() === true ? plan.hit : plan.miss) === 1;
}
