import { compareRational as checkOrder } from './replayRational';
import { compareRational, type SourceRational } from './sourceArithmetic';
import { legacyCalculation, rattleOnly } from './execution';
import { runtime } from './runtime';
import { wasm } from './rankdiag.generated';

const rt = runtime('rankdiag', wasm);

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error('Invalid diagnostic selection receipt');
}

// Copy result tuples before calling any other export. Sparse arrays,
// non-number words and a change of sign on zero all invalidate replay.
function tuple(reply: unknown, length: number): number[] {
  check(Array.isArray(reply) && reply.length === length);
  const values = Array.from(reply as number[]);
  check(values.length === length && values.every(x => typeof x === 'number'));
  return values;
}

function same(a: readonly number[], b: readonly number[]) {
  check(a.length === b.length && a.every((x, i) => Object.is(x, b[i])));
}

function bit(value: unknown, replay: unknown) {
  check((Object.is(value, 0) || value === 1) && Object.is(value, replay));
  return value === 1;
}

type Probe = { action: 0 | 1 | 2; local: number; shared: number };

// 0 exhausted, 1 consume a closed-row slot, 2 reserve an actual solve.
// Preserve binary64 subtraction, including limits below one and infinity.
// No verified debit means no new probe. Earlier proofs are unaffected.
export function probeStep(local: number, shared: number, closed: boolean): Probe {
  return rt.call<Probe>(({ fn }) => {
    const debit = tuple(fn.probe_step(local, shared, +closed), 3);
    same(debit, tuple(fn.review_probe(local, shared, +closed), 3));
    const [action, nextLocal, nextShared] = debit;
    check(action === 0 || action === 1 || action === 2);
    return { action, local: nextLocal, shared: nextShared };
  }) ?? (rattleOnly ? { action: 0, local, shared } : legacyCalculation('rankdiag.probe_step',
    (): Probe => local <= 0 || shared <= 0 ? { action: 0, local, shared }
      : closed ? { action: 1, local: local - 1, shared }
      : { action: 2, local: local - 1, shared: shared - 1 }));
}

// Only the Rattle trial can authorize a capacity remedy in a strict realm.
// null = checked refusal, undefined = no verified packet.
export function capacityTrial(values: readonly number[], cap: number): number | undefined {
  const result = rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(values.length * 8);
    const row = new Float64Array(buffer, Number(ptr), values.length);
    row.set(values);
    const intact = () => memory.buffer === buffer && row.every((x, i) => Object.is(x, values[i]));
    const n = BigInt(row.length);
    const trial = tuple(fn.capacity_trial(ptr, n, cap), 2);
    check(intact());
    const review = tuple(fn.review_capacity(ptr, n, cap), 2);
    check(intact());
    same(trial, review);
    return bit(trial[0], review[0]) ? trial[1] : null;
  });
  if (result !== undefined || rattleOnly) return result ?? undefined;
  return legacyCalculation('rankdiag.capacity_trial', () => {
    const total = values.reduce((sum, value) => sum + value, 0);
    return Number.isFinite(total) && total > cap + 1e-6 ? total : undefined;
  });
}

// The host identifies an unchanged receipt by object identity. The kernel
// decides whether the trial quantity needs one, including at the threshold.
export function usableExchange(value: number, determined: boolean): boolean {
  return rt.call(({ fn }) => bit(fn.exchange_trial(value, +determined),
    fn.review_exchange(value, +determined))) ?? (!rattleOnly && legacyCalculation('rankdiag.exchange_trial',
      () => Number.isFinite(value) && value !== 0 && (Math.abs(value) > 1e-6 || determined)));
}

// The comparison build keeps the original left folds. Rows have already
// been matched by column ordinal, so a repeated display ID is harmless.
function referenceLedger(terms: readonly number[]) {
  let supply = 0, demand = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const rate = terms[i], scale = terms[i + 1];
    if (rate > 0) supply += rate * scale;
    else if (rate < 0) demand += -rate * scale;
  }
  return [supply, demand];
}

// Alternating (net rate, scale), one pair per original recipe column.
export function diagnosticLedger(operands: readonly number[]) {
  const terms = Array.from(operands);
  if (terms.length % 2 || !terms.every(Number.isFinite)) return;
  const totals = rt.call(({ fn, workspace, memory }) => {
    check(fn.ledger_totals !== fn.review_ledger);
    const { ptr, buffer } = workspace(terms.length * 8);
    const table = new Float64Array(buffer, Number(ptr), terms.length);
    table.set(terms);
    const intact = () => buffer === memory.buffer && terms.every((x, i) => Object.is(x, table[i]));
    const n = BigInt(terms.length / 2);
    const proposal = tuple(fn.ledger_totals(ptr, n), 2);
    check(intact());
    same(proposal, tuple(fn.review_ledger(ptr, n), 2));
    check(intact());
    return proposal;
  }) ?? (rattleOnly ? undefined : referenceLedger(terms));
  if (totals?.every(Number.isFinite)) return { supply: totals[0], demand: totals[1] };
}

