import { wasm } from './refactor.generated';
import { runtime, type KernelApi } from './runtime';

// One extra cache line keeps consecutive rows from mapping each active
// column to the same page offset. Logical width stays at 1024. Start with
// eight rows, then double the row count up to the last 1,023-row case.
const stride = 1032;
const rt = runtime('refactor', wasm, 8 * stride * Float64Array.BYTES_PER_ELEMENT);

// [B | A | I] duplicates every basis column. The kernel assigns the
// compressed positions and returns the nonbasic columns in source order.
// Compression.antt shows that factor preserves this projection. Windows
// bound scratch usage independently of the original system's width.
const columnWindow = 8192;
function compressedColumns(api: KernelApi, labels: bigint, basis: readonly number[], total: number) {
  if (typeof api.fn.arrange_columns !== 'function') return;
  const m = basis.length, rows = BigInt(m);
  const idPtr = (at: number) => labels + BigInt(at * 4);
  const position = new Uint32Array(total);
  let columns: Uint32Array | undefined;
  let first = m;
  for (let base = 0; base < total; base += columnWindow) {
    const count = Math.min(columnWindow, total - base), width = BigInt(count);
    const tail = m + count;
    const data = () => new Uint32Array(api.memory.buffer, Number(labels), tail + count);
    const input = data();
    input.set(basis);
    input.fill(0xffff_ffff, m);
    const code = api.fn.arrange_columns(labels, rows, idPtr(m), width, idPtr(tail), width,
      BigInt(base), BigInt(first));
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > count + 1) return;
    const out = input.buffer === api.memory.buffer ? input : data();
    for (let i = 0; i < m; i++) if (out[i] !== basis[i]) return;
    // An inverse check binds both maps to the original labels, in order.
    // Save them outside Wasm before factor reuses the entire allocation.
    let next = 0;
    for (let j = 0; j < count; j++) {
      const p = out[m + j];
      if (p < m) {
        if (out[p] !== base + j) return;
      } else {
        if (p !== first + next || out[tail + next] !== base + j) return;
        next++;
      }
      position[base + j] = p;
    }
    if (next + 1 !== code) return;
    if (!base && (total > count || first + code > 1024)) columns = new Uint32Array(total + 1);
    if (columns) columns.set(out.subarray(tail, tail + next), first - m);
    first += code - 1;
  }
  // Every occurrence must refer to a basis slot no earlier than itself.
  // Together with the inverse check this identifies the last occurrence.
  for (let i = 0; i < m; i++) {
    const p = position[basis[i]];
    if (!(i <= p && p < m)) return;
  }
  if (columns) columns[first - m] = total; // RHS follows the last window
  return { position, columns: columns?.subarray(0, first - m + 1), width: first + 1, repeated: first !== total };
}

// These are internal numeric arrays. Check every destination before the
// first write, including a sealed hole or a single read-only late slot.
function writableRows(target: readonly unknown[]) {
  for (let i = 0; i < target.length; i++) {
    const cell = Object.getOwnPropertyDescriptor(target, i);
    if (cell ? !cell.writable : i in target || !Object.isExtensible(target)) return false;
  }
  return true;
}

// Factor must leave the original basis and RHS intact, even on a
// numerical rejection. Once extracted, the inverse is read-only too.
// Preserve the signs of structural zeros throughout the comparison.
function intactInputs(
  out: Float64Array, matrix: number, original: number, source: readonly (readonly number[])[],
  basis: readonly number[], rhs: readonly number[], n: number, restored?: number[][],
) {
  const m = basis.length;
  for (let i = 0; i < m; i++) {
    if (!Object.is(rhs[i], out[original + i])) return false;
    const row = source[i], next = restored?.[i], start = i * stride, base = matrix + start;
    for (let j = 0; j < m; j++) {
      const x = row[basis[j]];
      if (typeof x !== 'number' || !Object.is(+x, out[base + j])
          || (next && !Object.is(+next[n + j], out[start + j]))) return false;
    }
  }
  return true;
}

/** Rebuild a selected basis against the original equations. False reports
 * a numerical failure. Undefined delegates an unsupported call to lp.ts.
 * In both cases the current tableau and basic values remain unchanged. */
