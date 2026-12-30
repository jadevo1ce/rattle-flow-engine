import { fundedTotal } from './certcontrol';
import { wasm } from './dyads.generated';
import type { MixedRhs } from './mixedLocks';
import { type KernelApi, kernelDomain, runtime } from './runtime';
import { rattleOnly } from './execution';
import { multiplyInteger } from './extendedInteger';
import { shiftDyadics } from './dyadshift';
export { shiftDyadics };

const scaleLock = rattleOnly ? multiplyInteger : (value: bigint, denominator: bigint) => value * denominator;
const rt = runtime('dyads', wasm);
let decoder: typeof rt | undefined;
const recoveries = new Set<ReturnType<typeof kernelDomain>>();
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const zero = Object.freeze({ coefficient: 0n, exponent: 0 });
type Dyadic = { coefficient: bigint; exponent: number };

/** Preserve the represented binary64 coefficients, not display decimal
 * strings. A caller with an original rational still substitutes it later.
 * Keep the concatenated rows private until every result round-trips. */
export function decodeRows(rows: readonly (readonly number[])[]): Dyadic[][] | undefined {
  return decodeBatch(rows, false);
}

/** LP certificates must also decode a single coefficient. Only the
 * optional decode_units export may cause a switch to isolated decode. */
export function decodeLpRows(rows: readonly (readonly number[])[]) {
  return decodeBatch(rows, true);
}

// A supported decode always succeeds, even for non-finite words (sentinel
// tag). Distinguish an invalid receipt from an unsupported LP input.
function invalidDecode(lp: boolean): undefined {
  if (lp && rattleOnly) throw new Error('Invalid dyadic row receipt');
  return;
}

// The issuer and its read-only reviewer must agree about the entire
// sequence. Keep a private copy of the returned limbs, tags and row
// minima. The caller also compares every staged source with the request.
function review(api: KernelApi, ptr: bigint, size: number, rows: number) {
  const { fn, memory } = api;
  const base = Number(ptr), buffer = memory.buffer;
  const first = base + size * 8, last = base + size * 20;
  const fields = new Uint32Array(buffer, first, 3 * size + rows);
  const before = fields.slice();
  const n = BigInt(size), m = BigInt(rows);
  if (fn.review_dyads(BigInt(last + 4 * rows), m, ptr, n, BigInt(first), n,
      BigInt(first + 8 * size), n, BigInt(last), m) !== 1 || memory.buffer !== buffer) return;
  for (let i = 0; i < before.length; i++) if (fields[i] !== before[i]) return;
  return before.buffer;
}

function decodeBatch(rows: readonly (readonly number[])[], lp: boolean): Dyadic[][] | undefined {
  const channel = lp && decoder && recoveries.has(kernelDomain()) ? decoder : rt;
  if (!channel.enabled || !littleEndian || rows.length > 65536) return;
  let count = 0;
  for (const row of rows) {
    count += row.length;
    if (count > 262144) return;
  }
  if (count < (lp ? 1 : 64)) return;
  return channel.call(api => {
    const { fn, workspace, memory } = api;
    // Rattle reads binary64 bit patterns as little-endian u64 words.
    // Input and both outputs are disjoint, with no shared row padding.
    const { ptr, buffer } = workspace(20 * count);
    const start = Number(ptr);
    const raw = new Float64Array(buffer, start, count);
    let cursor = 0;
    for (const row of rows) {
      raw.set(row, cursor);
      cursor += row.length;
    }
    const size = BigInt(count);
    const mant = ptr + 8n * size, tags = mant + 8n * size;
    new Uint32Array(buffer, Number(mant), count * 3).fill(0xffff_ffff);
    if (fn.decode(ptr, size, mant, size, tags, size) !== 1) return invalidDecode(lp);
    const accepted = review(api, ptr, count, 0);
    if (!accepted) {
      // A non-finite source is outside the exact domain. Refusing it
      // must not disable a later, independently decodable LP.
      for (const row of rows) for (const x of row) if (!Number.isFinite(x)) return;
      return invalidDecode(lp);
    }
    const sent = memory.buffer === buffer ? raw : new Float64Array(memory.buffer, start, count);
    const magnitudes = new BigUint64Array(accepted, 0, count);
    const codes = new Uint32Array(accepted, 8 * count, count);
    const out = new Array<Dyadic[]>(rows.length);
    cursor = 0;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const result = new Array<Dyadic>(row.length);
      for (let j = 0; j < row.length; j++, cursor++) {
        const x = row[j];
        if (!Number.isFinite(x) || !Object.is(sent[cursor], x)) return invalidDecode(lp);
        if (x === 0) { result[j] = zero; continue; }
        const tag = codes[cursor], magnitude = magnitudes[cursor];
        result[j] = { coefficient: tag >= 4096 ? -magnitude : magnitude, exponent: (tag & 4095) - 1074 };
      }
      out[i] = result;
    }
    return out;
  });
}

