import { wasm } from './rowunits.generated';
import { isLegacySolveBlocked } from './execution';
import { kernelScratch, runtime } from './runtime';

const rt = runtime('rowunits', wasm, 65536, 'row_step');
// Source decisions remain available when an optional narrow fold fails.
// Their workspace and refusal latch never share a panel with row_scale.
const source = runtime('rowunits.source', wasm);
const nonnegativeCode = (v: unknown, limit: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && !Object.is(v, -0) && v >= 0 && v <= limit;
const word = 1n << 64n, floor = -word;
const abs = (x: bigint) => x < 0n ? -x : x;
function mismatch(): never { throw new Error('Invalid source row receipt'); }

// Inputs include the constant as the last cell. A word overflow is a
// clean miss, never a verdict on the 4096-bit source computation.
export function rowFold(values: readonly bigint[], mode: 1 | 2) {
  if (!rt.enabled || (mode !== 1 && mode !== 2) || !Array.isArray(values)) return;
  const n = values.length;
  if (n < 1 || n > 513) return;
  const original: bigint[] = [];
  try {
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(values, i)) return;
      const x = values[i];
      if (typeof x !== 'bigint' || x >= word || x <= floor || (mode === 1 && x <= 0n)) return;
      original.push(x);
    }
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return;
  }
  return rt.call(({fn, memory, workspace}) => {
    const {ptr, buffer} = workspace(8 * n);
    const size = BigInt(n);
    const view = new DataView(buffer, Number(ptr), 8 * n);
    for (let i = 0; i < n; i++) view.setBigUint64(8 * i, abs(original[i]), true);
    const intact = () => {
      if (buffer !== memory.buffer || values.length !== n) mismatch();
      for (let i = 0; i < n; i++) {
        if (values[i] !== original[i] || view.getBigUint64(8 * i, true) !== abs(original[i])) mismatch();
      }
    };
    const pair = fn.row_fold(ptr, size, mode);
    intact();
    if (!Array.isArray(pair) || pair.length !== 2) return mismatch();
    const [v, ok] = pair;
    if (v === 0n && Object.is(ok, 0)) return;
    if (ok !== 1 || typeof v !== 'bigint' || BigInt.asIntN(64, v) !== v) return mismatch();
    // The verifier cancels from the other side, starting at the source
    // values. It never reads partial results of the producing fold.
    if (fn.row_audit(ptr, size, mode, v) !== 1) return mismatch();
    intact();
    return BigInt.asUintN(64, v);
  });
}

type Mode = 1 | 2 | 3 | 4 | 5;

export function rowStep(mode: Mode, a: number, b: number): number | undefined {
  if (!Number.isInteger(mode) || mode < 1 || mode > 5 || !Number.isInteger(a) || a < 0 || a > 4097 ||
      !Number.isInteger(b) || b < 0 || b > 4097) return;
  return (rt.isolated() ?? rt).call(({fn}) => {
    const command = fn.row_step(mode, a, b);
    if (!nonnegativeCode(command, 9)) return mismatch();
    const checked = source.call(api => {
      const reply = api.fn.review_row_step(mode, a, b, command);
      return nonnegativeCode(reply, 1) ? reply : mismatch();
    });
    if (checked === undefined) return;
    if (checked !== 1) return mismatch();
    return command;
  });
}

type Fraction = { numerator: bigint; denominator: bigint };
// An optional repair can call back into the main solver while its
// Wasm instance is active. Keep its private row and signless view paired.
const rowScratch = kernelScratch(() => {
  const receipt = new Uint32Array(8 * 513);
  return { receipt, magnitudes: new BigUint64Array(receipt.buffer) };
});
const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

