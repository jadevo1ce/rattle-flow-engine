import { wasm } from './tableau.generated';
import { legacyCalculation, rattleOnly } from './execution';
import { runtime, type KernelApi } from './runtime';
import { terminalRecovery, terminalRecoveryEnabled } from './refactor';
import { phaseOneFinish, phaseResult } from './lpphase';
import { rattleLeavingRow } from './pivots';

const rt = runtime('tableau', wasm, 65536, 'admit_basis');
let admission: Pick<typeof rt, 'enabled' | 'call'> = rt;

// A trapped scan disables its own instance. The strict fallback still
// needs ordered visits. Never retry an admission trap or a failed load.
function isolateHistory() {
  if (rattleOnly && rt.failed) admission = rt.isolated() ?? rt;
}

// Cost-independent safety limits. The cap counts scans including the final
// scan and bounds both matrix work and exact basis-history comparisons.
const maxCells = 1 << 20;
const maxScans = 1024;
const maxWork = 1 << 26;

// Both entry points must return the maximal scan count for this shape.
function scanLimit(fn: KernelApi['fn'], rows: number, cols: number) {
  if (typeof fn.scan_limit !== 'function' || !Number.isInteger(rows) || rows < 1 || !Number.isInteger(cols)) return;
  const k = fn.scan_limit(rows, cols);
  if (k === 0) return;
  if (typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > maxScans
    || fn.review_limit(rows,cols) !== k) throw new Error('Invalid tableau scan limit');
  return k;
}

function phaseNoise(fn: KernelApi['fn'], rows: number) {
  const noise = fn.phase_noise(rows);
  if (typeof noise !== 'number' || !Number.isFinite(noise) || noise <= 0 || fn.review_noise(rows) !== noise)
    throw new Error('Invalid tableau noise');
  return noise;
}

type Status = 'optimal' | 'unbounded' | 'resume';

// A checked Phase II prefix starts with the coarse optimum. Each later
// entry costs one refinement pivot. On resume the last offer is unspent.
export type PhaseTwoTrial = { limit: number; history?: number[][] };

function trialLimit(trial: PhaseTwoTrial) {
  if (!trial || typeof trial !== 'object' || Array.isArray(trial)) return;
  const limit = Object.getOwnPropertyDescriptor(trial, 'limit')?.value;
  const slot = Object.getOwnPropertyDescriptor(trial, 'history');
  if (!Number.isInteger(limit) || limit < 0 || limit > 16 ||
      (slot ? !slot.writable : !Object.isExtensible(trial) || 'history' in trial)) return;
  return limit as number;
}

