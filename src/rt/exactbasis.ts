import { denseFee, chargePlan, fundedTotal } from './certcontrol';
import { receiptWord, receiptWords } from './replayReceipt';
import { optionalCompare } from './extendedInteger';
import { wordCheck } from './wordcheck';
import { replaySparseSystem, type SparseOriginal } from './sparsecheck';
import { rationalGcd } from '../exact/rational';
import { wasm } from './exactbasis.generated';
import { batchTriples, limbDot, limbFuse } from './limbfuse';
import { auditNarrowBasis } from './certbatch';
import { divideTriples, limbDivRem, limbExactDivide } from './limbdiv';
import { limbMul } from './limbmul';
import { rattleOnly } from './execution';
import {
  batchContents, probeScale, restorePlan, scaleContent, scaleProduct, wideScaleContent, wideScaleProbe,
} from './scaleplan';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('exactbasis', wasm);
const MAX_ROWS = 192;
const STRIDE = MAX_ROWS + 1;
const MATRIX_WORDS = MAX_ROWS * STRIDE;
const WORD = BigInt64Array.BYTES_PER_ELEMENT;
const I64 = 1n << 63n;
// An older embedded module uses an 81-word matrix stride. Never pass
// it a 193-word matrix, including during an incremental rebuild.
const compatible = (api: KernelApi) => typeof api.fn.subtract_block === 'function';
type Solution = { numerators: bigint[]; denominator: bigint };
type Budget = { operations: number; exhausted?: boolean };

function stageMatrix(api: KernelApi, matrix: bigint[][], rhs: bigint[]) {
  const n = matrix.length;
  const { ptr, buffer } = api.workspace((MATRIX_WORDS + MAX_ROWS) * WORD);
  const input = new BigInt64Array(buffer, Number(ptr), MATRIX_WORDS);
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    // BigInt64Array would silently truncate a coefficient outside this range.
    for (let j = 0; j <= n; j++) {
      const value = j === n ? rhs[i] : row[j];
      if (typeof value !== 'bigint' || value < -I64 || value >= I64) return undefined;
      input[i * STRIDE + j] = value;
    }
  }
  const out = ptr + BigInt(MATRIX_WORDS * WORD);
  return { ptr, out };
}

// Per-call copy of nonzero entries, in row order. end[i] is the
// exclusive end of row i. Only the copy can be divided in place.
type Entries = { end: number[]; index: number[]; values: bigint[] };
export type BasisEntries = {
  readonly end: readonly number[];
  readonly index: readonly number[];
  readonly values: readonly bigint[];
};

function bareiss(api: KernelApi, matrix: Entries, rhs: bigint[], columns?: bigint[]): Solution | undefined {
  const n = rhs.length, { end, index, values } = matrix;
  const { ptr, buffer } = api.workspace((MATRIX_WORDS + MAX_ROWS) * WORD);
  const input = new BigInt64Array(buffer, Number(ptr), MATRIX_WORDS);
  for (let i = 0, k = 0; i < n; i++) {
    const offset = i * STRIDE;
    // Clear every live coefficient, including omitted sparse zeros.
    input.fill(0n, offset, offset + n);
    for (; k < end[i]; k++) {
      const j = index[k];
      const value = columns && columns[j] !== 1n ? unscale(values[k], columns[j]) : values[k];
      if (value === undefined || !fits(value)) return undefined;
      input[offset + j] = value;
    }
    const value = rhs[i];
    if (typeof value !== 'bigint' || !fits(value)) return undefined;
    input[offset + n] = value;
  }
  const out = ptr + BigInt(MATRIX_WORDS * WORD);
  const denominator = api.fn.solve(ptr, BigInt(n), out);
  if (typeof denominator !== 'bigint' || denominator <= 0n) return undefined;
  const numerators = Array.from(new BigInt64Array(api.memory.buffer, Number(out), n));
  return { denominator, numerators };
}

// This is a speculative solve. A missing scalar receipt must decline it
// without charging or poisoning a later independent wide solve.
function unscale(x: bigint, d: bigint) {
  if (!x || d === 1n) return x;
  if (x === d || x === -d) return x < 0n ? -1n : 1n;
  return rattleOnly ? limbExactDivide(x, d) : x / d;
}

function product(x: bigint, y: bigint) {
  if (!x || y === 1n) return x;
  if (!y || x === 1n) return y;
  if (!rattleOnly) return x * y;
  const z = limbMul(x, y);
  if (z !== undefined && wordCheck(x,y,0n,0n,z) === true) return z;
}

// Comparison mode preserves the earlier unbounded reference policy.
function comparisonDivisor(a: bigint, b: bigint) {
  if (b < 0n) b = -b;
  if (!b || a === b) return a;
  if (!a || b === 1n) return b;
  if (a === 1n) return a;
  return rationalGcd(a, b) ?? 1n;
}

function common(values: bigint[], seed = 0n, start = 0, end = values.length) {
  if (rattleOnly) {
    const g = scaleContent(values, seed, start, end);
    return g === undefined ? wideScaleContent(values, seed, start, end) : g ?? undefined;
  }
  // Any unit forces a unit factor, even if an earlier pair would exceed
  // the Euclidean work cap (which also discards the common factor).
  for (let k = start; k < end; k++) if (values[k] === 1n || values[k] === -1n) return 1n;
  let gcd = seed < 0n ? -seed : seed;
  for (let k = start; k < end && gcd !== 1n; k++) {
    const value = values[k];
    if (!value) continue;
    const d = comparisonDivisor(gcd, value);
    if (d === undefined) return;
    gcd = d;
  }
  return gcd || 1n;
}

// Remove only exact factors. Positive scaling keeps pivot choices. Each
// Bareiss entry is multiplied by the factors of its pivot rows and columns
// plus its current row and column. Its undivided numerator therefore gains
// at most the square of the total factor. Reserve 128 bits for the reduced
// intermediate so lp.ts's 16,384-bit limit cannot be bypassed.
const MAX_FACTOR = 1n << 8128n;

function determinantScale(factors: bigint[], h: bigint) {
  if (rattleOnly) return scaleProduct(factors,h);
  let factor = 1n;
  for (const value of factors) {
    const next = product(factor, value);
    if (next === undefined || next >= MAX_FACTOR) return;
    factor = next;
  }
  const full = product(factor, h);
  if (full !== undefined && full < MAX_FACTOR) return { factor, full };
}

