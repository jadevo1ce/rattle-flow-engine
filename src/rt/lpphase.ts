import { wasm } from './lpphase.generated';
import { runtime, type KernelApi } from './runtime';

export { certificateExit, certificatePass, basisRoute, costReport, failureStep, phaseEntry, priceAudit, pricePolicy, priceRequest, rebuildAction, recoveryMiss, recoveryProbe, refineRoute, scanRoute, secondPass, settlePass, zeroTail } from './lpcontrol';

const rt = runtime('lpphase', wasm);
type Vector = readonly number[];
type Matrix = readonly Vector[];
type Preparation = { b: number[]; effectiveRhs: number[] };

type InitialTableau = {
  A: number[][];
  b: number[];
  certifiedRhs: number[];
  basis: number[];
  T: number[][];
  recoveryTableau: number[][];
  cost1: number[];
};

// Only compare ABI receipts and private snapshots here. In particular
// Object.is distinguishes both zeros and keeps NaN replayable.
function matches(actual: ArrayLike<number>, expected: ArrayLike<number>, size = actual.length, offset = 0) {
  for (let i = 0; i < size; i++) if (!Object.is(actual[i], expected[offset + i])) return false;
  return true;
}

// The initial tableau may contain millions of doubles. Copy directly
// into its final dense rows, using indexed reads from the typed
// array. Do not retain a view into the reusable Wasm workspace.
function copyValues(values: Float64Array, size: number) {
  const row = new Array<number>(size);
  for (let j = 0; j < size; j++) row[j] = values[j];
  return row;
}

function pair(value: unknown): value is [unknown, unknown] {
  return Array.isArray(value) && value.length === 2 && Object.hasOwn(value, 0) && Object.hasOwn(value, 1);
}

function word(value: unknown, replay: unknown, upper: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= upper
    && !Object.is(value, -0) && Object.is(value, replay);
}

// Use one reusable row of Wasm storage, regardless of the equation count.
// The normalized source, working tableau and recovery equations are owned
// separately so a pivot or a later workspace allocation cannot alter either
// certificate input. The RHS sign test is strict, including for -0.
export function phaseInitial(A0: Matrix, b0: Vector, n: number): InitialTableau | undefined {
  if (!rt.enabled || !Number.isSafeInteger(n) || n < 0 || b0.length !== A0.length) return;
  const m = A0.length, width = n + m;
  if (width * 8 > 0x2000_0000) return; // runtime.workspace limit
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(width * 8);
    const scratch = new Float64Array(buffer, Number(ptr), width);
    const columns = BigInt(width), originals = BigInt(n);
    const A = new Array<number[]>(m), b = new Array<number>(m);
    const basis = new Array<number>(m);
    const T = new Array<number[]>(m), recoveryTableau = new Array<number[]>(m);
    for (let i = 0; i < m; i++) {
      const row = A0[i], rhs = b0[i];
      if (!row || row.length !== n || typeof rhs !== 'number') return;
      for (let j = 0; j < n; j++) {
        const v = row[j];
        if (typeof v !== 'number') return;
        scratch[j] = v;
      }
      const args = [ptr, columns, originals, BigInt(i), rhs] as const;
      const start = api.fn.initial_row(...args);
      if (api.memory.buffer !== buffer || !pair(start) || start[0] !== BigInt(n + i)
          || typeof start[1] !== 'number') return;
      const source = copyValues(scratch, width);
      // Replay from the input, never from the normalized row. Poison the
      // artificial tail so a partial overwrite cannot inherit the result.
      scratch.set(row);
      scratch.fill(NaN, n);
      const replay = api.fn.review_initial_row(...args);
      if (api.memory.buffer !== buffer || !pair(replay) || start[0] !== replay[0]
          || !Object.is(start[1], replay[1]) || !matches(scratch, source)) return;
      basis[i] = Number(start[0]);
      b[i] = start[1];
      recoveryTableau[i] = source;
      T[i] = source.slice();
      A[i] = source.slice(0, n);
    }
    if (api.fn.phase_cost(ptr, columns, originals) !== undefined || api.memory.buffer !== buffer) return;
    const cost1 = copyValues(scratch, width);
    scratch.fill(NaN);
    if (api.fn.review_phase_cost(ptr, columns, originals) !== undefined
        || api.memory.buffer !== buffer || !matches(scratch, cost1)) return;
    return { A, b, certifiedRhs: b.slice(), basis, T, recoveryTableau, cost1 };
  });
}

