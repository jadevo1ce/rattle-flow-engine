import { receiptWords } from './replayReceipt';
import { fuseInteger, multiplyInteger } from './extendedInteger';
import { chargePlan, fundedTotal } from './certcontrol';
import { wordCheck } from './wordcheck';
import * as exactInt from './replayInteger';
import { rationalFromIntegers, rationalGcd, rationalParts, type SourceRational } from './replayRational';
import { mixedRightSides, type MixedRhs } from './mixedLocks';
import { decodedUnits, shiftDyadics } from './dyads';
import { priceIndex } from './certbatch';
import { mixedGrid } from './mixedgrid';
import { rattleOnly, scopeToken, refuseLegacy } from './execution';
import { scaleFactors } from './limbdiv';
import { limbGrid } from './limbgcd';
import { limbMul, multiplySourceRows } from './limbmul';
import { scaleWideSourceRow } from './sourceWide';
import { optionalFraction } from './strictRational';
import { wasm } from './radixcheck.generated';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';
import { limbCross } from './limbcross';
import { limbDot } from './limbfuse';
import { slabCarry } from './slabcheck';

const rt = runtime('radixcheck', wasm, 65536,
  'witness_step', 'review_witness_step', 'witness_items', 'review_witness_items', 'radix_review');
const I64 = 1n << 63n, MIN64 = -I64;
const RADIX = 1 << 23, LIMIT = 1n << (32n * 23n);
const SMALL = BigInt(RADIX), NEGATIVE = -SMALL;
// Including the RHS, fewer than 256 products of magnitude < 2^1472.
// This bounds every prefix of the original dense equation as well.
const PREFIX = 1n << 1480n;
type Matrix = readonly (readonly bigint[])[];
type Solution = { numerators: readonly bigint[]; denominator: bigint };
type Budget = { operations: number; exhausted?: boolean };

let active = false;
let snapshot = new Int32Array(0);
// The active latch also owns the per-column digit offsets and the CSR ends.
const positions = new Uint32Array(193);
const sparseEnds = new Uint32Array(96);

/** Cheap dispatch hint for the LP. Inspect the common solution before
 * considering a second pass over the matrix after narrow verification. */
export function preferRadixBasis(matrix: Matrix, solution: Solution): boolean {
  if (active || !rt.enabled || !Array.isArray(matrix) || !solution) return false;
  const n = matrix.length, { numerators, denominator } = solution;
  if (n < 14 || n > 192 || !Array.isArray(numerators) || numerators.length !== n
    || typeof denominator !== 'bigint' || denominator <= 0n) return false;
  if (denominator >= I64) return true;
  for (let i = 0; i < n; i++) {
    const value = numerators[i];
    if (value < MIN64 || value >= I64) return true;
  }
  return false;
}

function invalid(): never {
  throw new Error('Invalid radix check receipt');
}

function width(magnitude: bigint) {
  if (magnitude < SMALL) return 1;
  if (magnitude < 1n << 46n) return 2;
  if (magnitude < 1n << 69n) return 3;
  return Math.ceil(magnitude.toString(2).length / 23);
}

// Low words first. Each 46-bit pair is represented exactly by a Number.
// The cleared destination supplies every unused high digit.
function digits(at: number, value: bigint, target = snapshot) {
  if (value > NEGATIVE && value < SMALL) {
    target[at] = Number(value);
    return;
  }
  const sign = value < 0n ? -1 : 1;
  let magnitude = sign < 0 ? -value : value;
  while (magnitude >= SMALL) {
    const chunk = Number(BigInt.asUintN(46, magnitude));
    target[at++] = sign * (chunk & (RADIX - 1));
    target[at++] = sign * Math.floor(chunk / RADIX);
    magnitude >>= 46n;
  }
  if (magnitude) target[at] = sign * Number(magnitude);
}

// Shared sparse layout for equations, price columns and separators.
// Repeated right factors use the same entry of x.
function pack(
  ends: Uint32Array, coefficients: bigint[], columns: number[], x: bigint[],
  aMax: bigint, bMax: bigint,
) {
  const n = ends.length;
  const wa = width(aMax), wb = width(bMax), terms = columns.length;
  const right = n + terms * wa, length = right + terms * wb;
  if (snapshot.length < length) snapshot = new Int32Array(Math.max(4096, length));
  snapshot.set(ends);
  snapshot.fill(0, n, length);
  const previous = x.length <= positions.length ? positions.fill(0) : new Uint32Array(x.length);
  for (let i = 0; i < terms; i++) {
    digits(n + i * wa, coefficients[i]);
    const j = columns[i], at = right + i * wb, prev = previous[j];
    if (prev) {
      for (let k = 0; k < wb; k++) snapshot[at + k] = snapshot[prev + k];
    } else {
      digits(at, x[j]);
      previous[j] = at;
    }
  }
  return { wa, wb, terms, right, length };
}

function verify(matrix: Matrix, rhs: readonly bigint[], solution: Solution, n: number) {
  const { numerators, denominator } = solution;
  if (!Array.isArray(numerators) || numerators.length !== n
    || typeof denominator !== 'bigint' || denominator <= 0n) return;
  const x: bigint[] = [];
  for (let j = 0; j < n; j++) {
    const v = numerators[j];
    if (typeof v !== 'bigint') return;
    x.push(v);
  }
  x.push(-denominator);

  // Recompute the signed equation using the original integers. Preserve
  // every nonzero product, including opposite terms. Only a zero factor
  // permits skipping a product with an otherwise unsupported operand.
  const coefficients: bigint[] = [], columns: number[] = [];
  const ends = new Uint32Array(n);
  let aMax = 0n, bMax = 0n, correct = true;
  for (let i = 0; i < n; i++) {
    const row = matrix[i], r = rhs[i];
    if (!Array.isArray(row) || row.length !== n || typeof r !== 'bigint') return;
    let sum = 0n;
    if (r) {
      const magnitude = r < 0n ? -r : r;
      if (magnitude >= LIMIT || denominator >= LIMIT) return;
      if (magnitude > aMax) aMax = magnitude;
      if (denominator > bMax) bMax = denominator;
      if (!rattleOnly) sum = -(r * denominator);
      coefficients.push(r);
      columns.push(n);
    }
    for (let j = 0; j < n; j++) {
      const a = row[j], b = x[j];
      if (typeof a !== 'bigint') return;
      if (!a || !b) continue;
      const ma = a < 0n ? -a : a, mb = b < 0n ? -b : b;
      if (ma > aMax) {
        if (ma >= LIMIT) return;
        aMax = ma;
      }
      if (mb > bMax) {
        if (mb >= LIMIT) return;
        bMax = mb;
      }
      if (!rattleOnly) sum += a * b;
      coefficients.push(a);
      columns.push(j);
    }
    ends[i] = columns.length;
    if (sum) correct = false;
  }

  return dispatch(ends, coefficients, columns, x, aMax, bMax, rattleOnly ? undefined : correct);
}