function scaled(api: KernelApi, matrix: Entries, rhs: bigint[]): Solution | undefined {
  const n = rhs.length, { end, index, values } = matrix;
  const columns: bigint[] = [];
  const groups: bigint[][] = Array.from({ length: n }, () => []);
  const b = new Array<bigint>(n);
  for (let i = 0; i < n; i++) {
    const x = rhs[i];
    if (typeof x !== 'bigint') return;
    b[i] = x;
  }
  const rows = rattleOnly
    ? batchContents(end.map((hi, i) => values.slice(i ? end[i - 1] : 0, hi)), b) : undefined;
  if (rows === null) return;
  const factors: bigint[] = [];
  for (let i = 0, k = 0; i < n; i++) {
    const g = rows?.[i] ?? common(values, b[i], k, end[i]);
    if (g === undefined || (!rattleOnly && g >= MAX_FACTOR)) return;
    if (g !== 1n) factors.push(g);
    const reduced = unscale(b[i], g);
    if (reduced === undefined) return;
    b[i] = reduced;
    for (; k < end[i]; k++) {
      const j = index[k];
      const v = unscale(values[k], g);
      if (v === undefined) return;
      values[k] = v;
      groups[j].push(v);
    }
  }
  if (groups.some(group => !group.length)) return;
  const cols = rattleOnly ? batchContents(groups) : undefined;
  if (cols === null) return;
  for (let j = 0; j < n; j++) {
    const g = cols?.[j] ?? common(groups[j]);
    if (g === undefined || (!rattleOnly && g >= MAX_FACTOR)) return;
    columns.push(g);
    if (g !== 1n) factors.push(g);
  }
  const h = common(b);
  if (h === undefined || (!rattleOnly && h >= MAX_FACTOR)) return;
  // A delayed product has at most 128 factors, each below 2^63.
  // Otherwise enforce the full capacity bound before the reduced solve.
  const order = restorePlan(factors, h);
  if (!order) return;
  const early = order === 1 ? determinantScale(factors, h) : undefined;
  if (order === 1 && !early) return;
  if (h !== 1n) for (let i = 0; i < n; i++) {
    const v = unscale(b[i], h);
    if (v === undefined) return;
    b[i] = v;
  }
  const answer = bareiss(api, matrix, b, columns);
  if (!answer) return undefined;
  // Match the original determinant scale, including every unreduced tie.
  const done = early ?? determinantScale(factors, h);
  if (!done) return;
  const { factor, full } = done;
  const denominator = product(answer.denominator, factor);
  if (denominator === undefined) return;
  const numerators = answer.numerators;
  for (let j = 0; j < n; j++) {
    if (!numerators[j]) continue;
    const scale = unscale(full, columns[j]);
    if (scale === undefined) return;
    const v = product(numerators[j], scale);
    if (v === undefined) return;
    numerators[j] = v;
  }
  return { denominator, numerators };
}

// Three sparse signed radix rows, padded with the unused identity
// columns. Consume the checked snapshot, without rereading the matrix.
const CRAMER_BINS = 520;
const CRAMER_BYTES = (CRAMER_BINS + 1) * 4 * WORD;

// A signed high carry and disjoint unsigned 15-bit groups. As in encode(),
// three digits fit exactly in a Number. Skip only sign extension.
function unpackRadix(value: bigint, out: Uint16Array | Uint32Array, end: number, stride: number, lane: number) {
  if (value < -(1n << 47n) || value > 1n << 47n) throw new Error('Invalid basis carry');
  while (end % 3) {
    end--;
    value = (value << 15n) | BigInt(out[stride * end + lane]);
  }
  while (end) {
    end -= 3;
    const i = stride * end + lane;
    const group = (out[i] | (out[i + stride] << 15)) + out[i + 2 * stride] * 2 ** 30;
    if ((value === 0n && !group) || (value === -1n && group === 2 ** 45 - 1)) continue;
    value = (value << 45n) | BigInt(group);
  }
  return value;
}

function expanded(api: KernelApi, matrix: Entries, rhs: bigint[]): Solution | undefined {
  const n = rhs.length;
  const retry = receiptWord('basis_retry', api.fn.basis_retry(n), api.fn.review_basis_retry(n));
  if (!retry) return;
  if (retry !== 1) throw new Error('Invalid basis retry');
  const packed: number[] = [], starts = [0], cache = new Map<bigint, Encoded>();
  for (let i = 0, k = 0; i < 3; i++) {
    const values = [0n, 0n, 0n, rhs[i] ?? 0n];
    if (i >= n) values[i] = 1n;
    else for (; k < matrix.end[i]; k++) values[matrix.index[k]] = matrix.values[k];
    const digits: Int16Array[] = [];
    let width = 0;
    for (const value of values) {
      const part = encode(value, cache);
      if (!part) return;
      digits.push(part.digits);
      width = Math.max(width, part.digits.length);
    }
    for (let j = 0; j < width; j++) {
      const x = digits[0][j] || 0, y = digits[1][j] || 0;
      const z = digits[2][j] || 0, b = digits[3][j] || 0;
      if (x || y || z || b) packed.push(j, x, y, z, b);
    }
    starts.push(packed.length);
  }
  const { ptr, buffer } = api.workspace(CRAMER_BYTES + 2 * packed.length);
  const input = new Int16Array(buffer, Number(ptr) + CRAMER_BYTES, packed.length);
  input.set(packed);
  const row = (i: number) => [ptr + BigInt(CRAMER_BYTES + 2 * starts[i]),
    BigInt((starts[i + 1] - starts[i]) / 5)] as const;
  const args = [...row(0), ...row(1), ...row(2), ptr] as const;
  const intact = () => api.memory.buffer === buffer && input.every((v, i) => v === packed[i]);
  const out = new Uint32Array(buffer, Number(ptr), CRAMER_BYTES / 4);
  out.fill(0xaaaaaaaa);
  const first = api.fn.cramer_basis(...args);
  if (!intact()) throw new Error('Invalid Cramer input');
  if (typeof first !== 'number') throw new Error('Invalid Cramer packet');
  const count = first >>> 2, code = first & 3;
  if (first && (!code || !count || count > CRAMER_BINS)) throw new Error('Invalid Cramer size');
  const prior = out.slice(0, 8 * (count + 1));
  out.fill(0x55555555, 0, prior.length);
  receiptWord('cramer_basis', first, api.fn.review_cramer_basis(...args));
  if (!intact()) throw new Error('Invalid Cramer replay');
  if (!first) return;
  for (let i = 0; i < prior.length; i += 2) {
    if (prior[i] !== out[i] || prior[i + 1] !== out[i + 1])
      throw new Error('Inconsistent Cramer packet');
    if (i < 8 * count && (out[i] > 32767 || out[i + 1])) throw new Error('Invalid Cramer digit');
  }
  if (code === 1) return;

  // Four interleaved lanes, with one digit per 64-bit word.
  const top = new BigInt64Array(buffer, Number(ptr) + count * 4 * WORD, 4);
  const unpack = (lane: number) => unpackRadix(top[lane], out, count, 8, 2 * lane);
  const denominator = unpack(0);
  if (denominator <= 0n) throw new Error('Invalid normalized Cramer packet');
  return { denominator, numerators: Array.from({ length: n }, (_, j) => unpack(j + 1)) };
}

