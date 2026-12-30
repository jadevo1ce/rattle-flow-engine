import { rattleOnly } from './execution';
import { wordCheck, wordCheckBatch, type WordRelation } from './wordcheck';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';
import { wasm } from './limbdiv.generated';
import { fullCheck } from './fullcheck';
import { fullBytes, fitsFull, fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';

const rt = runtime('limbdiv', wasm);
const bounds = runtime('limbdiv.bound', wasm, 65536, 'remainder_class');
const review = runtime('limbdiv.review', wasm, 65536, 'review_remainder');
type RemainderCode = 0 | 1 | 2;

function inspectRemainder(api: KernelApi, d: bigint, r: bigint, mode: 0 | 1, audit: boolean) {
  const { fn, memory } = api;
  if (fn.remainder_class === fn.review_remainder
      || typeof (audit ? fn.review_remainder : fn.remainder_class) !== 'function') return;
  const { ptr, buffer } = api.workspace(2 * fullBytes);
  const view = new DataView(buffer, Number(ptr), 2 * fullBytes);
  const nd = writeMagnitude(view, 0, d);
  const nr = writeMagnitude(view, fullBytes, r);
  const width = Math.max(nd, nr);
  padMagnitude(view, 0, nd, width);
  padMagnitude(view, fullBytes, nr, width);
  const rp = ptr + BigInt(fullBytes), size = BigInt(width);
  const code = audit ? fn.review_remainder(ptr, size, rp, size, mode)
    : fn.remainder_class(ptr, size, rp, size, mode);
  if ((code !== 0 && code !== 1 && code !== 2) || Object.is(code, -0)) return;
  const intact = () => {
    const copy = new DataView(memory.buffer, Number(ptr), 2 * fullBytes);
    return readMagnitude(copy, 0, width) === d && readMagnitude(copy, fullBytes, width) === r;
  };
  return { code, intact } as const;
}

// Both readers start from the original divisor and the captured remainder.
// A verified rejection (0) invalidates the division proposal. A missing
// reader has no verdict. Only mode 0 permits a zero remainder (1).
export function checkedRemainder(origin: WebAssembly.Memory, d: bigint, r: bigint,
    mode: 0 | 1): RemainderCode | undefined {
  if (!fitsFull(d) || !fitsFull(r) || d < 0n || r < 0n || (!Object.is(mode, 0) && mode !== 1)) return;
  const first = bounds.failed ? bounds.isolated() : bounds;
  const second = review.failed ? review.isolated() : review;
  if (!first?.enabled || !second?.enabled) return;
  const epoch = kernelFailureEpoch();
  return first.call<RemainderCode | undefined>(a => {
    if (a.memory === origin) return;
    const claim = inspectRemainder(a, d, r, mode, false);
    if (!claim || !claim.intact() || epoch !== kernelFailureEpoch()) return;
    return second.call<RemainderCode | undefined>(b => {
      if (b.memory === origin || b.memory === a.memory || b.fn.review_remainder === a.fn.remainder_class) return;
      const proof = inspectRemainder(b, d, r, mode, true);
      if (!proof || proof.code !== claim.code || !proof.intact() || !claim.intact()
          || epoch !== kernelFailureEpoch()) return;
      return claim.code;
    });
  });
}

type Division = { quotient: bigint; remainder: bigint };
type DriverCut = readonly [bigint, bigint];
const maxDriver = BigInt(Number.MAX_SAFE_INTEGER);

// Four disjoint little-endian word slices. Rattle initializes both outputs,
// including the high quotient words, even on a reused workspace.
const capacity = 4 * limbBytes;

// Magnitudes are unsigned. Only the unique bounded remainder can attest
// a truncating quotient. Missing independent verification is not a mismatch.
function identity(memory: WebAssembly.Memory, q: bigint, d: bigint, r: bigint, n: bigint) {
  const code = checkedRemainder(memory, d, r, 0);
  if (!code) return code;
  const valid = rattleOnly ? wordCheck(q, d, r, 1n, n) : q * d + r === n;
  return valid === undefined ? undefined : valid ? code : 0;
}

// Unsigned division in a single call, including the final quotient
// correction. The independent product and reduced remainder pin both outputs.
export function fullDivision(n: bigint, d: bigint): Division | undefined {
  if (!rt.enabled || !fitsFull(n) || !fitsFull(d) || n < 0n || d <= 0n) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(4 * fullBytes);
    const view = new DataView(buffer, Number(ptr), 4 * fullBytes);
    const a = writeMagnitude(view, 0, n);
    const b = writeMagnitude(view, 2 * fullBytes, d);
    const stride = BigInt(fullBytes);
    const accepted = fn.full_div(ptr, BigInt(a), ptr + stride, BigInt(a),
      ptr + 2n * stride, BigInt(b), ptr + 3n * stride, BigInt(b));
    if (accepted !== 1) throw new Error('Invalid full division status');
    const out = new DataView(memory.buffer, Number(ptr), 4 * fullBytes);
    const quotient = readMagnitude(out, fullBytes, a);
    const remainder = readMagnitude(out, 3 * fullBytes, b);
    const code = checkedRemainder(memory, d, remainder, 0);
    if (code === undefined) return;
    if (!code || fullCheck(quotient, d, remainder, 1n, n) !== true) {
      throw new Error('Unverified full division');
    }
    return { quotient, remainder };
  });
}