export function rebuildTableauRt(
  source: readonly (readonly number[])[],
  basis: readonly number[],
  rhs: readonly number[],
  n: number,
  table: number[][],
  b: number[],
  minimumBasicValue = -Infinity,
): boolean | undefined {
  if (!rt.enabled) return undefined;
  const m = source.length;
  const total = n + m;
  const maxWidth = m + total + 1;
  if (!m || !Number.isSafeInteger(n) || n < 0 || m >= 1024 || maxWidth > 0xffff_ffff
    || basis.length !== m || table.length !== m || b.length !== m
    || source === table || basis === b || rhs === b || Object.is(table, b)) return undefined;
  // Larger systems may use the artificial columns for refinement only
  // when they come from the original identity block.
  if (maxWidth > 1024) {
    for (let i = 0; i < m; i++) {
      if (source[i]?.length !== total) return;
      for (let j = 0; j < m; j++) if (source[i][n + j] !== Number(i === j)) return;
    }
  }
  if (rhs.length !== m) return false;
  for (let i = 0; i < m; i++) {
    if (!Number.isFinite(rhs[i])) return false;
    const col = basis[i];
    if (!Number.isInteger(col) || col < 0 || col >= total || source[i]?.length !== total || source[i] === b) return;
  }

  return rt.call((api) => {
    const cells = m * stride;
    const rows = BigInt(m), size = BigInt(cells);
    const matrix = cells;
    const original = matrix + cells;
    const solution = original + m;
    const residual = solution + m;
    const candidate = residual + m;
    const words = candidate + m;
    const mem = api.workspace(Math.max(words * 8, (m + 2 * Math.min(total, columnWindow)) * 4));
    const layout = compressedColumns(api, mem.ptr, basis, total);
    if (!layout) return;
    const { width, position, repeated, columns } = layout;
    const ptr = (offset: number) => mem.ptr + BigInt(offset * 8);
    const view = () => new Float64Array(api.memory.buffer, Number(mem.ptr), words);
    const rejected = (): false | undefined =>
      intactInputs(view(), matrix, original, source, basis, rhs, n) ? false : undefined;
    if (columns) {
      const next = factorPanels(columns);
      if (!next) return next;
      return finish(next);
    }
    const staged = view();
    for (let i = 0; i < m; i++) {
      const row = source[i];
      const start = i * stride;
      // Keep hot matrix reads numeric. Guard each unary plus with typeof
      // so neither strings nor boxed values can be coerced. This preserves -0.
      for (let j = 0; j < total; j++) {
        const value = row[j];
        if (typeof value !== 'number') return undefined;
        staged[start + position[j]] = +value;
      }
      if (repeated) {
        // The last occurrence owns the source column. All preceding
        // occurrences must still be present in the leading basis block.
        for (let j = 0; j < m; j++) staged[start + j] = row[basis[j]];
      }
      staged.copyWithin(matrix + start, start, start + m);
      staged[start + width - 1] = rhs[i];
      staged[original + i] = rhs[i];
    }

    // The scales die after factorization. Reuse those words for the candidate.
    const status = api.fn.factor(mem.ptr, size, ptr(candidate), rows, rows, BigInt(width));
    if (Object.is(status, 0)) return rejected();
    if (status !== 1) return undefined;
    const factored = view();
    const next = new Array<number[]>(m);
    for (let i = 0; i < m; i++) {
      const start = i * stride;
      factored[solution + i] = factored[start + width - 1];
      const row = new Array<number>(total);
      for (let j = 0; j < total; j++) {
        const cell = factored[start + position[j]];
        if (!Number.isFinite(cell)) return rejected();
        row[j] = cell;
      }
      next[i] = row;
      // Reuse the restored row's storage for the inverse block.
      for (let j = 0; j < m; j++) factored[start + j] = row[n + j];
    }
    return finish(next);

    // A factorization ranks and exchanges rows using only the leading m
    // columns. Replay that same block for successive windows of other
    // columns, including the RHS. Each cell sees the identical sequence of
    // scalar divisions and subtractions. Refine only the assembled solution.
    function factorPanels(columns: Uint32Array): number[][] | false | undefined {
      const span = 1024 - m;
      const next = new Array<number[]>(m);
      const staged = view();
      for (let i = 0; i < m; i++) {
        const row = new Array<number>(total), start = i * stride;
        for (let j = 0; j < total; j++) {
          const value = source[i][j];
          if (typeof value !== 'number') return;
          row[j] = value;
        }
        for (let j = 0; j < m; j++) staged[matrix + start + j] = row[basis[j]];
        staged[original + i] = rhs[i];
        next[i] = row;
      }
      for (let start = 0; start < columns.length; start += span) {
        const count = Math.min(span, columns.length - start);
        const input = view();
        for (let i = 0; i < m; i++) {
          const off = i * stride;
          input.copyWithin(off, matrix + off, matrix + off + m);
          for (let k = 0; k < count; k++) {
            const j = columns[start + k];
            input[off + m + k] = j === total ? input[original + i] : next[i][j];
          }
        }
        const status = api.fn.factor(mem.ptr, size, ptr(candidate), rows, rows, BigInt(m + count));
        if (Object.is(status, 0)) return rejected();
        if (status !== 1) return;
        const out = view();
        for (let i = 0; i < m; i++) {
          const off = i * stride;
          if (!Object.is(out[original + i], rhs[i])) return;
          for (let j = 0; j < m; j++) {
            if (!Object.is(out[matrix + off + j], source[i][basis[j]])) return;
            const cell = out[off + j];
            if (!Number.isFinite(cell)) return rejected();
            if (!start) next[i][basis[j]] = cell;
            else if (!Object.is(next[i][basis[j]], cell)) return;
          }
          for (let k = 0; k < count; k++) {
            const j = columns[start + k], cell = out[off + m + k];
            if (j === total) out[solution + i] = cell;
            else if (!Number.isFinite(cell)) return rejected();
            else next[i][j] = cell;
          }
        }
      }
      const out = view();
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < m; j++) out[i * stride + j] = next[i][n + j];
      }
      return next;
    }

    function finish(next: number[][]) {
      const steps = api.fn.improve(
        ptr(matrix), size, mem.ptr, size, ptr(original), rows,
        ptr(solution), rows, ptr(residual), rows, ptr(candidate), rows,
      );
      if (typeof steps !== 'number' || !Number.isInteger(steps) || steps < 0 || steps > 3 || Object.is(steps, -0)) return;

      // Hold the improved values privately while the two opposite-order
      // scans verify the actual packet. Neither scan may rewrite it.
      if (typeof minimumBasicValue !== 'number') return;
      const result = view().slice(solution, solution + m);
      const verdict = api.fn.basic_floor(ptr(solution), rows, minimumBasicValue);
      if (verdict !== 1 && !Object.is(verdict, 0)) return;
      const forward = view();
      for (let i = 0; i < m; i++) if (!Object.is(result[i], forward[solution + i])) return;
      if (!Object.is(verdict, api.fn.reverse_floor(ptr(solution), rows, minimumBasicValue))) return;
      const backward = view();
      for (let i = 0; i < m; i++) if (!Object.is(result[i], backward[solution + i])) return;
      if (!intactInputs(backward, matrix, original, source, basis, rhs, n, next)) return;
      if (!verdict) return false;
      if (!writableRows(table) || !writableRows(b)) return;
      for (let i = 0; i < m; i++) {
        table[i] = next[i];
        b[i] = result[i];
      }
      return true;
    }
  });
}