// Even an incomplete Euclidean reduction is a multiple of the true gcd.
// A skipped coefficient cannot make the bound on the common divisor smaller.
const FACTOR_PROBE = 1n << 256n;
function comparisonWitness(a: bigint, b: bigint) {
  if (b < 0n) b = -b;
  if (b >= FACTOR_PROBE || a === b) return a;
  if (a === 1n || b === 1n) return 1n;
  for (let k = 0; b && k < 32; k++) [a,b] = [b,a % b];
  return b || a;
}

// Both unscaled and scaled i64 paths must fit this same entry. The row
// divisor divides each original coefficient on its row. The subsequent
// column divisor likewise divides each original coefficient on its column.
function stillWide(matrix: bigint[][], i: number, j: number, value: bigint) {
  if (rattleOnly) return wideScaleProbe(matrix,i,j,value) ?? false;
  const x = value < 0n ? -value : value;
  if (x >= FACTOR_PROBE) return false;
  const limit = (value < 0n ? x - 1n : x) / I64; // -2^63 itself fits.
  const n = matrix.length, row = matrix[i];
  let r = x, c = x;
  for (let k = 0; k < n && r !== 1n; k++) {
    const v = row[k];
    if (k !== j && v && typeof v === 'bigint') {
      const next = comparisonWitness(r, v);
      if (next === undefined) return false;
      r = next;
    }
  }
  if (r > limit) return false;
  const bound = limit / r;
  for (let k = 0; k < n; k++) {
    const v = matrix[k]?.[j];
    if (k !== i && v && typeof v === 'bigint') {
      const next = comparisonWitness(c, v);
      if (next === undefined) return false;
      c = next;
      if (c <= bound) return true;
    }
  }
  return false;
}

// Mixed LP solves use a positive limit. Check every entry even when an i64
// decline is already certain. Zero is strictly inside any such limit.
function readBasis(matrix: bigint[][], rhs: bigint[], limit = 0n, old?: SparseOriginal) {
  const n = matrix.length, lower = -limit;
  let remaining = n >= 12 && n <= MAX_ROWS && rt.enabled ? 2 : 0, skip = false;
  const entries: Entries = { end: [], index: [], values: [] };
  const probes: number[] = [];
  for (let i = 0; i < n; i++) {
    const row = matrix[i];
    if (row?.length !== n || typeof rhs[i] !== 'bigint') return undefined;
    for (let j = 0; j < n; j++) {
      const value = row[j];
      if (typeof value !== 'bigint') return undefined;
      if (value !== 0n) {
        if (limit && (value <= lower || value >= limit)) return;
        if (remaining && (value < -I64 || value >= I64)) {
          remaining--;
          // A mixed solve needs every entry even on a width decline.
          // Probe that complete private snapshot, without rereading inputs.
          if (limit && rattleOnly) probes.push(i, entries.values.length);
          else if (stillWide(matrix, i, j, value)) {
            if (!limit) return; // Standalone solver, no sparse support to retain.
            skip = true;
            remaining = 0;
          }
        }
        entries.index.push(j);
        entries.values.push(value);
      }
    }
    entries.end.push(entries.values.length);
  }
  if (limit && rhs.some(v => v <= lower || v >= limit)) return;
  // The entire source has now passed the original shape and magnitude
  // checks. Only a complete match can skip the optional scaling probes.
  if (old && replaySparseSystem(old, { entries, rhs })) return { entries, skip: true, replayed: true };
  for (let p = 0; p < probes.length; p += 2) {
    const i = probes[p], k = probes[p + 1];
    if (probeScale(entries, i, k) ?? stillWide(matrix, i, entries.index[k], entries.values[k])) {
      skip = true;
      break;
    }
  }
  return { entries, skip };
}

// A prepared solve never accepts caller-supplied entries. Return the
// original nonzeros only after the i64 attempt, for the sparse fallback.
export function checkedBasis(
  matrix: bigint[][], rhs: bigint[], limit: bigint, budget: Budget, maxOperations: number, old?: SparseOriginal,
): { exact: Solution } | { entries: BasisEntries; replayed?: boolean } | undefined {
  if (limit <= 0n || matrix.length !== rhs.length) return;
  const checked = readBasis(matrix, rhs, limit, old);
  if (!checked) return;
  if (old && Object.hasOwn(checked, 'replayed') && checked.replayed) return checked;
  const exact = tryExact(matrix, rhs, budget, maxOperations, checked);
  return exact ? { exact } : { entries: checked.entries };
}

/**
 * Used after the LP input magnitude check and before the original BigInt solve.
 * The caller still verifies A*x = b*denominator against the untouched system.
 * Any unsupported shape, overflow, singularity or trap leaves the budget intact.
 */
export function solveExactBasis(
  matrix: bigint[][],
  rhs: bigint[],
  budget: Budget,
  maxOperations: number,
): Solution | undefined {
  return tryExact(matrix, rhs, budget, maxOperations);
}

function tryExact(matrix: bigint[][], rhs: bigint[], budget: Budget, maxOperations: number,
  checked?: NonNullable<ReturnType<typeof readBasis>>): Solution | undefined {
  const n = matrix.length;
  if (!rt.enabled || budget.exhausted || n > MAX_ROWS || rhs.length !== n
    || !Number.isSafeInteger(budget.operations) || budget.operations < 0
    || !Number.isSafeInteger(maxOperations)) return undefined;
  // Exactly the original elimination and back-substitution charges. In
  // particular, the last row's numerator is copied without charging a step.
  const price = denseFee(n);
  const start = budget.operations;
  const operations = fundedTotal(budget, price, 1, maxOperations);
  if (operations === undefined) return;
  const input = checked ?? readBasis(matrix, rhs);
  if (!input || input.skip) return;
  const { entries } = input;
  const result = rt.call(api => {
    if (!compatible(api)) return undefined;
    // Only scaled() mutates values. Never scale the fallback's copy.
    return bareiss(api, entries, rhs)
      ?? expanded(api, entries, rhs)
      ?? scaled(api, checked ? { ...entries, values: entries.values.slice() } : entries, rhs);
  });
  if (budget.operations !== start || budget.exhausted) return;
  if (result) budget.operations = operations;
  return result;
}

