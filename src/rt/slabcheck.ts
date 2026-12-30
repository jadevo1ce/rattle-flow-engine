import { wasm } from './slabcheck.generated';
import { rattleOnly } from './execution';
import { kernelScratch, runtime, type KernelApi } from './runtime';

const rt = runtime('slabcheck', wasm);
const limit = 1n << 59n, empty = -(1n << 63n);

/** Decode signed polynomial coefficients. No value can be used until an
 * independent evaluation of the original factors has agreed with it. */
export function slabCarry(raw: BigInt64Array, span: number): bigint[] | undefined {
  if (!rt.enabled || !Number.isInteger(span) || span < 1 || span > 63
    || !raw.length || raw.length % span || raw.length > 192 * span) return;
  return rt.call(({ fn, memory, workspace }) => {
    if (typeof fn.slab_carry !== 'function') return;
    const count = raw.length, size = BigInt(count);
    const { ptr, buffer } = workspace(16 * count), out = ptr + 8n * size;
    const input = new BigInt64Array(buffer, Number(ptr), count);
    for (let i = 0; i < count; i++) {
      const word = raw[i];
      if (word <= -limit || word >= limit) return;
      input[i] = word;
    }
    new BigInt64Array(buffer, Number(out), count).fill(empty);
    if (fn.slab_carry(ptr, size, out, size, BigInt(span)) !== 1) return;
    const after = new BigInt64Array(memory.buffer, Number(ptr), count);
    const words = new BigInt64Array(memory.buffer, Number(out), count);
    for (let i = 0; i < count; i++) if (after[i] !== raw[i]) return;
    const result: bigint[] = [];
    for (let i = 0; i < count; i += span) {
      let value = words[i + span - 1];
      if (value === empty) return;
      for (let j = i + span - 2; j >= i; j--) {
        const low = words[j];
        if (low < 0n || low >= 8388608n) return;
        value = (value << 23n) | low;
      }
      result.push(value);
    }
    return result;
  });
}

// A nested solve in another kernel domain must not overwrite the outer
// scan's original packet before its independent reader has finished.
const scanScratch = kernelScratch(() => ({ packet: new Uint32Array(0) }));

function invalid(): never {
  throw new Error('Invalid slab scan receipt');
}

// The first block is the nonnegative threshold. Reserve the same width
// for every value, with zero extension. Only sign and zero matter to a
// basic variable, so that path uses the one-word magnitude of its sign.
export function slabScan(values: readonly bigint[], cutoff: bigint, basis?: readonly number[]) {
  const n = values.length;
  if (!rt.enabled || !n || n > 100000 || typeof cutoff !== 'bigint' || cutoff < 0n
    || (basis && (basis.length !== n || cutoff))) return;
  return rt.call(({ fn, memory, workspace }) => {
    if (typeof fn.slab_scan !== 'function') return;
    if (rattleOnly && (typeof fn.review_slab_scan !== 'function' || fn.slab_scan === fn.review_slab_scan)) return;
    const original = values.slice(), columns = basis?.slice();
    let largest = cutoff;
    for (const value of original) {
      if (typeof value !== 'bigint') return;
      if (!columns && (value < 0n ? -value : value) > largest) largest = value < 0n ? -value : value;
    }
    const width = columns ? 1 : Math.ceil(largest.toString(16).length / 8);
    if (width > 1024) return;
    const count = (n + 1) * width, end = n + count;
    const scratch = scanScratch();
    if (scratch.packet.length < end) scratch.packet = new Uint32Array(Math.max(1024, end));
    const packet = scratch.packet.subarray(0, end);
    packet.fill(0);
    for (let j = -1; j < n; j++) {
      const v = j < 0 ? cutoff : original[j];
      if (j >= 0) packet[j] = +(v < 0n) | (columns && columns[j] < 0 ? 2 : 0);
      let offset = n + width * (j + 1);
      if (columns) packet[offset] = +!!v;
      else for (let x = v < 0n ? -v : v; x; x >>= 32n) packet[offset++] = Number(BigInt.asUintN(32, x));
    }
    const { ptr } = workspace(4 * (end + n));
    const size = BigInt(n);
    const args = [ptr, size, ptr + 4n * size, BigInt(count), BigInt(width),
      ptr + BigInt(4 * end), size] as const;
    // Restage every input and clear all outputs, including the unread
    // suffix. Neither reader receives the other's proposed stopping point.
    const read = (scan: () => ReturnType<KernelApi['fn'][string]>) => {
      const view = new Uint32Array(memory.buffer, Number(ptr), end + n);
      view.set(packet);
      view.fill(5, end);
      const stop = scan();
      if (typeof stop !== 'bigint' || stop < 1n || stop > size) return invalid();
      const words = new Uint32Array(memory.buffer, Number(ptr), end + n);
      for (let i = 0; i < end; i++) if (words[i] !== packet[i]) invalid();
      if (values.length !== n || basis?.length !== columns?.length) invalid();
      const used = Number(stop);
      for (let i = 0; i < n; i++) {
        if (original[i] !== values[i] || !Object.is(columns?.[i], basis?.[i])) invalid();
        if (i < used ? words[end+i] > 4 : words[end+i] !== 5) invalid();
      }
      return words.slice(end, end + used);
    };
    const first = read(() => fn.slab_scan(...args));
    if (rattleOnly) {
      const checked = read(() => fn.review_slab_scan(...args));
      if (first.length !== checked.length || !first.every((mark,i) => mark === checked[i])) invalid();
      return first;
    }
    // Retain the former mathematical cross-check in the comparison build.
    for (let i = 0; i < first.length; i++) {
      const code = first[i], x = original[i], artificial = columns && columns[i] < 0;
      if (code === 0 ? x !== 0n
        : code === 1 ? x <= 0n || artificial || x > cutoff
        : code === 2 ? artificial || x <= cutoff
        : code === 3 ? x >= 0n
        : code === 4 ? !artificial || x <= 0n : true) invalid();
      if (code >= 3 ? i + 1 !== first.length : i + 1 === first.length && first.length < n) invalid();
    }
    return first;
  });
}