type Layout = ReturnType<typeof pack>;

function check(api: KernelApi, n: number, layout: Layout, correct: boolean, skip = 0) {
  const { fn, memory, workspace } = api;
  const { wa, wb, terms, right, length } = layout;
  const { ptr: start, buffer } = workspace(skip + length * 4);
  const ptr = start + BigInt(skip);
  new Int32Array(buffer, Number(ptr), length).set(snapshot.subarray(0, length));
  const code = fn.radix_check(ptr, BigInt(n), ptr + BigInt(4 * n), BigInt(terms * wa),
    ptr + BigInt(4 * right), BigInt(terms * wb), BigInt(wa), BigInt(wb));
  if (code !== Number(correct)) invalid();
  const after = new Int32Array(memory.buffer, Number(ptr), length);
  for (let i = 0; i < length; i++) if (after[i] !== snapshot[i]) invalid();
  return code === 1 ? true as const : undefined;
}

function dispatch(
  ends: Uint32Array, coefficients: bigint[], columns: number[], x: bigint[],
  aMax: bigint, bMax: bigint, correct: boolean | undefined, skipMismatch = false,
) {
  const n = ends.length;
  const layout = pack(ends, coefficients, columns, x, aMax, bMax);
  return rt.call(api => {
    if (correct === undefined) {
      // A bare success bit cannot establish a basis. Obtain the complete
      // residuals separately, then replay the untouched packet for equality.
      const values = readPrices(api, n, layout);
      if (!values) return;
      correct = values.every(v => v === 0n);
      // The mixed witness previously stopped on the first nonzero row.
      // Never ask radix_check for an affirmative vote on a known mismatch.
      if (skipMismatch && !correct) return;
    }
    return check(api, n, layout, correct);
  });
}

/** Charge the dense work once upon success. The caller's original verifier
 * handles all other cases, including the first failing equation. */
export function verifyRadixBasis(
  matrix: Matrix, rhs: readonly bigint[], solution: Solution, budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
): true | undefined {
  if (active || !rt.enabled || typeof maxMagnitude !== 'bigint' || maxMagnitude < PREFIX
    || !Array.isArray(matrix) || !Array.isArray(rhs) || !solution) return;
  const n = matrix.length;
  if (n < 1 || n > 192 || rhs.length !== n || fundedTotal(budget, n, n, maxOperations) === undefined) return;
  active = true;
  try {
    if (verify(matrix, rhs, solution, n)) {
      const total = fundedTotal(budget, n, n, maxOperations);
      if (total === undefined) return;
      budget.operations = total;
      return true;
    }
  } finally {
    active = false;
  }
}

// At most 193 products, with at most 32 digit pairs in each product
// contributing to a single coefficient. 193 * 32 * 2^46 < 2^59.
const COEFFICIENT = 1n << 59n, MIN_COEFFICIENT = -COEFFICIENT;

function price(
  matrix: Matrix, columns: readonly number[], costs: readonly bigint[] | undefined,
  solution: Solution, n: number, jobs: number,
) {
  const { numerators, denominator } = solution;
  if (!Array.isArray(numerators) || numerators.length !== n
    || typeof denominator !== 'bigint' || denominator <= 0n) return;
  const x: bigint[] = [], rows: Matrix[number][] = [];
  let maxColumn = Infinity;
  for (let i = 0; i < n; i++) {
    const value = numerators[i], row = matrix[i];
    if (typeof value !== 'bigint' || !Array.isArray(row)) return;
    maxColumn = Math.min(maxColumn, row.length);
    x.push(-value);
    rows.push(row);
  }
  x.push(denominator);

  const coefficients: bigint[] = [], indices: number[] = [];
  const expected: bigint[] | undefined = rattleOnly ? undefined : [], order: number[] = [];
  const indexed = priceIndex(matrix);
  const ends = new Uint32Array(jobs);
  let aMax = 0n, bMax = 0n;
  for (let i = 0; i < jobs; i++) {
    const column = columns[i], cost = costs ? costs[i] : 0n;
    if (!Number.isSafeInteger(column) || column < 0 || column >= maxColumn || typeof cost !== 'bigint') return;
    order.push(column);
    let sum = 0n;
    if (cost) {
      const magnitude = cost < 0n ? -cost : cost;
      if (magnitude >= LIMIT || denominator >= LIMIT) return;
      if (magnitude > aMax) aMax = magnitude;
      if (denominator > bMax) bMax = denominator;
      if (!rattleOnly) sum = cost * denominator;
      coefficients.push(cost);
      indices.push(n);
    }
    const live = indexed?.[column], count = live ? live.length : n;
    for (let k = 0; k < count; k++) {
      const j = live ? live[k] : k;
      const a = rows[j][column], b = x[j];
      if (typeof a !== 'bigint') return;
      if (!a || !b) continue;
      const ma = a < 0n ? -a : a, mb = b < 0n ? -b : b;
      if (ma >= LIMIT || mb >= LIMIT) return;
      if (ma > aMax) aMax = ma;
      if (mb > bMax) bMax = mb;
      if (!rattleOnly) sum += a * b;
      coefficients.push(a);
      indices.push(j);
    }
    expected?.push(sum);
    ends[i] = indices.length;
  }

  const layout = pack(ends, coefficients, indices, x, aMax, bMax);
  // Keep the original single-objective equality receipt while an extra
  // term fits. A full row has 193 products. For multiple jobs, avoid
  // repacking the whole tape from 64 live products onwards.
  const review = layout.wa + layout.wb + 1 > 32 || layout.terms >= (jobs === 1 ? 193 : 64)
    ? 'batch' : 'append';
  const values = rt.call(api => {
    const result = readPrices(api, jobs, layout, expected, review);
    if (!result || result.length !== jobs) return;
    if (rattleOnly) {
      const skip = priceBytes(layout, jobs);
      if (review === 'batch') reviewSums(api, jobs, layout, result, skip);
      else if (!auditPrices(api, ends, coefficients, indices, x, aMax, bMax, result, skip)) return;
    }
    return result;
  });
  if (values) return { order, values };
}