// Use only when no per-pivot source refactor is needed. A failed trial
// leaves all three mutable arrays intact for individual checked steps.
export function runTableau(
  T: number[][], b: number[], basis: number[], cost: readonly number[],
  enterMax: number, certified: boolean, finishPhaseOne = false,
  repeated: 'decline' | 'skip' = 'decline',
  phaseTwo?: PhaseTwoTrial,
): Status | undefined {
  if (!rt.enabled) return;
  if (phaseTwo !== undefined && (repeated !== 'skip' || finishPhaseOne !== false ||
    typeof certified !== 'boolean' || !Array.isArray(T) || !Array.isArray(b) ||
    !Array.isArray(basis) || !Array.isArray(cost))) return;
  const rows = T.length, cols = cost.length;
  if (!rows || rows > 16384 || cols >= 16384 || rows > cols
    || !Number.isInteger(enterMax) || enterMax < 0 || enterMax > cols
    || b.length !== rows || basis.length !== rows || b === basis || b === cost || basis === cost
    || Object.isFrozen(b) || Object.isFrozen(basis)) return;

  const width = cols + 1, cells = rows * width;
  if (cells > maxCells) return;
  const limit = phaseTwo === undefined ? -1 : trialLimit(phaseTwo);
  if (limit === undefined) return;
  // [tableau including RHS, cost] as f64, followed by [basis, history] as u32.
  const idsOffset = 8 * (cells + cols), historyOffset = idsOffset + 4 * rows;
  let entered = false;
  const result = rt.call<Status | undefined>(api => {
    if (phaseTwo ? !api.fn.run_phase_two : repeated === 'skip' && !api.fn.run_distinct) return;
    entered = true;
    const scans = scanLimit(api.fn, rows, cols);
    if (scans === undefined || limit >= scans || T.length !== rows || b.length !== rows
      || basis.length !== rows || cost.length !== cols) return;
    const slots = scans * rows;
    // Space for the unmodified entering column on a fine handoff.
    const scratch = Math.ceil((historyOffset + 4 * slots) / 8) * 8;
    const { ptr, buffer } = api.workspace(scratch + (phaseTwo ? 16 * rows : 0));
    const data = new Float64Array(buffer, Number(ptr), cells + cols);
    const ids = new Uint32Array(buffer, Number(ptr) + idsOffset, rows);
    const seen = new Set<readonly number[]>([b, basis, cost]);
    for (let i = 0; i < rows; i++) {
      const row = T[i], variable = basis[i];
      if (!row || row.length !== cols || seen.has(row) || Object.isFrozen(row)
        || (phaseTwo && !Array.isArray(row))
        || !Number.isInteger(variable) || variable < 0 || variable >= cols) return;
      seen.add(row);
      data.set(row, i * width);
      data[i * width + cols] = b[i];
      ids[i] = variable;
    }
    data.set(cost, cells);
    if (!finite(data) || new Set(ids).size !== rows) return;
    const args = [
      ptr, BigInt(cells), ptr + BigInt(idsOffset), BigInt(rows),
      ptr + BigInt(8 * cells), BigInt(cols), ptr + BigInt(historyOffset), BigInt(slots),
      BigInt(enterMax), BigInt(scans), Number(certified),
    ] as const;
    const noise = phaseNoise(api.fn,rows);
    // Charge history comparisons separately from tableau scans. Both
    // budgets are local to the staged trial, including on early decline.
    if (phaseTwo) {
      // Poison the entire possible receipt, including the terminal
      // basis. Never consume an old visit left in the reusable workspace.
      const start = Number(ptr);
      new Uint32Array(buffer, start + historyOffset, (limit + 1) * rows).fill(0xffff_ffff);
      const code = api.fn.run_phase_two(...args, noise, BigInt(maxWork), BigInt(limit));
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 50) return;
      const plan = api.fn.stop_plan(code,limit);
      if (!Array.isArray(plan) || plan.length !== 4) return;
      const [kind, used, checkRay, checkFine] = plan;
      if ((kind !== 1 && kind !== 2 && kind !== 3 && kind !== 4)
        || typeof used !== 'number' || !Number.isInteger(used) || used < 0 || used > limit
        || (checkRay !== 0 && checkRay !== 1 && checkRay !== 2)
        || (checkFine !== 0 && checkFine !== 1 && checkFine !== 2 && checkFine !== 3)
        || api.fn.confirm_stop(code,limit,kind,used,checkRay,checkFine) !== 1) return;
      const stop = kind === 1 ? 'unbounded' : kind === 2 ? 'optimal' : kind === 3 ? 'repeat' : 'resume';
      const memory = api.memory.buffer;
      const out = new Float64Array(memory, start, cells);
      const stagedCost = new Float64Array(memory, start + 8 * cells, cols);
      const next = new Uint32Array(memory, start + idsOffset, rows);
      if (!finite(out) || new Set(next).size !== rows) return;
      for (let j = 0; j < cols; j++) if (!Object.is(stagedCost[j], cost[j])) return;
      let moved = false;
      for (let i = 0; i < rows; i++) if (next[i] !== basis[i]) {
        if (next[i] >= enterMax) return;
        moved = true;
      }
      const ray = stop === 'unbounded';
      const proof = ray ? undefined : readHistory(
        new Uint32Array(memory, start + historyOffset, (used + 1) * rows),
        basis, next, cols, enterMax,
      );
      if (!ray && !proof) return;
      const history = proof?.history;
      if (checkRay || checkFine || proof?.firstLeave !== undefined) {
        const packet = new Uint32Array(memory, start, historyOffset / 4 + (ray ? 0 : (used+1)*rows));
        const receipt = packet.slice();
        const view = [args[0],args[1],args[2],args[3],args[4],args[5]] as const;
        if (proof?.firstLeave !== undefined) {
          const leave = proof.firstLeave, enter = proof.history[1][leave];
          if (!startsFine(api.fn, ptr + BigInt(scratch), memory, T, basis, cost, enter, noise)
            || rattleLeavingRow(T, b, basis, enter, certified) !== leave) return;
        }
        if (checkRay && api.fn.review_ray(...view,BigInt(enterMax),+certified) !== checkRay) return;
        if (checkFine && api.fn.review_fine(...view,args[6],BigInt(used*rows),
          BigInt(enterMax),BigInt(used),+certified,noise) !== checkFine) return;
        if (api.memory.buffer !== memory || !equalWords(packet,receipt)) return;
      }
      if (trialLimit(phaseTwo) !== limit) return;
      // The coarse search never revisits a basis. No new basis and no
      // fine pivot means every input cell must still match, including -0.
      if (!moved && used === 0) {
        if (!unchangedTable(T, b, out, cols)) return;
        if (history) phaseTwo.history = history;
      } else if (!commitTrial(T, b, basis, out, next, cols, phaseTwo, history)) return;
      return stop === 'repeat' ? 'optimal' : stop;
    }
    const status = repeated === 'skip'
      ? api.fn.run_distinct(...args, Number(finishPhaseOne), noise, BigInt(maxWork))
      : api.fn.run_tableau(...args, Number(finishPhaseOne), noise);
    if (status !== 1 && (status !== 2 || finishPhaseOne)) return;
    const out = new Float64Array(api.memory.buffer, Number(ptr), cells);
    const next = new Uint32Array(api.memory.buffer, Number(ptr) + idsOffset, rows);
    if (!finite(out) || new Set(next).size !== rows) return;
    let moved = false;
    for (let i = 0; i < rows; i++) if (next[i] !== basis[i]) {
      if (next[i] >= enterMax) return;
      moved = true;
    }
    const stagedCost = new Float64Array(out.buffer, Number(args[4]), cols);
    for (let j = 0; j < cols; j++) if (!Object.is(stagedCost[j], cost[j])) return;
    if (!finishPhaseOne) {
      const packet = new Uint32Array(api.memory.buffer,Number(ptr),historyOffset / 4);
      const receipt = packet.slice();
      const ray = api.fn.review_ray(args[0],args[1],args[2],args[3],args[4],args[5],BigInt(enterMax),+certified);
      if (ray !== (status === 2 ? 1 : 2) || api.memory.buffer !== packet.buffer || !equalWords(packet,receipt)) return;
    }
    // Both single-pass algorithms forbid a successful return to the
    // initial ordered basis. A stationary result must preserve every bit.
    if (moved ? !commitTrial(T, b, basis, out, next, cols) : !unchangedTable(T, b, out, cols)) return;
    return status === 1 ? 'optimal' : 'unbounded';
  });
  if (entered) isolateHistory();
  return result;
}