function invalidUnits(): never {
  throw new Error('Invalid dyadic units receipt');
}

/** Scale the rows of a separation certificate. Only nonzero binary64
 * entries cross the boundary. The implicit artificial coefficient 1
 * caps each common exponent at zero even for an empty row. */
export function packedSeparation(
  A: number[][], b: number[], n: number, budget: { operations: number; exhausted?: boolean },
  locks: MixedRhs | undefined, maxOperations: number, maxMagnitude: bigint,
): bigint[][] | undefined {
  if (!rt.enabled || !littleEndian || !Array.isArray(A) || !Array.isArray(b)
    || !budget || budget.exhausted || !Number.isSafeInteger(n) || n < 0
    || typeof maxMagnitude !== 'bigint' || maxMagnitude <= 1n
    || (locks !== undefined && typeof locks?.get !== 'function')) return;
  const m = A.length, start = budget.operations;
  if (!m || m > 192 || b.length !== m || m * n > 100_000) return;
  const total = fundedTotal(budget, m, n + 2, maxOperations);
  if (total === undefined) return;

  // Keep an independent snapshot in original column order, including
  // every exact lock. No caller arrays or Wasm views escape in the result.
  const lower = -maxMagnitude;
  const rows = new Array<bigint[]>(m), ends = new Uint32Array(m);
  const values: number[] = [], columns: number[] = [];
  for (let i = 0; i < m; i++) {
    const row = A[i], rhs = b[i];
    if (!Array.isArray(row) || row.length !== n || !Number.isFinite(rhs)) return;
    const lock = locks?.get(i);
    const out = new Array<bigint>(n + 2).fill(0n);
    out[n + 1] = 1n;
    if (lock !== undefined) {
      const num = lock?.numerator;
      if (typeof num !== 'bigint' || num <= lower || num >= maxMagnitude) return;
      out[n] = num;
      const wide = lock.wide;
      if (wide !== undefined) {
        if (!Array.isArray(wide) || wide.length !== n) return;
        for (let j = 0; j < n; j++) {
          const x = wide[j];
          if (!Number.isFinite(row[j]) || typeof x !== 'bigint' || x <= lower || x >= maxMagnitude) return;
          out[j] = x;
        }
        rows[i] = out;
        ends[i] = values.length;
        continue;
      }
      const den = lock.denominator;
      if (typeof den !== 'bigint' || den <= 0n || den >= maxMagnitude) return;
      out[n + 1] = den;
    }
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (x === 0) continue;
      if (!Number.isFinite(x)) return;
      values.push(x);
      columns.push(j);
    }
    if (!lock && rhs !== 0) {
      values.push(rhs);
      columns.push(n);
    }
    ends[i] = values.length;
    rows[i] = out;
  }
  const proposal = decodedUnits(values, ends);
  if (!proposal) return;
  const { integers, exponents } = proposal;
  const locked: bigint[] = [], units: number[] = [];
  for (let i = 0; i < m; i++) {
    if (!exponents[i]) continue;
    locked.push(rows[i][n+1],rows[i][n]);
    units.push(exponents[i],exponents[i]);
  }
  const scaled = shiftDyadics(locked, Array(locked.length).fill(0), units);
  if (!scaled) return;
  for (let i = 0, k = 0, j = 0; i < m; i++) {
    const row = rows[i], den = row[n + 1];
    if (exponents[i]) {
      row[n + 1] = scaled[j++];
      row[n] = scaled[j++];
      if (row[n + 1] >= maxMagnitude || row[n] <= lower || row[n] >= maxMagnitude) return;
    }
    for (; k < ends[i]; k++) {
      const value = den === 1n ? integers[k] : scaleLock(integers[k], den);
      if (value <= lower || value >= maxMagnitude) return;
      row[columns[k]] = value;
    }
  }
  if (budget.operations !== start || budget.exhausted) return;
  budget.operations = total;
  return rows;
}