/** Signed truncating division. A nonzero remainder is a completed result.
 * Unsupported operands or a failed runtime return undefined for the caller's
 * arbitrary-precision fallback.
 */
export function limbDivRem(n: bigint, d: bigint): Division | undefined {
  return divide(n, d, 'pair');
}

/** An equivalent integer split, never an LP value. Null proves the
 * driver count is too large. Undefined requests exact host division. */
export function driveCut(n: bigint, d: bigint): DriverCut | null | undefined {
  return divide(n, d, 'cut');
}

function divide(n: bigint, d: bigint, kind: 'pair'): Division | undefined;
function divide(n: bigint, d: bigint, kind: 'cut'): DriverCut | null | undefined;
function divide(n: bigint, d: bigint, kind: 'exact'): bigint | null | undefined;
function divide(n: bigint, d: bigint, kind: 'pair' | 'cut' | 'exact'): Division | DriverCut | bigint | null | undefined {
  const cut = kind === 'cut';
  if (!rt.enabled || !fitsLimbs(n) || !fitsLimbs(d) || d === 0n || (cut && (n < 0n || d < 0n))) return;
  const dividend = n < 0n ? -n : n;
  const divisor = d < 0n ? -d : d;
  return rt.call<Division | DriverCut | bigint | null | undefined>(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(capacity);
    const view = new DataView(buffer, Number(ptr), capacity);
    const nw = writeMagnitude(view, 0, dividend);
    const nd = writeMagnitude(view, 2 * limbBytes, divisor);
    const qp = ptr + BigInt(limbBytes), dp = ptr + BigInt(2 * limbBytes), rp = ptr + BigInt(3 * limbBytes);
    const a = BigInt(nw), b = BigInt(nd);
    const result = cut
      ? fn.drive_cut(ptr, a, qp, a, dp, b, rp, b)
      : fn.div_limbs(ptr, a, qp, a, dp, b, rp, b, +(n < 0n), +(d < 0n));
    if (!Array.isArray(result) || result.length !== (cut ? 2 : 3)) {
      throw new Error('Invalid limb division status or sign');
    }
    // Keep the validated signs local across the second Wasm call.
    const first = result[0], second = result[1], third = cut ? 0 : result[2];
    if (!cut && (first !== 1 || second !== +((n < 0n) !== (d < 0n)) || third !== +(n < 0n))) {
      throw new Error('Invalid limb division status or sign');
    }
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), capacity);
    const q = readMagnitude(out, limbBytes, nw);
    const r = readMagnitude(out, 3 * limbBytes, nd);
    // Recheck the representation boundary without another division.
    const checked = identity(memory, q, divisor, r, dividend);
    if (checked === undefined) return;
    if (!checked) throw new Error('Invalid limb division identity');
    if (kind === 'exact') return checked === 1 ? (second ? -q : q) : null;
    if (cut) {
      const num = first, den = second;
      if (q > maxDriver) {
        if (num !== 0n || den !== 0n) throw new Error('Invalid driver cut refusal');
        return null;
      }
      if (typeof num !== 'bigint' || den !== (checked === 2 ? 2n : 1n)
          || (checked === 2 ? wordCheck(q, 2n, 1n, 1n, num) !== true : num !== q)) {
        throw new Error('Invalid driver cut');
      }
      return [num, den];
    }
    return { quotient: second ? -q : q, remainder: third ? -r : r };
  });
}

// A completed nonintegral division is final. A missing proof allows
// callers with a second exact method to try that independent route.
export function limbExactReceipt(n: bigint, d: bigint): bigint | null | undefined {
  return divide(n, d, 'exact');
}