function priceBytes({ length, wa, wb }: Layout, jobs: number) {
  return ((4 * length + 7) & ~7) + 8 * jobs * (wa + wb - 1);
}

function readPrices(api: KernelApi, jobs: number, layout: Layout, expected?: bigint[], review?: 'batch' | 'append') {
  const { fn, memory, workspace } = api;
  const { wa, wb, terms, right, length } = layout;
  const span = wa + wb - 1, count = jobs * span;
  if (typeof fn.radix_price !== 'function') return;
  const offset = (4 * length + 7) & ~7;
  // Plain equality replays use the original packet. For a batch review
  // reserve only the proposed values after the uncarried output. Narrow
  // checks can still append one product per row to a separate packet.
  const reserve = !rattleOnly || !review ? 0 : review === 'batch' ? 4 * jobs * (span + 2)
    : 4 * (jobs + (terms + jobs) * (wa + wb + 1 + wb));
  const { ptr, buffer } = workspace(offset + 8 * count + reserve);
  const out = ptr + BigInt(offset);
  new Int32Array(buffer, Number(ptr), length).set(snapshot.subarray(0, length));
  new BigInt64Array(buffer, Number(out), count).fill(MIN64);
  const code = fn.radix_price(ptr, BigInt(jobs), ptr + BigInt(4 * jobs), BigInt(terms * wa),
    ptr + BigInt(4 * right), BigInt(terms * wb), BigInt(wa), BigInt(wb), out, BigInt(count));
  if (code !== 1) invalid();
  const after = new Int32Array(memory.buffer, Number(ptr), length);
  for (let i = 0; i < length; i++) if (after[i] !== snapshot[i]) invalid();

  // Keep the raw range test in front of either carry implementation.
  const words = new BigInt64Array(memory.buffer, Number(out), count);
  if (!expected) {
    for (let i = 0; i < count; i++)
      if (words[i] <= MIN_COEFFICIENT || words[i] >= COEFFICIENT) invalid();
    return slabCarry(words, span);
  }
  const result: bigint[] = [];
  for (let i = 0; i < jobs; i++) {
    let value = 0n;
    for (let j = span - 1; j >= 0; j--) {
      const word = words[i * span + j];
      if (word <= MIN_COEFFICIENT || word >= COEFFICIENT) invalid();
      value = (value << 23n) + word;
    }
    if (value !== expected[i]) invalid();
    result.push(value);
  }
  return result;
}

// Signed base-2^23 fields. Even 193 products fit in wa+wb+1 digits.
// Reuse the immutable source tape, never the uncarried output as input
// to its own checker. Compare the entire staged input after the call.
function reviewSums(api: KernelApi, jobs: number, layout: Layout, result: bigint[], skip?: number) {
  const { fn, memory, workspace } = api;
  const { wa, wb, terms, right, length } = layout;
  if (typeof fn.radix_review !== 'function' || fn.radix_review === fn.radix_price
    || fn.radix_review === fn.radix_check) invalid();
  const stride = wa + wb + 1, count = jobs * stride;
  const proposed = new Int32Array(count);
  for (let i = 0; i < jobs; i++) {
    const v = result[i], magnitude = v < 0n ? -v : v;
    // Test that the entire magnitude fits before writing any of its digits.
    if (magnitude >= PREFIX || BigInt.asUintN(23 * stride, magnitude) !== magnitude) invalid();
    digits(i * stride, v, proposed);
  }
  // Price already staged the source and its separate i64 output. A
  // separator instead stages the source in its own isolated workspace.
  const offset = skip ?? 4 * length;
  const { ptr, buffer } = workspace(offset + count * 4);
  if (skip === undefined) new Int32Array(buffer, Number(ptr), length).set(snapshot.subarray(0, length));
  const out = ptr + BigInt(offset);
  const staged = new Int32Array(buffer, Number(out), count);
  staged.set(proposed);
  const code = fn.radix_review(ptr, BigInt(jobs), ptr + BigInt(4 * jobs), BigInt(terms * wa),
    ptr + BigInt(4 * right), BigInt(terms * wb), BigInt(wa), BigInt(wb), out, BigInt(count));
  if (code !== 1 || buffer !== memory.buffer) invalid();
  const after = new Int32Array(buffer, Number(ptr), length);
  for (let i = 0; i < length; i++) if (after[i] !== snapshot[i]) invalid();
  for (let i = 0; i < count; i++) if (staged[i] !== proposed[i]) invalid();
}

// Keep every original ordered pair, including any opposite terms, and
// append (-proposal, 1). A zero proposal needs no extra term. Both empty
// columns and duplicate column requests have their own equation.
function auditPrices(
  api: KernelApi, ends: Uint32Array, coefficients: bigint[], indices: number[],
  x: bigint[], aMax: bigint, bMax: bigint, result: bigint[], skip: number,
) {
  const left: bigint[] = [], right: number[] = [];
  const proof = new Uint32Array(ends.length);
  const one = x.length;
  x.push(1n);
  for (let i = 0; i < ends.length; i++) {
    const start = i ? ends[i - 1] : 0, end = ends[i], value = result[i], magnitude = value < 0n ? -value : value;
    if (magnitude >= LIMIT || (value && end - start === 193)) invalid();
    for (let k = start; k < end; k++) {
      left.push(coefficients[k]);
      right.push(indices[k]);
    }
    if (value) {
      if (magnitude > aMax) aMax = magnitude;
      left.push(-value);
      right.push(one);
    }
    proof[i] = left.length;
  }
  const layout = pack(proof, left, right, x, aMax, bMax);
  return check(api, ends.length, layout, true, skip);
}

/** Price columns in their supplied order, with omitted costs denoting a
 * repair. The caller may stop at any prefix or spend more on ratio tests
 * between reads. Only a successful read debits one dense column. */
export function radixResiduals(
  matrix: Matrix, columns: readonly number[], costs: readonly bigint[] | undefined,
  solution: Solution, budget: Budget, maxOperations: number, maxMagnitude: bigint,
): ((column: number) => bigint | undefined) | undefined {
  if (active || !rt.enabled || typeof maxMagnitude !== 'bigint' || maxMagnitude < PREFIX
    || !Array.isArray(matrix) || !Array.isArray(columns) || !solution) return;
  const n = matrix.length, jobs = columns.length;
  if (n < 1 || n > 192 || jobs < 1 || jobs > 192
    || (costs !== undefined && (!Array.isArray(costs) || costs.length !== jobs))
    || fundedTotal(budget, n, jobs, maxOperations) === undefined) return;
  active = true;
  try {
    const plan = price(matrix, columns, costs, solution, n, jobs);
    if (!plan) return;
    const { order, values } = plan;
    let next = 0;
    return column => {
      if (next >= jobs || column !== order[next]) return;
      const total = fundedTotal(budget, n, 1, maxOperations);
      if (total === undefined) return;
      budget.operations = total;
      return values[next++];
    };
  } finally {
    active = false;
  }
}