// The row buffer holds 80 live products plus one RHS. A later block
// continues in the same exact Rattle coefficient vector without narrowing.
const BLOCK = 80;
const BLOCK_STRIDE = BLOCK + 1;
const LIMBS = 1088;
const PACKED_BYTES = 2 * BLOCK_STRIDE * LIMBS * Int16Array.BYTES_PER_ELEMENT;
const COEFFICIENTS = 2 * LIMBS;
const MAX_DIGIT_VISITS = 4_194_304;
const MASK45 = (1n << 45n) - 1n;
const LIMB_LIMIT = 1n << BigInt(15 * LIMBS);
const I128_LIMIT = 1n << 127n;
const SMALL_ROW_LIMIT = 1n << 133n;

function fits(value: bigint) {
  return value >= -I64 && value < I64;
}

// integerizeSourceEquation includes the RHS after up to 512 coefficients.
const SOURCE_WORDS = 513;

/** Multiply each source fraction by the same positive common denominator.
 * Decline the complete row if any denominator, coefficient or RHS fails. */
export function scaleSourceRow(
  values: readonly { numerator: bigint; denominator: bigint }[], common: bigint,
): bigint[] | undefined {
  if (!rt.enabled || !Array.isArray(values) || typeof common !== 'bigint' || common <= 0n || !fits(common)) return;
  const n = values.length;
  if (!Number.isInteger(n) || n < 0 || n > SOURCE_WORDS) return;
  return rt.call(api => {
    if (typeof api.fn.scale_source_row !== 'function' || typeof api.fn.review_source_row !== 'function') return;
    const { ptr, buffer } = api.workspace(3 * SOURCE_WORDS * WORD);
    const input = new BigInt64Array(buffer, Number(ptr), 3 * SOURCE_WORDS);
    const saved = new Array<bigint>(2*n);
    for (let i = 0; i < n; i++) {
      const value = values[i];
      if (!value) return undefined;
      const { numerator, denominator } = value;
      if (typeof numerator !== 'bigint' || typeof denominator !== 'bigint'
        || !fits(numerator) || denominator <= 0n || denominator > common) return undefined;
      input[i] = saved[i] = numerator;
      input[SOURCE_WORDS + i] = saved[n+i] = denominator;
      // No valid positive factor can produce this value. A skipped
      // write must not reuse a correct result from the previous row.
      input[2 * SOURCE_WORDS + i] = numerator ? 0n : 1n;
    }
    const den = ptr + BigInt(SOURCE_WORDS * WORD);
    const out = den + BigInt(SOURCE_WORDS * WORD);
    if (api.fn.scale_source_row(ptr, den, common, BigInt(n), out) !== 1) return undefined;
    // Bind the proposal to its input, then audit the entire live prefix
    // in one independent cross-product pass. Memory may grow on either
    // call, and neither pass may rewrite a staged operand.
    if (values.length !== n) return;
    const proposed = api.memory.buffer === buffer ? input
      : new BigInt64Array(api.memory.buffer, Number(ptr), 3 * SOURCE_WORDS);
    const scaled = new Array<bigint>(n);
    for (let i = 0; i < n; i++) {
      if (proposed[i] !== saved[i] || proposed[SOURCE_WORDS + i] !== saved[n+i]) return;
      scaled[i] = proposed[2 * SOURCE_WORDS + i];
    }
    if (api.fn.review_source_row(ptr, den, common, BigInt(n), out) !== 1 || values.length !== n) return;
    const after = api.memory.buffer === proposed.buffer ? proposed
      : new BigInt64Array(api.memory.buffer, Number(ptr), 3 * SOURCE_WORDS);
    for (let i = 0; i < n; i++) {
      const a = saved[i], d = saved[n+i], term = values[i];
      if (after[i] !== a || after[SOURCE_WORDS + i] !== d || after[2 * SOURCE_WORDS + i] !== scaled[i]
          || !term || term.numerator !== a || term.denominator !== d) return;
    }
    return scaled;
  });
}

type Encoded = { digits: Int16Array; nonzero: number };
type Scratch = {
  left: bigint[];
  right: bigint[];
  digits?: Map<bigint, Encoded>;
  visits: number;
};

function scratch(): Scratch {
  return { left: [], right: [], visits: 0 };
}

// Repeated coefficients, numerators and the common denominator are frequent
// in sparse basis checks. Cache only within this verification, with bounded
// storage even when every nonzero is different.
function encode(value: bigint, cache: Map<bigint, Encoded>) {
  const found = cache.get(value);
  if (found) return found;
  const sign = value < 0n ? -1 : 1;
  let magnitude = value < 0n ? -value : value;
  if (magnitude >= LIMB_LIMIT) return undefined;
  const width = magnitude === 0n ? 0 : Math.ceil(magnitude.toString(2).length / 15);
  const digits = new Int16Array(width);
  // Three 15-bit digits fit in a Number. Only the low 30 bits use JS
  // bitwise operators, including when the high digit is nonzero.
  for (let i = 0; i < width; i += 3) {
    const chunk = Number(magnitude & MASK45);
    magnitude >>= 45n;
    digits[i] = sign * (chunk & 32767);
    if (i + 1 < width) digits[i + 1] = sign * ((chunk >>> 15) & 32767);
    if (i + 2 < width) digits[i + 2] = sign * Math.floor(chunk / 2 ** 30);
  }
  let nonzero = 0;
  for (const digit of digits) if (digit !== 0) nonzero++;
  const entry = { digits, nonzero };
  if (cache.size < 512) cache.set(value, entry);
  return entry;
}

function pack(
  words: Int16Array, base: number, values: bigint[], start: number, count: number,
  tail: bigint | undefined, cache: Map<bigint, Encoded>,
) {
  let width = 1, nonzero = 0;
  const terms = count + Number(tail !== undefined);
  const lengths = new Uint16Array(terms);
  for (let i = 0; i < terms; i++) {
    const slot = i === count ? BLOCK : i;
    const value = i === count ? tail! : values[start + i];
    const part = encode(value, cache);
    if (!part) return undefined;
    lengths[i] = part.digits.length;
    width = Math.max(width, part.digits.length);
    nonzero += part.nonzero;
    words.set(part.digits, (base + slot) * LIMBS);
  }
  for (let i = 0; i < terms; i++) {
    if (lengths[i] === width) continue;
    const offset = (base + (i === count ? BLOCK : i)) * LIMBS;
    words.fill(0, offset + lengths[i], offset + width);
  }
  return { width, nonzero };
}