// The input is the parsed row, including its RHS. Keep both magnitude
// panels so the independent checker can verify clearing and reduction.
// Restore signs exclusively from the original numerators.
export function rowBatch(values: readonly Fraction[]): bigint[] | undefined {
  if (!rt.enabled || !littleEndian || !Array.isArray(values)) return;
  const n = values.length;
  if (n < 1 || n > 513) return;
  return rt.call(({fn, memory, workspace}) => {
    const { receipt, magnitudes } = rowScratch();
    const {ptr,buffer} = workspace(32 * n);
    const data = new Uint32Array(buffer, Number(ptr), 8 * n);
    const original: bigint[] = [];
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(values,i)) return;
      const item = values[i];
      const x = item?.numerator, d = item?.denominator;
      if (typeof x !== 'bigint' || typeof d !== 'bigint' || d <= 0n || d >= word || x <= floor || x >= word) return;
      original.push(x,d);
      magnitudes[i] = abs(x);
      magnitudes[n + i] = d;
    }
    const size = BigInt(n), bytes = BigInt(n * 8);
    const ds = ptr + bytes, out = ds + bytes, norm = out + bytes;
    data.set(receipt.subarray(0,4*n));
    data.fill(0xffffffff,4*n);
    const response = fn.row_scale(ptr,size,ds,size,out,size,norm,size);
    if (!Array.isArray(response) || response.length !== 3) return mismatch();
    const [l,g,ok] = response;
    if (buffer !== memory.buffer || values.length !== n) return mismatch();
    for (let i = 0; i < 4*n; i++) if (data[i] !== receipt[i]) return mismatch();
    if (Object.is(ok,0) && l === 0n && g === 0n) return;
    if (ok !== 1 || typeof l !== 'bigint' || typeof g !== 'bigint' || l === 0n ||
        BigInt.asIntN(64,l) !== l || BigInt.asIntN(64,g) !== g) return mismatch();
    receipt.set(data);
    if (fn.row_verify(ptr,size,ds,size,out,size,norm,size,l,g) !== 1 ||
        buffer !== memory.buffer || values.length !== n) return mismatch();
    for (let i = 0; i < 8*n; i++) if (data[i] !== receipt[i]) return mismatch();
    const row: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const x = original[2*i], d = original[2*i+1], v = magnitudes[3*n+i];
      if (values[i].numerator !== x || values[i].denominator !== d) return mismatch();
      row.push(x < 0n ? -v : v);
    }
    return row;
  });
}

// All scalar receipts are checked before coercion. In particular a fabricated
// decline must not look like a legitimate reason to try the next encoding.
const bits = new DataView(new ArrayBuffer(8));
export function sourceBinary(x: number) {
  if (!Number.isFinite(x)) return;
  return source.call(({ fn }) => {
    bits.setFloat64(0, x);
    const word = bits.getBigUint64(0);
    const answer = fn.source_binary(word);
    if (!Array.isArray(answer) || answer.length !== 2) return mismatch();
    const [m, tag] = answer;
    if (typeof m !== 'bigint' || BigInt.asIntN(64, m) !== m || !nonnegativeCode(tag, 8191) ||
        fn.review_source_binary(word, m, tag) !== 1) return mismatch();
    return { coefficient: tag >= 4096 ? -m : m, index: tag & 4095 };
  });
}

export function sourceCell(hint: number, rounded: number, numerator: bigint) {
  if (!Number.isFinite(hint) || !Number.isFinite(rounded) || typeof numerator !== 'bigint') return;
  const side = numerator < 0n ? 2 : numerator > 0n ? 1 : 0;
  return source.call(({ fn }) => {
    const value = fn.source_cell(hint, rounded, side);
    if (!nonnegativeCode(value, 1) || fn.review_source_cell(hint, rounded, side, value) !== 1) return mismatch();
    return value === 1;
  });
}

function copy(target: DataView, values: readonly number[], offset: number) {
  for (let i = 0; i < values.length; i++) target.setFloat64(offset + i * 8, values[i], true);
}
function intact(target: DataView, saved: readonly number[], current: readonly number[], offset: number) {
  if (current.length !== saved.length) return mismatch();
  for (let i = 0; i < saved.length; i++) {
    if (!Object.is(saved[i], target.getFloat64(offset + i * 8, true)) ||
        !Object.is(saved[i], current[i])) return mismatch();
  }
}

