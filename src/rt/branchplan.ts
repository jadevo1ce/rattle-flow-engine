import { wasm } from './branchplan.generated';
import { runtime } from './runtime';

const rt = runtime('branchplan', wasm);
const u32 = (x: number) => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff;
type Schedule = { action: 'run' | 'optimal' | 'infeasible' | 'budget'; remaining: number };
type Status = 'infeasible' | 'optimal' | 'unknown' | 'invalid';
const decisions = ['keep', 'replace', 'pending', 'unsupported'] as const;
type Decision = typeof decisions[number];
const statusCode = (s: Status) => s === 'infeasible' ? 0 : s === 'optimal' ? 1 :
  s === 'unknown' ? 2 : s === 'invalid' ? 3 : undefined;
function receipt(condition: unknown): asserts condition {
  if (!condition) throw new Error('Inconsistent branch receipt');
}
function packet(first: unknown, replay: unknown, size: number) {
  receipt(Array.isArray(first) && Array.isArray(replay) && first.length === size && replay.length === size);
  const words: unknown[] = [];
  for (let i = 0; i < size; i++) {
    receipt(Object.hasOwn(first,i) && Object.hasOwn(replay,i));
    const word: unknown = first[i];
    receipt(!Object.is(word,-0) && Object.is(word,replay[i]));
    words.push(word);
  }
  return words;
}
function chargeReceipt(total: unknown, replay: unknown) {
  receipt(typeof total === 'bigint' && total === replay && total > 0n && total <= 8589934590n);
  return Number(total);
}
function creditReceipt(word: unknown) {
  receipt(typeof word === 'number' && (word | 0) === word);
  return word >>> 0;
}
const actions = ['run', 'optimal', 'infeasible', 'budget', 'pending', 'unsupported', 'overrun'] as const;
type Advance = { replace: boolean; action: typeof actions[number]; nodes: number; remaining: number };

/** The next child can start immediately with the returned credit. Only a
 * complete final assignment can certify the optimum or an empty search. */
export function branchAdvance(status: Status, incumbent: boolean, comparison: number, done: boolean,
                              used: number, reported: number, budget: number): Advance | undefined {
  if (!rt.enabled || typeof done !== 'boolean' || typeof incumbent !== 'boolean'
      || !u32(used) || !u32(reported) || !u32(budget)
      || (comparison !== -1 && comparison !== 0 && comparison !== 1)) return;
  const code = statusCode(status);
  if (code === undefined) return;
  return rt.call<Advance | undefined>(({ fn }) => {
    const args = [code, +incumbent, comparison, +done, used, reported, budget] as const;
    const answer = fn.advance(...args);
    const replay = fn.review_advance(...args);
    const [replace, next, total, credit] = packet(answer,replay,4);
    receipt(Array.isArray(replay));
    const nodes = chargeReceipt(total,replay[2]);
    receipt((replace === 0 || replace === 1) && typeof next === 'number' && u32(next) && next < actions.length);
    const remaining = creditReceipt(credit);
    return { replace: !!replace, action: actions[next], nodes, remaining };
  });
}

/** Test enumeration completion before the budget at the final assignment. */
export function branchSchedule(done: boolean, incumbent: boolean, used: number, budget: number): Schedule | undefined {
  if (!rt.enabled || typeof done !== 'boolean' || typeof incumbent !== 'boolean' || !u32(used) || !u32(budget)) return;
  return rt.call<Schedule | undefined>(({ fn }) => {
    const args = [+done, +incumbent, used, budget] as const;
    const [action, word] = packet(fn.schedule(...args),fn.review_schedule(...args),2);
    receipt(action === 0 || action === 1 || action === 2 || action === 3);
    const remaining = creditReceipt(word);
    return {action:actions[action],remaining};
  });
}

/** Charge before comparing algebraic scores, which may exhaust capacity. */
export function branchCharge(used: number, reported: number): number | undefined {
  if (!rt.enabled || !u32(used) || !u32(reported)) return;
  return rt.call(({ fn }) => {
    return chargeReceipt(fn.charge(used, reported), fn.review_charge(used, reported));
  });
}