/** Check a proposed separating vector against the original integer rows.
 * A declined proposal leaves the scalar verifier to charge each prefix,
 * including the precise operation which may exhaust its budget. */
export function radixSeparation(
  rows: Matrix, n: number, weights: readonly bigint[], budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
): boolean | undefined {
  return separate(rows, n, weights, budget, maxOperations, maxMagnitude, false);
}

/** Internal LP path. packedCertificateRows has already checked each
 * entry, so a zero-weight row needs no second scan of its coefficients. */
export function radixPackedSeparation(
  rows: Matrix, n: number, weights: readonly bigint[], budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
): boolean | undefined {
  return separate(rows, n, weights, budget, maxOperations, maxMagnitude, true);
}

// Compare the proposal to a second exact replay before asking the
// native step which column ends the packet. No budget is committed yet.
function separationSign(a: bigint[], indices: number[], x: bigint[], start: number, ma: bigint, mb: bigint) {
  const count = a.length - start;
  if (!count) return 0; // Empty RHS. Empty ordinary columns were skipped.
  if (count <= 2) {
    // sign(p*q + u*v) = sign(p*q - (-u)*v).
    const p = a[start], q = x[indices[start]];
    const u = count === 2 ? a[start + 1] : 0n, v = count === 2 ? x[indices[start + 1]] : 0n;
    const sign = limbCross(p, q, -u, v);
    if (sign === undefined) return;
    const value = exactInt.fuse(p, q, u, v);
    if (sign !== (value < 0n ? -1 : value > 0n ? 1 : 0)) return;
    return signWord(value);
  }
  // limbDot subtracts every product after the first. Reverse only the
  // proposed right operands, retaining the original separator tape.
  const reviewer = rattleOnly ? rt.isolated('dedicated', 'radix_review') : undefined;
  if (rattleOnly && !reviewer?.enabled) return;
  const right = [x[indices[start]]];
  for (let k = start + 1; k < a.length; k++) right.push(-x[indices[k]]);
  const left = a.slice(start);
  const dot = limbDot(left, right, PREFIX);
  if (dot === undefined) return;
  if (rattleOnly) {
    // Every pair here is live. Check this column in original order with
    // the original weights, independently of the signed prefix proposal.
    // A failed sign must stop numerical work before the next column.
    const layout = pack(Uint32Array.of(count), left, indices.slice(start), x, ma, mb);
    if (!reviewer?.call(api => {
      reviewSums(api, 1, layout, [dot]);
      return true;
    })) return;
  } else {
    let replay = 0n;
    for (let k = start; k < a.length; k++) replay = exactInt.fuse(replay, 1n, a[k], x[indices[k]]);
    if (dot !== replay) return;
  }
  return signWord(dot);
}

function separate(
  rows: Matrix, n: number, weights: readonly bigint[], budget: Budget,
  maxOperations: number, maxMagnitude: bigint, packed: boolean,
): boolean | undefined {
  if (active || !rt.enabled || typeof maxMagnitude !== 'bigint' || maxMagnitude < PREFIX
    || !Number.isSafeInteger(n) || n < 0 || n >= 0x7fff_ffff || !Array.isArray(rows) || !Array.isArray(weights)) return;
  active = true;
  try {
    const m = rows.length;
    if (m < 1 || m > 192 || weights.length !== m || fundedTotal(budget, 0, 1, maxOperations) === undefined) return;
    const initial = budget.operations;
    const used: Matrix[number][] = [], x: bigint[] = [];
    for (let i = 0; i < m; i++) {
      const row = rows[i], weight = weights[i];
      if (!Array.isArray(row) || row.length !== n + 2 || typeof weight !== 'bigint'
        || typeof row[n + 1] !== 'bigint') return;
      if (weight) {
        used.push(row);
        x.push(weight);
      } else if (!packed) {
        for (let j = 0; j <= n; j++) if (typeof row[j] !== 'bigint') return;
      }
    }

    // RHS first. Keep it even when empty, since its test is strictly
    // positive. Empty ordinary columns always pass and have zero cost.
    const ends = new Uint32Array(Math.min(n + 1, 192));
    const coefficients: bigint[] = [], indices: number[] = [];
    let aMax = 0n, bMax = 0n, jobs = 0, expected = 1;
    for (let j = n; j >= 0; j--) {
      const start = indices.length;
      let columnA = 0n, columnB = 0n;
      for (let i = 0; i < used.length; i++) {
        const a = used[i][j];
        if (typeof a !== 'bigint') return;
        if (!a) continue;
        const b = x[i], ma = a < 0n ? -a : a, mb = b < 0n ? -b : b;
        if (ma >= LIMIT || mb >= LIMIT) return;
        if (ma > columnA) columnA = ma;
        if (mb > columnB) columnB = mb;
        coefficients.push(a);
        indices.push(i);
      }
      if (j !== n && indices.length === start) continue;
      if (jobs === ends.length || indices.length > maxOperations - initial) return;
      if (columnA > aMax) aMax = columnA;
      if (columnB > bMax) bMax = columnB;
      const sign = separationSign(coefficients, indices, x, start, columnA, columnB);
      if (sign === undefined) return;
      ends[jobs++] = indices.length;
      // Empty ordinary columns are omitted only from the packet. Use
      // the source cursor here, not the compacted job number.
      if (rattleOnly ? witnessStep(0,n,n-j+1,0,sign).action === 0 : (j === n) !== (sign === 2)) {
        expected = jobs + 1; // ABI returns 2 + zero-based first bad job.
        // The remaining cells need only pass the public type check.
        for (const row of used) for (let k = 0; k < j; k++) if (typeof row[k] !== 'bigint') return;
        break;
      }
    }

    // Each prefix contains at most 192 products below 2^1472, so
    // PREFIX also covers cancellation within a failing column.
    if (fundedTotal(budget, indices.length, 1, maxOperations) === undefined || budget.operations !== initial) return;
    const { wa, wb, terms, right, length } = pack(ends.subarray(0, jobs), coefficients, indices, x, aMax, bMax);
    const result = rt.call(({ fn, memory, workspace }) => {
      if (typeof fn.radix_separator !== 'function') return;
      const { ptr, buffer } = workspace(length * 4);
      new Int32Array(buffer, Number(ptr), length).set(snapshot.subarray(0, length));
      const code = fn.radix_separator(ptr, BigInt(jobs), ptr + BigInt(4 * jobs), BigInt(terms * wa),
        ptr + BigInt(4 * right), BigInt(terms * wb), BigInt(wa), BigInt(wb));
      const after = new Int32Array(memory.buffer, Number(ptr), length);
      for (let i = 0; i < length; i++) if (after[i] !== snapshot[i]) invalid();
      if (code === 0) return;
      if (code !== expected) invalid();
      return code === 1;
    });
    if (result === undefined || budget.operations !== initial) return;
    const total = fundedTotal(budget, terms, 1, maxOperations);
    if (total === undefined) return;
    if (terms) budget.operations = total;
    return result;
  } finally {
    active = false;
  }
}