export type ProbeEdge = { material: string; rate: number; core: boolean };
type ProbePlan = { directions: number[]; candidates: string[] };
type Membership = ReadonlySet<string>;

function referencePlan(edges: readonly ProbeEdge[], visible: Membership, full: Membership): ProbePlan {
  const usage = new Map<string, { produced: boolean; consumed: boolean; touched: boolean }>();
  const directions = edges.map(({ material, rate, core }) => {
    if (Math.abs(rate) <= 1e-6) return 0;
    const row = usage.get(material) ?? { produced: false, consumed: false, touched: false };
    if (rate > 0) row.produced = true;
    else row.consumed = true;
    row.touched ||= core;
    usage.set(material, row);
    return rate > 0 ? 1 : 2;
  });
  const candidates = [...usage]
    .filter(([key, row]) => row.produced && row.consumed && visible.has(key) && !full.has(key))
    .sort((a, b) => Number(b[1].touched) - Number(a[1].touched))
    .map(([key]) => key);
  return { directions, candidates };
}

// Intern only active edges in first-appearance order. The Rattle step
// supplies both the topology direction and the complete next state for
// this material. All candidate slots, including omissions, are replayed
// before the caller can reserve even one counterfactual solve.
export function probePlan(edges: readonly ProbeEdge[], visible: Membership, full: Membership): ProbePlan | undefined {
  if (edges.some(edge => !Number.isFinite(edge.rate))) return;
  return rt.call(({ fn, workspace, memory }) => {
    check(fn.rate_step !== fn.review_rate && fn.order_probes !== fn.review_order);
    const usage = new Map<string, number[]>(), directions: number[] = [];
    for (const { material, rate, core } of edges) {
      const [produced, consumed, touched] = usage.get(material) ?? [0, 0, 0];
      const args = [rate, +core, produced, consumed, touched] as const;
      const next = tuple(fn.rate_step(...args), 4);
      same(next, tuple(fn.review_rate(...args), 4));
      const [direction, ...state] = next;
      check((Object.is(direction, 0) || direction === 1 || direction === 2)
        && state.every(x => Object.is(x, 0) || x === 1));
      directions.push(direction);
      if (direction) usage.set(material, state);
    }
    const keys = [...usage.keys()], count = keys.length;
    const input = keys.flatMap(key => [...usage.get(key)!, +visible.has(key), +full.has(key)]);
    const { ptr, buffer } = workspace(count * 28);
    const table = new Uint32Array(buffer, Number(ptr), input.length);
    const slots = new Uint32Array(buffer, Number(ptr) + table.byteLength, count * 2);
    table.set(input);
    slots.fill(0xffff_ffff);
    const intact = () => buffer === memory.buffer && input.every((v, i) => v === table[i]);
    const n = BigInt(count);
    const args = [ptr, n, BigInt(slots.byteOffset), n, BigInt(slots.byteOffset + 4 * count), n] as const;
    check(fn.order_probes(...args) === 1 && intact());
    const selected = slots.slice();
    check(fn.review_order(...args) === 1 && intact());
    check(selected.every((v, i) => v === slots[i] && v <= count));
    return { directions, candidates: Array.from(selected.filter(Boolean), id => keys[id - 1]) };
  }) ?? (rattleOnly ? undefined : referencePlan(edges, visible, full));
}

// Only rounded count endpoints cross this u64 ABI. They must both fit
// whenever a gap can be displayed exactly. The original operands stay wide.
export function wideGapReceipt(order: number, checked: number, lo: bigint, hi: bigint): boolean | undefined {
  if (![-1, 0, 1].includes(order) || ![-1, 0, 1].includes(checked)
      || typeof lo !== 'bigint' || typeof hi !== 'bigint'
      || BigInt.asUintN(64, lo) !== lo || BigInt.asUintN(64, hi) !== hi) return;
  return rt.call(({ fn }) => bit(fn.wide_gap(order + 2, checked + 2, lo, hi),
    fn.review_gap(order + 2, checked + 2, lo, hi)));
}

type Support = {
  readonly key: string;
  readonly count: number;
  readonly facts: ReadonlySet<string>;
  readonly cut: { exact: { possibleDemand: SourceRational } };
};

function price(s: Support) { return s.cut.exact.possibleDemand; }

function subset(other: Support, item: Support) {
  if (other.facts.size > item.facts.size) return false;
  for (const fact of other.facts) if (!item.facts.has(fact)) return false;
  return true;
}

