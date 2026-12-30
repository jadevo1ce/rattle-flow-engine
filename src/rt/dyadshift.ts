import { rattleOnly } from './execution';
import { limbBytes, readMagnitude, writeMagnitude } from './limbCodec';
import { kernelScratch, runtime, type KernelApi } from './runtime';
import { wasm } from './dyadshift.generated';

const rt = runtime('dyadshift', wasm);
const rounding = runtime('dyadshift.round_shift', wasm);
const sources = runtime('dyadshift.source', wasm);
const limits = runtime('dyadshift.limit', wasm);
const bias = 1074, maxShift = 2097;
const slots = 262144, outputWords = 2097152;
const word = 1n << 32n, pair = 1n << 64n, limit = 1n << 16384n;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

function valid(e: number) {
  return Number.isInteger(e) && e >= -bias && e <= maxShift;
}

function width(x: bigint) {
  const a = x < 0n ? -x : x;
  return a < word ? 1 : a < pair ? 2 : Math.ceil(a.toString(16).length / 8);
}

function invalid(): never { throw new Error('Invalid dyadic shift receipt'); }

// Compare raw words only. The host never reconstructs a mathematical
// shift as evidence. Keep separate snapshots for reentrant callers on
// the other channels and do not retain multi-megabyte packet storage.
function same(snapshot: Uint32Array, actual: Uint32Array, offset = 0) {
  for (let i = 0, n = actual.length; i < n; i++) if (snapshot[offset+i] !== actual[i]) return false;
  return true;
}
type Batch = { saved: Uint32Array };
const batches = kernelScratch<Batch>(() => ({ saved: new Uint32Array(0) }));
function batchSnapshot(batch: Batch, words: number) {
  if (words > 65536) return new Uint32Array(words);
  if (batch.saved.length < words) batch.saved = new Uint32Array(Math.min(65536, Math.max(128, 2*words)));
  return batch.saved;
}

// Only active (nonzero and displaced) coefficients are sent. Both
// exponent fields carry the same bias. A packet can end between any
// two slots, including two members of the same LP row.
function shiftBatch({ fn, memory, workspace }: KernelApi, xs: bigint[], es: number[], us: number[],
  out: bigint[], scratch: Batch) {
  if (typeof fn.shift_dyads !== 'function' || typeof fn.review_shift_dyads !== 'function') return;
  for (let first = 0; first < xs.length;) {
    let end = first, count = 0, words = 0, results = 0;
    while (end < xs.length && count < slots) {
      const x = xs[end], e = es[end], u = us[end];
      if (x && e !== u) {
        const w = width(x), size = w + 2 + ((e-u) >>> 5);
        if (results + size > outputWords) break;
        words += w;
        results += size;
        count++;
      }
      end++;
    }
    if (!count) break;
    const bytes = (words + 5*count + results) * 4;
    const { ptr, buffer } = workspace(bytes);
    const start = Number(ptr), base = start + 4*words, dest = base + 20*count;
    const input = new DataView(buffer, start, 4*words);
    const spans = new Uint32Array(buffer, base, 5*count);
    let src = 0, k = 0;
    for (let i = first; i < end; i++) {
      const x = xs[i], e = es[i], u = us[i];
      if (!x || e === u) continue;
      const negative = x < 0n;
      const len = writeMagnitude(input, 4*src, negative ? -x : x);
      spans[k++] = src;
      spans[k++] = len;
      spans[k++] = +negative;
      spans[k++] = e + bias;
      spans[k++] = u + bias;
      src += len;
    }
    const inputLength = words + 5*count;
    const before = batchSnapshot(scratch, inputLength + results);
    const sent = new Uint32Array(buffer, start, inputLength);
    const received = new Uint32Array(buffer, dest, results);
    before.set(sent);
    received.fill(0xffff_ffff);
    const w = BigInt(words), p = BigInt(base), n = BigInt(count), q = BigInt(dest), m = BigInt(results);
    const status = fn.shift_dyads(ptr, w, p, n, q, m);
    if (status !== 1 || memory.buffer !== buffer || !same(before, sent)) invalid();
    before.set(received, inputLength);
    const checked = fn.review_shift_dyads(ptr, w, p, n, q, m);
    if (checked !== 1 || memory.buffer !== buffer || !same(before, sent)
        || !same(before, received, inputLength)) invalid();

    const view = new DataView(buffer, dest, 4*results);
    let pos = 0, slot = 0;
    for (let i = first; i < end; i++) {
      const x = xs[i], e = es[i], u = us[i];
      if (!x || e === u) continue;
      const sign = view.getUint32(pos, true);
      // The byte-for-byte checked span already contains the input
      // width. Avoid converting the same wide integer to hex twice.
      const len = spans[slot + 1] + ((e-u) >>> 5) + 1;
      slot += 5;
      const magnitude = readMagnitude(view, pos + 4, len);
      out[i] = sign ? -magnitude : magnitude;
      pos += 4*(len+1);
    }
    first = end;
  }
  return out;
}

/** Return only a complete vector. Zeros and equal-unit entries are
 * transported unchanged, even when the shift accelerator is absent. */