// The original map predates branch slack columns. Re-read the locks on
// the actual staged rows, allowing only the zeros appended by extendMixedRow.
function sameLocks(current: MixedRhs, locks: MixedRhs) {
  if (current.size !== locks.size) return;
  for (const [i, row] of current) {
    const lock = locks.get(i);
    if (!lock || row.numerator !== lock.numerator || row.denominator !== lock.denominator
      || row.cost.numerator !== lock.cost.numerator || row.cost.denominator !== lock.cost.denominator
      || !!row.wide !== !!lock.wide) return;
    if (!row.wide) continue;
    if (!lock.wide || lock.wide.length > row.wide.length || row.numerator || row.denominator !== 1n) return;
    for (let j = 0; j < row.wide.length; j++) {
      const v = row.wide[j];
      if (v <= -LIMIT || v >= LIMIT || v !== (j < lock.wide.length ? lock.wide[j] : 0n)) return;
    }
  }
  return true;
}

let equations = new Float64Array(0);

// Replay the internal mixed witness on the original, pre-presolve equations.
// This is a second check, independent of the LP basis and its row scaling.
export function verifyMixedRows(
  rows: number[][], rhs: number[], points: { numerator: bigint; denominator: bigint }[],
  locks: MixedRhs,
): true | undefined {
  if (active || !rt.enabled || !Array.isArray(rows) || !Array.isArray(rhs) || !Array.isArray(points)) return;
  const n = points.length, m = rows.length;
  if (n < 1 || n > 192 || m < 1 || m > 192 || rhs.length !== m) return;
  active = true;
  try {
    // D and each row scale R are positive and below 2^736. The original
    // rational prefixes have denominators dividing D*R, and at most
    // 193 products of magnitude < 2^1472 in those units. This keeps
    // the old cross-cancellations, sums and gcds inside their budgets.
    const source = mixedRightSides(rows, rhs);
    if (!sameLocks(source, locks)) return;
    const nums: bigint[] = [], den: bigint[] = [];
    for (let j = 0; j < n; j++) {
      const p = points[j];
      const a = p?.numerator, b = p?.denominator;
      if (typeof a !== 'bigint' || typeof b !== 'bigint'
        || a < 0n || a >= LIMIT || b >= LIMIT || b <= 0n) return;
      nums.push(a);
      den.push(b);
    }

    // Include only active products, keeping the order of the coordinates.
    // Wide locks already have whole coefficients and an exact zero RHS.
    const values: number[] = [], indices: number[] = [];
    const stops = new Uint32Array(m), ends = new Uint32Array(m);
    const length = m * (n + 1);
    if (equations.length < length) equations = new Float64Array(length);
    for (let i = 0, pos = 0; i < m; i++) {
      const row = rows[i], lock = source.get(i);
      if (!Array.isArray(row) || row.length !== n || !Number.isFinite(rhs[i])) return;
      equations[pos++] = rhs[i];
      for (let j = 0; j < n; j++) {
        const a = row[j];
        equations[pos++] = a;
        if (!Number.isFinite(a)) return;
        if (a === 0 || !nums[j]) continue;
        if (!lock?.wide) values.push(a);
        indices.push(j);
      }
      if (lock ? lock.numerator : rhs[i]) {
        if (!lock) values.push(rhs[i]);
        indices.push(n);
      }
      ends[i] = indices.length;
      stops[i] = values.length;
    }
    // Snapshot all source cells before the first arithmetic call. Scaling
    // by a positive integer preserves the support used to pack the rows.
    const grid = rattleOnly && den.some(b => b !== den[0]) ? mixedGrid(nums, den) : undefined;
    const coordinates = grid ?? checkedGrid(nums, den, true);
    if (!coordinates) return;
    const { d, x } = coordinates;
    let bMax = d;
    for (const v of x) {
      if (v >= LIMIT) return;
      if (v > bMax) bMax = v;
    }
    x.push(-d);
    const packed = decodedUnits(values, stops);
    if (!packed) return;
    // Each pair holds the row multiplier and the exact locked RHS, if
    // any. The unlocked RHS was already part of the decoded row.
    const factors: bigint[] = [], units: number[] = [];
    for (let i = 0; i < m; i++) {
      const lock = source.get(i), exponent = packed.exponents[i];
      factors.push(lock?.denominator ?? 1n, lock?.numerator ?? 0n);
      units.push(exponent, exponent);
    }
    const aligned = shiftDyadics(factors, new Array(factors.length).fill(0), units);
    if (!aligned) return;
    let aMax = 0n;
    const coefficients: bigint[] = [];
    for (let i = 0, t = 0, at = 0; i < m; i++) {
      const lock = source.get(i);
      if (aligned[2 * i] >= LIMIT) return;
      // Each ordinary lock has one positive multiplier for the whole
      // active prefix. A wide lock is already in original integer units.
      if (lock && !lock.wide && lock.denominator !== 1n &&
          !scaleLock(packed.integers, t, stops[i], lock.denominator)) return;
      let sum = 0n;
      for (; at < ends[i]; at++) {
        const j = indices[at];
        const v = !lock ? packed.integers[t++]
          : j === n ? aligned[2 * i + 1]
          : lock.wide ? lock.wide[j] : packed.integers[t++];
        const a = v < 0n ? -v : v;
        if (a >= LIMIT) return;
        if (a > aMax) aMax = a;
        coefficients.push(v);
        if (!rattleOnly) sum += v * x[j];
      }
      if (sum || t !== stops[i]) return;
    }
    if (!dispatch(ends, coefficients, indices, x, aMax, bMax, rattleOnly ? undefined : true, true)) return;

    // A successful batch belongs only to the values actually staged.
    if (rows.length !== m || rhs.length !== m || points.length !== n
      || !sameLocks(source, locks) || !sameLocks(mixedRightSides(rows, rhs), source)) return;
    for (let j = 0; j < n; j++) {
      if (points[j]?.numerator !== nums[j] || points[j].denominator !== den[j]) return;
    }
    for (let i = 0, pos = 0; i < m; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length !== n || !Object.is(equations[pos++], rhs[i])) return;
      for (let j = 0; j < n; j++) if (!Object.is(equations[pos++], row[j])) return;
    }
    return true;
  } catch {
    // A stale lock or malformed input cannot establish the witness.
    return;
  } finally {
    active = false;
  }
}