function validBasis(n: number, basis: Vector, b: Vector): boolean {
  if (!Number.isSafeInteger(n) || n < 0 || b.length !== basis.length) return false;
  for (let i = 0; i < b.length; i++) {
    const j = basis[i];
    if (!Number.isInteger(j) || j < 0 || j >= n + b.length || typeof b[i] !== 'number') return false;
  }
  return true;
}

// Three disjoint slices in basis order. No Rattle function here allocates.
function workspace(api: KernelApi, m: number) {
  const { ptr, buffer } = api.workspace(20 * m);
  const len = BigInt(m);
  const valuesPtr = ptr + 8n * len;
  const maskPtr = valuesPtr + 8n * len;
  return {
    ptr, len, valuesPtr, maskPtr,
    coeff: new Float64Array(buffer, Number(ptr), m),
    values: new Float64Array(buffer, Number(valuesPtr), m),
    mask: new Uint32Array(buffer, Number(maskPtr), m),
  };
}

function booleanResult(result: unknown) {
  return result === 1 ? true : Object.is(result, 0) ? false : undefined;
}

// Project twice from the same source. Preserve the first output separately
// so neither the replay nor the subsequent price audit can silently edit it.
function project(api: KernelApi, values: Float64Array, mask: Uint32Array, count: number, preserve: boolean) {
  const buffer = values.buffer;
  const source = values.slice(0, count), marks = mask.slice(0, count);
  const args = [BigInt(values.byteOffset), BigInt(count), BigInt(mask.byteOffset), BigInt(count), +preserve] as const;
  if (api.fn.project(...args) !== undefined || api.memory.buffer !== buffer || !matches(mask, marks, count)) return;
  const result = copyValues(values, count);
  values.set(source);
  if (api.fn.review_project(...args) !== undefined || api.memory.buffer !== buffer
      || !matches(mask, marks, count) || !matches(values, result, count)) return;
  return result;
}

