import type { LinSol, SolveResult } from '../linsolve';
import type { Polynomial } from '../globalTypes';
import { wasm } from './reduction.generated';
import { kernelScratch, runtime, type KernelApi } from './runtime';
import { regionParents } from './regions';
import { legacyCalculation, refuseLegacy } from './execution';
import { receiptWord } from './replayReceipt';
import type { ScaleResult } from '../contract';

const rt = runtime('reduction', wasm);
const maxBytes = 0x2000_0000; // runtime.workspace ceiling

/** Select original equations, verifying each omitted row including its RHS.
 * The RREF is on Aᵀ with one zero column for the unused augmented RHS. */
export function rtRangeBasis(A: number[][], b: number[], n: number, rank: number): number[] | undefined {
  return selectRangeBasis(A, b, n, rank, undefined);
}

// A different rank or a failed original-row reconstruction is a complete
// decision to retain the full LP. Only an unavailable result needs recovery.
export function rtRangeDecision(A: number[][], b: number[], n: number, rank: number) {
  return selectRangeBasis(A, b, n, rank, null);
}

function selectRangeBasis<T extends null | undefined>(
  A: number[][], b: number[], n: number, rank: number, declined: T,
): number[] | T | undefined {
  const m = A.length;
  if (!rt.enabled || b.length !== m || !Number.isInteger(n) || !Number.isInteger(rank)
    || rank <= 0 || rank >= m || rank >= n) return;
  const width = m + 1, cells = n * width, sourceCells = m * (n + 1);
  const bytes = (sourceCells + cells + width) * 8 + n * 4;
  if (bytes > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const table = ptr + BigInt(sourceCells * 8);
    const scratch = table + BigInt(cells * 8);
    const pivots = scratch + BigInt(width * 8);
    const source = new Float64Array(buffer, Number(ptr), sourceCells);
    const transpose = new Float64Array(buffer, Number(table), cells);
    let pos = 0;
    for (let i = 0; i < m; i++) {
      const row = A[i];
      if (row?.length !== n || !Number.isFinite(b[i])) return;
      for (let j = 0; j < n; j++) {
        const value = row[j];
        if (!Number.isFinite(value)) return;
        source[pos++] = value;
        transpose[j * width + i] = value;
      }
      source[pos++] = b[i];
    }
    for (let j = 0; j < n; j++) transpose[j * width + m] = 0;

    const rows = BigInt(m), cols = BigInt(n), len = BigInt(cells);
    const original = transpose.slice();
    const before = source.slice();
    const args = [table, len, pivots, cols, scratch, rows + 1n, cols, rows] as const;
    const count = api.fn.rref(...args);
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > Math.min(m, n)) {
      throw new Error('Invalid range basis rank');
    }
    if (count !== rank) return declined;
    const audit = reviewSweep(api, args, original, count);
    if (!audit) throw new Error('Invalid range basis sweep');
    const selected = Array.from(audit.columns);
    const basis = [ptr, BigInt(sourceCells), table, len, pivots, BigInt(rank), rows, cols] as const;
    const intact = () => audit.intact() && sameValues(before, new Float64Array(api.memory.buffer, Number(ptr), sourceCells));
    if (!intact()) throw new Error('Changed source');
    const valid = api.fn.range_basis(...basis);
    if (valid === 0) return declined;
    if (valid !== 1 || !intact() || api.fn.review_range_basis(...basis) !== 1 || !intact()) {
      throw new Error('Invalid range basis status');
    }
    return selected;
  });
}