export function limbExactDivide(n: bigint, d: bigint): bigint | undefined {
  return limbExactReceipt(n, d) ?? undefined;
}

// Guard the snapshot as well as the Wasm call against reentrant readers.
let batchActive = false;
export const batchExactEnabled = () => !batchActive && rt.enabled;

/** One exact divisor for a complete Bareiss update. Never publish a
 * prefix, even when only the last numerator fails to divide. */
export function batchExactDivide(values: readonly bigint[], divisor: bigint): bigint[] | undefined {
  return divideBatch(values, divisor, false);
}

/** Only ungrouped Bareiss updates may try a short quotient proposal. */
export function divideColumn(values: readonly bigint[], divisor: bigint): bigint[] | undefined {
  return divideBatch(values, divisor, true);
}

function divideBatch(values: readonly bigint[], divisor: bigint, column: boolean): bigint[] | undefined {
  if (!batchExactEnabled() || !fitsLimbs(divisor) || !divisor) return;
  batchActive = true;
  try {
    if (!Array.isArray(values)) return;
    const n = values.length;
    if (!Number.isInteger(n) || n < 1 || n > 8192) return;
    const batch = new Array<bigint>(n);
    let low = 0n, high = 0n;
    for (let i = 0; i < n; i++) {
      const x = values[i];
      if (typeof x !== 'bigint') return;
      if (x < low) low = x;
      else if (x > high) high = x;
      batch[i] = x;
    }
    const peak = high > -low ? high : -low;
    if (!fitsLimbs(peak)) return;
    const width = Math.ceil(peak.toString(16).length / 8);
    // Bound the complete column before considering a shorter encoding.
    if (width * n > 262144) return;
    const negative = divisor < 0n, d = negative ? -divisor : divisor;
    return rt.call(({ fn, workspace, memory }) => {
      // Null allows a full retry. A changed caller snapshot aborts both paths.
      function attempt(w: number, proposal: boolean) {
        const words = w * n, bytes = words * 4, size = 2 * bytes + 2 * limbBytes;
        const { ptr, buffer } = workspace(size);
        const view = new DataView(buffer, Number(ptr), size);
        const length = BigInt(words), nd = BigInt(writeMagnitude(view, 2 * bytes, d));
        for (let i = 0; i < n; i++) {
          const x = batch[i], offset = 4 * i * w;
          const magnitude = x < 0n ? -x : x;
          const used = writeMagnitude(view, offset, proposal ? BigInt.asUintN(32 * w, magnitude) : magnitude);
          padMagnitude(view, offset, used, w);
        }
        const dst = ptr + BigInt(bytes), den = dst + BigInt(bytes), scratch = den + BigInt(limbBytes);
        const code = proposal
          ? fn.batch_low(ptr, length, dst, length, den, nd, scratch, nd, BigInt(w))
          : fn.batch_exact(ptr, length, dst, length, den, nd, scratch, nd, BigInt(w));
        if (code === 0) return null;
        if (code !== 1) throw new Error('Invalid batch division status');
        const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), size);
        if (values.length !== n) return;
        // A short prefix cannot establish divisibility. Preserve all
        // full signed inputs for a possible retry with the old kernel.
        const equations = rattleOnly ? new Array<WordRelation>(n) : undefined;
        const result = proposal || equations ? new Array<bigint>(n) : batch;
        for (let i = 0; i < n; i++) {
          const x = batch[i];
          if (!equations && values[i] !== x) return;
          const q = readMagnitude(out, bytes + 4 * i * w, w);
          const signed = (x < 0n) !== negative ? -q : q;
          if (rattleOnly) equations![i] = [signed, divisor, 0n, 0n, x];
          else if (signed * divisor !== x) {
            if (proposal) return null;
            throw new Error('Invalid batch division identity');
          }
          result[i] = signed;
        }
        if (equations) {
          const valid = wordCheckBatch(equations);
          if (valid === undefined || values.length !== n) return;
          for (let i = 0; i < n; i++) if (values[i] !== batch[i]) return;
          if (valid !== true) {
            if (proposal) return null;
            throw new Error('Invalid batch division identity');
          }
        }
        return result;
      }

      if (column && width > 32 && n >= 6 && (d & 0xffff_ffffn) !== 0n && typeof fn.batch_low === 'function') {
        // A W-word multiple of a D-word divisor has at most W-D+1
        // quotient words. Keep one extra word for the kernel's lookahead.
        const divisorWords = Math.ceil(d.toString(16).length / 8);
        if (divisorWords >= 2 && divisorWords <= width) {
          const result = attempt(width - divisorWords + 2, true);
          if (result !== null) return result;
        }
      }
      return attempt(width, false) ?? undefined;
    });
  } finally {
    batchActive = false;
  }
}