// null is a genuine Phase-1 rejection. undefined indicates unavailable or
// invalid evidence and cannot publish a solution in the strict engine.
export function phaseOneFinish(
  n: number, basis: Vector, b: Vector, certifiedRhs: Vector, recoveryTableau: Matrix,
  exact = false,
): Preparation | null | undefined {
  const m = basis.length;
  if (!rt.enabled || !validBasis(n, basis, b) || certifiedRhs.length !== m
      || recoveryTableau.length !== m) return;
  return rt.call(api => {
    const { ptr, len, valuesPtr, maskPtr, coeff, values, mask } = workspace(api, m);
    values.set(b);
    if (exact) {
      // Include every basis row, even when its cost is zero. The caller may
      // subsequently need the untouched source RHS for the exact certificate.
      for (let i = 0; i < m; i++) coeff[i] = Number(basis[i] >= n);
      const pass = booleanResult(api.fn.exact_accepted(ptr, len, valuesPtr, len));
      if (pass === undefined || values.buffer !== api.memory.buffer ||
          api.fn.audit_phase(ptr,len,valuesPtr,len,+pass) !== 1 || values.buffer !== api.memory.buffer) return;
      for (let i = 0; i < m; i++) {
        if (!Object.is(coeff[i],Number(basis[i] >= n)) || !Object.is(values[i],b[i])) return;
      }
      return pass ? { b: b.slice(), effectiveRhs: certifiedRhs.slice() } : null;
    }

    const gather = (equation: number) => {
      const row = recoveryTableau[equation];
      if (!row || row.length !== n + m) return false;
      for (let i = 0; i < m; i++) coeff[i] = row[basis[i]];
      return true;
    };
    const intact = (equation: number,masked: boolean) => {
      if (values.buffer !== api.memory.buffer) return false;
      const row = recoveryTableau[equation];
      for (let i = 0; i < m; i++) {
        if (!Object.is(coeff[i],row[basis[i]]) || !Object.is(values[i],b[i])
          || (masked && mask[i] !== Number(basis[i] < n))) return false;
      }
      return true;
    };
    const factor = api.fn.allowance_scale(m);
    if (typeof factor !== 'number' || !Object.is(factor, api.fn.review_allowance_scale(m))
        || values.buffer !== api.memory.buffer) return;
    for (let i = 0; i < m; i++) {
      mask[i] = Number(basis[i] < n);
      if (mask[i]) continue;
      const equation = basis[i] - n;
      if (!gather(equation) || typeof certifiedRhs[equation] !== 'number') return;
      const pass = booleanResult(api.fn.acceptable(b[i], certifiedRhs[equation],
        ptr, len, valuesPtr, len, factor));
      if (pass === undefined || !intact(equation,false)
          || api.fn.audit_allowance(b[i],certifiedRhs[equation],ptr,len,valuesPtr,len,factor,+pass) !== 1
          || !intact(equation,false)) return;
      if (!pass) return null;
    }

    // The nearby fold excludes the value of every artificial basic, while
    // still multiplying its coefficient by +0 in the original row order.
    const effectiveRhs = new Array<number>(m);
    for (let equation = 0; equation < m; equation++) {
      if (!gather(equation)) return;
      const rhs = api.fn.nearby(ptr, len, valuesPtr, len, maskPtr, len);
      if (typeof rhs !== 'number' || !intact(equation,true)
          || !Object.is(rhs,api.fn.audit_nearby(ptr,len,valuesPtr,len,maskPtr,len))
          || !intact(equation,true)) return;
      effectiveRhs[equation] = rhs;
    }
    const projected = project(api, values, mask, m, true);
    if (projected) return { b: projected, effectiveRhs };
  });
}

// The basis changes at each pivot. Recreate the nonbasic mask on every call.
export function cleanupColumn(row: Vector, basis: Vector, n: number, exact = false): number | undefined {
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || n >= 2 ** 31 || n > row.length) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(12 * n);
    const len = BigInt(n), flags = ptr + 8n * len;
    const coeff = new Float64Array(buffer, Number(ptr), n);
    const mask = new Uint32Array(buffer, Number(flags), n);
    mask.fill(0);
    if (!exact) for (const j of basis) if (j >= 0 && j < n) mask[j] = 1;
    for (let j = 0; j < n; j++) coeff[j] = row[j];
    const marks = mask.slice();
    const intact = () => api.memory.buffer === buffer && matches(coeff, row) && matches(mask, marks);
    const args = [ptr, len, flags, len, +exact] as const;
    const selected = api.fn.pick(...args);
    if (intact() && word(selected, api.fn.review_pick(...args), n) && intact())
      return selected - 1; // Wasm uses one-based indices and zero for no selection.
  });
}

export function sourceBasisFeasible(b: Vector, basis: Vector, n: number): boolean | undefined {
  if (!rt.enabled || !validBasis(n, basis, b)) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(12 * b.length);
    const len = BigInt(b.length), flags = ptr + 8n * len;
    const values = new Float64Array(buffer, Number(ptr), b.length);
    values.set(b);
    const mask = new Uint32Array(buffer, Number(flags), b.length);
    for (let i = 0; i < b.length; i++) mask[i] = Number(basis[i] < n);
    const intact = () => {
      if (api.memory.buffer !== buffer || !matches(values, b)) return false;
      for (let i = 0; i < b.length; i++) if (mask[i] !== Number(basis[i] < n)) return false;
      return true;
    };
    const args = [ptr, len, flags, len] as const;
    const result = api.fn.feasible(...args);
    if (intact() && Object.is(result, api.fn.review_feasible(...args)) && intact()) return booleanResult(result);
  });
}