export function branchDecision(status: Status, incumbent: boolean, comparison: number): Decision | undefined {
  if (!rt.enabled || typeof incumbent !== 'boolean'
      || (comparison !== -1 && comparison !== 0 && comparison !== 1)) return;
  const code = statusCode(status);
  if (code === undefined) return;
  return rt.call<Decision | undefined>(({ fn }) => {
    const result = fn.settle(code, +incumbent, comparison);
    receipt(typeof result === 'number' && u32(result) && result < decisions.length && !Object.is(result,-0)
      && Object.is(result, fn.review_settle(code, +incumbent, comparison)));
    return decisions[result];
  });
}

// Integer ordering, optional display probes and private residual solves
// use the same immutable module with separate workspaces and failure latches.
const names = runtime('branchplan.ids', wasm);
const probes = runtime('branchplan.probes', wasm);
const replans = runtime('branchplan.replan', wasm);

type IdColumns = { order: Uint32Array; inverse: Uint32Array };
function rankIds(ids: readonly string[], channel: typeof names, columns: true): IdColumns | undefined;
function rankIds(ids: readonly string[], channel: typeof names, columns: false): string[] | undefined;
function rankIds(ids: readonly string[], channel: typeof names, columns: boolean): IdColumns | string[] | undefined {
  if (!channel.enabled || !Array.isArray(ids)) return;
  const n = ids.length, header = 4 * (3 * n + 1);
  if (header > 0x2000_0000) return;
  if (n < 2) {
    if (n === 1 && typeof ids[0] !== 'string') return;
    if (columns) return { order: new Uint32Array(n), inverse: new Uint32Array(n) };
    return n ? [ids[0]] : [];
  }

  // Never iterate code points or encode UTF-8. NUL, lone surrogates and
  // canonically equivalent but distinct strings all have to round trip.
  const original = new Array<string>(n);
  let units = 0;
  for (let i = 0; i < n; i++) {
    const key = ids[i];
    if (typeof key !== 'string') return;
    original[i] = key;
    units += key.length;
    if (header + 2 * units > 0x2000_0000) return;
  }
  return channel.call(({ fn, memory, workspace }) => {
    receipt(typeof fn.rank_ids === 'function' && typeof fn.verify_ids === 'function'
      && fn.rank_ids !== fn.verify_ids);
    const { ptr, buffer } = workspace(header + 2 * units);
    const base = Number(ptr), begin = base + 4 * (n + 1);
    const edges = new Uint32Array(buffer, base, n + 1);
    const text = new Uint16Array(buffer, base + header, units);
    new Uint32Array(buffer, begin, 2 * n).fill(0xffff_ffff);
    let k = 0;
    edges[0] = 0;
    for (let i = 0; i < n; i++) {
      const key = original[i];
      for (let j = 0; j < key.length; j++) text[k++] = key.charCodeAt(j);
      edges[i + 1] = k;
    }
    const intact = () => {
      // Either export can grow the memory and detach prior views.
      const current = new Uint32Array(memory.buffer, base, n + 1);
      const data = new Uint16Array(memory.buffer, base + header, units);
      if (current[0] !== 0 || ids.length !== n) return false;
      let cursor = 0;
      for (let i = 0; i < n; i++) {
        const key = original[i];
        if (key !== ids[i]) return false;
        for (let j = 0; j < key.length; j++) if (data[cursor++] !== key.charCodeAt(j)) return false;
        if (current[i + 1] !== cursor) return false;
      }
      return true;
    };
    const args = [ptr + BigInt(header), BigInt(units), ptr, BigInt(n + 1),
      ptr + BigInt(4 * (n + 1)), BigInt(n), ptr + BigInt(4 * (2 * n + 1)), BigInt(n)] as const;
    receipt(fn.rank_ids(...args) === 1 && intact());
    const saved = new Uint32Array(memory.buffer, begin, 2 * n).slice();
    receipt(fn.verify_ids(...args) === 1 && intact());
    const checked = new Uint32Array(memory.buffer, begin, 2 * n);
    const result = columns ? undefined : new Array<string>(n);
    for (let i = 0; i < n; i++) {
      const source = saved[i];
      receipt(source < n && saved[n + source] === i && source === checked[i]
        && saved[n + i] === checked[n + i]);
      if (result) result[i] = original[source];
    }
    return result ?? { order: saved.subarray(0, n), inverse: saved.subarray(n) };
  });
}

export function branchIdOrder(ids: readonly string[], optional = false): string[] | undefined {
  return rankIds(ids, optional ? probes : names, false);
}

// Private re-solves need the verified column identities, even when
// several recipes have identical labels. Both views own a host snapshot.
export function replanIdOrder(ids: readonly string[]) {
  return rankIds(ids, replans, true);
}