// A zero factor deletes exactly one zero product, keeping all intervening
// partial sums unchanged. Budget charges still count every original entry.
function collect(
  state: Scratch, matrix: bigint[][], index: number, x: bigint[], column: boolean,
) {
  state.left.length = state.right.length = 0;
  const row = matrix[index];
  for (let j = 0; j < x.length; j++) {
    const value = column ? matrix[j]?.[index] : row[j];
    if (typeof value !== 'bigint' || typeof x[j] !== 'bigint') return false;
    if (value === 0n || x[j] === 0n) continue;
    state.left.push(value);
    state.right.push(x[j]);
  }
  return true;
}

type Kind = 1 | 2;
const equations = 1, columnPrice = 2;
const dot = { zero: 1, copy: 2, mul: 3, batch: 4, seed: 5, fuse: 6, product: 7, add: 8, rhs: 9, done: 10 };
const verdict = { rows: 1, audit: 2, replay: 3, accept: 4 };
type Magnitude = { bits: number; head: number; tail: number };
type Policy = Magnitude & {
  kind: Kind; mode: number; dense: number; jobs: number;
  start: number; total: number; denominator: bigint;
  lines?: Map<number, Line>;
};
type Line = { small: number; scale: bigint; action: number };

// Encode a positive limit once per distinct value, keeping the exact
// leading word. Even a product of two 32768-bit factors plus a carry
// needs fewer bits than the saturation sentinel.
const magnitudeSentinel = 1n << 65538n;
let cachedMagnitude: (Magnitude & { value: bigint }) | undefined;
function describeMagnitude(value: bigint) {
  if (value <= 0n) return { bits: 0, head: 0, tail: 0 };
  if (value >= magnitudeSentinel) value = magnitudeSentinel;
  if (cachedMagnitude?.value === value) return cachedMagnitude;
  const binary = value.toString(2);
  const head = Number.parseInt(binary.slice(0, 32).padEnd(32, '0'), 2);
  return cachedMagnitude = { value, bits: binary.length, head, tail: +binary.includes('1', 1) };
}

function comparisonPolicy(kind: Kind, n: number, den: bigint, limit: bigint) {
  if (den <= 0n) return 0;
  const small = limit >= SMALL_ROW_LIMIT;
  if (kind !== equations) return small ? 21 : 20;
  if (n > 0x7ffffff) return 0;
  return 16 * n + (n <= MAX_ROWS && limit > I128_LIMIT ? 8 : 0) + (small ? 3 : 1);
}

function usable(api: KernelApi, solution: Solution, size: number, budget: Budget, kind: Kind,
  limit: number, magnitude: bigint): Policy | undefined {
  const { denominator, numerators } = solution;
  if (!budget || budget.exhausted || numerators.length !== size || typeof denominator !== 'bigint'
    || typeof magnitude !== 'bigint' || size > 0xffff_ffff) return;
  const start = budget.operations;
  const { bits, head, tail } = rattleOnly ? describeMagnitude(magnitude) : { bits: 0, head: 0, tail: 0 };
  const sign = denominator < 0n ? 3 : denominator === 0n ? 0 : denominator === 1n ? 1 : 2;
  const word = rattleOnly ? receiptWord('basis_policy',
    api.fn.basis_policy(kind, size, sign, bits, tail), api.fn.review_basis_policy(kind, size, sign, bits, tail))
    : comparisonPolicy(kind, size, denominator, magnitude);
  if (!word) return;
  const jobs = word >>> 4, dense = (word >>> 3) & 1, mode = word & 7;
  if (!mode || mode > 5 || (dense && size > MAX_ROWS)) throw new Error('Invalid basis verification policy');
  const total = fundedTotal(budget, size, jobs, limit);
  if (total === undefined || budget.operations !== start) return;
  return { kind, bits, head, tail, mode, dense, jobs, start, total, denominator };
}

function settle(plan: Policy, solution: Solution, size: number, budget: Budget, limit: number) {
  if (solution.denominator !== plan.denominator || solution.numerators.length !== size
    || budget.operations !== plan.start) return false;
  const total = fundedTotal(budget, size, plan.jobs, limit);
  if (total !== plan.total || budget.operations !== plan.start || budget.exhausted) return false;
  budget.operations = total;
  return true;
}

function comparisonLine(mode: number, n: number, cost: bigint) {
  return +(n <= BLOCK && (mode === 3 || mode === 5)) + (cost ? 2 : 0);
}

function stageLine(api: KernelApi, plan: Policy, n: number, cost: bigint): Line {
  const live = +(cost !== 0n), unit = +(plan.denominator === 1n);
  // Mode and denominator are fixed for this one verification. Reuse only
  // a reviewed command with an identical (term count, RHS present) pair.
  // No row, dot result, visit count or operation debit is shared.
  const lines = rattleOnly && plan.kind === equations ? (plan.lines ??= new Map<number, Line>()) : undefined;
  const key = 2 * n + live;
  const prior = lines?.get(key);
  if (prior) return prior;
  const word = rattleOnly ? receiptWord('basis_line',
    api.fn.basis_line(plan.mode, n, live, unit), api.fn.review_basis_line(plan.mode, n, live, unit))
    : comparisonLine(plan.mode, n, cost);
  const small = word & 1, scale = word & 2, action = word >>> 2;
  if ((small && n > BLOCK) || (rattleOnly && (!action || action > dot.rhs)))
    throw new Error('Invalid basis row policy');
  const line = { small, scale: scale ? plan.denominator : 0n, action };
  if (lines && lines.size < 512) lines.set(key, line);
  return line;
}

function comparisonWindow(kind: Kind, n: number, start: number, count: number, a: number, b: number,
  nonzero: number, visits: number, extent: number, limit: bigint) {
  visits += (count + Number(start === 0)) * a + nonzero * b;
  extent = Math.max(extent, a + b - 1);
  if (visits > MAX_DIGIT_VISITS || (BigInt(n + 1) << BigInt(15 * (extent + 1))) > limit) return [0, 0, 0, 0];
  const op = start + count < n ? (start ? 3 : 2)
    : kind === equations ? (start ? 4 : 1) : (start ? 6 : 5);
  return [op, count, visits, extent];
}

