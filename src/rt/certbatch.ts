import { wasm } from './certbatch.generated';
import { fundedTotal as quote, priceStorage } from './certcontrol';
import { receiptWord, receiptWords } from './replayReceipt';
import { runtime } from './runtime';
import { rattleOnly } from './execution';

const rt = runtime('certbatch', wasm);
const I64 = 1n << 63n, MIN64 = -I64;
const I128 = 1n << 127n, MIN128 = -I128;
// Including the RHS, every prefix has at most 193 products of magnitude
// at most 2^126. This also bounds the original sum before RHS subtraction.
const PREFIX_LIMIT = 1n << 134n;
type Matrix = readonly (readonly bigint[])[];
type Solution = { numerators: readonly bigint[]; denominator: bigint };
type Budget = { operations: number; exhausted?: boolean };

type PriceIndex = readonly (readonly number[])[];
const indices = new WeakMap<Matrix, PriceIndex>();

// Only this constructor can associate an index with a matrix. Each cell
// starts at zero and can be written once, strictly in row-major order.
// Freeze both views before publishing either. An arbitrary input matrix,
// even a copy of a registered one, still follows the full dense scan.
export function createPriceMatrix(m: number, n: number) {
  const layout = priceStorage(m,n);
  if (!layout) return;
  const matrix = new Array<bigint[]>(m);
  for (let i = 0; i < m; i++) matrix[i] = new Array<bigint>(n).fill(0n);
  const columns = layout === 2 ? new Array<number[]>(n) : undefined;
  if (columns) for (let j = 0; j < n; j++) columns[j] = [];
  let open = true, last = -1;
  return {
    set(i: number, j: number, value: bigint) {
      if (!open) return;
      if (!Number.isSafeInteger(i) || i < 0 || i >= m || !Number.isSafeInteger(j) || j < 0 || j >= n
        || typeof value !== 'bigint' || i * n + j <= last) {
        open = false;
        return;
      }
      last = i * n + j;
      if (value) {
        matrix[i][j] = value;
        columns?.[j].push(i || 0);
      }
    },
    finish() {
      if (!open) return;
      open = false;
      for (const row of matrix) Object.freeze(row);
      Object.freeze(matrix);
      if (columns) {
        for (const col of columns) Object.freeze(col);
        indices.set(matrix, Object.freeze(columns));
      }
      return matrix;
    },
  };
}

export function priceIndex(matrix: Matrix): PriceIndex | undefined {
  return indices.get(matrix);
}

// A snapshot belongs to this synchronous call only. A returned reader
// owns its values and never retains a view into either staging buffer.
let scratch = new ArrayBuffer(0);
let active = false;
export const certBatchEnabled = () => !active && rt.enabled;

/** The original dense verifier is cheaper for small or dense systems.
 * Sample four rows of this LP-owned matrix before packing a sparse proof.
 * This dispatch hint has no bearing on whether an equation is accepted. */
export function preferBatchBasis(matrix: Matrix, solution: Solution) {
  const n = matrix.length;
  if (n > 0xffff_ffff || !certBatchEnabled()) return false;
  return rt.call(({fn, workspace, memory}) => {
    const [width, a, b, c] = receiptWords('sample_rows', 4, fn.sample_rows(n), fn.review_sample_rows(n));
    if (!width || width !== n) return false;
    const { ptr, buffer } = workspace(16 * width);
    const flags = new Uint32Array(buffer, Number(ptr), 4 * width);
    let at = 0;
    for (const i of [0, a, b, c]) {
      const row = matrix[i];
      for (let j = 0; j < width; j++) {
        flags[at++] = Number(!!row[j]) | (Number(!!solution.numerators[j]) << 1);
      }
    }
    const args = [ptr, BigInt(at), width] as const;
    const original = flags.slice();
    const code = fn.prefer_batch(...args);
    if (buffer !== memory.buffer || !original.every((v,i) => v === flags[i])) return invalid();
    return receiptWord('prefer_batch', code, fn.review_prefer_batch(...args)) === 1;
  }) ?? false;
}

function invalid(): never {
  throw new Error('Invalid certificate batch receipt');
}

function run(
  matrix: Matrix, columns: readonly number[] | undefined, costs: readonly bigint[] | undefined,
  solution: Solution, budget: Budget, limit: number, magnitude: bigint, auditOnly = false,
) {
  if (!certBatchEnabled()) return;
  active = true;
  try {
    return execute(matrix, columns, costs, solution, budget, limit, magnitude, auditOnly);
  } finally {
    active = false;
  }
}