// This receipt belongs to one real cold run. It never includes a tableau,
// an inverse or a solution, and is never handed out by the session.
type ColdBasis = {
  m: number; n: number; limit: number; steps: number;
  input: Float64Array; history: Uint32Array;
};
type Prefix = { cold: ColdBasis; k: number };
type FineWitness = { mirrored: boolean };

// Compare caller-owned data by identity of each binary64 word. Rattle
// then selects which exchanges can be replayed on the extended domain.
// The unused history storage is large enough for the compact old trace.
function getPrefix(
  cold: ColdBasis, staged: Float64Array, rows: number, n: number, limit: number,
  index: Uint32Array, offset: number, api: KernelApi,
): Prefix | undefined {
  const { m, input, history } = cold, w = n + m, width = n + rows;
  if (cold.n !== n || cold.limit !== limit || rows !== m + 1) return;
  for (let i = 0; i < m; i++) {
    if (!Object.is(staged[rows * width + i], input[m * w + i])) return;
    for (let j = 0; j < w; j++) if (!Object.is(staged[i * width + j], input[i * w + j])) return;
  }
  const snapshot = index.subarray(offset, offset + history.length);
  snapshot.set(history);
  const slack = staged[rows * width + m];
  const args = [
    BigInt(staged.byteOffset + 8 * m * width), BigInt(n),
    BigInt(snapshot.byteOffset), BigInt(snapshot.length), BigInt(m), BigInt(cold.steps), slack,
  ] as const;
  const intact = () => {
    if (api.memory.buffer !== staged.buffer || !Object.is(slack, staged[rows * width + m])) return false;
    for (let i = 0; i < history.length; i++) if (history[i] !== snapshot[i]) return false;
    return true;
  };
  const k = api.fn.reuse_prefix(...args);
  if (!intact() || typeof k !== 'number' || !Number.isInteger(k) || k < 1 || k > cold.steps) return;
  if (api.fn.review_prefix(...args) !== k || !intact()) return;
  snapshot.fill(0xffff_ffff);
  return { cold, k };
}

// Only the borrowed prefix is external to this call. Compare it bit for
// bit, including the extra label. All transition checks are in Rattle.
function prefixMatches(ids: Uint32Array, offset: number, m: number, n: number, prefix: Prefix) {
  for (let step = 0; step <= prefix.k; step++) {
    const at = offset + step * m;
    const prior = step * prefix.cold.m;
    for (let i = 0; i < prefix.cold.m; i++) {
      if (ids[at + i] !== prefix.cold.history[prior + i]) return false;
    }
    if (ids[at + m - 1] !== n + m - 1) return false;
  }
  return true;
}