export function shiftDyadics(values: readonly bigint[], exponents: readonly number[],
  units: readonly number[]): bigint[] | undefined {
  if (!Array.isArray(values) || !Array.isArray(exponents) || !Array.isArray(units)) return;
  const n = values.length;
  if (n !== exponents.length || n !== units.length) return;
  const xs = values.slice(), es = exponents.slice(), us = units.slice();
  let active = false;
  for (let i = 0; i < n; i++) {
    const x = xs[i], e = es[i], u = us[i];
    if (typeof x !== 'bigint' || !valid(e) || !valid(u)) return;
    if (!x || e === u) continue;
    if (e < u || e-u > maxShift) return;
    if (!rattleOnly) xs[i] = x << BigInt(e-u);
    else {
      if (x <= -limit || x >= limit) return;
      active = true;
    }
  }
  if (!active) return xs;
  if (!littleEndian || !rt.enabled) return;
  const out = xs.slice();
  return rt.call(api => {
    if (!shiftBatch(api, xs, es, us, out, batches())) return;
    if (values.length !== n || exponents.length !== n || units.length !== n) return;
    for (let i = 0; i < n; i++)
      if (values[i] !== xs[i] || exponents[i] !== es[i] || units[i] !== us[i]) return;
    return out;
  });
}

const roundSnapshot = kernelScratch(() => new Uint32Array(3 * limbBytes / 4));

// Recovery must work after either a qround failure or a fault in the LP
// batch shifter. It has a private lazy workspace and its own failure latch.
export function roundShift(x: bigint, left: number, trim = 0): bigint | undefined {
  if (typeof x !== 'bigint' || x < 0n || x >= limit || !Number.isInteger(left) || left < 0 || left > 16383
      || !Number.isInteger(trim) || trim < 0 || trim > 53) return;
  // A live batch must remain non-reentrant. An already failed batch
  // cannot disable the dedicated recovery endpoint.
  if (!rt.enabled && !rt.failed) return;
  return rounding.call(({ fn, workspace, memory }) => {
    if (typeof fn.round_shift !== 'function' || typeof fn.review_round_shift !== 'function') return;
    // At most 512 input and 1024 output words, even with a full carry.
    const { ptr, buffer } = workspace(3 * limbBytes);
    const view = new DataView(buffer, Number(ptr), 3 * limbBytes);
    const size = writeMagnitude(view, 0, x);
    const count = size - 1 + ((64 + left - trim) >>> 5);
    const source = new Uint32Array(buffer, Number(ptr), size);
    const target = new Uint32Array(buffer, Number(ptr) + limbBytes, count);
    const snapshot = roundSnapshot();
    snapshot.set(source);
    target.fill(0xffff_ffff);
    const n = BigInt(size), dst = ptr + BigInt(limbBytes), m = BigInt(count);
    const status = fn.round_shift(ptr, n, dst, m, left, trim);
    if (status !== 1 || memory.buffer !== buffer || !same(snapshot, source)) invalid();
    snapshot.set(target, size);
    const checked = fn.review_round_shift(ptr, n, dst, m, left, trim);
    if (checked !== 1 || memory.buffer !== buffer || !same(snapshot, source)
        || !same(snapshot, target, size)) invalid();
    return readMagnitude(view, limbBytes, count);
  });
}

// A binary64 input has at most two significand words. The largest
// packet holds 2 input words + 5 span words + 37 output words. Share
// already verified powers within one healthy channel only. A repeated
// denominator never needs another call into Wasm.
function makeScale(channel: typeof rt) {
  // Each channel has its own scale receipts and writable packet.
  const cache = kernelScratch(() => ({
    powers: [] as bigint[],
    last: [] as { coefficient: bigint; result: bigint }[],
  }));
  const scratch = kernelScratch<Batch>(() => ({ saved: new Uint32Array(44) }));
  return (x: bigint, shift: number) => {
    if (!littleEndian || !channel.enabled) return;
    const { powers, last } = cache();
    if (x === 1n && powers[shift] !== undefined) return powers[shift];
    if (x !== 1n && last[shift]?.coefficient === x) return last[shift].result;
    const result = channel.call(api =>
      shiftBatch(api, [x], [shift], [0], [], scratch())?.[0]);
    if (result !== undefined) {
      if (x === 1n) powers[shift] = result;
      else last[shift] = { coefficient: x, result };
    }
    return result;
  };
}
const sourceScale = makeScale(sources);
const limitScale = makeScale(limits);

export function sourceDenominator(index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= bias) return;
  return sourceScale(1n, bias - index);
}

export function limitFraction(coefficient: bigint, exponent: number) {
  if (typeof coefficient !== 'bigint' || coefficient <= -(1n << 53n) || coefficient >= (1n << 53n)
      || !Number.isInteger(exponent) || exponent < -bias || exponent > 1023) return;
  if (!coefficient || !exponent) return { numerator: coefficient, denominator: 1n };
  if (exponent < 0) {
    const denominator = limitScale(1n, -exponent);
    return denominator === undefined ? undefined : { numerator: coefficient, denominator };
  }
  const numerator = limitScale(coefficient, exponent);
  return numerator === undefined ? undefined : { numerator, denominator: 1n };
}
