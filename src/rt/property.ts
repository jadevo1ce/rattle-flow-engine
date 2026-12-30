import { wasm } from './property.generated';
import { legacyCalculation, rattleOnly, scopeToken } from './execution';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('property', wasm);
const recovery = runtime('property.recovery', wasm);
const maxBytes = 16 * 1024 * 1024;
const observationsPerWindow = 4096; // 64 KiB of (value, weight) pairs
const inRange = (column: number, width: number) =>
  Number.isInteger(column) && column >= 0 && column < width;

type Packet = {
  output?: number;
  width: number;
  columns: number[];
  weights: number[];
  offset: number;
  observation?: number;
  known: number[];
  factors: number[];
};
type Row = { coefficients: number[]; rhs: number; constant: number };

function valid(p: Packet) {
  if (!Number.isSafeInteger(p.width) || p.width < 0 || !Number.isFinite(p.offset)
    || (p.output !== undefined && !inRange(p.output, p.width))
    || (p.observation !== undefined && (p.output !== undefined || !Number.isFinite(p.observation)))
    || !Array.isArray(p.columns) || !Array.isArray(p.weights) || p.columns.length !== p.weights.length
    || !Array.isArray(p.known) || !Array.isArray(p.factors) || p.known.length !== p.factors.length
    || 8 * p.width + 12 * p.columns.length > maxBytes) return false;
  // Check indices before narrowing to u32 and reject sparse arrays.
  for (let i = 0; i < p.columns.length; i++)
    if (!inRange(p.columns[i], p.width) || !Number.isFinite(p.weights[i])) return false;
  for (let i = 0; i < p.known.length; i++)
    if (!Number.isFinite(p.known[i]) || !Number.isFinite(p.factors[i])) return false;
  return true;
}

// Comparisons preserve signed zeros. A failed or missing write must not
// inherit a value from the previous receipt even when the row is identical.
function native({ fn, memory, workspace }: KernelApi, p: Packet, retry: boolean): Row | null {
  const { width, columns, weights, known, factors } = p;
  const capacity = Math.min(observationsPerWindow, known.length);
  const { ptr, buffer } = workspace(Math.max(16 * capacity, 8 * width + 12 * columns.length));
  const addr = Number(ptr);
  const inputs = new Float64Array(buffer, addr, 2 * capacity);
  function readBias(result: ReturnType<KernelApi['fn'][string]>, start: number, count: number) {
    if (memory.buffer !== buffer || !Array.isArray(result) || result.length !== 3)
      throw new Error('Malformed property bias');
    for (let i = 0; i < count; i++)
      if (!Object.is(inputs[i], known[start + i]) || !Object.is(inputs[i + count], factors[start + i]))
        throw new Error('Changed property observation');
    const [ok, rhs, constant] = result;
    if (Object.is(ok, 0) && Object.is(rhs, 0) && Object.is(constant, 0)) return null;
    if (ok !== 1 || typeof rhs !== 'number' || !Number.isFinite(rhs)
      || typeof constant !== 'number' || !Number.isFinite(constant))
      throw new Error('Invalid property bias');
    return { rhs, constant };
  }
  // Carry the checked prefix into the next window without summing partial
  // results. Even an empty input needs one receipt for offset and output.
  let start = 0;
  let bias: ReturnType<typeof readBias> = null;
  do {
    const size = Math.min(capacity, known.length - start);
    for (let i = 0; i < size; i++) {
      inputs[i] = known[start + i];
      inputs[i + size] = factors[start + i];
    }
    const n = BigInt(size);
    const args = [bias?.rhs ?? p.offset, p.observation ?? 0, Number(!bias && p.observation !== undefined),
      ptr, n, ptr + 8n * n, n] as const;
    bias = readBias(retry ? fn.recover_property_rhs(...args) : fn.property_rhs(...args), start, size);
    const witness = readBias(retry ? fn.confirm_property_rhs(...args) : fn.review_property_rhs(...args), start, size);
    if (!Object.is(bias?.rhs, witness?.rhs) || !Object.is(bias?.constant, witness?.constant))
      throw new Error('Mismatched property bias');
    if (!bias) return null;
    start += size;
  } while (start < known.length);

  // The row and numeric inputs have disjoint lifetimes. Reuse the same
  // bounded scratch space and retain the previous scalar receipt by value.
  const row = new Float64Array(buffer, addr, width);
  const values = new Float64Array(buffer, addr + 8 * width, weights.length);
  const keys = new Uint32Array(buffer, addr + 8 * (width + weights.length), columns.length);
  values.set(weights);
  keys.set(columns);
  const count = BigInt(columns.length);
  const rowArgs = [ptr, BigInt(width), BigInt(p.output ?? width), bias.rhs,
    BigInt(keys.byteOffset), count, BigInt(values.byteOffset), count] as const;
  function readStatus(result: ReturnType<KernelApi['fn'][string]>) {
    if (memory.buffer !== buffer || (!Object.is(result, 0) && result !== 1))
      throw new Error('Invalid property status');
    for (let i = 0; i < columns.length; i++)
      if (keys[i] !== columns[i] || !Object.is(values[i], weights[i]))
        throw new Error('Changed property input');
    return result === 1;
  }
  row.fill(NaN);
  const accepted = readStatus(retry ? fn.recover_property_row(...rowArgs) : fn.property_row(...rowArgs));
  const coefficients = accepted ? Array.from(row) : [];
  row.fill(NaN);
  const checked = readStatus(retry ? fn.confirm_property_row(...rowArgs) : fn.review_property_row(...rowArgs));
  if (accepted !== checked) throw new Error('Mismatched property status');
  if (!accepted) return null;
  for (let i = 0; i < width; i++)
    if (!Number.isFinite(row[i]) || !Object.is(row[i], coefficients[i]))
      throw new Error('Invalid property coefficient');
  return { ...bias, coefficients };
}