function sameValues(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

type SweepArgs = readonly [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint];

// Reload every source cell and clear the pivot map. The first scratch
// word is written by the sweep even for an empty system. A zero word
// must not be inferred from uninitialized memory.
function reviewSweep(api: KernelApi, args: SweepArgs, original: Float64Array, rank: number) {
  const [table, len, pivots, rows, scratch, width, , dimension] = args;
  const matrix = () => new Float64Array(api.memory.buffer, Number(table), Number(len));
  const indices = () => new Uint32Array(api.memory.buffer, Number(pivots), rank);
  const work = () => new Float64Array(api.memory.buffer, Number(scratch), Number(width));
  const reduced = matrix().slice(), columns = indices().slice(), mark = work()[0];
  if (mark !== 1 && !Object.is(mark, 0)) return;
  for (let i = 0; i < rank; i++) {
    if (columns[i] >= Number(dimension) || (i > 0 && columns[i] <= columns[i - 1])) return;
  }
  matrix().set(original);
  new Uint32Array(api.memory.buffer, Number(pivots), Number(rows)).fill(0xffff_ffff);
  work().fill(NaN);
  const intact = () => sameValues(columns, indices()) && sameValues(reduced, matrix());
  if (api.fn.review_rref(...args) !== rank || !Object.is(work()[0], mark) || !intact()) return;
  return { columns, skipped: mark === 1, intact };
}

// A pin or copy needs an original-source witness even after the
// floating sweep has been replayed. Send each physical row once and
// keep the full basis outside Wasm: large sparse solutions need only
// enough room to check one direction at a time.
function validCopies(api: KernelApi, A: number[][], b: number[], result: LinSol) {
  const { particular, consistent, nullspace } = result;
  const n = particular.length, width = BigInt(n);
  const { ptr, buffer } = api.workspace(16 * n);
  const x = ptr + 8n * width;
  const row = new Float64Array(buffer, Number(ptr), n);
  const point = new Float64Array(buffer, Number(x), n);
  point.set(particular);
  const links: number[] = [], pins: number[] = [], values: number[] = [];
  let conflict = false, invalid = false;
  // Reverse the input numbering: a least-root forest then identifies
  // the last column of each copy class in elimination order.
  const reverse = (j: number) => n - 1 - j;
  for (let i = 0; i < A.length; i++) {
    row.set(A[i]);
    const args = [ptr, width, b[i], x, width, +consistent] as const;
    const raw = api.fn.copy_row(...args);
    const intact = () => buffer === api.memory.buffer && sameValues(row, A[i]) && sameValues(point, particular);
    if (!Array.isArray(raw) || raw.length !== 5 || !intact()) return false;
    const replay = api.fn.review_copy_row(...args);
    if (!Array.isArray(replay) || replay.length !== 5 || !intact()) return false;
    for (let j = 0; j < 5; j++) if (!Object.is(raw[j], replay[j])) return false;
    const [code, a, d, value, flag] = raw;
    if (typeof a !== 'bigint' || typeof d !== 'bigint' || typeof value !== 'number') return false;
    if (code === 0) return true; // general system, only the full sweep applies
    if (code === 3) links.push(reverse(Number(a)), reverse(Number(d)));
    else if (code === 2) { pins.push(Number(a)); values.push(value); }
    else if (code !== 1) return false;
    if (flag === 1) invalid = true;
    else if (flag === 2) conflict = true;
    else if (flag !== 0) return false;
  }
  const parents = links.length ? regionParents(n, links) : undefined;
  if (links.length && !parents) return false;
  const labels = Uint32Array.from({ length: n }, (_, i) => parents ? reverse(parents[reverse(i)]) : i);
  const tags = pins.map(i => labels[i]);
  const count = BigInt(tags.length);
  const work = api.workspace(12 * Math.max(n, tags.length));
  const start = work.ptr, end = start + BigInt(8 * Math.max(n, tags.length));
  const src = new Float64Array(work.buffer, Number(start), tags.length);
  const ids = new Uint32Array(work.buffer, Number(end), tags.length);
  src.set(values);
  ids.set(tags);
  const free: number[] = [];
  for (let i = 0; i < n; i++) {
    const args = [end, count, start, count, labels[i], i, particular[i]] as const;
    const command = api.fn.copy_axis(...args);
    if (command !== api.fn.review_copy_axis(...args)) return false;
    if (command === 1) free.push(i);
    else if (command === 3) conflict = true;
    else if (command !== 2) return false;
  }
  if (work.buffer !== api.memory.buffer || !sameValues(ids, tags) || !sameValues(src, values)) return false;
  const verdict = [+consistent, +invalid, +conflict, BigInt(free.length), BigInt(nullspace.length)] as const;
  if (api.fn.copy_accept(...verdict) !== 1 || api.fn.review_copy_accept(...verdict) !== 1) return false;
  const direction = new Float64Array(work.buffer, Number(start), n);
  const owners = new Uint32Array(work.buffer, Number(end), n);
  owners.set(labels);
  for (let i = 0; i < free.length; i++) {
    const args = [end, width, start, width, free[i]] as const;
    direction.set(nullspace[i]);
    if (api.fn.copy_direction(...args) !== 1 || api.fn.review_copy_direction(...args) !== 1
      || work.buffer !== api.memory.buffer || !sameValues(direction, nullspace[i]) || !sameValues(owners, labels)) return false;
  }
  return true;
}

/** The matrix includes the RHS. Scratch and pivot indices occupy disjoint
 * slices after it. The caller's source arrays are never used as outputs. */
export function rtSolveLinear(A: number[][], b: number[], nVars: number,
    review?: { skipped: boolean }): LinSol | undefined {
  if (!rt.enabled || !Number.isInteger(nVars) || nVars < 0 || nVars >= 0xffff_ffff) return;
  const rows = A.length, width = nVars + 1, cells = rows * width;
  const bytes = (cells + width) * 8 + rows * 4;
  if (b.length !== rows || bytes > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const scratch = ptr + BigInt(cells * 8);
    const pivots = scratch + BigInt(width * 8);
    const input = new Float64Array(buffer, Number(ptr), cells);
    for (let i = 0; i < rows; i++) {
      if (A[i]?.length !== nVars) return;
      input.set(A[i], i * width);
      input[i * width + nVars] = b[i];
    }

    const original = input.slice();
    const len = BigInt(cells), m = BigInt(rows), n = BigInt(nVars);
    const args = [ptr, len, pivots, m, scratch, n + 1n, m, n] as const;
    const rank = api.fn.rref(...args);
    if (typeof rank !== 'number' || !Number.isInteger(rank) || Object.is(rank, -0) || rank < 0 || rank > Math.min(rows, nVars)) return;
    const sweep = reviewSweep(api, args, original, rank);
    if (!sweep) return;
    const cols = sweep.columns;
    const status = api.fn.consistent(ptr, len, m, n);
    if ((!Object.is(status, 0) && status !== 1) || !sweep.intact()
        || !Object.is(status, api.fn.review_consistent(ptr, len, m, n)) || !sweep.intact()) return;
    // Reuse normalized-row scratch. A solution call may only modify
    // the requested vector and may never change the reduced system.
    const active = BigInt(rank);
    const solve = (source: bigint) => {
      const packet = [ptr, active * (n + 1n), pivots, active, n, source, scratch, n] as const;
      const output = () => new Float64Array(api.memory.buffer, Number(scratch), nVars);
      output().fill(NaN);
      if (api.fn.solution(...packet) !== undefined) return;
      const vector = Array.from(output());
      output().fill(Infinity);
      if (api.fn.review_solution(...packet) !== undefined || !sameValues(vector, output())) return;
      return vector;
    };
    const particular = solve(n);
    if (!particular) return;
    const nullspace: number[][] = [];
    for (let j = 0, next = 0; j < nVars; j++) {
      if (next < rank && cols[next] === j) next++;
      else {
        const vector = solve(BigInt(j));
        if (!vector) return;
        nullspace.push(vector);
      }
    }
    const result = { consistent: status === 1, particular, nullspace };
    if (!sweep.intact() || !validCopies(api, A, b, result)) return;
    if (review) review.skipped = sweep.skipped;
    return result;
  });
}