type TripleFrame = { words: Uint32Array; codes: Uint32Array; width: number };
const tripleLimit = 1n << 16384n;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const arrayTag = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint32Array.prototype), Symbol.toStringTag)!.get!;
const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')!.get!;

function wordView(a: Uint32Array, n: number): boolean {
  return ArrayBuffer.isView(a) && Object.getPrototypeOf(a) === Uint32Array.prototype
    && arrayTag.call(a) === 'Uint32Array' && !Object.hasOwn(a, 'buffer') && !Object.hasOwn(a, 'length')
    && !Object.hasOwn(a, 'byteOffset') && !Object.hasOwn(a, 'byteLength')
    && a.length === n && bufferLength.call(a.buffer) >= a.byteOffset + 4 * n;
}

function field(frame: TripleFrame, key: keyof TripleFrame): unknown {
  return Object.getOwnPropertyDescriptor(frame, key)?.value;
}

// A caller may hold a mutable frame, or supply readers for the original
// entries. Reject changes without attributing a caller error to limbdiv.
function stableTriples(frame: TripleFrame, originals: readonly bigint[], cells: bigint[],
  words: Uint32Array, codes: Uint32Array, width: number, digits: Uint32Array, signs: Uint32Array): boolean {
  try {
    if (originals.length !== cells.length) return false;
    for (let i = 0; i < cells.length; i++) {
      if (!Object.hasOwn(originals, i) || originals[i] !== cells[i]) return false;
    }
    if (originals.length !== cells.length || field(frame, 'width') !== width ||
        field(frame, 'words') !== words || field(frame, 'codes') !== codes ||
        !wordView(words, digits.length) || !wordView(codes, signs.length)) return false;
    for (let i = 0; i < signs.length; i++) if (codes[i] !== signs[i]) return false;
    for (let i = 0; i < digits.length; i++) if (words[i] !== digits[i]) return false;
    return true;
  } catch { return false; }
}

/** Divide a complete batch of proposed two-by-two minors. The acceptance
 * check uses the original triples, including the bound on each
 * undivided determinant. Neither kernel can certify its own proposal. */