// With no columns, the jobs are basis equations in row order. Otherwise
// each job is a selected column, with its cost at the same list position.
function execute(
  matrix: Matrix, columns: readonly number[] | undefined, costs: readonly bigint[] | undefined,
  solution: Solution, budget: Budget, limit: number, magnitude: bigint, auditOnly = false,
) {
  if (typeof magnitude !== 'bigint' || magnitude < PREFIX_LIMIT
    || !Array.isArray(matrix) || !solution) return;
  const n = matrix.length, jobs = columns ? columns.length : n;
  const { numerators, denominator } = solution;
  if (!n || n > 192 || !jobs || jobs > 4096 || n * jobs > 100_000
    || quote(budget, n, jobs, limit) === undefined
    || !Array.isArray(numerators) || numerators.length !== n
    || typeof denominator !== 'bigint' || denominator <= 0n
    || (costs !== undefined && (!Array.isArray(costs) || costs.length !== jobs))) return;
  const rows: Matrix[number][] = [], x: bigint[] = [];
  let width = Infinity;
  for (let i = 0; i < n; i++) {
    const row = matrix[i], value = numerators[i];
    if (!Array.isArray(row) || (!columns && row.length !== n) || typeof value !== 'bigint') return;
    width = Math.min(width, row.length);
    rows.push(row);
    x.push(value);
  }
  const order: number[] = [];
  const indexed = columns && priceIndex(matrix);
  // One i128 expected value and one (cost, scale) pair per job, then
  // up to n products per job. Send only the live prefix to the kernel.
  const capacity = 2 * jobs * (2 + n), size = 8 * capacity + 4 * jobs;
  if (scratch.byteLength < size) scratch = new ArrayBuffer(Math.max(65536, 2 ** Math.ceil(Math.log2(size))));
  const packed = new BigInt64Array(scratch, 0, capacity);
  const ends = new Uint32Array(scratch, capacity * 8, jobs);
  let overflow = false, nonzero = false, used = 4 * jobs;
  for (let i = 0; i < jobs; i++) {
    const index = columns ? columns[i] : i;
    if (!Number.isSafeInteger(index) || index < 0 || index >= width) return;
    if (columns) order.push(index);
    const cost = costs ? costs[i] : 0n;
    const scale = cost === 0n ? 0n : denominator;
    if (typeof cost !== 'bigint' || cost < MIN64 || cost >= I64 || scale >= I64) return;
    packed[2 * (jobs + i)] = cost;
    packed[2 * (jobs + i) + 1] = scale;
    // The strict audit scans the original packed factors in signed i128.
    // Dropping a zero product changes neither a prefix nor overflow.
    let sum = rattleOnly ? 0n : cost * scale;
    const live = indexed?.[index], count = live ? live.length : n;
    for (let k = 0; k < count; k++) {
      const j = live ? live[k] : k;
      const a = columns ? rows[j][index] : rows[i][j], b = x[j];
      if (typeof a !== 'bigint') return;
      if (!a || !b) continue;
      // The signed round trip rejects any truncation before dispatch.
      packed[used] = a;
      packed[used + 1] = b;
      if (packed[used] !== a || packed[used + 1] !== b) return;
      used += 2;
      if (!rattleOnly) {
        sum -= a * b;
        if (sum < MIN128 || sum >= I128) overflow = true;
      }
    }
    if (!rattleOnly) {
      if (sum) nonzero = true;
      packed[2 * i] = sum;
      packed[2 * i + 1] = sum >> 64n;
    }
    ends[i] = used / 2 - 2 * jobs;
  }
  const result = rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(15 + 4 * jobs + 8 * used);
    const out = (ptr + 15n) & -16n;
    const costsAt = Number(out) + jobs * 16, termsAt = costsAt + jobs * 16;
    const endsAt = Number(out) + used * 8, count = BigInt(jobs);
    new Uint32Array(buffer, endsAt, jobs).set(ends);
    // Poison each output word with its complement to detect partial writes.
    const copy = new Uint32Array(scratch, 0, used * 2);
    let input = new Uint32Array(buffer, Number(out), used * 2);
    input.set(copy);
    if (rattleOnly) {
      if (typeof fn.slab_rows !== 'function') return;
      // Compute a separate expected packet without the proposal's i64
      // fast paths. Check every factor before resetting the output area.
      input.fill(0x55555555, 0, 4 * jobs);
      const audit = fn.slab_rows(BigInt(endsAt), count, BigInt(costsAt), count,
        BigInt(termsAt), BigInt(ends[jobs - 1]), out, count);
      if (audit !== 0 && audit !== 1) invalid();
      input = new Uint32Array(memory.buffer, Number(out), used * 2);
      const stops = new Uint32Array(memory.buffer, endsAt, jobs);
      for (let i = 0; i < jobs; i++) if (stops[i] !== ends[i]) invalid();
      for (let i = 4 * jobs; i < copy.length; i++) if (input[i] !== copy[i]) invalid();
      overflow = audit === 0;
      copy.set(input.subarray(0, 4 * jobs));
      if (!columns && !overflow) {
        const clean = receiptWord('zero_rows', fn.zero_rows(out, count), fn.review_zero_rows(out, count));
        if (memory.buffer !== input.buffer || !copy.every((v,i) => input[i] === v)) return invalid();
        nonzero = clean !== 1;
      }
    }
    if (auditOnly) return overflow || nonzero ? undefined : [];
    for (let i = 0; i < 4 * jobs; i++) input[i] = ~copy[i];
    const code = fn.cert_batch(BigInt(endsAt), count, BigInt(costsAt), count,
      BigInt(termsAt), BigInt(ends[jobs - 1]), out, count);
    if (code !== (overflow ? 0 : 1)) invalid();
    const after = memory.buffer;
    const offsets = new Uint32Array(after, endsAt, jobs);
    const receipt = new Uint32Array(after, Number(out), used * 2);
    for (let i = 0; i < jobs; i++) if (offsets[i] !== ends[i]) invalid();
    // Overflow allows partially written output, never input mutation.
    for (let i = overflow ? 4 * jobs : 0; i < copy.length; i++) if (receipt[i] !== copy[i]) invalid();
    if (overflow) return;
    if (!columns) return nonzero ? undefined : [];
    const words = new BigInt64Array(after, Number(out), 2 * jobs);
    const values = new Array<bigint>(jobs);
    for (let i = 0; i < jobs; i++) {
      values[i] = (words[2 * i + 1] << 64n) | BigInt.asUintN(64, words[2 * i]);
    }
    return values;
  });
  if (result) return { n, order, result };
}