export function rtDot(a: number[], b: number[]): number | undefined {
  const n = a.length;
  if (!rt.enabled || n !== b.length || n * 16 > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(n * 16);
    const values = new Float64Array(buffer, Number(ptr), n * 2);
    values.set(a);
    values.set(b, n);
    const count = BigInt(n);
    const args = [ptr, count, ptr + 8n * count, count] as const;
    const value = api.fn.dot(...args);
    const check = () => {
      const read = new Float64Array(api.memory.buffer, Number(ptr), n * 2);
      checkCoefficients(read, a, n);
      checkCoefficients(read.subarray(n), b, n);
    };
    check();
    if (typeof value !== 'number' || !Object.is(value, api.fn.review_dot(...args))) throw new Error('Invalid reduction dot');
    check();
    return value;
  });
}

// Verify the source vectors and the original left-to-right binary64 order.
// NaN and signed zeros are part of the arithmetic contract.
function checkCoefficients(data: Float64Array, coeffs: number[], n: number) {
  if (coeffs.length !== n) throw new Error('Changed coefficient count');
  for (let i = 0; i < n; i++) {
    if (!Object.is(data[i], coeffs[i])) throw new Error('Changed coefficient');
  }
}

export function rtDetermined(coeffs: number[], nullspace: number[][]): boolean | undefined {
  if (!rt.enabled) return;
  const n = coeffs.length, count = nullspace.length, cells = n * count;
  const bytes = (n + cells) * 8;
  if (bytes > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const values = new Float64Array(buffer, Number(ptr), n + cells);
    values.set(coeffs);
    for (let i = 0; i < count; i++) {
      if (nullspace[i]?.length !== n) return;
      values.set(nullspace[i], n * (i + 1));
    }
    const width = BigInt(n);
    const args = [ptr, width, ptr + width * 8n, BigInt(cells), BigInt(count)] as const;
    const check = () => {
      const read = new Float64Array(api.memory.buffer, Number(ptr), n + cells);
      checkCoefficients(read, coeffs, n);
      if (nullspace.length !== count) throw new Error('Changed basis size');
      for (let i = 0; i < count; i++) checkCoefficients(read.subarray((i + 1) * n), nullspace[i], n);
    };
    const fixed = api.fn.determined(...args);
    check();
    if ((!Object.is(fixed, 0) && fixed !== 1) || !Object.is(fixed, api.fn.review_determined(...args))) {
      throw new Error('Invalid reduction determination');
    }
    check();
    return fixed === 1;
  });
}