// An equation needs only exact equality. A reduced cost or repair needs
// the full integer, including its unchanged determinant scale.
function evaluate(
  api: KernelApi, state: Scratch, cost: bigint, plan: Policy, line: Line, maxMagnitude: bigint,
): bigint | undefined {
  const { left, right } = state;
  const n = left.length;
  const { scale } = line;
  // At most 81 products, each of magnitude at most 2^126. This bound covers
  // every prefix of the original dot product, even before RHS subtraction.
  if (line.small && fits(cost) && fits(scale)
    && left.every(fits) && right.every(fits)) {
    const { ptr, buffer } = api.workspace(2 * BLOCK_STRIDE * WORD);
    const words = new BigInt64Array(buffer, Number(ptr), 2 * BLOCK_STRIDE);
    for (let i = 0; i < n; i++) {
      words[i] = left[i];
      words[BLOCK_STRIDE + i] = right[i];
    }
    words[BLOCK] = cost;
    words[BLOCK_STRIDE + BLOCK] = scale;
    const result = api.fn.residual64(ptr, BigInt(n));
    if (typeof result === 'bigint' && result !== -I64) return result;
  }

  const { ptr, buffer } = api.workspace(PACKED_BYTES + COEFFICIENTS * WORD);
  const out = ptr + BigInt(PACKED_BYTES);
  const cache = state.digits ??= new Map<bigint, Encoded>();
  let words = new Int16Array(buffer, Number(ptr), PACKED_BYTES / 2);
  let extent = 0;
  // The first block adds cost*scale even if there are no live terms.
  let start = 0;
  for (;;) {
    if (words.buffer !== api.memory.buffer) words = new Int16Array(api.memory.buffer, Number(ptr), PACKED_BYTES / 2);
    const count = Math.min(BLOCK, n - start);
    const a = pack(words, 0, left, start, count, start === 0 ? cost : undefined, cache);
    const b = pack(words, BLOCK_STRIDE, right, start, count, start === 0 ? scale : undefined, cache);
    if (!a || !b) return undefined;
    // The returned command determines the live prefix, cumulative visits,
    // whole-row bound and which projection consumes this block.
    const args = [plan.kind, n, start, a.width, b.width, a.nonzero, state.visits, extent,
      plan.bits, plan.head] as const;
    const [op, live, visits, high] = rattleOnly ? receiptWords('basis_window', 4,
      api.fn.basis_window(...args), api.fn.review_basis_window(...args))
      : comparisonWindow(plan.kind, n, start, count, a.width, b.width, a.nonzero, state.visits, extent, maxMagnitude);
    if (!op) return;
    if (op > 6 || live !== count || !high || high >= COEFFICIENTS || visits > MAX_DIGIT_VISITS)
      throw new Error('Invalid basis block');
    state.visits = visits;
    extent = high;
    const k = BigInt(live), small = BigInt(a.width), width = BigInt(b.width);
    if (op === 1) return api.fn.row_sign(ptr, k, small, width) === 1 ? 0n : undefined;
    const step = op === 2 || op === 5 ? api.fn.expand_row : api.fn.subtract_block;
    if (step(ptr, k, small, width, out) !== 1) return;
    if (op === 4) return api.fn.sign(out) === 1 ? 0n : undefined;
    if (op === 5 || op === 6) break;
    if (!live || start + live >= n) throw new Error('Invalid basis continuation');
    start += live;
  }
  if (rattleOnly) {
    // Reuse the now-dead input block for the normalized digits. The
    // coefficient vector at out remains disjoint. Independent replay
    // below still uses the original cost, denominator and column.
    if (typeof api.fn.normalize_residual !== 'function') return;
    const before = new Uint16Array(api.memory.buffer, Number(ptr), extent);
    before.fill(0xffff);
    const carry = api.fn.normalize_residual(out, BigInt(extent), ptr);
    if (carry === -I64) return;
    const digits = before.buffer === api.memory.buffer ? before
      : new Uint16Array(api.memory.buffer, Number(ptr), extent);
    if (typeof carry !== 'bigint' || digits.some(digit => digit >= 32768))
      throw new Error('Invalid basis residual');
    return unpackRadix(carry, digits, extent, 1, 0);
  }
  const coefficients = new BigInt64Array(api.memory.buffer, Number(out), extent);
  let value = 0n;
  for (let i = extent - 1; i >= 0; i--) value = (value << 15n) + coefficients[i];
  return value;
}

// Every operation is proposed by the replay kernel. Its operands come
// from the original matrix or a previous checked integer result, never
// the proposal's mutable memory. Only equal bit lengths need a full
// magnitude comparison. Batch dot already certifies every prefix.
function replayDot(api: KernelApi, state: Scratch, cost: bigint, line: Line, plan: Policy, limit: bigint) {
  const { left, right } = state, n = left.length, d = line.scale;
  let op = line.action, i = 0, sum = 0n, term = 0n;
  if (op === dot.zero) return 0n;
  if (op === dot.copy) return cost;
  for (;;) {
    let value: bigint | undefined;
    switch (op) {
      case dot.mul: value = limbMul(cost, d); break;
      case dot.batch: value = limbDot([cost, ...left], [d, ...right], limit); break;
      case dot.seed: value = d ? limbFuse(cost, d, 0n, 0n) : 0n; break;
      case dot.fuse: value = limbFuse(sum, 1n, -left[i], right[i]); break;
      case dot.product: value = limbMul(left[i], right[i]); break;
      case dot.add: value = limbFuse(sum, 1n, term, 1n); break;
      case dot.rhs: value = d ? limbMul(cost, d) : 0n; break;
      default: throw new Error('Invalid basis replay command');
    }
    let width = 0, order = 0;
    if (op === dot.rhs) order = value === sum ? 2 : 0;
    else if (op !== dot.batch && value !== undefined) {
      const magnitude = value < 0n ? -value : value;
      width = magnitude ? magnitude.toString(2).length : 0;
      if (width === plan.bits) {
        const comparison = optionalCompare(magnitude, limit);
        if (comparison !== undefined) order = comparison + 2;
      }
    }
    const present = +(value !== undefined);
    const [next, at] = receiptWords('basis_replay', 2,
      api.fn.basis_replay(op, n, i, present, plan.bits, width, order),
      api.fn.review_basis_replay(op, n, i, present, plan.bits, width, order));
    if (!next) return;
    if (at > n || at < i || (at === i && op === next)) throw new Error('Invalid basis replay cursor');
    if (next === dot.done) {
      if (at !== n || value === undefined) throw new Error('Incomplete basis replay');
      return op === dot.rhs ? 0n : value;
    }
    if (op === dot.product && value !== undefined) term = value;
    else if (value !== undefined) sum = value;
    op = next;
    i = at;
  }
}

function replayBasis(api: KernelApi, matrix: bigint[][], rhs: bigint[], x: bigint[], plan: Policy, limit: bigint) {
  const state = scratch();
  for (let i = 0; i < matrix.length; i++) {
    if (!collect(state, matrix, i, x, false)) return i;
    const line = stageLine(api, plan, state.left.length, rhs[i]);
    if (replayDot(api, state, rhs[i], line, plan, limit) !== 0n) return i;
  }
  return matrix.length;
}