function unchangedTable(T: number[][], b: number[], out: Float64Array, cols: number) {
  for (let i = 0; i < T.length; i++) {
    const base = i * (cols + 1), row = T[i];
    if (!Object.is(out[base + cols], b[i])) return false;
    for (let j = 0; j < cols; j++) if (!Object.is(row[j], out[base + j])) return false;
  }
  return true;
}

function readHistory(
  tape: Uint32Array, initial: readonly number[], next: Uint32Array, cols: number, end: number,
) {
  const history: number[][] = [];
  const rows = initial.length, marks = new Uint8Array(cols);
  let previous = initial;
  let coarseMoved = false, firstLeave: number | undefined;
  for (let base = 0; base < tape.length; base += rows) {
    const visit = history.length + 1;
    const current = new Array<number>(rows);
    let changes = 0;
    for (let i = 0; i < rows; i++) {
      const j = tape[base + i];
      if (j >= cols || marks[j] === visit) return;
      marks[j] = visit;
      if (j !== previous[i]) {
        if (j >= end) return;
        if (visit === 1) coarseMoved = true;
        else if (visit === 2 && !coarseMoved) firstLeave = i;
        changes++;
      }
      current[i] = j;
    }
    if (visit > 1 && changes !== 1) return;
    for (const prior of history) if (prior.every((j, i) => j === current[i])) return;
    history.push(current);
    previous = current;
  }
  if (!next.every((j, i) => j === previous[i])) return;
  return { history, firstLeave };
}