// Both batches are optional. If a receipt is absent the caller can still
// use its independent exact fold. No partial result escapes this module.
function gridProduct(a: bigint, b: bigint) {
  if (!rattleOnly) return a * b;
  if (a === 1n) return b;
  if (b === 1n) return a;
  const product = limbMul(a, b);
  if (product !== undefined && wordCheck(a,b,0n,0n,product) === true) return product;
}

function gridDenominator(den: readonly bigint[]) {
  if (rattleOnly) return limbGrid(den);
  let d = 1n;
  for (const b of den) {
    if (b === 1n || d === b || d % b === 0n) continue;
    if (d === 1n) d = b;
    else {
      const g = rationalGcd(d, b);
      if (!g || g < 0n || d % g || b % g) return;
      d *= b / g;
    }
    if (d >= LIMIT) return;
  }
  return d;
}

function gridCoordinates(nums: bigint[], den: bigint[], d: bigint) {
  if (den.every(b => b === d)) return nums.slice();
  if (!rattleOnly) return nums.map((a, k) => a * (d / den[k]));
  return scaleWideSourceRow(nums.map((numerator, k) => ({ numerator, denominator: den[k] })), d);
}

// Adjacent LP stages often alternate two points. Keep only the checked
// denominator and scaled coordinates for an identical ordered input.
// No locks, coefficients, residuals or charged LP work are reused.
type Coordinates = { mixed: boolean; d: bigint; nums: bigint[]; den: bigint[]; x: bigint[] };
const recent: Coordinates[] = [];
let coordinateScope: symbol | undefined, coordinateEpoch = 0;

function checkedGrid(nums: bigint[], den: bigint[], mixed: boolean) {
  const n = nums.length;
  const token = rattleOnly && n >= 8 && n <= 48 ? scopeToken() : undefined;
  const epoch = kernelFailureEpoch();
  if (token) {
    if (coordinateScope !== token || coordinateEpoch !== epoch) {
      recent.length = 0;
      coordinateScope = token;
      coordinateEpoch = epoch;
    }
    for (const item of recent) {
      if (item.mixed !== mixed || item.nums.length !== n) continue;
      let i = 0;
      while (i < n && item.nums[i] === nums[i] && item.den[i] === den[i]) i++;
      if (i === n) return { d: item.d, x: item.x.slice() };
    }
  }
  const d = gridDenominator(den);
  if (!d) return;
  const x = mixed ? mixedCoordinates(nums, den, d) : gridCoordinates(nums, den, d);
  if (!x) return;
  if (token && d > 1n && active && coordinateScope === token && scopeToken() === token
      && coordinateEpoch === epoch && kernelFailureEpoch() === epoch
      && x.length === n && x.every(v => v >= 0n && v < LIMIT)) {
    // In particular, never retain the array to which the caller appends -d.
    if (recent.length === 2) recent.shift();
    recent.push({ mixed, d, nums: nums.slice(), den: den.slice(), x: x.slice() });
  }
  return { d, x };
}

// D has already been certified for every denominator, even the zeros.
// No arithmetic is needed when the value is zero, n/d=1 or d=D.
function mixedCoordinates(nums: bigint[], den: bigint[], d: bigint) {
  if (!rattleOnly || nums.length < 16) return gridCoordinates(nums, den, d);
  const ns: bigint[] = [], ds: bigint[] = [], indices: number[] = [];
  let peak = d;
  const x = nums.slice();
  for (let j = 0; j < x.length; j++) {
    const a = nums[j], b = den[j];
    if (!a || b === d) continue;
    if (a === b) x[j] = d;
    else {
      if (a > peak) peak = a;
      ns.push(a); ds.push(b);
      indices.push(j);
    }
  }
  if (!ns.length) return x;
  const width = Math.ceil(peak.toString(16).length / 8);
  const factors = scaleFactors(d, ds, width);
  if (!factors) return;
  const scaled = multiplySourceRows(ns, ds, d, factors, width);
  if (!scaled) return;
  for (let k = 0; k < scaled.length; k++) x[indices[k]] = scaled[k];
  return x;
}

// The vector here is private decode output. One damaged row invalidates
// the entire proposal. The independent multiplier checks signed products
// against the original integers before any entry can be used.
function scaleLock(values: bigint[], start: number, end: number, multiplier: bigint) {
  if (!rattleOnly || end - start < 4) {
    for (let i = start; i < end; i++) {
      const scaled = gridProduct(values[i], multiplier);
      if (scaled === undefined) return false;
      values[i] = scaled;
    }
    return true;
  }
  const row = values.slice(start, end).map(numerator => ({ numerator, denominator: 1n }));
  const scaled = scaleWideSourceRow(row, multiplier);
  if (!scaled) return false;
  for (let k = 0; k < scaled.length; k++) values[start + k] = scaled[k];
  return true;
}

// Only frozen data fields are stable between the Wasm calls and
// publication. Decline accessors without invoking them on a trial read.
function data(object: object, key: string | number) {
  const field = Object.getOwnPropertyDescriptor(object, key);
  return field && Object.hasOwn(field, 'value') ? field.value : undefined;
}

/** An internal numeric objective, without a source override or wide lock.
 * All live products must be positive. With at least two of them, the
 * old fold cannot end by copying an unreduced unit-price input verbatim. */