function stageVerdict(api: KernelApi, plan: Policy, n: number, phase: number, success: boolean, checked: number) {
  const next = receiptWord('basis_verdict', api.fn.basis_verdict(plan.mode, n, phase, +success, checked),
    api.fn.review_basis_verdict(plan.mode, n, phase, +success, checked));
  if (next > verdict.accept) throw new Error('Invalid basis verification stage');
  return next;
}

function comparisonWithin(value: bigint, limit: bigint) {
  return (value < 0n ? -value : value) < limit;
}

function comparisonVerify(matrix: bigint[][], rhs: bigint[], solution: Solution, limit: bigint) {
  for (let i = 0; i < matrix.length; i++) {
    let sum = 0n;
    for (let j = 0; j < matrix.length; j++) {
      const term = matrix[i][j] * solution.numerators[j];
      if (!term) continue;
      sum += term;
      if (!comparisonWithin(term, limit) || !comparisonWithin(sum, limit)) return false;
    }
    if (sum !== rhs[i] * solution.denominator || !comparisonWithin(sum, limit)) return false;
  }
  return true;
}

function comparisonResidual(state: Scratch, cost: bigint, denominator: bigint, limit: bigint) {
  let expected = cost * denominator;
  if (!comparisonWithin(expected, limit)) return;
  for (let i = 0; i < state.left.length; i++) {
    const term = state.left[i] * state.right[i];
    expected -= term;
    if (!comparisonWithin(term, limit) || !comparisonWithin(expected, limit)) return;
  }
  return expected;
}

/** Accept only a complete proof of every original equation. Any other
 * outcome delegates to the original loop, preserving its first failing step. */
export function verifyExactBasis(
  matrix: bigint[][], rhs: bigint[], solution: Solution, budget: Budget,
  maxOperations: number, maxMagnitude: bigint,
): true | undefined {
  const n = matrix.length;
  if (!rt.enabled || rhs.length !== n) return;
  return rt.call(api => {
    if (!compatible(api)) return;
    const plan = usable(api, solution, n, budget, equations, maxOperations, maxMagnitude);
    if (!plan) return;
    const { numerators, denominator } = solution;
    for (let i = 0; i < n; i++) {
      if (matrix[i]?.length !== n || typeof rhs[i] !== 'bigint' || typeof numerators[i] !== 'bigint') return;
    }
    let direct = false;
    if (plan.dense && fits(denominator) && numerators.every(fits)) {
      const input = stageMatrix(api, matrix, rhs);
      if (input) {
        new BigInt64Array(api.memory.buffer, Number(input.out), n).set(numerators);
        direct = api.fn.verify(input.ptr, BigInt(n), input.out, denominator) === 1;
      }
    }
    let next = rattleOnly ? stageVerdict(api, plan, n, 1, direct, direct ? n : 0)
      : direct ? verdict.accept : verdict.rows;
    if (next === verdict.rows) {
      const state = scratch();
      for (let i = 0; i < n; i++) {
        if (!collect(state, matrix, i, numerators, false)) return;
        const line = stageLine(api, plan, state.left.length, rhs[i]);
        if (evaluate(api, state, rhs[i], plan, line, maxMagnitude) !== 0n) return;
      }
      next = rattleOnly ? stageVerdict(api, plan, n, 2, true, n) : verdict.accept;
    }
    if (rattleOnly) {
      if (next === verdict.audit) {
        const audited = !!auditNarrowBasis(matrix, rhs, solution, budget, maxOperations, maxMagnitude);
        next = stageVerdict(api, plan, n, 3, audited, audited ? n : 0);
      }
      if (next === verdict.replay) {
        const checked = replayBasis(api, matrix, rhs, numerators, plan, maxMagnitude);
        next = stageVerdict(api, plan, n, 4, checked === n, checked);
      }
      if (next !== verdict.accept) return;
    } else if (!comparisonVerify(matrix, rhs, solution, maxMagnitude)) return;
    if (settle(plan, solution, n, budget, maxOperations)) return true as const;
  });
}

/** cost*d - column·numerators. With cost zero, negate the returned value
 * to obtain the corresponding repair coefficient. */
export function exactResidual(
  matrix: bigint[][], column: number, cost: bigint, solution: Solution,
  budget: Budget, maxOperations: number, maxMagnitude: bigint,
): bigint | undefined {
  const n = matrix.length;
  if (!rt.enabled || !Number.isSafeInteger(column) || column < 0 || typeof cost !== 'bigint') return;
  return rt.call(api => {
    if (!compatible(api)) return;
    const plan = usable(api, solution, n, budget, columnPrice, maxOperations, maxMagnitude);
    if (!plan) return;
    const state = scratch();
    if (!collect(state, matrix, column, solution.numerators, true)) return;
    const line = stageLine(api, plan, state.left.length, cost);
    const result = evaluate(api, state, cost, plan, line, maxMagnitude);
    if (result === undefined) return;
    if (rattleOnly) {
      const expected = replayDot(api, state, cost, line, plan, maxMagnitude);
      if (stageVerdict(api, plan, n, 5, result === expected, n) !== verdict.accept) return;
    } else if (result !== comparisonResidual(state, cost, plan.denominator, maxMagnitude)) return;
    if (settle(plan, solution, n, budget, maxOperations)) return result;
  });
}

// The wide interpreter never performs an elimination, product, or division
// locally. The plan owns the pivot, operation order, affordable prefix and
// orientation. Accepted batches and scalar kernels both check the original
// operands. Only a completed kernel route can commit its operation ledger.
const wideLimit = 1n << 16384n;
const wide = { singular:1, forward:2, seed:3, reverse:4, positive:5, negative:6, shortForward:7, shortReverse:9 };
const maxJobs = MAX_ROWS * MAX_ROWS;