// If slot zero is the original basis, no coarse exchange occurred.
// Reprice the first fine exchange on the unchanged table, including
// when it spent the last pivot and there is no terminal fine scan.
function startsFine(
  fn: KernelApi['fn'], ptr: bigint, memory: ArrayBuffer,
  T: number[][], basis: number[], cost: readonly number[], enter: number, noise: number,
) {
  const rows = basis.length;
  const terms = new Float64Array(memory,Number(ptr),2*rows);
  for (let i = 0; i < rows; i++) {
    terms[2*i] = cost[basis[i]];
    terms[2*i+1] = T[i][enter];
  }
  if (fn.review_start(ptr,BigInt(rows),cost[enter],noise) !== 1) return false;
  for (let i = 0; i < rows; i++) {
    if (!Object.is(terms[2*i],cost[basis[i]]) || !Object.is(terms[2*i+1],T[i][enter])) return false;
  }
  return true;
}

// Ordinary arrays can have individual read-only elements even when not
// frozen. Keep the pre-commit values until the last caller write succeeds.
function commitTrial(
  T: number[][], b: number[], basis: number[], out: Float64Array, next: Uint32Array,
  cols: number, trial?: PhaseTwoTrial, history?: number[][],
) {
  const before = T.map(row => row.slice()), rhs = b.slice(), ids = basis.slice();
  try {
    for (let i = 0; i < next.length; i++) {
      const row = T[i], base = i * (cols + 1);
      for (let j = 0; j < cols; j++) row[j] = out[base + j];
      b[i] = out[base + cols];
      basis[i] = next[i];
    }
    if (trial && history) trial.history = history;
    return true;
  } catch {
    for (let i = 0; i < next.length; i++) {
      const row = T[i], previous = before[i];
      for (let j = 0; j < cols; j++) if (!Object.is(row[j], previous[j])) row[j] = previous[j];
      if (!Object.is(b[i], rhs[i])) b[i] = rhs[i];
      if (!Object.is(basis[i], ids[i])) basis[i] = ids[i];
    }
    return false;
  }
}

function finite(entries: Float64Array) {
  for (let i = 0; i < entries.length; i++) if (!Number.isFinite(entries[i])) return false;
  return true;
}

type Visit = (candidate: readonly number[], leave: number) => boolean;

function compatibilityHistory(initial: readonly number[], packed?: Uint32Array): Visit {
  return legacyCalculation('tableau.basisHistory', () => {
    const seen = new Set([initial.join(',')]);
    if (packed) {
      for (let i = initial.length; i < packed.length; i += initial.length) {
        seen.add(packed.subarray(i, i + initial.length).join(','));
      }
    }
    return (candidate: readonly number[]) => {
      const key = candidate.join(',');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    };
  });
}

// Each call creates one independent visited set for a simplex phase. Register
// an admissible proposal before trying the pivot, including rejected refactor
// attempts. Strict mode never writes an occupied offer into the history.
// The returned function never keeps a pointer into shared Wasm scratch.
export function basisHistory(initial: readonly number[], columns: number, allowOccupiedTrial = false): Visit {
  // Refinement often finishes without any exchange. Snapshot the initial
  // basis now, but require a receipt only when admission is requested.
  const first = initial.slice();
  let visit: Visit | undefined;
  return (candidate, leave) => {
    visit ??= packedHistory(first, columns, rattleOnly && allowOccupiedTrial);
    return visit(candidate, leave);
  };
}