/** Exact row units including an implicit artificial coefficient of one.
 * Inputs are nonzero values with increasing cumulative ends. An empty row
 * has exponent 0. A decline never exposes partially reconstructed data. */
export function decodedUnits(values: readonly number[], ends: Uint32Array) {
  if (!rt.enabled || !littleEndian || !Array.isArray(values) || !(ends instanceof Uint32Array)
    || values.length > 100_000 || !ends.length || ends.length > 192 || ends[ends.length - 1] !== values.length) return;
  for (let i = 1; i < ends.length; i++) if (ends[i] < ends[i - 1]) return;
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i]) || values[i] === 0) return;
  const m = ends.length, size = values.length;
  let entered = false;
  const result = rt.call(api => {
    const { fn, workspace, memory } = api;
    if (typeof fn.decode_units !== 'function') return;
    const { ptr, buffer } = workspace(20 * size + 8 * m);
    const base = Number(ptr), tagsAt = base + 16 * size, unitsAt = base + 20 * size;
    const endsAt = unitsAt + 4 * m;
    const raw = new Float64Array(buffer, base, size);
    const sent = new Uint32Array(buffer, endsAt, m);
    raw.set(values);
    sent.set(ends);
    // A stale or unwritten mantissa, tag or row unit must fail validation.
    new Uint32Array(buffer, base + 8 * size, 3 * size + m).fill(0xffff_ffff);
    const words = BigInt(size), count = BigInt(m);
    entered = true;
    if (fn.decode_units(BigInt(endsAt), count, ptr, words, ptr + 8n * words, words,
        BigInt(tagsAt), words, BigInt(unitsAt), count) !== 1 || memory.buffer !== buffer) invalidUnits();
    const accepted = review(api, ptr, size, m);
    if (!accepted || memory.buffer !== buffer) invalidUnits();
    const parts = new BigUint64Array(accepted, 0, size);
    const tags = new Uint32Array(accepted, 8 * size, size);
    const units = new Uint32Array(accepted, 12 * size, m);
    const exponents = new Array<number>(m), integers = new Array<bigint>(size);
    // Equal nonzero binary64 inputs with the same unit have the same
    // integer image. Retain only the last representative for each input,
    // scoped to this call. Every occurrence still round-trips below.
    const coefficients: bigint[] = [], indices: number[] = [], bases: number[] = [];
    let positions: Uint32Array | undefined, seen: Map<number, number> | undefined;
    let k = 0;
    for (let i = 0; i < m; i++) {
      const end = ends[i], unit = units[i];
      if (sent[i] !== end) invalidUnits();
      exponents[i] = unit - 1074;
      for (; k < end; k++) {
        if (raw[k] !== values[k]) invalidUnits();
        const tag = tags[k], index = tag & 4095;
        const signed = tag >= 4096 ? -parts[k] : parts[k];
        if (index === unit) integers[k] = signed;
        else if (!rattleOnly) integers[k] = signed << BigInt(index-unit);
        else {
          positions ??= new Uint32Array(size);
          seen ??= new Map();
          let at = seen.get(raw[k]);
          if (at === undefined || bases[at] !== unit) {
            at = coefficients.length;
            seen.set(raw[k], at);
            coefficients.push(signed);
            indices.push(index);
            bases.push(unit);
          }
          positions[k] = at + 1;
        }
      }
    }
    if (k !== size) invalidUnits();
    if (positions) {
      const scaled = shiftDyadics(coefficients, indices, bases);
      if (!scaled || memory.buffer !== buffer || values.length !== size || ends.length !== m) return;
      for (let i = 0; i < m; i++) if (sent[i] !== ends[i]) return;
      for (let i = 0; i < size; i++) {
        if (raw[i] !== values[i]) return;
        const slot = positions[i];
        if (slot) integers[i] = scaled[slot-1];
      }
    }
    return { integers, exponents };
  });
  // No retry after a decode failure, module load failure or missing export.
  // A fault in the optional packed reader permits only a fresh plain
  // reader with its own replay, never reuse of the damaged instance.
  if (entered && rt.failed) {
    decoder ??= runtime('dyads.decode', wasm);
    recoveries.add(kernelDomain());
  }
  return result;
}