// Both arrays include the RHS. Conversion of an oversized integer to a
// signed infinity preserves its direction. Only a verified direct row
// uses the converted numbers, all of which are then exact small integers.
export function sourceRow(original: readonly number[], compiled: readonly number[]) {
  if (!Array.isArray(original) || !Array.isArray(compiled)) return;
  const n = original.length;
  if (n < 1 || n > 513 || n !== compiled.length) return;
  for (let i = 0; i < n; i++) {
    const v = compiled[i];
    if (!Number.isFinite(original[i]) || (!Number.isInteger(v) && v !== Infinity && v !== -Infinity)) return;
  }
  return source.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(n * 16);
    const data = new DataView(buffer, Number(ptr), 16 * n);
    const before = original.slice(), after = compiled.slice();
    copy(data, before, 0);
    copy(data, after, 8 * n);
    const check = () => {
      if (memory.buffer !== buffer) return mismatch();
      intact(data, before, original, 0);
      intact(data, after, compiled, 8 * n);
    };
    const size = BigInt(n);
    const args = [ptr, size, ptr + 8n * size, size] as const;
    const action = fn.source_row(...args);
    check();
    if (!nonnegativeCode(action, 2) || fn.review_source_row(...args, action) !== 1) return mismatch();
    check();
    return action;
  });
}

// Wire format only. The kernel consumes canonical 64-bit limbs and
// chooses its own fragment boundaries, sign-independent of this transport.
const limit = 1n << 4096n;
export function sourcePlan(n: bigint, d: bigint) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || n <= 0n || d <= 0n || n >= limit || d >= limit) return;
  return source.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(1024);
    const bytes = new DataView(buffer, Number(ptr), 1024);
    let offset = 0;
    const put = (value: bigint) => {
      const base = offset;
      while (value) {
        bytes.setBigUint64(offset, value, true);
        value >>= 64n;
        offset += 8;
      }
      return BigInt((offset - base) / 8);
    };
    const count = put(n), ds = ptr + BigInt(offset), width = put(d);
    const args = [ptr, count, ds, width] as const;
    const input = new Uint8Array(buffer, Number(ptr), offset);
    const saved = input.slice();
    const check = () => {
      if (memory.buffer !== buffer || !saved.every((v, i) => input[i] === v)) return mismatch();
    };
    const out = fn.source_plan(...args);
    check();
    if (!Array.isArray(out) || out.length !== 5) return mismatch();
    const [factor, ...words] = out;
    if (!nonnegativeCode(factor, 0x7fffffff) ||
        !words.every((v): v is bigint => typeof v === 'bigint' && BigInt.asIntN(64, v) === v) ||
        fn.review_source_plan(...args, factor, ...words) !== 1) return mismatch();
    check();
    // Zero factor is the kernel's checked refusal. Missing evidence is
    // undefined and must block this solve, even when the value is optional.
    if (factor === 0) return null;
    const parts: number[] = [];
    for (const raw of words) {
      if (raw === 0n) break;
      bits.setBigUint64(0, raw);
      const value = bits.getFloat64(0);
      if (!Number.isFinite(value) || value <= 0) return mismatch();
      parts.push(value);
    }
    if (!parts.length) return mismatch();
    return { factor, parts };
  });
}

export function sourceMatch(parts: readonly number[], factor: number, value: number, sign: 1 | -1) {
  if (!Array.isArray(parts) || !Number.isFinite(value) || !Number.isSafeInteger(factor) ||
      (sign !== 1 && sign !== -1)) return;
  const n = parts.length;
  if (n < 1 || n > 4) return;
  for (let i = 0; i < n; i++) if (!Number.isFinite(parts[i]) || parts[i] <= 0) return;
  return source.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(8 * n);
    const data = new DataView(buffer, Number(ptr), 8 * n);
    const original = parts.slice();
    copy(data, original, 0);
    const check = () => {
      if (memory.buffer !== buffer) return mismatch();
      intact(data, original, parts, 0);
    };
    const args = [ptr, BigInt(n), factor, value, sign === 1 ? 1 : 2] as const;
    const ok = fn.source_match(...args);
    check();
    if (!nonnegativeCode(ok, 1) || fn.review_source_match(...args, ok) !== 1) return mismatch();
    check();
    return ok === 1;
  });
}