/** Secondary check only. The original exactbasis proposal and its ledger
 * stay with the caller. Never publish or debit on this flag alone. */
export function auditNarrowBasis(
  matrix: Matrix, rhs: readonly bigint[], solution: Solution, budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
) {
  if (!rattleOnly || !Array.isArray(rhs)) return;
  return !!run(matrix, undefined, rhs, solution, budget, maxOperations, maxMagnitude, true);
}

/** All equations must hold before charging. The original verifier handles
 * a rejected candidate, including its exact first-failure budget. */
export function verifyBatchBasis(
  matrix: Matrix, rhs: readonly bigint[], solution: Solution, budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
): true | undefined {
  if (!Array.isArray(rhs)) return;
  const plan = run(matrix, undefined, rhs, solution, budget, maxOperations, maxMagnitude);
  if (!plan) return;
  const total = quote(budget, plan.n, plan.n, maxOperations);
  if (total === undefined) return;
  budget.operations = total;
  return true;
}

/** Plan cost*d - column·numerators, with zero costs for a repair. Charge
 * only the consumed prefix. Ratio comparisons may spend additional budget
 * between calls, so the original single-column path remains available. */
export function batchResiduals(
  matrix: Matrix, columns: readonly number[], costs: readonly bigint[] | undefined,
  solution: Solution, budget: Budget, maxOperations: number, maxMagnitude: bigint,
): ((column: number) => bigint | undefined) | undefined {
  if (!Array.isArray(columns)) return;
  const plan = run(matrix, columns, costs, solution, budget, maxOperations, maxMagnitude);
  if (!plan) return;
  const { n, order, result } = plan;
  let next = 0;
  return column => {
    if (next >= order.length || column !== order[next]) return;
    const total = quote(budget, n, 1, maxOperations);
    if (total === undefined) return;
    budget.operations = total;
    return result[next++];
  };
}