type Minimize = (A: number[][], b: number[], c: number[]) => {
  status: 'optimal' | 'infeasible' | 'unbounded';
  value: number;
};

// The matrix and objective share one input slice. For a free range, the
// last two rows are the minimum and maximum costs of the same equality LP.
function standardForm(
  A: number[][], b: number[], c: number[], scales: number, range: boolean,
) {
  const rows = b.length, n = c.length;
  if (!rt.enabled || A.length !== rows || !Number.isInteger(scales) || scales < 0 || scales > n) return;
  const width = range ? 2 * n + rows : n + (n - scales);
  const count = rows + (range ? 2 : 1);
  const src = (rows + 1) * n, dst = count * width, bytes = (src + dst) * 8;
  if (bytes > maxBytes) return;

  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const input = new Float64Array(buffer, Number(ptr), src);
    // Sparse rows have different JS map/flatMap semantics. Delegate them
    // unchanged instead of turning holes into NaNs during typed-array copy.
    for (let i = 0; i <= rows; i++) {
      const row = i === rows ? c : A[i];
      if (row?.length !== n || (i < rows && typeof b[i] !== 'number')) return;
      for (let j = 0; j < n; j++) {
        if (typeof row[j] !== 'number') return;
        input[i * n + j] = row[j];
      }
    }
    const out = ptr + 8n * BigInt(src);
    new Float64Array(buffer, Number(out), dst).fill(NaN);
    const args = [ptr, BigInt(src), out, BigInt(dst), BigInt(rows), BigInt(n),
      BigInt(scales), Number(range), BigInt(width), BigInt(count)] as const;
    const check = () => {
      const source = new Float64Array(api.memory.buffer, Number(ptr), src);
      for (let i = 0; i <= rows; i++) checkCoefficients(source.subarray(i * n), i === rows ? c : A[i], n);
    };
    const rowsOut = () => new Float64Array(api.memory.buffer, Number(out), dst);
    if (api.fn.expand(...args) !== undefined) throw new Error('Invalid expansion status');
    check();
    const data = rowsOut().slice();
    rowsOut().fill(Infinity);
    if (api.fn.review_expand(...args) !== undefined || !sameValues(data, rowsOut())) throw new Error('Invalid expansion');
    check();
    const row = (i: number) => Array.from(data.subarray(i * width, (i + 1) * width));
    return {
      matrix: Array.from({ length: rows }, (_, i) => row(i)),
      objective: row(rows),
      reverse: range ? row(rows + 1) : undefined,
    };
  });
}