export function nearbyBasisFeasible(b: Vector): boolean | undefined {
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(8 * b.length);
    const values = new Float64Array(buffer, Number(ptr), b.length);
    values.set(b);
    const intact = () => api.memory.buffer === buffer && matches(values, b);
    const len = BigInt(b.length);
    const result = api.fn.source(ptr, len);
    if (intact() && Object.is(result, api.fn.review_source(ptr, len)) && intact()) return booleanResult(result);
  });
}

// With no equations each variable is free to increase. In exact mode
// the original-variable branch of feasible requires every cost to be
// nonnegative, including costs inside the numeric tolerance.
export function emptyPhaseStatus(c: Vector, exact = false): 'optimal' | 'unbounded' | undefined {
  return rt.call(({ fn, memory, workspace }) => {
    const width = Math.min(c.length, 65536);
    const { ptr, buffer } = workspace((exact ? 12 : 8) * width);
    const costs = new Float64Array(buffer, Number(ptr), width);
    const flags = ptr + BigInt(8 * width);
    const mask = exact ? new Uint32Array(buffer, Number(flags), width).fill(1) : undefined;
    let start = 0;
    do {
      const count = Math.min(width, c.length - start);
      for (let i = 0; i < count; i++) {
        const x = c[start + i];
        if (typeof x !== 'number') return;
        costs[i] = x;
      }
      const size = BigInt(count);
      const intact = () => {
        if (buffer !== memory.buffer || !matches(costs, c, count, start)) return false;
        if (mask) for (let i = 0; i < count; i++) if (mask[i] !== 1) return false;
        return true;
      };
      const value = exact ? fn.feasible(ptr, size, flags, size) : fn.empty_bounded(ptr, size);
      const pass = booleanResult(value);
      if (pass === undefined || !intact()) return;
      const replay = exact ? fn.review_feasible(ptr, size, flags, size) : fn.review_empty_bounded(ptr, size);
      if (!Object.is(value, replay) || !intact()) return;
      if (!pass) return 'unbounded';
      start += count;
    } while (start < c.length);
    return 'optimal';
  });
}

// Called only after Phase 2 has ruled out unboundedness. Gather original
// variables in basis order, including duplicates, to preserve IEEE rounding.
export function phaseResult(c: Vector, basis: Vector, b: Vector, exact = false):
  { status: 'optimal'; value: number; x: number[] } | undefined {
  if (!rt.enabled || !validBasis(c.length, basis, b)) return;
  return rt.call(api => {
    const { ptr, valuesPtr, coeff, values, mask } = workspace(api, basis.length);
    let count = 0;
    for (let i = 0; i < basis.length; i++) {
      const variable = basis[i];
      if (variable >= c.length) continue;
      coeff[count] = c[variable];
      values[count++] = b[i];
    }
    const len = BigInt(count);
    const value = api.fn.objective(ptr, len, valuesPtr, len, Number(exact));
    if (typeof value !== 'number' || values.buffer !== api.memory.buffer) return;
    let projected: number[] | undefined;
    if (!exact) {
      let index = 0;
      for (let i = 0; i < basis.length; i++) {
        const id = basis[i];
        if (id >= c.length) continue;
        if (!Object.is(values[index], b[i]) || !Object.is(coeff[index], c[id])) return;
        index++;
      }
      mask.fill(1, 0, count);
      projected = project(api, values, mask, count, false);
      if (!projected) return;
    }
    const x = new Array<number>(c.length).fill(0);
    // Replay with the projected values, independently of the clamp
    // inside objective(). Preserve the sequence of binary64 operations.
    const price = api.fn.audit_price(ptr,len,valuesPtr,len);
    if (values.buffer !== api.memory.buffer || !Object.is(value,price)) return;
    let index = 0;
    for (let i = 0; i < basis.length; i++) {
      const variable = basis[i];
      if (variable >= c.length) continue;
      const basic = projected ? projected[index] : b[i];
      if (!Object.is(basic,values[index]) || !Object.is(coeff[index],c[variable])) return;
      x[variable] = values[index++];
    }
    return { status: 'optimal' as const, value, x };
  });
}