function packedHistory(initial: readonly number[], columns: number, allowOccupiedTrial: boolean): Visit {
  const width = initial.length;
  if (!admission.enabled || !width || width > 16384
    || !Number.isInteger(columns) || columns < width || columns > 0xffff_ffff) {
    return compatibilityHistory(initial);
  }
  // The sum of at most 16384 u32 values fits exactly in a JS number.
  // Equal bases must share this sum. Collisions (including permutations)
  // still require Rattle's full ordered comparison of every matching row.
  const snapshot = new Uint32Array(width);
  const bucket = (candidate: readonly number[]) => {
    let sum = 0;
    for (let i = 0; i < width; i++) {
      const v = candidate[i];
      if (!Number.isInteger(v) || v < 0 || v >= columns) return;
      snapshot[i] = v;
      sum += v;
    }
    return sum;
  };
  const first = bucket(initial);
  if (first === undefined) return compatibilityHistory(initial);
  const stride = BigInt(width);
  const bySum = new Map<number, number[]>([[first, [0]]]);
  let packed = new Uint32Array(8 * width);
  packed.set(snapshot);
  let count = width;
  let fallback: Visit | undefined;

  return (candidate, leave) => {
    if (fallback) return fallback(candidate, leave);
    if (candidate.length === width && Number.isInteger(leave) && leave >= 0 && leave < width
      && count + width <= maxCells) {
      const fresh = admission.call(api => {
        if (!api.fn.admit_basis) return;
        const key = bucket(candidate);
        if (key === undefined) return;
        const prior = bySum.get(key);
        const used = prior?.length ?? 0;
        if (used > 16384) return;
        const size = used * width;
        const { ptr, buffer } = api.workspace((size + width) * 4);
        const cells = new Uint32Array(buffer, Number(ptr), size + width);
        if (prior) {
          for (let i = 0; i < used; i++) {
            const offset = prior[i];
            cells.set(packed.subarray(offset, offset + width), i * width);
          }
        }
        cells.set(snapshot, size);
        const result = api.fn.admit_basis(ptr, BigInt(size), ptr + BigInt(size * 4), stride,
          BigInt(used), BigInt(leave), columns);
        const read = api.memory.buffer === buffer ? cells : new Uint32Array(api.memory.buffer, Number(ptr), size + width);
        // Refusal or input damage must never be interpreted as a repeat:
        // a repeat can skip the only entering column or stop an exact repair.
        let duplicate = false;
        for (let j = 0; j < width; j++) {
          if (read[size + j] !== snapshot[j]) throw new Error('Modified basis candidate');
          if (candidate[j] !== snapshot[j]) return;
          if (j !== leave && snapshot[j] === snapshot[leave]) duplicate = true;
        }
        if (candidate.length !== width) return;
        let repeated = false;
        if (prior) for (let i = 0; i < used; i++) {
          const offset = prior[i];
          let same = true;
          for (let j = 0; j < width; j++) {
            const value = packed[offset + j];
            if (read[i * width + j] !== value) throw new Error('Modified basis history');
            if (snapshot[j] !== value) same = false;
          }
          repeated ||= same;
        }
        // Coarse pricing can nominate a column which is still basic in a
        // different row. The checked out-of-domain receipt rules out this
        // exchange. Do not pivot or store it as an ordered basis.
        if (duplicate) {
          if (!allowOccupiedTrial) return;
          if (!Object.is(result, 0)) throw new Error('Invalid occupied basis admission');
          return false;
        }
        if (result !== (repeated ? 2 : 1)) throw new Error('Invalid basis admission');
        if (result === 2) return false;
        if (count === packed.length) {
          const grown = new Uint32Array(Math.min(maxCells, count * 2));
          grown.set(packed);
          packed = grown;
        }
        packed.set(snapshot, count);
        if (prior) prior.push(count);
        else bySum.set(key, [count]);
        count += width;
        return true;
      });
      if (fresh !== undefined) return fresh;
    }
    fallback = compatibilityHistory(initial, packed.subarray(0, count));
    return fallback(candidate, leave);
  };
}

type PhaseHint = { prepare: boolean; prices?: number[] };
type PhaseScan = {
  rows: number; cols: number; scans: number; noise: number; credit: number;
  key: Uint32Array; before: Uint32Array; after: Uint32Array; prepare: boolean;
  first?: Float64Array;
};
type PhaseWindow = { entries: PhaseScan[]; open: boolean; current?: PhaseScan };

export type PhaseTrial = typeof certifiedPhaseOne & {
  readonly first?: (source: number[][], basis: number[], rhs: number[], n: number) => boolean | undefined;
};

// The packed rows include b as their last column. The physical recovery
// uses separate originals and the ordered fine basis, not the initial one.
function sameRecovery(e: PhaseScan, source: number[][], basis: number[], rhs: number[], n: number) {
  const { rows, cols } = e;
  if (e.prepare || rows < 12 || rows > 192 || cols > 512 || n < 1 || n + rows !== cols
    || !Array.isArray(source) || !Array.isArray(basis) || !Array.isArray(rhs) || basis === rhs
    || source.length !== rows || basis.length !== rows || rhs.length !== rows
    || e.key.byteLength + 16 * rows + 64 > 160 * 1024) return false;
  const packed = new Float64Array(e.key.buffer, e.key.byteOffset, rows * (cols + 1));
  const inherited = Array.prototype.length !== 0 || Object.getPrototypeOf(Array.prototype) !== Object.prototype
    || Object.getOwnPropertyNames(Object.prototype).some(name => Number.isInteger(+name));
  for (let i = 0; i < rows; i++) {
    const row = source[i], base = i * (cols + 1);
    if (!Object.hasOwn(source, i) || !Object.hasOwn(basis, i) || !Object.hasOwn(rhs, i)
      || !Array.isArray(row) || row.length !== cols || basis[i] !== e.after[i] || !Object.is(rhs[i], packed[base + cols])) return false;
    if (inherited || Object.getPrototypeOf(row) !== Array.prototype) {
      for (let j = 0; j < cols; j++) if (!Object.hasOwn(row, j)) return false;
    }
    // Match terminalRecovery's primitive-number and signed-zero checks.
    for (let j = 0; j < cols; j++) {
      const x = row[j];
      if (typeof x !== 'number' || !Object.is(+x, packed[base + j])) return false;
    }
  }
  return true;
}