// A failed recovery must never repeat a completed LP. Compare the
// signed endpoint, including the sign of a zero optimum.
function recover(result: ReturnType<Minimize>, maximize: boolean): number {
  const unbounded = result.status === 'unbounded';
  const expected = () => unbounded ? (maximize ? Infinity : -Infinity)
    : maximize ? -result.value : result.value;
  return rt.call(api => {
    const args = [result.value, Number(unbounded), Number(maximize)] as const;
    const value = api.fn.recover(...args);
    if (typeof value !== 'number' || !Object.is(value, api.fn.review_recover(...args))) throw new Error('Invalid reduction recovery');
    return value;
  }) ?? legacyCalculation('reduction.recover', () => expected());
}

export function rtMaxMixed(
  minimize: Minimize, A: number[][], b: number[], c: number[], scales: number, nVars: number,
): number | null | undefined {
  if (c.length !== nVars) return;
  const form = standardForm(A, b, c, scales, false);
  if (!form) return;
  const result = minimize(form.matrix, b, form.objective);
  return result.status === 'infeasible' ? null : recover(result, true);
}

export function rtRangeFree(
  minimize: Minimize, g: number[], P: number[][], q: number[],
): { min: number; max: number } | null | undefined {
  const form = standardForm(P, q, g, 0, true);
  if (!form?.reverse) return;
  const lo = minimize(form.matrix, q, form.objective);
  if (lo.status === 'infeasible') return null;
  const hi = minimize(form.matrix, q, form.reverse);
  return { min: recover(lo, false), max: recover(hi, true) };
}

// Only the strict caller uses these two operations. Requesting a second
// continuous witness must not give it ownership of the ordinary leaf.
export function rtFaceRoute(ordinary: boolean, checked: boolean, complete: boolean, agree: boolean) {
  const args = [+ordinary, +checked, +complete, +agree] as const;
  return rt.call(({fn}) => {
    if (fn.face_route === fn.review_face_route) throw new Error('Missing independent publication route');
    const code = receiptWord('face_route', fn.face_route(...args), fn.review_face_route(...args));
    if (code > 2) throw new Error('Invalid publication command');
    return code as 0 | 1 | 2;
  }) ?? refuseLegacy('reduction.face_route');
}

export function rtFaceAuthority(marked: boolean, fixed: boolean, near: boolean, ranges: boolean,
    value: number, witness: number, lo: number, hi: number, lower: number, upper: number) {
  const args = [+marked, +fixed, +near, +ranges, value, witness, lo, hi, lower, upper] as const;
  return rt.call(({fn}) => {
    if (fn.face_authority === fn.review_face_authority) throw new Error('Missing independent face verification');
    const ok = receiptWord('face_authority', fn.face_authority(...args), fn.review_face_authority(...args));
    if (ok > 1) throw new Error('Invalid publication receipt');
    return ok === 1;
  }) ?? refuseLegacy('reduction.face_authority');
}

type Field = Pick<ScaleResult, 'value' | 'determined' | 'range' | 'indeterminateReason'>;

function agrees(field: Field, reference: Field | undefined) {
  if (!reference) return false;
  const right = reference.range?.optimal ?? reference.range;
  const near = reference.indeterminateReason === 'near-tie';
  const withheld = field.determined === false && field.range === undefined
    && field.indeterminateReason === 'numeric-range-unavailable';
  // A withheld interval makes no endpoint claim. Check only the proposed
  // value against the strict point or for membership in the strict face.
  // For membership, pass the checked bounds twice so Rattle tests
  // containment without attaching either bounds or receipts to the caller.
  const point = withheld ? reference.determined || near : field.determined;
  const left = withheld && !point ? right : field.range;
  return rtFaceAuthority(point, reference.determined, near,
    !!left && !!right && (withheld || field.indeterminateReason === 'multiple-solutions')
      && reference.indeterminateReason === 'multiple-solutions',
    field.value, reference.value, left?.min ?? NaN, left?.max ?? NaN, right?.min ?? NaN, right?.max ?? NaN);
}