function stageWide(api: KernelApi, a: bigint[][], step: number, used: number, limit: number) {
  const n = a.length;
  const request = [n, step, BigInt(used), BigInt(limit)] as const;
  const [next, at, room] = receiptWords('wide_request', 3,
    api.fn.wide_request(...request), api.fn.review_wide_request(...request));
  if (!next || at >= n || room > maxJobs) throw new Error('Invalid wide basis cursor');
  const { ptr, buffer } = api.workspace(MAX_ROWS + 8 * n * n);
  const input = new Uint8Array(buffer, Number(ptr), n);
  for (let i = 0; i < n; i++) {
    const x = a[i][at];
    input[i] = x === 0n ? 0 : x < 0n ? 2 : 1;
  }
  const signs = input.slice();
  const args = [step, room, ptr, BigInt(n)] as const;
  const raw = api.fn.wide_plan(...args);
  const intact = () => new Uint8Array(api.memory.buffer, Number(ptr), n).every((v, i) => v === signs[i]);
  if (!intact()) throw new Error('Invalid wide basis input');
  const [op, row, column, count] = receiptWords('wide_plan', 4, raw, api.fn.review_wide_plan(...args));
  if (!intact() || !op || row >= n || column > n || count > room) throw new Error('Invalid wide basis command');

  const reverse = op === wide.reverse || op === wide.shortReverse;
  const start = ptr + BigInt(MAX_ROWS), width = n - column;
  const view = () => new Uint32Array(api.memory.buffer, Number(start), 2 * count);
  const packet = [column, width, +reverse, start, BigInt(count)] as const;
  view().fill(0xffffffff);
  if (count && api.fn.wide_jobs(...packet) !== 1) throw new Error('Missing wide basis terms');
  const jobs = view().slice();
  if (count) {
    view().fill(0xfffffffe);
    if (api.fn.review_wide_jobs(...packet) !== 1) throw new Error('Missing wide basis replay');
    const reviewed = view();
    if (!jobs.every((v, i) => v === reviewed[i])) throw new Error('Incorrect wide basis term');
  }
  return { op, row, column, count, jobs, next };
}

function exactDivision(x: bigint, d: bigint) {
  const pair = limbDivRem(x, d);
  return pair && (pair.remainder === 0n ? pair.quotient : null);
}

type WideProgress = { prefix: number; overflow: boolean };

function wideForward(a: bigint[][], plan: ReturnType<typeof stageWide>, d: bigint, progress: WideProgress) {
  const { row, column, count, jobs } = plan;
  [a[column], a[row]] = [a[row], a[column]];
  const head = a[column], pivot = head[column];
  for (let start = 0; start < count; start += 1024) {
    const size = Math.min(1024, count - start);
    const cells = [pivot];
    for (let k = start; k < start + size; k++) {
      const values = a[jobs[2*k]], j = jobs[2*k+1];
      cells.push(values[j], values[column], head[j]);
    }
    const packet = batchTriples(cells, size);
    const quotients = packet && divideTriples(packet, d, cells, size, wideLimit);
    if (quotients) {
      for (let k = start; k < start + size; k++) a[jobs[2*k]][jobs[2*k+1]] = quotients[k-start];
      progress.prefix = start + size;
      continue;
    }
    // A declined batch has made no writes or debits. Recover the first
    // failing prefix using the full-width, signed scalar kernels.
    for (let k = start; k < start + size; k++) {
      const values = a[jobs[2*k]], j = jobs[2*k+1];
      const v = limbFuse(values[j], pivot, -values[column], head[j]);
      if (v === undefined) return;
      progress.prefix = k + 1;
      if (v <= -wideLimit || v >= wideLimit) { progress.overflow = true; return null; }
      const q = exactDivision(v, d);
      if (q == null) return q;
      values[j] = q;
    }
  }
  // The eliminated column is dead. Leave it unmaterialized, including
  // between batches when the last row of one batch straddles the next.
  return pivot;
}

function wideReverse(a: bigint[][], plan: ReturnType<typeof stageWide>,
  x: bigint[], d: bigint, progress: WideProgress) {
  const { row, count, jobs } = plan;
  let acc = 0n;
  for (let k = 0; k < count; k++) {
    const i = jobs[2*k], j = jobs[2*k+1];
    const value = k === 0 ? limbFuse(a[i][j], d, 0n, 0n) : limbFuse(acc, 1n, -a[i][j], x[j]);
    if (value === undefined) return;
    progress.prefix = k + 1;
    if (value <= -wideLimit || value >= wideLimit) { progress.overflow = true; return null; }
    acc = value;
  }
  if (plan.op === wide.shortReverse) return 0n; // No division on an incomplete prefix.
  return exactDivision(acc, a[row][row]);
}

/** null is a completed failure, undefined a missing or defective kernel.
 * Rejected infrastructure leaves the ledger and source matrix untouched. */
export function solveWideBasis(matrix: bigint[][], rhs: bigint[], budget: Budget, maxOperations: number):
  Solution | null | undefined {
  const n = matrix.length;
  if (!rt.enabled || !n || n > MAX_ROWS || rhs.length !== n || budget.exhausted ||
      !Number.isSafeInteger(budget.operations) || budget.operations < 0 ||
      !Number.isSafeInteger(maxOperations) || maxOperations < 0) return;
  const ledger: Budget = { operations: budget.operations };
  const result = rt.call(api => {
    const { fn } = api;
    if (typeof fn.wide_plan !== 'function' || typeof fn.wide_jobs !== 'function') return;
    const a = matrix.map((row, i) => [...row, rhs[i]]);
    if (a.some(row => row.length !== n + 1 || row.some(x =>
      typeof x !== 'bigint' || x <= -wideLimit || x >= wideLimit))) return;
    const x = new Array<bigint>(n);
    let d = 1n;
    let step = 0;
    for (;;) {
      const plan = stageWide(api, a, step, ledger.operations, maxOperations);
      step = plan.next;
      const { op, row, column } = plan;
      if (op === wide.singular) return null;
      if (op === wide.seed) {
        d = a[row][row];
        x[row] = a[row][column];
        continue;
      }
      if (op === wide.positive) return { numerators: x, denominator: d };
      if (op === wide.negative) return { numerators: x.map(v => -v), denominator: -d };
      const forward = op === wide.forward || op === wide.shortForward;
      const progress: WideProgress = { prefix: 0, overflow: false };
      const value = forward ? wideForward(a, plan, d, progress) : wideReverse(a, plan, x, d, progress);
      if (value === undefined) return;
      const args = [op, plan.count, progress.prefix, progress.overflow ? 2 : value === null ? 1 : 0] as const;
      const [action, debit] = receiptWords('wide_settle', 2, fn.wide_settle(...args), fn.review_wide_settle(...args));
      if (action < 1 || action > 3) throw new Error('Invalid wide settlement');
      ledger.operations = chargePlan(ledger.operations, maxOperations, debit).total;
      if (action === 2) ledger.exhausted = true;
      if (action !== 1 || value === null) return null;
      if (forward) d = value;
      else x[row] = value;
    }
  });
  if (result !== undefined) {
    budget.operations = ledger.operations;
    if (ledger.exhausted) budget.exhausted = true;
  }
  return result;
}