// No global history. A nested/reentrant solve only invalidates the
// enclosing epoch, including when entered inside the WebAssembly call.
let residentEpoch = {};
export function withResidentHistory<T>(
  body: (resident: typeof residentPhaseOne, reset: () => void) => T,
): T {
  let old: ColdBasis | undefined;
  const epoch = residentEpoch = {};
  let open = true, active = false;
  const reset = () => {
    if (active) open = false;
    old = undefined;
  };
  const resident: typeof residentPhaseOne = (source, basis, rhs, n, table, b, limit = 512, fine) => {
    const parent = old;
    old = undefined;
    if (!open || active || epoch !== residentEpoch) {
      open = false;
      return residentPhaseOne(source, basis, rhs, n, table, b, limit);
    }
    const current = () => open && epoch === residentEpoch;
    active = true;
    try {
      const eligible = source.length >= 32 && source.length < 192 && n + source.length < 512 && limit >= 4;
      if (current() && (parent || eligible)) {
        let captured: ColdBasis | undefined;
        const steps = runResident(source, basis, rhs, n, table, b, limit, 'numeric', parent, current,
          eligible ? receipt => { captured = receipt; } : undefined, fine);
        if (steps !== undefined) {
          if (current()) old = captured;
          return steps;
        }
      }
      // Restore from the original equations, not a rejected proposal.
      return runResident(source, basis, rhs, n, table, b, limit, 'numeric', undefined, current,
        undefined, !parent && !eligible && current() ? fine : undefined);
    } finally {
      active = false;
    }
  };
  try { return body(resident, reset); }
  finally { open = false; old = undefined; }
}

/**
 * Speculative coarse, non-certified Phase I, starting from [A | I]. The
 * original equations stay resident for the whole sequence of refactors.
 * A failed trial (including a repeated basis) restarts the regular scan,
 * which may skip that column. No budget or solver state is touched here
 * before a complete, validated result is ready to publish.
 */
export function residentPhaseOne(
  source: readonly (readonly number[])[],
  basis: number[],
  rhs: readonly number[],
  n: number,
  table: number[][],
  b: number[],
  limit = 512,
  fine?: FineWitness,
): number | undefined {
  const epoch = residentEpoch = {};
  return runResident(source, basis, rhs, n, table, b, limit, 'numeric', undefined,
    () => epoch === residentEpoch, undefined, fine);
}

/**
 * Restart the certified coarse scan from the artificial identity. The
 * certified ratio rule can choose a different row even on finite data.
 * Never read or save a numeric prefix here. The caller still performs the
 * fine scan, independent final rebuild and original feasibility test.
 */
export function restartPhaseOne(
  source: readonly (readonly number[])[], basis: number[], rhs: readonly number[], n: number,
  table: number[][], b: number[], limit = 512,
): number | undefined {
  // The runtime owns scratch during the call. No numeric continuation
  // is consumed here, so its independent epoch must not be invalidated.
  return runResident(source, basis, rhs, n, table, b, limit, 'restart');
}

// Pack one row in source order. Check primitive numbers before unary plus
// so the hot loops preserve signed zeros without coercing user values.
// The artificial identity requires +0. The working copy must match exactly.
function stageResidentRow(
  row: readonly number[], current: readonly number[], n: number, width: number, i: number,
  out: Float64Array, packed: number,
): boolean {
  const src = i * width, dst = packed + i * stride;
  for (let j = 0; j < width; j++) {
    const x = row[j];
    if (typeof x !== 'number' || !Number.isFinite(+x)) return false;
    const y = current[j];
    if (typeof y !== 'number' || !Object.is(+x, +y)
        || (j >= n && !Object.is(+x, Number(j === n + i)))) return false;
    out[src + j] = out[dst + j] = +x;
  }
  return true;
}

function restoreResidentRow(
  source: readonly (readonly number[])[], i: number, width: number, steps: number,
  out: Float64Array, packed: number, got: Uint32Array, position: number,
): number[] | undefined {
  const row = new Array<number>(width);
  const src = i * width, dst = packed + i * stride;
  for (let j = 0; j < width; j++) {
    const cell = out[dst + got[position + j]];
    if (!Number.isFinite(cell)) return;
    const staged = out[src + j], original = source[i][j];
    if (typeof original !== 'number' || !Object.is(staged, +original)
        || (!steps && !Object.is(cell, source[i][j]))) return;
    row[j] = cell;
  }
  return row;
}

// A discrepancy only removes permission to omit the old source rebuild.
// Matrix columns 520..1031 and candidate are independent output storage.
function sameProjection(
  out: Float64Array, table: number, matrix: number, x: number, candidate: number, m: number, w: number,
): boolean {
  for (let i = 0; i < m; i++) {
    if (!Object.is(out[x + i], out[candidate + i])) return false;
    const a = table + i * stride, b = matrix + i * stride + 520;
    for (let j = 0; j < w; j++) if (!Object.is(out[a + j], out[b + j])) return false;
  }
  return true;
}