export function divideTriples(
  packed: TripleFrame, divisor: bigint, originals: readonly bigint[], count: number, limit: bigint,
): bigint[] | undefined {
  if (!batchExactEnabled() || !littleEndian || !Number.isInteger(count) || count < 1 || count > 8192 ||
      !fitsLimbs(divisor) || !divisor || typeof limit !== 'bigint' || limit <= 0n || limit > tripleLimit) return;
  batchActive = true;
  try {
    const size = 1 + 3 * count;
    if (!Array.isArray(originals) || originals.length !== size) return;
    const width = field(packed, 'width');
    if (typeof width !== 'number' || !Number.isInteger(width) || width < 3 || width > 511 || !(width & 1)) return;
    const w = (width - 1) / 2, n = count * width;
    if (count * w * w > 1048576 || n > 262144) return;
    const words = field(packed, 'words') as Uint32Array, codes = field(packed, 'codes') as Uint32Array;
    if (!wordView(words, n) || !wordView(codes, count) ||
        (words.buffer === codes.buffer && words.byteOffset < codes.byteOffset + codes.byteLength
          && codes.byteOffset < words.byteOffset + words.byteLength)) return;
    const digits = new Uint32Array(words), signs = new Uint32Array(codes);
    for (let k = 0; k < count; k++) {
      const end = (k + 1) * width;
      if ((signs[k] !== 1 && signs[k] !== 2) || digits[end - 1] > 1) return;
      if (signs[k] === 2) {
        let i = end - width;
        while (i < end && digits[i] === 0) i++;
        if (i === end) return;
      }
    }

    let low = 0n, high = 0n;
    const cells = new Array<bigint>(size);
    for (let i = 0; i < size; i++) {
      if (!Object.hasOwn(originals, i)) return;
      const x = originals[i];
      if (typeof x !== 'bigint') return;
      cells[i] = x;
      if (!x) continue;
      if (x < low) low = x;
      else if (x > high) high = x;
    }
    const peak = high > -low ? high : -low;
    const ceiling = 1n << BigInt(32 * w);
    if (peak >= ceiling || (w > 1 && peak < (ceiling >> 32n))) return;
    const negative = divisor < 0n, d = negative ? -divisor : divisor;
    const lower = -limit, bytes = n * 4, total = 2 * bytes + 2 * limbBytes;
    return rt.call(({ fn, workspace, memory }) => {
      const { ptr, buffer } = workspace(total);
      const view = new DataView(buffer, Number(ptr), total);
      const data = new Uint32Array(buffer, Number(ptr), 2 * n);
      data.set(digits);
      // A valid quotient has top word at most one, even for divisor ±1.
      data.fill(0xffff_ffff, n);
      const length = BigInt(n), nd = writeMagnitude(view, 2 * bytes, d);
      const code = fn.batch_exact(ptr, length, ptr + BigInt(bytes), length,
        ptr + BigInt(2 * bytes), BigInt(nd), ptr + BigInt(2 * bytes + limbBytes), BigInt(nd), BigInt(width));
      if (code !== 0 && code !== 1) throw new Error('Invalid batch division status');
      const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), total);
      const input = out === view ? data : new Uint32Array(memory.buffer, Number(ptr), n);
      for (let i = 0; i < n; i++) {
        if (input[i] !== digits[i]) throw new Error('Modified batch dividend');
      }
      if (readMagnitude(out, 2 * bytes, nd) !== d) throw new Error('Modified batch divisor');
      if (!code) return;
      if (readMagnitude(out, 2 * bytes + limbBytes, nd)) throw new Error('Invalid batch remainder');

      const result = new Array<bigint>(count);
      const pivot = cells[0];
      const minors = rattleOnly ? new Array<WordRelation>(count) : undefined;
      // originals = [pivot, x0, f0, y0, x1, f1, y1, ...].
      for (let k = 0, i = 1; k < count; k++, i += 3) {
        const offset = 4 * k * width;
        const q = readMagnitude(out, bytes + offset, width);
        const signed = (signs[k] === 2) !== negative ? -q : q;
        if (rattleOnly) {
          const magnitude = readMagnitude(out, offset, width);
          const value = signs[k] === 2 ? -magnitude : magnitude;
          minors![k] = [cells[i], pivot, -cells[i + 1], cells[i + 2], value];
        } else {
          const x = cells[i] * pivot - cells[i + 1] * cells[i + 2];
          if (signed * divisor !== x || (signs[k] === 2 && !q)) {
            // Distinguish a broken division from a bad upstream frame.
            // Only this exceptional path decodes a packed numerator.
            if (q * d !== readMagnitude(out, offset, width)) throw new Error('Invalid batch division identity');
            return;
          }
          if (x <= lower || x >= limit) return;
        }
        result[k] = signed;
      }
      if (minors) {
        // Verify the proposed numerators first. A bad frame is not a
        // division failure; only a bad quotient disables this instance.
        if (wordCheckBatch(minors) !== true) return;
        for (let k = 0; k < count; k++) {
          const x = minors[k][4];
          if (x <= lower || x >= limit) return;
          minors[k] = [result[k], divisor, 0n, 0n, x];
        }
        const checked = wordCheckBatch(minors);
        if (checked === undefined) return;
        if (checked !== true) throw new Error('Invalid batch division identity');
      }
      if (stableTriples(packed, originals, cells, words, codes, width, digits, signs)) return result;
    });
  } catch {
    // Invalid readers, proxies, detached buffers and shared views.
    return;
  } finally {
    batchActive = false;
  }
}

let missingRoundRatio = false;

/** Round an already scaled ratio. The unsigned division and the selected
 * signed integer must both agree with the original operands. */