// Only intern the price alphabet, never sort the evidence itself. Use the
// exact cross-product comparator, including when binary64 displays agree.
function encode(items: readonly Support[]) {
  const keys = new Map<string, { id: number; count: number }>();
  const values = items.map(price);
  const names = values.map(q => q.numerator + '/' + q.denominator);
  const prices = new Map(names.map((name, i) => [name, values[i]]));
  const sorted = [...prices].sort((a, b) => compareRational(a[1], b[1])!);
  const ranks = new Map<string, number>();
  let rank = 1;
  for (const [i, [name, q]] of sorted.entries()) {
    if (i) {
      const prev = sorted[i - 1][1], cmp = compareRational(prev, q);
      check((cmp === 0 || cmp === -1) && cmp === checkOrder(prev, q));
      if (cmp < 0) rank++;
    }
    ranks.set(name, rank);
  }
  return items.map((item, i) => {
    // Canonical keys name one support set and therefore one arity.
    const key = keys.get(item.key) ?? { id: keys.size, count: item.count };
    check(key.count === item.count && Number.isInteger(item.count) && item.count >= 0 && item.count <= 0xffff_ffff);
    keys.set(item.key, key);
    return [key.id, item.count, ranks.get(names[i])!];
  });
}

// Compatibility reference. Kept entirely outside the strict selection path.
function winners(items: readonly Support[]) {
  const first = new Map<string, number>();
  const out = new Uint32Array(items.length - 1);
  for (let i = 1; i < items.length; i++) {
    const item = items[i];
    if (!item.count || item.key === items[0].key) continue;
    const slot = first.get(item.key) ?? i - 1;
    first.set(item.key, slot);
    const prev = out[slot];
    if (!prev || checkOrder(price(item), price(items[prev])) === -1) out[slot] = i;
  }
  return out;
}

function replay(items: readonly Support[], ids: readonly number[]) {
  return ids.slice(1).filter(i => !ids.some(j => items[j].count < items[i].count
    && checkOrder(price(items[j]), price(items[i]))! <= 0 && subset(items[j], items[i])))
    .sort((a, b) => checkOrder(price(items[a]), price(items[b]))!).slice(0, 3);
}

// search() visits at most 512 states. Index 0 is the replayed primary;
// outgoing IDs are one-based positions in the original offer sequence.
export function rankSupports(base: Support, offers: readonly Support[]): number[] {
  if (!offers.length) return [];
  if (offers.length > 512) return [];
  const items = [base, ...offers];
  return rt.call(({ workspace, memory, fn }) => {
    const columns = encode(items);
    const n = offers.length, input = columns.slice(1).flat();
    const first = workspace(n * 16);
    const rows = new Uint32Array(first.buffer, Number(first.ptr), input.length);
    const out = new Uint32Array(first.buffer, Number(first.ptr) + n * 12, n);
    rows.set(input);
    out.fill(0xffff_ffff);
    const intact = () => first.buffer === memory.buffer && input.every((v, i) => rows[i] === v);
    const size = BigInt(n);
    check(fn.support_min(first.ptr, size, BigInt(out.byteOffset), size) === 1 && intact());
    const selected = out.slice();
    check(fn.review_groups(first.ptr, size, BigInt(out.byteOffset), size) === 1 && intact());
    check(selected.every((v, i) => v <= n && v === out[i]));
    const ids = [0, ...selected.filter(Boolean)];

    // Each row contains the full inclusion relation, not a dominance
    // verdict. The original evidence can suppress a larger alternative.
    const width = ids.length;
    const cuts = ids.flatMap((id, i) => [id, columns[id][1], columns[id][2], i * width]);
    const flags = new Uint8Array(width * width);
    for (let i = 0; i < width; i++) for (let j = 0; j < width; j++) {
      flags[i * width + j] = +subset(items[ids[j]], items[ids[i]]);
    }
    const { ptr, buffer } = workspace(width * 16 + flags.length);
    const table = new Uint32Array(buffer, Number(ptr), cuts.length);
    const bits = new Uint8Array(buffer, Number(ptr) + width * 16, flags.length);
    table.set(cuts);
    bits.set(flags);
    const unchanged = () => buffer === memory.buffer && cuts.every((v, i) => table[i] === v)
      && flags.every((v, i) => bits[i] === v);
    const args = [ptr, BigInt(width), BigInt(bits.byteOffset), BigInt(flags.length)] as const;
    const picked = tuple(fn.rank_cuts(...args), 3);
    check(unchanged());
    same(picked, tuple(fn.review_cuts(...args), 3));
    check(unchanged() && picked.every(id => ids.includes(id)));
    return picked.filter(Boolean);
  }) ?? (rattleOnly ? [] : legacyCalculation('rankdiag.rankSupports',
    () => replay(items, [0, ...winners(items).filter(Boolean)])));
}