function runResident(
  source: readonly (readonly number[])[], basis: number[], rhs: readonly number[], n: number,
  table: number[][], b: number[], limit: number, mode: 'numeric' | 'restart' = 'numeric', parent?: ColdBasis,
  current?: () => boolean, save?: (receipt: ColdBasis) => void, fine?: FineWitness,
): number | undefined {
  if (!rt.enabled) return;
  const m = source.length, width = m + n;
  if (!Number.isInteger(n) || n < 1 || !m || m > 192 || width > 512
      || !Number.isInteger(limit) || limit < 0 || limit > 512
      || basis.length !== m || table.length !== m || b.length !== m || rhs.length !== m
      || source === table || rhs === b || rhs === basis || basis === b
      || Object.isFrozen(basis) || Object.isFrozen(table) || Object.isFrozen(b)) return;

  return rt.call(api => {
    const cells = m * stride;
    const tracked = !!(save || parent);
    const restart = mode === 'restart';
    if (restart && (tracked || typeof api.fn.restart_resident !== 'function')) return;
    if (tracked && typeof api.fn.resume_resident !== 'function') return;
    const input = 0, fixed = m * width, packed = fixed + m;
    const matrix = packed + cells, inverse = matrix + cells;
    const solution = inverse + cells, residual = solution + m, candidate = residual + m;
    const words = candidate + m;
    const order = m, position = order + width, history = position + width;
    const slots = (limit + 1) * m;
    const events = history + slots;
    const length = events + (tracked ? limit : 0);
    const mem = api.workspace(words * 8 + length * 4);
    const ptr = (at: number) => mem.ptr + BigInt(at * 8);
    const labels = ptr(words);
    const idPtr = (at: number) => labels + BigInt(at * 4);
    const values = () => new Float64Array(api.memory.buffer, Number(mem.ptr), words);
    const ids = () => new Uint32Array(api.memory.buffer, Number(labels), length);
    const staged = values(), index = ids();
    const seen = new Set<readonly number[]>(source);
    for (let i = 0; i < m; i++) {
      const row = source[i], current = table[i], value = rhs[i];
      if (basis[i] !== n + i || !Number.isFinite(value) || !Object.is(b[i], value)
          || row?.length !== width || current?.length !== width || seen.has(current)) return;
      seen.add(current);
      index[i] = basis[i];
      staged[fixed + i] = staged[solution + i] = value;
      if (!stageResidentRow(row, current, n, width, i, staged, packed)) return;
    }
    const rows = BigInt(m), cols = BigInt(width), size = BigInt(cells);
    const rhsPtr = ptr(fixed), tablePtr = ptr(packed), solutionPtr = ptr(solution);
    const positionPtr = idPtr(position), historyPtr = idPtr(history), eventsPtr = idPtr(events);
    if (api.fn.basic_floor(rhsPtr, rows, 0) !== 1
        || api.fn.reverse_floor(rhsPtr, rows, 0) !== 1 || mem.buffer !== api.memory.buffer) return;
    index.fill(0xffffffff, order);
    // Match the actual packed words, not a second reading of the caller.
    if (tracked && (!current?.() || mem.buffer !== api.memory.buffer)) return;
    const prefix = parent && getPrefix(parent, staged, m, n, limit, index, history, api);
    if (parent && (mem.buffer !== api.memory.buffer || !current?.())) return;
    if (parent && !prefix) index.fill(0xffff_ffff, history, events);
    if (parent && !prefix && !save) return;
    if (prefix) {
      staged.fill(NaN, solution, solution + m);
      for (let i = 0; i < m; i++) staged.fill(NaN, packed + i * stride, packed + i * stride + width + 1);
      // Only earlier blocks are supplied. K itself must be rebuilt and
      // recorded by the kernel against this stage's own source and RHS.
      const { cold, k } = prefix;
      for (let t = 0; t <= k; t++) {
        const base = t < k ? history + t * m : 0;
        index.set(cold.history.subarray(t * cold.m, (t + 1) * cold.m), base);
        index[base + cold.m] = n + cold.m;
      }
    } else {
      for (let j = 0; j < width; j++) index[position + j] = j;
    }
    const invoke = restart ? api.fn.restart_resident
      : tracked ? api.fn.resume_resident : api.fn.run_resident;
    const start = BigInt(prefix?.k ?? 0), budget = BigInt(limit);
    const extra = tracked ? [start, eventsPtr, budget] : [];
    const code = invoke(
      ptr(input), rows * cols, rhsPtr, rows, labels, rows, idPtr(order), cols, positionPtr, cols,
      tablePtr, size, ptr(matrix), size, ptr(inverse), size,
      solutionPtr, rows, ptr(residual), rows, ptr(candidate), rows,
      historyPtr, BigInt(slots), budget, ...extra,
    );
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > limit + 1
      || (prefix && (code <= prefix.k || !current?.()))) return;
    const steps = code - 1, out = values(), got = ids();
    // Reacquire views after a possible memory grow. Check both maps and
    // the entire history prefix before changing any caller-owned array.
    const next = new Array<number[]>(m);
    const basic = new Uint8Array(width);
    const solutionCopy = new Array<number>(m), basisCopy = new Array<number>(m);
    for (let i = 0; i < m; i++) {
      const v = got[i];
      if (v >= width || basic[v] || got[history + i] !== basis[i] || got[history + steps * m + i] !== v
          || (steps && got[order + i] !== v) || !Object.is(out[fixed + i], rhs[i])
          || !Number.isFinite(out[solution + i])) return;
      basic[v] = 1;
      solutionCopy[i] = out[solution + i];
      basisCopy[i] = v;
    }
    if (prefix && !prefixMatches(got, history, m, n, prefix)) return;
    let tail = m;
    for (let j = 0; j < width; j++) {
      const p = got[position + j];
      if (!steps ? p !== j : p >= width || got[order + p] !== j || (!basic[j] && p !== tail++)) return;
    }
    let artificial = false;
    for (let i = 0; i < m; i++) {
      const row = restoreResidentRow(source, i, width, steps, out, packed, got, position);
      if (!row) return;
      if (!steps && !Object.is(out[solution + i], rhs[i])) return;
      next[i] = row;
      if (got[i] >= n) artificial = true;
    }
    // Verify the post-call tableau independently of the resident loop.
    // The same permutation exposes the logical columns to the price scan.
    const mirrored = steps && fine && artificial
      ? sameProjection(out, packed, matrix, solution, candidate, m, width) : undefined;
    // The only long-lived data are the cold input and its ordered trace.
    // Own both before making any extra calls through the Wasm boundary.
    const lengthUsed = (steps + 1) * m;
    const receipt = !prefix && save && steps >= 4 && m >= 32 && m < 192 && width < 512
      ? { m, n, limit, steps, input: out.slice(0, packed), history: got.slice(history, history + lengthUsed) }
      : undefined;
    if (api.fn.final_price(tablePtr, size, solutionPtr, rows, labels, rows,
        positionPtr, cols) !== 1 || api.memory.buffer !== out.buffer) return;
    if (api.fn.history_ok(historyPtr, BigInt(lengthUsed), eventsPtr, tracked ? budget : 0n,
        rows, cols, start, BigInt(steps)) !== 1 || got.buffer !== api.memory.buffer) return;
    for (let i = 0; i < m; i++) {
      if (got[i] !== basisCopy[i] || !Object.is(out[solution + i], solutionCopy[i])) return;
    }
    if (prefix && !current?.()) return;
    if (steps && (!writableRows(basis) || !writableRows(table) || !writableRows(b))) return;
    if (receipt) {
      for (let i = 0; i < lengthUsed; i++) if (receipt.history[i] !== got[history + i]) return;
      save?.(receipt);
    }
    if (mirrored !== undefined && fine && current?.()) fine.mirrored = mirrored;
    if (steps) for (let i = 0; i < m; i++) {
      basis[i] = basisCopy[i];
      table[i] = next[i];
      b[i] = solutionCopy[i];
    }
    return steps;
  });
}