export function radixObjective(
  cost: readonly number[], at: readonly (SourceRational | undefined)[],
): SourceRational | undefined {
  if (active || !rt.enabled || !Array.isArray(cost) || !Array.isArray(at)) return;
  const n = cost.length;
  if (n < 4 || n > 192 || at.length !== n) return;
  active = true;
  try {
    const prices = new Array<number>(n);
    const values = new Array<SourceRational | undefined>(n);
    const live: number[] = [], terms: number[] = [];
    let subunit = false;
    for (let i = 0; i < n; i++) {
      const q: number = data(cost, i);
      if (!Number.isFinite(q)) return;
      prices[i] = q;
      if (!q) continue;
      const v: SourceRational | undefined = data(at, i);
      if (!v || !Object.isFrozen(v)) return;
      const numerator = data(v, 'numerator'), denominator = data(v, 'denominator');
      if (typeof numerator !== 'string' || typeof denominator !== 'string') return;
      values[i] = v;
      if (numerator === '0' && denominator === '1') continue;
      if (q < 0) return;
      if (q < 1) subunit = true;
      live.push(i);
      terms.push(q);
    }
    if (!subunit || live.length < 4) return;
    // The decoded row unit is minimal. The dyadic gate therefore requires
    // precisely one or more active terms with a reduced exponent below -52.
    const packed = decodedUnits(terms, new Uint32Array([live.length]));
    if (!packed) return;
    const r = shiftDyadics([1n], [0], packed.exponents)?.[0];
    if (r === undefined || r >= LIMIT || r < (1n << 53n)) return;

    const nums: bigint[] = [], den: bigint[] = [];
    for (const i of live) {
      const parsed = rationalParts(values[i]!);
      if (!parsed) return;
      const { numerator: a, denominator: b } = parsed;
      if (a <= 0n || a >= LIMIT || b <= 0n || b >= LIMIT) return;
      nums.push(a);
      den.push(b);
    }
    const grid = checkedGrid(nums, den, false);
    if (!grid) return;
    const { d, x } = grid;

    // Every original prefix has denominator dividing D*R < 2^1472,
    // with at most 192 products of magnitude < 2^1472 in those units.
    // Thus the old reductions and gcds stay within their original limits.
    const matrix: bigint[][] = [];
    for (let k = 0; k < live.length; k++) {
      const v = x[k], c = packed.integers[k];
      if (v <= 0n || v >= LIMIT || c <= 0n || c >= LIMIT) return;
      matrix.push([c]);
    }
    // The omitted linear cost gives -sum(C*X). price rechecks the
    // signed result against the integers and the entire packed input.
    // Like the original objective fold, this consumes no LP ledger.
    const row = price(matrix, [0], undefined, { numerators: x, denominator: d }, x.length, 1);
    if (!row) return;
    const num = -row.values[0];
    if (num <= 0n || num >= PREFIX) return;
    const denominator = gridProduct(d, r);
    if (!denominator) return;
    const answer = rattleOnly ? optionalFraction(num, denominator) : rationalFromIntegers(num, denominator);
    if (!answer || cost.length !== n || at.length !== n) return;
    for (let i = 0; i < n; i++) {
      if (!Object.is(prices[i], data(cost, i)) || (prices[i] && values[i] !== data(at, i))) return;
    }
    return answer;
  } catch {
    return;
  } finally {
    active = false;
  }
}

/** The already charged sparse solve presents validated CSR rows. Pack
 * A*x - b*d without densifying, including repeated empty rows. Only a
 * width decision made before invoking the kernel permits a wider panel. */
export function verifySparseRadix(
  { end, index, values }: import('./exactbasis').BasisEntries,
  rhs: readonly bigint[], { numerators, denominator }: Solution,
): true | 'wide' | undefined {
  if (active || !rt.enabled) return;
  const n = end.length;
  if (!n || n > 96 || rhs.length !== n || numerators.length !== n || denominator <= 0n) return;
  active = true;
  try {
    const x = [...numerators, -denominator];
    const ends = sparseEnds.subarray(0, n), coefficients: bigint[] = [], columns: number[] = [];
    let aMax = 0n, bMax = 0n;
    for (let i = 0, k = 0; i < n; i++) {
      for (; k < end[i]; k++) {
        const j = index[k], b = x[j];
        if (!b) continue;
        const a = values[k], ma = a < 0n ? -a : a, mb = b < 0n ? -b : b;
        if (ma > aMax) aMax = ma;
        if (mb > bMax) bMax = mb;
        coefficients.push(a);
        columns.push(j);
      }
      const r = rhs[i];
      if (r) {
        const mr = r < 0n ? -r : r;
        if (mr > aMax) aMax = mr;
        if (denominator > bMax) bMax = denominator;
        coefficients.push(r);
        columns.push(n);
      }
      ends[i] = columns.length;
    }
    if (aMax >= LIMIT || bMax >= LIMIT) return 'wide';
    // Require both the complete residual and the independent zero test.
    return dispatch(ends, coefficients, columns, x, aMax, bMax, undefined);
  } finally {
    active = false;
  }
}

// The optional packed accelerator may already be retired. The original
// source audit has its own failure latch, independent of that proposal.
// A failed witness instruction blocks publication, including when a
// caller catches the exception before the scope boundary.
const witnessMode = () => rt.failed ? 'recovery' : 'dedicated';
const signWord = (x: bigint) => x === 0n ? 0 : x < 0n ? 1 : 2;

function witnessStep(mode: number, size: number, step: number, cut: number, sign: number) {
  const args = [mode,size,step,cut,sign] as const;
  const channel = witnessMode();
  return rt.isolated(channel,'witness_step')?.call(({fn}) => {
    const answer = fn.witness_step(...args);
    const replay = rt.isolated(channel,'review_witness_step')?.call(api =>
      api.fn.review_witness_step(...args));
    const [action,axis,side] = receiptWords('witness step',3,answer,replay);
    if (action > 4 || axis > size || side > 2) return invalid();
    return { action,axis,side };
  }) ?? refuseLegacy('lp.witnessStep');
}

// The two lists are written in different Wasm memories from the same
// original flags. Exact order matters: a skipped cancellation could
// hide a failing prefix, and moving it could alter the shared ledger.
function witnessItems(flags: Uint32Array) {
  const n = flags.length;
  function stage(api: KernelApi, review: boolean) {
    const { ptr,buffer } = api.workspace(8*n);
    const data = new Uint32Array(buffer,Number(ptr),2*n);
    data.set(flags);
    data.fill(0xffff_ffff,n);
    const args = [ptr,BigInt(n),ptr+BigInt(4*n),BigInt(n)] as const;
    const count = review ? api.fn.review_witness_items(...args) : api.fn.witness_items(...args);
    if (typeof count !== 'number' || !Number.isInteger(count) || Object.is(count,-0)
        || count < 0 || count > n || api.memory.buffer !== buffer) return invalid();
    for (let i=0; i<n; i++) if (data[i] !== flags[i]) return invalid();
    return data.slice(n,n+count);
  }
  const channel = witnessMode();
  return rt.isolated(channel,'witness_items')?.call(api => {
    const order = stage(api,false);
    const replay = rt.isolated(channel,'review_witness_items')?.call(peer => stage(peer,true));
    if (!replay || order.length !== replay.length) return invalid();
    for (let i=0; i<order.length; i++)
      if (order[i] !== replay[i] || order[i] >= n) return invalid();
    return order;
  }) ?? refuseLegacy('lp.witnessItems');
}

