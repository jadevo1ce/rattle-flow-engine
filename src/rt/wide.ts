import { wasm } from './wide.generated';
import { runtime } from './runtime';
import { fitsLimbs, limbBytes, readMagnitude, writeMagnitude } from './limbCodec';
import { wordCheck, wordCheckBatch } from './wordcheck';

const rt = runtime('wide', wasm);
const slot = 512;
const limit = 1n << BigInt(24 * slot);
const inputBytes = 4 * slot * Int32Array.BYTES_PER_ELEMENT;
const coefficientBytes = 2 * slot * BigInt64Array.BYTES_PER_ELEMENT;
const capacity = 2 * slot + 3;
const outputBytes = capacity * BigInt64Array.BYTES_PER_ELEMENT;
const packedBytes = 3084;

function invalidFrontier(): never { throw new Error('Invalid wide face support'); }

// The seed mask contains only unpinned nonzero coefficients. A pivot's
// support starts with its own column. Stage only the strictly later links
// so an unrelated component cannot certify itself by its diagonal.
export function wideReach(
  seed: Uint8Array, lookup: (column: number) => readonly number[] | undefined,
) {
  const n = seed.length, maxLinks = Math.min(n * n, 65536);
  const bytes = maxLinks * 4 + n * 2;
  if (!n || bytes > 0x2000_0000) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (fn.wide_frontier === fn.review_frontier) invalidFrontier();
    const { ptr, buffer } = workspace(bytes);
    const links = new Uint32Array(buffer, Number(ptr), maxLinks);
    const marksPtr = ptr + BigInt(links.byteLength), size = BigInt(n);
    const marks = new Uint8Array(buffer, Number(marksPtr), n);
    marks.set(seed);
    const active: number[] = [], pivots: (readonly number[])[] = [];
    let start = 0, base = 0, end = 0;
    for (;;) {
      const reply = fn.wide_frontier(marksPtr, size, ptr + BigInt(base * 4), BigInt(end - base), BigInt(start));
      if (!Array.isArray(reply) || reply.length !== 2 || reply[1] !== 1 || memory.buffer !== buffer
          || typeof reply[0] !== 'bigint' || reply[0] < BigInt(start) || reply[0] > size) invalidFrontier();
      const j = Number(reply[0]);
      if (j === n) break;
      if (active.length === 4096) return;
      const columns = lookup(j);
      if (!columns) return;
      active.push(j);
      start = j + 1;
      base = end;
      if (!columns.length) continue;
      if (columns[0] !== j || end + columns.length - 1 > maxLinks) return;
      pivots.push(columns);
      for (let i = 1; i < columns.length; i++) links[end++] = columns[i];
    }

    // Discard the mutable walk. Rebuild its full union from the original
    // row and the immutable supports, and bind both read-only arguments
    // to those host snapshots before accepting even an empty selection.
    function checkLinks() {
      let k = 0;
      for (const columns of pivots) for (let i = 1; i < columns.length; i++) {
        if (links[k++] !== columns[i]) invalidFrontier();
      }
      if (k !== end) invalidFrontier();
    }
    checkLinks();
    marks.set(seed);
    const selected = new Uint8Array(buffer, Number(marksPtr) + n, n);
    selected.fill(0);
    for (const j of active) selected[j] = 1;
    if (fn.review_frontier(marksPtr, size, ptr, BigInt(end), marksPtr + BigInt(n), size) !== 1
        || memory.buffer !== buffer) invalidFrontier();
    checkLinks();
    for (let i = 0, k = 0; i < n; i++) {
      const tag = active[k] === i ? 1 : 0;
      if (selected[i] !== tag || marks[i] !== tag) invalidFrontier();
      k += tag;
    }
    return active;
  });
}

const factorMax = 0xffff_ffffn;
const productBytes = limbBytes + 4;