// Both recovery calls need the original equations in row-major order.
// Preparation accepts either sign of a structural zero. Terminal replay
// requires the identity block bit-for-bit, including its positive zeros.
function stageRecoveryRow(
  row: readonly number[], i: number, n: number, width: number,
  staged: Float64Array, terminal: boolean,
): boolean {
  const base = i * width;
  for (let j = 0; j < n; j++) {
    const x = row[j];
    if (typeof x !== 'number' || !Number.isFinite(+x)) return false;
    staged[base + j] = +x;
  }
  for (let j = n; j < width; j++) {
    const x = row[j], expected = Number(j === n + i);
    if (typeof x !== 'number' || (terminal ? !Object.is(+x, expected) : +x !== expected)) return false;
    staged[base + j] = +x;
  }
  return true;
}

/** Rebuild the selected Phase I basis and try the ordered artificial-column
 * cleanup without publishing any intermediate state. The caller must still
 * apply the Phase I acceptance test to the original basis and initial values. */
export function certifiedPreparation(
  source: readonly (readonly number[])[], basis: readonly number[],
  rhs: readonly number[], n: number,
): { initial: number[]; basis: number[]; T: number[][]; b: number[] } | undefined {
  if (!rt.enabled || !Array.isArray(source) || !Array.isArray(basis) || !Array.isArray(rhs)
    || !Number.isInteger(n) || n < 1) return;
  const m = source.length, width = n + m;
  if (!m || m > 192 || width > 512 || basis.length !== m || rhs.length !== m || basis === rhs) return;

  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.run_prepare !== 'function') return;
    const cells = m * stride, fixed = m * width, packed = fixed + m;
    const matrix = packed + cells, inverse = matrix + cells;
    const solution = inverse + cells, residual = solution + m, candidate = residual + m;
    const first = candidate + m, words = first + m;
    const order = m, position = order + width, count = position + width;
    const { ptr, buffer } = workspace(8 * words + 4 * count);
    const at = (offset: number) => ptr + BigInt(8 * offset);
    const ids = at(words);
    const staged = new Float64Array(buffer, Number(ptr), words);
    const index = new Uint32Array(buffer, Number(ids), count);
    const prior = new Uint8Array(width);
    // Synchronous packing of internal numeric arrays. A hole fails the
    // numeric tests unless inherited indices are possible.
    const inherited = Array.prototype.length !== 0 || Object.getPrototypeOf(Array.prototype) !== Object.prototype
      || Object.getOwnPropertyNames(Object.prototype).some(name => Number.isInteger(+name));
    for (let i = 0; i < m; i++) {
      if (!Object.hasOwn(source, i) || !Object.hasOwn(basis, i) || !Object.hasOwn(rhs, i)) return;
      const row = source[i], id = basis[i], value = rhs[i];
      if (!Array.isArray(row) || row.length !== width || !Number.isFinite(value)
        || !Number.isInteger(id) || id < 0 || id >= width || prior[id]) return;
      if (inherited || Object.getPrototypeOf(row) !== Array.prototype) {
        for (let j = 0; j < width; j++) if (!Object.hasOwn(row, j)) return;
      }
      prior[id] = i + 1;
      index[i] = id;
      staged[fixed + i] = value;
      if (!stageRecoveryRow(row, i, n, width, staged, false)) return;
      // Only the active rectangle, including its RHS, is part of the reply.
      const offset = packed + i * stride;
      staged.fill(NaN, offset, offset + width + 1);
    }
    staged.fill(NaN, solution, solution + m);
    staged.fill(NaN, first, first + m);
    index.fill(0xffff_ffff, order);
    const rows = BigInt(m), cols = BigInt(width), size = BigInt(cells);
    const code = fn.run_prepare(
      ptr, rows * cols, at(fixed), rows, ids, rows, ids + 4n * rows, cols, ids + 4n * (rows + cols), cols,
      at(packed), size, at(matrix), size, at(inverse), size,
      at(solution), rows, at(residual), rows, at(candidate), rows, at(first), rows,
    );
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > m + 1) return;

    const out = new Float64Array(memory.buffer, Number(ptr), words);
    const got = new Uint32Array(memory.buffer, Number(ids), count);
    const initial = new Array<number>(m), updated = new Array<number>(m), b = new Array<number>(m);
    // Inverse scratch is dead after preparation. Reuse its first words to
    // replay the original basis next to the returned, possibly updated one.
    const before = new Uint32Array(memory.buffer, Number(at(inverse)), m);
    for (let i = 0; i < m; i++) {
      const old = basis[i], id = got[i], x = out[first + i], y = out[solution + i];
      if (prior[old] !== i + 1 || id >= width || got[order + i] !== id || got[position + id] !== i
        || !Object.is(out[fixed + i], rhs[i]) || !Number.isFinite(x) || !Number.isFinite(y)
        || (code === 1 && !Object.is(x, y))) return;
      before[i] = old;
      updated[i] = old === id ? old : id;
      initial[i] = x;
      b[i] = y;
    }
    if (fn.prepare_code(at(inverse), rows, ids, rows, at(first), rows, at(solution), rows,
        BigInt(n)) !== code || out.buffer !== memory.buffer) return;
    for (let i = 0; i < m; i++) {
      if (before[i] !== basis[i] || got[i] !== updated[i] || !Object.is(initial[i], out[first + i])
          || !Object.is(b[i], out[solution + i])) return;
    }

    // Each original column must have a distinct inverse image. The ordered
    // basis owns the prefix and the remaining columns follow in source order.
    let tail = m;
    for (let j = 0; j < width; j++) {
      const p = got[position + j];
      if (p >= width || got[order + p] !== j || (p >= m && p !== tail++)) return;
    }
    const T = new Array<number[]>(m);
    for (let i = 0; i < m; i++) {
      const base = packed + i * stride, src = i * width, row = source[i];
      if (!Number.isFinite(out[base + width])) return;
      const restored = new Array<number>(width);
      for (let j = 0; j < width; j++) {
        const x = out[base + got[position + j]];
        if (!Number.isFinite(x)) return;
        const before = out[src + j], original = row[j];
        if (typeof original !== 'number' || !Object.is(before, +original)) return;
        restored[j] = x;
      }
      T[i] = restored;
    }
    return { initial, basis: updated, T, b };
  });
}

