// Synchronous ABI of kernel/finite. This module knows only integer
// coefficients and finite bounds. No game data or UI policy is required.
import { finiteWasm } from './finite.generated';
import { isLegacySolveBlocked, legacySolve, rattleOnly } from './rt/execution';
import { rtDot } from './rt/reduction';
import { wasmBytes } from './wasm-bytes';

export type FiniteRow = Readonly<{
  coefficients: readonly number[];
  low: number;
  high: number;
}>;
export type FiniteModel = Readonly<{
  upper: readonly number[];
  rows: readonly FiniteRow[];
  // Ordered minimization, signed costs. A negative cost rewards output.
  goals: readonly (readonly number[])[];
}>;
export type FiniteResult =
  | { status: 'incomplete' | 'infeasible' }
  | { status: 'optimal'; counts: number[]; costs: number[] };

interface FiniteApi {
  memory: WebAssembly.Memory;
  rattle_map(bytes: bigint): bigint;
  optimize(ptr: bigint, words: bigint, budget: number): number;
  optimize_receipt?(ptr: bigint, words: bigint, budget: number, receipt: bigint, count: bigint): number;
  review_receipt?(ptr: bigint, words: bigint, budget: number, code: number, receipt: bigint, count: bigint): number;
  read_choice?(ptr: bigint, words: bigint, budget: number, code: number, out: bigint, length: bigint): number;
  confirm_choice?(ptr: bigint, words: bigint, budget: number, code: number, out: bigint, length: bigint): number;
}
let compiled: WebAssembly.Module | undefined;
function fail(): never { throw new Error('unexpected finite runtime call'); }
const word = (n: number) => Number.isInteger(n) && n >= 0 && n <= 65535;
const coefficient = (n: number) => Number.isInteger(n) && Math.abs(n) <= 65535;
const dot = (a: readonly number[], x: number[]) => a.reduce((s, v, i) => s + v * x[i], 0);

// Check dense indices, including when replaying the original model against
// a previously packed input. Do not allocate a second copy during replay.
function pack(model: FiniteModel, prior?: Uint16Array): Uint16Array | undefined {
  if (!model) return;
  const { upper, rows, goals } = model;
  if (!Array.isArray(upper) || !Array.isArray(rows) || !Array.isArray(goals)) return;
  const n = upper.length, m = rows.length, t = goals.length;
  if (![n, m, t].every(word)) return;
  const words = 3 + n + m * (2 * n + 3) + t * 2 * n;
  if (words > 1024 * 1024) return;
  const data = prior ?? new Uint16Array(words);
  const put = (i: number, v: number) => {
    if (prior) return prior[i] === v;
    data[i] = v;
    return true;
  };
  if (data.length !== words || !put(0, n) || !put(1, m) || !put(2, t)) return;
  for (let i = 0; i < n; i++) {
    const cap = upper[i];
    if (!Object.hasOwn(upper, i) || !word(cap) || !put(3 + i, cap)) return;
  }
  let offset = 3 + n;
  const vector = (values: readonly number[]) => {
    if (!Array.isArray(values) || values.length !== n) return false;
    for (let j = 0; j < n; j++) {
      const a = values[j];
      if (!Object.hasOwn(values, j) || !coefficient(a)) return false;
      if (!put(offset + j, a > 0 ? a : 0) || !put(offset + n + j, a < 0 ? -a : 0)) return false;
    }
    offset += 2 * n;
    return true;
  };
  for (let i = 0; i < m; i++) {
    const row = rows[i];
    if (!Object.hasOwn(rows, i) || !row) return;
    const { coefficients, low, high } = row;
    if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high)) return;
    // Add the same nonnegative shift on both sides of the interval.
    // In particular a net pin of -20 becomes an exact receipt of 20.
    const shift = Math.max(0, -low, -high);
    if (!word(shift) || !word(low + shift) || !word(high + shift) || !vector(coefficients)) return;
    if (!put(offset, shift) || !put(offset + 1, low + shift) || !put(offset + 2, high + shift)) return;
    offset += 3;
  }
  for (let i = 0; i < t; i++) if (!Object.hasOwn(goals, i) || !vector(goals[i])) return;
  return data;
}