export function roundRatio(n: bigint, d: bigint, mode: 'floor' | 'ceil' | 'nearest'): bigint | undefined {
  if (missingRoundRatio || !rt.enabled || !fitsLimbs(n) || !fitsLimbs(d) || d <= 0n) return;
  const rule = mode === 'floor' ? 0 : mode === 'ceil' ? 1 : mode === 'nearest' ? 2 : -1;
  if (rule < 0) return;
  const negative = n < 0n, magnitude = negative ? -n : n;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.round_ratio !== 'function') {
      missingRoundRatio = true;
      return;
    }
    const { ptr, buffer } = workspace(capacity);
    const view = new DataView(buffer, Number(ptr), capacity);
    const nw = writeMagnitude(view, 0, magnitude), nd = writeMagnitude(view, 2 * limbBytes, d);
    // The quotient and remainder must overwrite their full spans, including zero tails.
    new Uint32Array(buffer, Number(ptr) + limbBytes, nw).fill(0xffff_ffff);
    new Uint32Array(buffer, Number(ptr) + 3 * limbBytes, nd).fill(0xffff_ffff);
    const a = BigInt(nw), b = BigInt(nd);
    const code = fn.round_ratio(ptr, a, ptr + BigInt(limbBytes), a,
      ptr + BigInt(2 * limbBytes), b, ptr + BigInt(3 * limbBytes), b, +negative, rule);
    if ((code !== 1 && code !== 2) || memory.buffer !== buffer) return;
    if (readMagnitude(view, 0, nw) !== magnitude || readMagnitude(view, 2 * limbBytes, nd) !== d) return;
    const q = readMagnitude(view, limbBytes, nw), r = readMagnitude(view, 3 * limbBytes, nd);
    if (!identity(memory, q, d, r, magnitude) || memory.buffer !== buffer
        || readMagnitude(view, limbBytes, nw) !== q || readMagnitude(view, 2 * limbBytes, nd) !== d
        || readMagnitude(view, 3 * limbBytes, nd) !== r) return;

    // Confirm the sign-sensitive tie and commit the adjustment only in
    // this quotient slot. A failed optional dot product cannot disable it.
    if (fn.confirm_round(ptr + BigInt(limbBytes), a, ptr + BigInt(3*limbBytes), b,
        ptr + BigInt(2*limbBytes), b, +negative, rule, code) !== 1 || memory.buffer !== buffer) return;
    const chosen = readMagnitude(view, limbBytes, nw);
    if (code === 1 ? chosen !== q : wordCheck(q, 1n, 1n, 1n, chosen) !== true) return;
    return negative ? -chosen : chosen;
  });
}

// An older embedded module may lack this entry point. Keep its other
// division exports usable and avoid repeatedly probing the same instance.
let missingFactors = false;
export const sourceFactorsEnabled = () => !missingFactors && batchExactEnabled();

/** One positive common scale and an entire row of positive divisors.
 * Return owned words, independent of this module's reusable workspace. */
export function scaleFactors(common: bigint, ds: readonly bigint[], width: number): Uint32Array | undefined {
  if (!sourceFactorsEnabled() || !Number.isInteger(width) || width < 1 || width > 128
      || typeof common !== 'bigint' || common <= 0n || common >= (1n << BigInt(32 * width))
      || !Array.isArray(ds) || !ds.length || ds.length > 513) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.scale_factors !== 'function') {
      missingFactors = true;
      return;
    }
    const n = ds.length, row = 4 * width, bytes = row * n, size = 2 * (row + bytes);
    const { ptr, buffer } = workspace(size);
    const view = new DataView(buffer, Number(ptr), size);
    const divisorsIn = new Array<bigint>(n);
    padMagnitude(view, 0, writeMagnitude(view, 0, common), width);
    for (let i = 0; i < n; i++) {
      const d = ds[i], pos = row + bytes + i * row;
      if (typeof d !== 'bigint' || d <= 0n || d > common) return;
      divisorsIn[i] = d;
      padMagnitude(view, pos, writeMagnitude(view, pos, d), width);
    }
    const w = BigInt(width), len = BigInt(n * width);
    const q = ptr + BigInt(row), divisors = q + BigInt(bytes);
    const code = fn.scale_factors(ptr, w, q, len, divisors, len, divisors + BigInt(bytes), w);
    if (code === 0) return;
    if (code !== 1) throw new Error('Invalid scale factor status');
    const factors = new Uint32Array(memory.buffer, Number(q), n * width).slice();
    const out = new DataView(factors.buffer);
    const equations = rattleOnly ? new Array<WordRelation>(n) : undefined;
    for (let i = 0; i < n; i++) {
      const value = readMagnitude(out, i * row, width);
      if (rattleOnly) equations![i] = [value, divisorsIn[i], 0n, 0n, common];
      else if (value * divisorsIn[i] !== common) throw new Error('Invalid source scale factor');
    }
    if (equations) {
      const checked = wordCheckBatch(equations);
      if (checked === undefined) return;
      if (checked !== true) throw new Error('Invalid source scale factor');
    }
    if (ds.length !== n) return;
    for (let i = 0; i < n; i++) if (ds[i] !== divisorsIn[i]) return;
    return factors;
  });
}