const refinement = ['blocked', 'unbounded', 'candidate'] as const;
const repair = ['complete', 'primal', 'reduced', 'repair-budget', 'operation-budget'] as const;
function counter(n: number): boolean {
  return Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
}

// A candidate must still pass ordered basis-history admission. Check the
// coefficient before recording any visit, including on the TS fallback.
export function refineStep(
  used: number, limit: number, exact: boolean, hasRow: boolean, ray: boolean, entry: number,
) {
  if (!rt.enabled || !counter(used) || !counter(limit) || typeof entry !== 'number') return;
  return rt.call(({ fn }) => {
    const args = [used, limit, +exact, +hasRow, +ray, entry] as const;
    const code = fn.refine_step(...args);
    if (word(code, fn.review_refine_step(...args), refinement.length - 1)) return refinement[code];
  });
}

export function commitStep(used: number, limit: number, fresh: boolean) {
  if (!rt.enabled || !counter(used) || !counter(limit)) return;
  return rt.call(({ fn }) => {
    const next = fn.commit_step(used, limit, +fresh);
    // Wasm returns the bit pattern of a u32 as a signed i32.
    if (typeof next === 'number' && Object.is(next, next | 0)
        && Object.is(next, fn.review_commit_step(used, limit, +fresh))) return next >>> 0;
  });
}

export function repairStep(
  primal: boolean, reduced: boolean, exhausted: boolean, used: number, limit: number,
) {
  if (!rt.enabled || !counter(used) || !counter(limit)) return;
  return rt.call(({ fn }) => {
    const args = [+primal, +reduced, +exhausted, used, limit] as const;
    const code = fn.repair_step(...args);
    if (word(code, fn.review_repair_step(...args), repair.length - 1)) return repair[code];
  });
}

function matchesColumn(column: Float64Array, T: Matrix, enter: number) {
  for (let i = 0; i < column.length; i++) if (!Object.is(column[i], T[i]?.[enter])) return false;
  return true;
}

const trials = ['skip', 'unbounded', 'pivot', 'refactor'] as const;
const recovery = ['restore', 'retry', 'accept', 'reject'] as const;

// The ratio test has already run. Only a missing primary candidate needs
// another look at every coefficient, including tiny positives and NaNs.
export function phaseTrial(
  T: Matrix, enter: number, finish: boolean, hasRow: boolean, fresh: boolean, refactor: boolean,
) {
  if (!rt.enabled) return;
  return rt.call(({ fn, workspace, memory }) => {
    const rows = !hasRow && !finish ? T.length : 0;
    if (rows > 0x400_0000) return;
    const { ptr, buffer } = workspace(8 * rows);
    const column = new Float64Array(buffer, Number(ptr), rows);
    for (let i = 0; i < rows; i++) {
      const value = T[i]?.[enter];
      if (typeof value !== 'number') return;
      column[i] = value;
    }
    const intact = () => memory.buffer === buffer && matchesColumn(column, T, enter);
    const args = [+finish, +hasRow, ptr, BigInt(rows), +fresh, +refactor] as const;
    const code = fn.phase_trial(...args);
    if (intact() && word(code, fn.review_phase_trial(...args), trials.length - 1) && intact()) return trials[code];
  });
}