function equalWords(a: Uint32Array, b: Uint32Array) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// A FIFO for one synchronous plan only. Neither the entries nor their
// source arrays are exposed. A nested invocation cannot repopulate it.
export function withPhaseOne<T>(run: (phase: PhaseTrial, clear: (close?: boolean) => void) => T): T {
  const memo: PhaseWindow = { entries: [], open: true };
  const clear = (close = false) => {
    memo.current = undefined;
    memo.entries.length = 0;
    if (close) memo.open = false;
  };
  let busy = false;
  const phase: typeof certifiedPhaseOne = (T, b, basis, cost, hint) => {
    if (!memo.open || busy) {
      clear(true);
      return certifiedPhaseOne(T, b, basis, cost, hint);
    }
    busy = true;
    memo.current = undefined;
    let answer;
    try {
      answer = phaseOne(T, b, basis, cost, hint, memo);
      return answer;
    } finally {
      if (!answer) clear();
      busy = false;
    }
  };
  // Consume only this scan. No writable slot or caller-supplied vector
  // crosses the boundary. An unexpected gate result retries the cold path.
  const first = (source: number[][], basis: number[], rhs: number[], n: number) => {
    if (busy) { clear(true); return; }
    const e = memo.current;
    memo.current = undefined;
    if (!e || !memo.open || !terminalRecoveryEnabled()) return;
    busy = true;
    try {
      if (!sameRecovery(e, source, basis, rhs, n) || !memo.entries.includes(e)) return;
      if (e.first) {
        if (phaseOneFinish(n, basis, Array.from(e.first), rhs, source, true) === null && memo.entries.includes(e)) return true;
        e.first = undefined;
        return;
      }
      const b = terminalRecovery(source, basis, rhs, rhs, n, true);
      if (!b || phaseOneFinish(n, basis, b, rhs, source, true) !== null) return false;
      if (memo.entries.includes(e)) e.first = Float64Array.from(b);
      return true;
    } catch (error) {
      clear();
      throw error;
    } finally { busy = false; }
  };
  Object.defineProperty(phase, 'first', { value: first });
  try { return run(phase, clear); }
  finally { clear(true); }
}

// Coarse and fine Phase I both start from the same cost. The second scan
// starts a fresh history at the coarse basis. Only the two ordered bases
// enter the solve. Optional prices can only propose a separate exact check.
export function certifiedPhaseOne(
  T: readonly (readonly number[])[], b: readonly number[],
  basis: readonly number[], cost: readonly number[], hint?: PhaseHint,
): { before: number[]; after: number[] } | undefined {
  return phaseOne(T, b, basis, cost, hint);
}