// Unsupported inputs or an unavailable entry point before the scan are
// uncharged. Once scanning starts, bad evidence cannot fund another search.
export function solveFinite(model: FiniteModel, budget: number): FiniteResult | undefined {
  if (!Number.isInteger(budget) || budget < 0 || budget > 0xfffffffc) return;
  const data = pack(model);
  if (!data) return;
  const n = data[0], m = data[1], t = data[2];
  const goalStart = 3 + n + m * (2 * n + 3);
  let counts: number[], started = false;
  try {
    compiled ??= new WebAssembly.Module(wasmBytes(finiteWasm));
    // The instance and all of its scratch memory die with the call. Only
    // compiled code survives, including across Worker requests.
    const api = new WebAssembly.Instance(compiled, { rattle: { abort: fail, trap: fail, remainder: fail } })
      .exports as unknown as FiniteApi;
    const offset = data.byteLength + data.byteLength % 4;
    const countStart = rattleOnly ? offset + 12 : offset;
    const bytes = countStart + n * 2;
    const ptr = api.rattle_map(BigInt(bytes));
    if (typeof ptr !== 'bigint' || ptr <= 0n || ptr % 4n !== 0n
      || ptr + BigInt(bytes) > BigInt(api.memory.buffer.byteLength)) return;
    const { review_receipt, read_choice, confirm_choice } = api;
    if (typeof read_choice !== 'function' || typeof confirm_choice !== 'function') return;
    const words = BigInt(data.length), receipt = ptr + BigInt(offset);
    const output = ptr + BigInt(countStart);
    const view = () => new DataView(api.memory.buffer, Number(ptr), bytes);
    const initial = view();
    for (let i = 0; i < data.length; i++) initial.setUint16(i * 2, data[i], true);

    // Calls may grow memory. Keep immutable copies outside Wasm and bind
    // a fresh view at each boundary, including after the read-only checks.
    let stamp: number[] | undefined;
    const checked = () => {
      const after = view();
      if (!data.every((v, i) => after.getUint16(i * 2, true) === v)
          || (stamp && !stamp.every((v, i) => after.getUint32(offset + i * 4, true) === v))) fail();
      return after;
    };
    let code: number;
    if (rattleOnly) {
      const scan = api.optimize_receipt;
      if (typeof scan !== 'function' || typeof review_receipt !== 'function') return;
      for (let i = 0; i < 3; i++) initial.setUint32(offset + 4 * i, 0xffff_ffff, true);
      started = true;
      const raw = scan(ptr, words, budget, receipt, 3n);
      if (!Number.isInteger(raw) || !Object.is(raw | 0, raw) || !pack(model, data)) fail();
      code = raw >>> 0;
      const after = checked();
      stamp = [0, 1, 2].map(i => after.getUint32(offset + 4 * i, true));
      const status = review_receipt(ptr, words, budget, code, receipt, 3n);
      if (status !== stamp[0] || !pack(model, data)) fail();
      checked();
      if (status === 1) return { status: 'incomplete' };
      if (status === 2) return { status: 'infeasible' };
      if (status !== 3) fail();
    } else {
      code = api.optimize(ptr, words, budget) >>> 0;
      if (code === 0) return;
      if (code === 1) return { status: 'incomplete' };
      if (code === 2) return { status: 'infeasible' };
    }

    // Only Rattle decodes the winning rank and checks original pool rows.
    // No command below this point can enumerate the search space again.
    const args = [ptr, words, budget, code, output, BigInt(n)] as const;
    if (read_choice(...args) !== 1) fail();
    const decoded = checked();
    counts = Array.from({ length: n }, (_, i) => decoded.getUint16(countStart + i * 2, true));
    if (confirm_choice(...args) !== 1 || !pack(model, data)) fail();
    const verified = checked();
    if (!counts.every((v, i) => verified.getUint16(countStart + i * 2, true) === v)) fail();
    if (!rattleOnly) return { status: 'optimal', counts, costs: model.goals.map(g => dot(g, counts)) };
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    if (started) legacySolve('integer.finiteReceipt');
    return;
  }

  // Decode the packed objectives compared by the scan.
  const costs: number[] = [], goal = new Array<number>(n);
  for (let i = 0; i < t; i++) {
    const start = goalStart + 2 * n * i;
    for (let j = 0; j < n; j++) {
      const negative = data[start + n + j];
      goal[j] = negative ? -negative : data[start + j];
    }
    const cost = rtDot(goal, counts);
    if (cost === undefined) {
      // The search already spent its budget. Do not retry it as mixed.
      legacySolve('integer.finiteCost');
      return;
    }
    costs.push(cost);
  }
  if (t && !pack(model, data)) {
    legacySolve('integer.finiteReceipt');
    return;
  }
  return { status: 'optimal', counts, costs };
}