export function recoveryStep(
  mode: 'exact' | 'source' | 'nearby', rebuilt: boolean, b: Vector, basis: Vector, n: number,
) {
  if (!rt.enabled || typeof rebuilt !== 'boolean'
      || (mode !== 'source' && mode !== 'nearby' && mode !== 'exact')) return;
  // Exact certification inspects the original equations independently.
  // A failed rebuild leaves no new values for the numeric checks to read.
  const rows = rebuilt && mode !== 'exact' ? b.length : 0;
  const flags = mode === 'source' ? rows : 0;
  const bytes = rows * 8 + flags * 4;
  if (bytes > 0x2000_0000 || (mode === 'source' && rebuilt && !validBasis(n, basis, b))) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(bytes);
    const maskPtr = ptr + BigInt(rows * 8);
    const values = new Float64Array(buffer, Number(ptr), rows);
    if (rows) values.set(b);
    const mask = new Uint32Array(buffer, Number(maskPtr), flags);
    for (let i = 0; i < flags; i++) mask[i] = Number(basis[i] < n);
    const intact = () => {
      if (memory.buffer !== buffer || !matches(values, b)) return false;
      for (let i = 0; i < flags; i++) if (mask[i] !== Number(basis[i] < n)) return false;
      return true;
    };
    const args = [+(mode === 'exact'), +(mode === 'nearby'), +rebuilt,
      ptr, BigInt(rows), maskPtr, BigInt(flags)] as const;
    const code = fn.recovery_step(...args);
    if (intact() && word(code, fn.review_recovery_step(...args), recovery.length - 1) && intact())
      return recovery[code];
  });
}

// An exact cleanup may reject a refactor. Restrict the next trial to
// the untouched suffix, using a fresh mask for this basis.
export function nextCleanup(row: Vector, basis: Vector, start: number, n: number): number | undefined {
  if (!rt.enabled || !Number.isSafeInteger(n) || n < 0 || n > row.length
      || !Number.isSafeInteger(start) || start < 0 || start > n) return;
  const width = n - start;
  if (12 * width > 0x2000_0000) return;
  return rt.call(api => {
    if (typeof api.fn.next_candidate !== 'function') return;
    const { ptr, buffer } = api.workspace(12 * width);
    const len = BigInt(width), flags = ptr + 8n * len;
    const values = new Float64Array(buffer, Number(ptr), width);
    const mask = new Uint32Array(buffer, Number(flags), width).fill(0);
    for (let i = 0; i < width; i++) {
      const x = row[start + i];
      if (typeof x !== 'number') return;
      values[i] = x;
    }
    const basic = new Set(basis);
    for (const j of basic) {
      if (!Number.isSafeInteger(j) || j < 0 || j >= row.length) return;
      if (j >= start && j < n) mask[j - start] = 1;
    }
    const intact = () => {
      if (api.memory.buffer !== buffer || !matches(values, row, width, start)) return false;
      for (let i = 0; i < width; i++) if (mask[i] !== Number(basic.has(start + i))) return false;
      return true;
    };
    const args = [ptr, len, flags, len] as const;
    const code = api.fn.next_candidate(...args);
    if (!intact() || !word(code, api.fn.review_next_candidate(...args), width) || !intact()) return;
    return code ? start + code - 1 : -1;
  });
}