function phaseOne(
  T: readonly (readonly number[])[], b: readonly number[],
  basis: readonly number[], cost: readonly number[], hint?: PhaseHint, memo?: PhaseWindow,
): { before: number[]; after: number[] } | undefined {
  if (!rt.enabled || !Array.isArray(T) || !Array.isArray(b)
    || !Array.isArray(basis) || !Array.isArray(cost)) return;
  const rows = T.length, cols = cost.length;
  if (!rows || rows > 16384 || cols >= 16384 || rows > cols
    || b.length !== rows || basis.length !== rows || b === basis || b === cost || basis === cost) return;
  const width = cols + 1, cells = rows * width, first = cols - rows;
  if (cells > maxCells) return;
  // The history has exactly one pass's capacity. Each pass gets the
  // original work credit, not a fraction of the preceding pass's balance.
  const idsOffset = 8 * (cells + cols), historyOffset = idsOffset + 4 * rows;
  let entered = false;
  const result = rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.run_phase_one !== 'function' || typeof fn.phase_hint !== 'function'
      || typeof fn.review_hint !== 'function') return;
    entered = true;
    const scans = scanLimit(fn, rows, cols);
    const noise = phaseNoise(fn,rows);
    if (scans === undefined || T.length !== rows || b.length !== rows
      || basis.length !== rows || cost.length !== cols) return;
    const slots = scans * rows, beforeOffset = historyOffset + 4 * slots;
    const { ptr, buffer } = workspace(beforeOffset + 4 * rows);
    const start = Number(ptr);
    const staged = new Float64Array(buffer, start, cells + cols);
    const ids = new Uint32Array(buffer, start + idsOffset, rows);
    const seen = new Set<readonly number[]>([b, basis, cost]);
    for (let j = 0; j < cols; j++) {
      if (!Object.hasOwn(cost, j)) return;
      const c = cost[j];
      if (c !== Number(j >= first)) return;
      staged[cells + j] = c;
    }
    // These internal numeric rows run no user code during synchronous
    // packing. A hole reads as undefined unless an index can be inherited.
    // An indexed Array.prototype necessarily has a nonzero length.
    const inherited = Array.prototype.length !== 0 || Object.getPrototypeOf(Array.prototype) !== Object.prototype
      || Object.getOwnPropertyNames(Object.prototype).some(name => Number.isInteger(+name));
    for (let i = 0; i < rows; i++) {
      if (!Object.hasOwn(T, i) || !Object.hasOwn(b, i) || !Object.hasOwn(basis, i)) return;
      const row = T[i], rhs = b[i], basic = first + i, base = i * width;
      if (!Array.isArray(row) || row.length !== cols || seen.has(row) || basis[i] !== basic
        || !Number.isFinite(rhs) || rhs < 0) return;
      seen.add(row);
      if (inherited || Object.getPrototypeOf(row) !== Array.prototype) {
        for (let j = 0; j < cols; j++) if (!Object.hasOwn(row, j)) return;
      }
      for (let j = 0; j < first; j++) {
        const x = row[j];
        if (!Number.isFinite(x)) return;
        staged[base + j] = x;
      }
      for (let j = first; j < cols; j++) {
        const x = row[j];
        if (x !== Number(j === basic)) return;
        staged[base + j] = x;
      }
      staged[base + cols] = rhs;
      ids[i] = basic;
    }
    // Match the actual packed input through the initial basis. The two
    // scratch outputs and history are not inputs. Reserve 64 bytes for
    // scalar parameters and the hint in addition to the three arrays.
    let key: Uint32Array | undefined;
    // Reuse the checked bases and prepare bit only. A price request needs
    // the artificial columns from this execution, even on a cache hit.
    const requested = !!hint?.prices;
    if (!requested && memo?.open && historyOffset + 8 * rows + 64 <= 160 * 1024) {
      const packed = new Uint32Array(buffer, start, historyOffset / 4);
      const found = memo.entries.find(e => e.rows === rows && e.cols === cols && e.scans === scans
        && Object.is(e.noise, noise) && e.credit === maxWork && equalWords(e.key, packed));
      if (found) {
        memo.current = found;
        if (hint) hint.prepare = found.prepare;
        return { before: Array.from(found.before), after: Array.from(found.after) };
      }
      // run_phase_one overwrites the tableau and basis in place.
      key = packed.slice();
    }
    new Uint32Array(buffer, start + beforeOffset, rows).fill(0xffff_ffff);
    new Uint32Array(buffer, start + historyOffset, rows).fill(0xffff_ffff);
    const m = BigInt(rows), finePtr = ptr + BigInt(idsOffset);
    const status = fn.run_phase_one(
      ptr, BigInt(cells), finePtr, m, ptr + BigInt(8 * cells), BigInt(cols),
      ptr + BigInt(historyOffset), BigInt(slots), ptr + BigInt(beforeOffset), m,
      BigInt(scans), noise, BigInt(maxWork),
    );
    // Codes 1 and 2 describe the coarse stop. Both require a completed
    // fine pass. A decline leaves the original two-pass path untouched.
    if (status !== 1 && status !== 2) return;
    const scanned = memory.buffer;
    const data = new Float64Array(scanned, start, cells + cols);
    if (!finite(data)) return;
    for (let j = 0; j < cols; j++) if (!Object.is(data[cells + j], cost[j])) return;
    // The first history row still witnesses the coarse basis. Pack the
    // final RHS immediately after it, aligned even for odd row counts.
    const at = historyOffset + 4 * rows;
    if (at + 8 * rows > beforeOffset) return;
    const rhs = new Float64Array(scanned, start + at, rows);
    const coarse = new Uint32Array(scanned, start + beforeOffset, rows);
    const initial = new Uint32Array(scanned, start + historyOffset, rows);
    const fine = new Uint32Array(scanned, start + idsOffset, rows);
    const before = new Array<number>(rows), after = new Array<number>(rows);
    const used = new Uint8Array(cols);
    for (let i = 0; i < rows; i++) {
      const a = coarse[i], z = fine[i];
      if (a >= cols || z >= cols || a !== initial[i] || (used[a] & 1) || (used[z] & 2)) return;
      used[a] |= 1;
      used[z] |= 2;
      before[i] = a;
      after[i] = z;
      rhs[i] = data[i * width + cols];
    }
    // A declined or damaged hint cannot publish a basis or seed the FIFO.
    // Both read-only slices have independent originals for the check.
    const rhsPtr = ptr + BigInt(at);
    const plan = fn.phase_hint(rhsPtr, m, finePtr, m, cols, +requested);
    if ((plan !== 1 && plan !== 2 && plan !== 3 && plan !== 4)
      || fn.review_hint(rhsPtr, m, finePtr, m, cols, +requested, plan) !== 1 || memory.buffer !== scanned) return;
    for (let i = 0; i < rows; i++) {
      if (fine[i] !== after[i] || !Object.is(rhs[i], data[i * width + cols])) return;
    }
    const prepare = plan === 1;
    if (hint) {
      // The artificial columns are the computed inverse. This sum is
      // only an untrusted proposal for a separate exact infeasibility test.
      if (plan === 3 || plan === 4) {
        // Only the in-range request may reuse the spent RHS for prices.
        let prices: number[] | undefined;
        if (plan === 3 && typeof fn.phase_prices === 'function') {
          rhs.fill(NaN);
          if (fn.phase_prices(ptr, BigInt(cells), finePtr, m, rhsPtr, m) === 1) {
            const out = new Float64Array(memory.buffer, start + at, rows);
            if (finite(out)) prices = Array.from(out);
          }
        }
        if (!prices) {
          const table = new Float64Array(memory.buffer, start, cells);
          if (rattleOnly) prices = recoverPhasePrices(after, first, (i, j) => table[i * width + j]);
          else {
            prices = Array<number>(rows).fill(0);
            for (let i = 0; i < rows; i++) if (after[i] >= first) {
              const base = i * width + first;
              for (let j = 0; j < rows; j++) prices[j] += table[base + j];
            }
          }
        }
        hint.prices = prices;
      }
      hint.prepare = prepare;
    }
    if (key && memo?.open) {
      if (memo.entries.length === 2) memo.entries.shift();
      memo.current = { rows, cols, scans, noise, credit: maxWork, key,
        before: Uint32Array.from(before), after: Uint32Array.from(after), prepare, first: undefined };
      memo.entries.push(memo.current);
    }
    return { before, after };
  });
  if (entered) isolateHistory();
  return result;
}

// Each artificial price is a unit-weight objective over just the artificial
// basic rows, in row order. Keep negative entries and signed zeros. A missing
// column discards the whole proposal; the original LP still checks its proof.
export function recoverPhasePrices(
  basis: readonly number[], first: number, read: (row: number, col: number) => number,
): number[] | undefined {
  const m = basis.length;
  if (!m || m > 192) return;
  const active: number[] = [];
  for (let i = 0; i < m; i++) if (basis[i] >= first) active.push(i);
  const weights = active.map(() => 1), ids = active.map((_, i) => i);
  const column = new Array<number>(active.length), prices: number[] = [];
  for (let j = first; j < first + m; j++) {
    for (let k = 0; k < active.length; k++) column[k] = read(active[k], j);
    const receipt = phaseResult(weights, ids, column, true);
    if (!receipt || !Number.isFinite(receipt.value)) return;
    prices.push(receipt.value);
  }
  return prices;
}