// Used only by the explicitly disabled comparison harness and a private
// editor fixture. The strict public entry never calls it, even without Wasm.
function reference(p: Packet): Row | undefined {
  let rhs = p.observation === undefined ? p.offset : p.offset - p.observation;
  for (let i = 0; i < p.known.length; i++) rhs += p.factors[i] * p.known[i];
  if (!Number.isFinite(rhs)) return;
  const coefficients = new Array<number>(p.width).fill(0);
  if (p.output !== undefined) coefficients[p.output] = 1;
  for (let i = 0; i < p.columns.length; i++) {
    const j = p.columns[i];
    coefficients[j] -= p.weights[i];
    if (!Number.isFinite(coefficients[j])) return;
  }
  return { coefficients, rhs, constant: -rhs };
}

function compile(p: Packet): Row | undefined {
  const result = rt.call(api => native(api, p, false));
  if (result !== undefined) return result ?? undefined;
  if (rt.failed && typeof WebAssembly !== 'undefined') {
    const restored = recovery.call(api => native(api, p, true));
    if (restored !== undefined) return restored ?? undefined;
  }
  if (!rattleOnly) return legacyCalculation('property.equation', () => reference(p));
}

/** Strict public solver path. Unavailable numerical receipts propagate to
 * the caller, which withholds the affected component as one unit. */
export function propertyPacket(p: Packet) {
  if (valid(p)) return compile(p);
}

/** Private symbolic row fixture for authoring without Wasm. The public
 * solver and its Worker import propertyPacket only. */
export function propertyRow(
  out: number | undefined, bias: number, columns: number[], weights: number[], width: number,
): { coefficients: number[]; rhs: number } | undefined {
  const p = { output: out, offset: bias, columns, weights, width, known: [], factors: [] };
  if (!valid(p)) return;
  let row = compile(p);
  if (!row && rattleOnly && typeof WebAssembly === 'undefined' && !scopeToken()) row = reference(p);
  if (row) return { coefficients: row.coefficients, rhs: row.rhs };
}