// The exact view can omit a certified zero temporary outlet. Match it
// only to the corresponding retained activity identity, never by index.
// The other arrays belong to the same graph in the same query order.
function matchesReport(report: Pick<SolveResult,'edges'|'scales'|'externals'|'breakpointSupplyFlows'>,
    checked: SolveResult) {
  if (checked.edges.length !== report.edges.length || checked.scales.length !== report.scales.length
      || (checked.breakpointSupplyFlows?.length ?? 0) !== (report.breakpointSupplyFlows?.length ?? 0)) return false;
  if (!report.scales.every((s,i) => {
    const c = checked.scales[i];
    return c.driver === s.driver && c.recipe === s.recipe && agrees(s,c);
  })) return false;
  if (!report.edges.every((e,i) => {
    const c = checked.edges[i];
    return c.driver === e.driver && c.material === e.material && c.dir === e.dir && agrees(e,c)
      && (e.materialFlow ? !!c.materialFlow && agrees(e.materialFlow.input,c.materialFlow.input)
        && agrees(e.materialFlow.output,c.materialFlow.output) : !c.materialFlow);
  })) return false;
  const outlets = new Map(checked.externals.map(e => [e.material,e]));
  if (outlets.size !== checked.externals.length) return false;
  for (const e of report.externals) {
    const c = outlets.get(e.material);
    if (c) {
      if (e.fixed !== c.fixed || !agrees(e,c)) return false;
      outlets.delete(e.material);
    } else if (!checked.activitySpills?.includes(e.material) || !agrees(e,{determined:true,value:0})) return false;
  }
  return !outlets.size && (report.breakpointSupplyFlows ?? []).every((f,i) => {
    const c = checked.breakpointSupplyFlows?.[i];
    return c?.id === f.id && agrees(f,c);
  });
}

export function rtReviewPublication(ordinary: boolean,
    report: Pick<SolveResult,'edges'|'scales'|'externals'|'breakpointSupplyFlows'>,
    certify: () => SolveResult): SolveResult | undefined {
  const start = rtFaceRoute(ordinary,false,false,false);
  if (start === 0) return;
  if (start !== 1) return refuseLegacy('reduction.face_route');
  const checked = certify();
  const complete = checked.status !== 'conflict' && checked.verification?.complete === true;
  const finish = rtFaceRoute(ordinary,true,complete,complete && matchesReport(report,checked));
  if (finish === 2) return checked;
  if (finish !== 0) return refuseLegacy('reduction.face_route');
}

type Form = { slope: bigint; offset: bigint };
type Coefficients = { a: bigint; b: bigint; c: bigint };

const axisWords = Array.from({ length: 65 }, (_,i) => BigInt(i));
const projectionStorage = kernelScratch(() => ({ words: new BigInt64Array(256) }));
const unwritten = -(1n << 63n);

/** Submit every original term exactly once. Slot zero is (0,D), so
 * linear and constant terms use the same D² scale as mixed products.
 * Null selects the existing wide Rattle program before a call. Missing
 * or damaged receipts never become zeros or a proof of infeasibility. */