// When there is no leaving row, the ray and the small-column diagnostic
// are independent. In particular a negative subnormal can establish both.
export function inspectColumn(T: Matrix, enter: number, n: number) {
  const m = T.length;
  if (!rt.enabled || !Number.isSafeInteger(n) || !Number.isSafeInteger(enter)
      || enter < 0 || enter >= n || m * 8 > 0x2000_0000) return;
  return rt.call(api => {
    if (typeof api.fn.inspect_column !== 'function') return;
    const { ptr, buffer } = api.workspace(m * 8);
    const column = new Float64Array(buffer, Number(ptr), m);
    for (let i = 0; i < m; i++) {
      const x = T[i]?.[enter];
      if (typeof x !== 'number') return;
      column[i] = x;
    }
    const intact = () => api.memory.buffer === buffer && matchesColumn(column, T, enter);
    const args = [ptr, BigInt(m), BigInt(n)] as const;
    const outcome = api.fn.inspect_column(...args);
    if (!intact() || !pair(outcome)) return;
    const ray = booleanResult(outcome[0]), ambiguous = booleanResult(outcome[1]);
    if (ray === undefined || ambiguous === undefined) return;
    const replay = api.fn.review_inspect_column(...args);
    if (!intact() || !pair(replay) || !Object.is(outcome[0], replay[0]) || !Object.is(outcome[1], replay[1])) return;
    return { ray, ambiguous };
  });
}

// Zero blocked means there was no failed ratio test. Other values name
// the 1-based entering column. A header-only call screens out ordinary
// prices without needing a second copy of the tableau.
export function reviewPrice(T: Matrix, basis: Vector, cost: Vector, n: number, blocked: number): 1 | 2 | 3 | undefined {
  const m = T.length;
  if (!rt.enabled || !Number.isSafeInteger(n) || n < 0 || n >= 0x8000_0000 || m >= 0x8000_0000
      || !Number.isSafeInteger(blocked) || blocked < 0 || blocked > n || basis.length !== m
      || cost.length !== n + m) return;
  const header = 8 * (n + m), maskBytes = n;
  if (header + maskBytes > 0x2000_0000) return;
  return rt.call(api => {
    if (typeof api.fn.review_price !== 'function') return;
    const ids = new Set<number>();
    for (let i = 0; i < m; i++) {
      const id = basis[i];
      if (!Number.isSafeInteger(id) || id < 0 || id >= cost.length || ids.has(id)
          || !T[i] || T[i].length < n || !Number.isFinite(cost[id])) return;
      ids.add(id);
    }
    if (blocked && ids.has(blocked - 1)) return;
    for (let j = 0; j < n; j++) {
      if (!Number.isFinite(cost[j])) return;
    }
    const cols = BigInt(n), rows = BigInt(m), slot = BigInt(blocked);
    for (let pass = 0; pass < 2; pass++) {
      const cells = pass === 0 ? 0 : m * n;
      const bytes = header + maskBytes + 8 * cells;
      if (bytes > 0x2000_0000) return;
      const {ptr,buffer} = api.workspace(bytes);
      const data = new Float64Array(buffer,Number(ptr),m + n + cells);
      const flags = ptr + BigInt(header + 8 * cells);
      const basic = new Uint8Array(buffer, Number(flags), n);
      for (let j = 0; j < n; j++) {
        data[j] = cost[j];
        basic[j] = +ids.has(j);
      }
      for (let i = 0; i < m; i++) {
        data[n + i] = cost[basis[i]];
        if (pass) for (let j = 0; j < n; j++) data[n + m + i*n + j] = T[i][j];
      }
      const table = ptr + BigInt(header), size = BigInt(cells), weights = ptr + 8n * cols;
      const answer = api.fn.review_price(table,size,ptr,cols,weights,rows,flags,cols,slot);
      if (api.memory.buffer !== buffer || (answer !== 1 && answer !== 2 && answer !== 3 && answer !== 4)
        || api.fn.audit_review(table,size,ptr,cols,weights,rows,flags,cols,slot,answer) !== 1
        || api.memory.buffer !== buffer) return;
      for (let j = 0; j < n; j++) {
        if (!Object.is(data[j],cost[j]) || basic[j] !== +ids.has(j)) return;
      }
      for (let i = 0; i < m; i++) if (!Object.is(data[n+i],cost[basis[i]])) return;
      if (pass) {
        for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
          const x = T[i][j];
          if (!Number.isFinite(x) || !Object.is(data[n + m + i*n + j],x)) return;
        }
      }
      if (answer !== 4) return answer;
    }
  });
}