export const terminalRecoveryEnabled = () => rt.enabled;

/** Final basis recovery only. No caller-visible table or cache is written.
 * A decline (including the stricter physical bound) runs ordinary recovery. */
export function terminalRecovery(
  source: readonly (readonly number[])[], basis: readonly number[],
  certifiedRhs: readonly number[], effectiveRhs: readonly number[],
  n: number, exact: boolean,
): number[] | undefined {
  if (!rt.enabled || !Array.isArray(source) || !Array.isArray(basis)
      || !Array.isArray(certifiedRhs) || !Array.isArray(effectiveRhs)
      || typeof exact !== 'boolean' || !Number.isInteger(n) || n < 1) return;
  const m = source.length, width = n + m;
  if (m < 12 || m > 192 || width > 512 || basis.length !== m
      || certifiedRhs.length !== m || effectiveRhs.length !== m
      || basis === certifiedRhs || basis === effectiveRhs) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.run_terminal !== 'function') return;
    const rows = BigInt(m), cols = BigInt(width);
    const cells = m * stride, fixed = m * width, table = fixed + m;
    const matrix = table + cells, inverse = matrix + cells;
    const solution = inverse + cells, residual = solution + m, candidate = residual + m;
    const effective = candidate + m, replay = effective + m;
    const words = replay + m, order = m, position = order + width, count = position + width;
    const { ptr, buffer } = workspace(words * 8 + count * 4);
    const at = (offset: number) => ptr + BigInt(8 * offset);
    const ids = at(words);
    const staged = new Float64Array(buffer, Number(ptr), words);
    const index = new Uint32Array(buffer, Number(ids), count);
    const seen = new Uint8Array(width);
    // Internal plain arrays have no inherited numeric cells. If this
    // changes, require own cells so a hole cannot inherit a finite value.
    const inherited = Array.prototype.length !== 0 || Object.getPrototypeOf(Array.prototype) !== Object.prototype
      || Object.getOwnPropertyNames(Object.prototype).some(name => Number.isInteger(+name));
    let same = true;
    for (let i = 0; i < m; i++) {
      if (!Object.hasOwn(source, i) || !Object.hasOwn(basis, i)
          || !Object.hasOwn(certifiedRhs, i) || !Object.hasOwn(effectiveRhs, i)) return;
      const row = source[i], id = basis[i], original = certifiedRhs[i], nearby = effectiveRhs[i];
      if (!Array.isArray(row) || row.length !== width || !Number.isFinite(original)
          || !Number.isFinite(nearby) || !Number.isInteger(id) || id < 0 || id >= width || seen[id]) return;
      if (inherited || Object.getPrototypeOf(row) !== Array.prototype) {
        for (let j = 0; j < width; j++) if (!Object.hasOwn(row, j)) return;
      }
      seen[id] = 1;
      index[i] = id;
      same &&= Object.is(original, nearby);
      staged[fixed + i] = exact ? nearby : original;
      staged[effective + i] = nearby;
      if (!stageRecoveryRow(row, i, n, width, staged, true)) return;
    }
    index.fill(0xffff_ffff, order);
    staged.fill(NaN, solution, solution + m);
    staged.fill(NaN, replay, replay + m);
    const size = BigInt(cells);
    const code = fn.run_terminal(
      ptr, rows * cols, at(fixed), rows, ids, rows, ids + 4n * rows, cols, ids + 4n * (rows + cols), cols,
      at(table), size, at(matrix), size, at(inverse), size, at(solution), rows,
      at(residual), rows, at(candidate), rows, +exact, +same, at(effective), rows, at(replay), rows,
    );
    if (code !== 1 && code !== 2 && code !== 3) return;

    // Re-read after possible memory growth. Only ordinary numbers in a
    // fresh array may escape. The factored table dies inside this call.
    const out = new Float64Array(memory.buffer, Number(ptr), words);
    const got = new Uint32Array(memory.buffer, Number(ids), count);
    const b = new Array<number>(m);
    for (let i = 0; i < m; i++) {
      const id = got[i], value = out[solution + i], row = source[i];
      if (id !== basis[i] || got[order + i] !== id || got[position + id] !== i
          || !Object.is(out[fixed + i], exact ? effectiveRhs[i] : certifiedRhs[i])
          || !Object.is(out[effective + i], effectiveRhs[i])
          || (same && !Object.is(certifiedRhs[i], effectiveRhs[i]))
          || !Number.isFinite(value)) return;
      const base = i * width;
      for (let j = 0; j < width; j++) {
        const v = row[j];
        if (typeof v !== 'number' || !Number.isFinite(+v) || !Object.is(out[base + j], +v)) return;
      }
      if (code === 3) {
        const nearby = out[replay + i];
        if (!Number.isFinite(nearby)) return;
        b[i] = nearby;
      } else b[i] = value;
    }
    let tail = m;
    for (let j = 0; j < width; j++) {
      const p = got[position + j];
      if (p >= width || got[order + p] !== j || (!seen[j] && p !== tail++)) return;
    }
    // A retry can reuse the first solution only for a bit-identical RHS
    // (2). Otherwise it must publish the separate nearby solution (3).
    const verified = fn.final_source(ids, rows, at(solution), rows, at(replay), rows, BigInt(n), +exact, +same);
    if (verified !== code || memory.buffer !== out.buffer) return;
    const read = code === 3 ? replay : solution;
    for (let i = 0; i < m; i++) {
      if (got[i] !== basis[i] || !Object.is(out[read + i], b[i])) return;
    }
    return b;
  });
}