export function rtAffineProjection(forms: readonly Form[], d: bigint,
    polys: readonly Polynomial[]): Coefficients[] | null | undefined {
  if (!Array.isArray(forms) || forms.length > 64 || typeof d !== 'bigint' || d <= 0n ||
      !Array.isArray(polys) || polys.length > 528) return;
  const width = forms.length + 1, rows = polys.length;
  let factor = d, weight = 0n, longest = 1, terms = 0;
  const abs = (v: bigint) => v < 0n ? -v : v;
  for (const f of forms) {
    if (!f || typeof f.slope !== 'bigint' || typeof f.offset !== 'bigint') return;
    if (abs(f.slope) > factor) factor = abs(f.slope);
    if (abs(f.offset) > factor) factor = abs(f.offset);
  }
  const column = (i: number) => Number.isInteger(i) && i >= -1 && i < forms.length;
  const valid = (t: Polynomial[number]) => Array.isArray(t) && t.length === 3 &&
    typeof t[0] === 'bigint' && column(t[1]) && column(t[2]);
  for (const p of polys) {
    if (!Array.isArray(p) || (terms += p.length) > 8192) return;
    longest = Math.max(longest,p.length);
    for (const t of p) {
      if (!valid(t)) return;
      if (abs(t[0]) > weight) weight = abs(t[0]);
    }
  }
  // At most two cross products per term. Reserve a sign bit and
  // enough high bits for every intermediate sum, even before cancellation.
  if (2 * factor.toString(2).length + weight.toString(2).length + 1 + (32 - Math.clz32(longest - 1)) > 63)
    return null;
  if (!rt.enabled) return;
  return rt.call(({ fn, workspace, memory }) => {
    const ti = 2 * width, si = ti + 3 * terms, oi = si + 2 * rows, size = oi + 3 * rows;
    const { ptr, buffer } = workspace(8 * size);
    // A single snapshot per execution domain. No staged operand can be
    // overwritten by a nested repair, thermal or ordering calculation.
    const storage = projectionStorage();
    if (storage.words.length < size) storage.words = new BigInt64Array(size);
    const data = storage.words;
    data[0] = 0n;
    data[1] = d;
    for (let i = 1; i < width; i++) {
      data[2*i] = forms[i-1].slope;
      data[2*i+1] = forms[i-1].offset;
    }
    let at = 0;
    for (let j = 0; j < rows; j++) {
      data[si+2*j] = BigInt(at);
      data[si+2*j+1] = BigInt(polys[j].length);
      for (const [k,x,y] of polys[j]) {
        data[ti+3*at] = k;
        data[ti+3*at+1] = axisWords[x+1];
        data[ti+3*at+2] = axisWords[y+1];
        at++;
      }
    }
    if (at !== terms) return;
    data.fill(unwritten,oi,size);
    new BigInt64Array(buffer,Number(ptr),size).set(data.subarray(0,size));
    const args = [ptr,BigInt(width),ptr+BigInt(8*ti),BigInt(terms),
      ptr+BigInt(8*si),BigInt(rows),ptr+BigInt(8*oi),BigInt(rows)] as const;
    // Compare exact bits, including high words. A growth can replace
    // memory.buffer after either export, even when growing by zero.
    const words = new Uint32Array(data.buffer);
    function intact(count: number) {
      const live = new Uint32Array(memory.buffer,Number(ptr),2*count);
      for (let i = 0; i < live.length; i++) if (live[i] !== words[i]) return false;
      return true;
    }
    if (fn.affine_project === fn.review_affine_project || fn.affine_project(...args) !== 1 ||
        !intact(oi)) throw new Error('Invalid affine projection');
    data.set(new BigInt64Array(memory.buffer,Number(ptr)+8*oi,3*rows),oi);
    for (let i = oi; i < size; i++) if (data[i] === unwritten) throw new Error('Missing affine coefficient');
    if (fn.review_affine_project(...args) !== 1 || !intact(size))
      throw new Error('Invalid reverse affine projection');
    // Bind the two passes to the original request, including the host
    // arrays if a nested operation changed one of the polynomial rows.
    if (forms.length + 1 !== width || polys.length !== rows) return;
    for (let i = 1; i < width; i++) {
      if (forms[i-1].slope !== data[2*i] || forms[i-1].offset !== data[2*i+1]) return;
    }
    at = 0;
    for (let j = 0; j < rows; j++) {
      if (!Array.isArray(polys[j]) || BigInt(polys[j].length) !== data[si+2*j+1]) return;
      for (const term of polys[j]) {
        if (!valid(term)) return;
        const [k,x,y] = term;
        if (k !== data[ti+3*at] || axisWords[x+1] !== data[ti+3*at+1] ||
            axisWords[y+1] !== data[ti+3*at+2]) return;
        at++;
      }
    }
    return Array.from({ length: rows }, (_,i) => ({
      a: data[oi+3*i], b: data[oi+3*i+1], c: data[oi+3*i+2],
    }));
  });
}