type Debit = { budget: Budget; maxOperations: number; maxMagnitude: bigint };

// Ordered coordinates are the native instruction stream. Work is paid
// after every nonzero product, including the first over-budget one.
// The eliminated free row uses the same extended operations as the
// recovered coordinate it supplies. Other rows consume replay receipts.
function witnessDot(row: readonly bigint[], values: readonly bigint[], seed: bigint,
    kind: 'separation' | 'ordinary' | 'free' | 'direction', debit?: Debit) {
  const extended = kind === 'free' || kind === 'direction';
  let value = seed;
  const flags = new Uint32Array(values.length);
  for (let i=0; i<values.length; i++)
    flags[i] = Number(row[i] !== 0n) | (Number(values[i] !== 0n) << 1);
  for (const i of witnessItems(flags)) {
    value = extended ? fuseInteger(value,1n,kind === 'free' ? -row[i] : row[i],values[i])
      : exactInt.fuse(value,1n,row[i],kind === 'ordinary' ? -values[i] : values[i]);
    if (debit) {
      const {budget,maxOperations,maxMagnitude} = debit;
      const charge = chargePlan(budget.operations,maxOperations,1);
      budget.operations = charge.total;
      if (!charge.funded || value <= -maxMagnitude || value >= maxMagnitude) {
        budget.exhausted = true;
        return;
      }
    }
  }
  return value;
}

// Callers already checked all coordinates, including the shape.
// The free pair needs the negative dot of its homogeneous equation.
// A direct replay bypasses the radix and limb-dot proposal packets.
export function witnessDirection(row: readonly bigint[], values: readonly bigint[], negate = false) {
  if (!rattleOnly) {
    let value = 0n;
    for (let i=0; i<values.length; i++) if (row[i] && values[i])
      value = fuseInteger(value,1n,negate ? -row[i] : row[i],values[i]);
    return value;
  }
  return witnessDot(row,values,0n,negate ? 'free' : 'direction') ?? refuseLegacy('lp.witnessItems');
}

/** Last original-row Farkas check. Even after a failed proposal the RHS
 * and every ordinary column must be accepted in their original order.
 * The artificial column at n+1 is never part of a separating vector.
 */
export function auditPackedSeparation(
  rows: Matrix, n: number, weights: readonly bigint[], budget: Budget, maxOperations: number, maxMagnitude: bigint,
): boolean {
  if (!Number.isSafeInteger(n) || n < 0 || n >= 0x7fff_ffff || rows.length !== weights.length
      || typeof maxMagnitude !== 'bigint' || maxMagnitude <= 0n || budget.exhausted) return false;
  for (let i=0; i<rows.length; i++)
    if (rows[i]?.length !== n+2 || typeof weights[i] !== 'bigint') return false;
  if (!rattleOnly) {
    for (let j=n; j>=0; --j) {
      let dot = 0n;
      for (let i=0; i<rows.length; i++) if (weights[i] && rows[i][j]) {
        dot += weights[i] * rows[i][j];
        if (++budget.operations > maxOperations || dot <= -maxMagnitude || dot >= maxMagnitude) {
          budget.exhausted = true;
          return false;
        }
      }
      if (j === n ? dot <= 0n : dot > 0n) return false;
    }
    return true;
  }
  const debit = {budget,maxOperations,maxMagnitude};
  const column = new Array<bigint>(rows.length);
  let sign = 0;
  for (let k=0; k<=n+1; k++) {
    const {action,axis} = witnessStep(0,n,k,0,sign);
    if (action === 0) return false;
    if (action === 1) return true;
    if (action !== 2) return refuseLegacy('lp.witnessStep');
    for (let i=0; i<rows.length; i++) {
      const x = weights[i] ? rows[i][axis] : 0n;
      if (typeof x !== 'bigint') return false;
      column[i] = x;
    }
    const value = witnessDot(column,weights,0n,'separation',debit);
    if (value === undefined) return false;
    sign = signWord(value);
  }
  return refuseLegacy('lp.witnessStep');
}

// A valid ordinary point returns 0. An eliminated free pair returns
// the side determined by the residual, 1 for u or 2 for v. The full
// point stays provisional until every other source row has closed.
export function witnessPoint(
  rows: Matrix, rhs: readonly bigint[], values: readonly bigint[], d: bigint, cut = rows.length,
): 0 | 1 | 2 | undefined {
  const m = rows.length;
  if (rhs.length !== m || m >= 0x7fff_ffff || !Number.isInteger(cut) || cut < 0 || cut > m
      || typeof d !== 'bigint' || d <= 0n) return;
  for (const v of values) if (typeof v !== 'bigint' || v < 0n) return;
  for (let i=0; i<m; i++) {
    const row = rows[i];
    if (!row || row.length !== values.length || typeof rhs[i] !== 'bigint') return;
    for (const a of row) if (typeof a !== 'bigint') return;
  }
  let side: 0 | 1 | 2 = 0;
  if (!rattleOnly) {
    for (let i=0; i<m; i++) {
      let r = d * rhs[i];
      for (let j=0; j<values.length; j++) r -= rows[i][j]*values[j];
      if (i === cut) side = r < 0n ? 2 : 1;
      else if (r) return;
    }
    return side;
  }
  let sign = 0;
  for (let k=0; k<=m; k++) {
    const command = witnessStep(1,m,k,cut,sign);
    if (command.side === 1 || command.side === 2) side = command.side;
    if (command.action === 0) return;
    if (command.action === 1) return side;
    const free = command.action === 4, i = command.axis;
    if (!free && command.action !== 3) return refuseLegacy('lp.witnessStep');
    const seed = free ? multiplyInteger(d,rhs[i]) : exactInt.mul(d,rhs[i]);
    const value = witnessDot(rows[i],values,seed,free ? 'free' : 'ordinary');
    if (value === undefined) return;
    sign = signWord(value);
  }
  return refuseLegacy('lp.witnessStep');
}

export function witnessSide(value: bigint): 1 | 2 {
  if (!rattleOnly) return value < 0n ? 2 : 1;
  const {action,side} = witnessStep(2,0,0,0,signWord(value));
  if (action === 1 && (side === 1 || side === 2)) return side;
  return refuseLegacy('lp.witnessStep');
}