// An ordered gcd and its two exact divisions have already been checked.
// Scale both numerators and the unreduced denominator in one pass. The
// small factor on the right can come from either side of the product.
export function wideCross(a: bigint, b: bigint, u: bigint, p: bigint, q: bigint) {
  if (!rt.enabled || !fitsLimbs(a) || !fitsLimbs(b) || !fitsLimbs(u) || !fitsLimbs(q)
      || typeof p !== 'bigint' || b <= 0n || p <= 0n || p > factorMax || q <= 0n) return;
  const absU = u < 0n ? -u : u;
  const small = q <= factorMax ? q : absU;
  if (!small || small > factorMax) return;
  return rt.call(({ fn, workspace, memory }) => {
    const size = 3 * (limbBytes + productBytes);
    const { ptr, buffer } = workspace(size);
    const view = new DataView(buffer, Number(ptr), size);
    const x = writeMagnitude(view, 0, a < 0n ? -a : a);
    const y = writeMagnitude(view, limbBytes, b);
    const z = writeMagnitude(view, 2 * limbBytes, q <= factorMax ? absU : q);
    const first = 3 * limbBytes, second = first + productBytes, third = second + productBytes;
    const ok = fn.objective_cross(ptr, BigInt(x), ptr + BigInt(limbBytes), BigInt(y),
      ptr + BigInt(2 * limbBytes), BigInt(z), Number(p), Number(small),
      ptr + BigInt(first), BigInt(x + 1), ptr + BigInt(second), BigInt(z + 1),
      ptr + BigInt(third), BigInt(y + 1));
    if (ok !== 1 || memory.buffer !== buffer) throw new Error('Invalid wide objective packet');
    const l = readMagnitude(view, first, x + 1), r = readMagnitude(view, second, z + 1);
    const left = a < 0n ? -l : l, right = u < 0n ? -r : r, den = readMagnitude(view, third, y + 1);
    // Re-encode every signed product in a separate kernel, from the
    // original order and factors. Never verify only a cancelled sum.
    const match = wordCheckBatch([[a,p,0n,0n,left],[u,q,0n,0n,right],[b,p,0n,0n,den]]);
    if (match === false) throw new Error('Incorrect wide objective product');
    if (match) return [left, right, den] as const;
  });
}

function supported(value: bigint) {
  return typeof value === 'bigint' && value > -limit && value < limit;
}

/** Signed a*b - c*d. A missing receipt certifies no result. The caller's
 * limits on each intermediate product still apply separately.
 */
export function wideMulSub(a: bigint, b: bigint, c: bigint, d: bigint): bigint | undefined {
  if (!rt.enabled || !supported(a) || !supported(b) || !supported(c) || !supported(d)) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(inputBytes + coefficientBytes + outputBytes + packedBytes);
    const out = ptr + BigInt(inputBytes);
    // Before convolution its coefficient array is free for one magnitude
    // at a time. Only Rattle interprets the signed base-2^24 layout.
    const source = new DataView(buffer, Number(out), coefficientBytes);
    function load(x: bigint, index: number) {
      const bytes = 4 * writeMagnitude(source, 0, x < 0n ? -x : x);
      const n = fn.load_words(out, BigInt(bytes), +(x < 0n), ptr + BigInt(index * slot * 4));
      if (typeof n !== 'bigint' || n < 0n || n > 512n || memory.buffer !== buffer)
        throw new Error('Invalid wide operand');
      return n;
    }
    const lengths = [load(a, 0), load(b, 1), load(c, 2), load(d, 3)] as const;
    if (fn.mul_sub(ptr, ...lengths, out) !== 1 || memory.buffer !== buffer) return;
    const width = fn.product_span(...lengths);
    if (typeof width !== 'bigint' || width < 0n || width >= 1024n || memory.buffer !== buffer) return;
    const normalizedPtr = out + BigInt(coefficientBytes), bytesPtr = normalizedPtr + BigInt(outputBytes);
    const code = fn.normalize(out, width, normalizedPtr);
    if (typeof code !== 'number' || !Number.isInteger(code) || Object.is(code, -0)
        || code < 0 || code > 2 * capacity || memory.buffer !== buffer) return;
    if (fn.review_normalized(out, normalizedPtr, bytesPtr, ...lengths, width, code) !== 1
        || memory.buffer !== buffer) throw new Error('Invalid wide normalization');
    const negative = code > capacity;
    const bytes = 3 * (negative ? code - capacity : code);
    // The last limb may extend beyond the checked digit stream. Zero
    // only its padding, then use the same codec as the 32-bit kernels.
    const view = new DataView(buffer, Number(bytesPtr), packedBytes);
    for (let i = bytes; i % 4; i++) view.setUint8(i, 0);
    const magnitude = readMagnitude(view, 0, Math.ceil(bytes / 4));
    const result = negative ? -magnitude : magnitude;
    if (wordCheck(a, b, -c, d, result) === true) return result;
  });
}
