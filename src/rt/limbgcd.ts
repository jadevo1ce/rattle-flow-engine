import { fullBytes, fitsFull, fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';
import { wasm } from './limbgcd.generated';

const rt = runtime('limbgcd', wasm, 65536, 'limb_gcd', 'full_gcd', 'ordered_credit', 'audit_gcd', 'audit_multiple', 'audit_span');
let scalar: Pick<typeof rt, 'enabled' | 'call'> = rt;

/** Nonnegative gcd of two signed magnitudes, with gcd(0, 0) = 0.
 * A single call owns both scratch vectors until the last reduction.
 * Unavailable, unsupported or failed operations leave the caller in charge.
 */
export function limbGcd(a: bigint, b: bigint): bigint | undefined {
  return gcd(a, b, limbBytes);
}

export function fullGcd(a: bigint, b: bigint) {
  return gcd(a, b, fullBytes);
}

function gcd(a: bigint, b: bigint, limbBytes: number) {
  const full = limbBytes === fullBytes, fits = full ? fitsFull : fitsLimbs;
  const owner = full ? rt.isolated(rt.failed ? 'recovery' : 'dedicated', 'full_gcd') : scalar;
  if (!owner?.enabled || !fits(a) || !fits(b)) return;
  const check = rt.isolated(rt.failed ? 'recovery' : 'dedicated', 'audit_gcd');
  const gap = BigInt(limbBytes);
  const x = a < 0n ? -a : a;
  const y = b < 0n ? -b : b;
  return owner.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(2 * limbBytes);
    const view = new DataView(buffer, Number(ptr), 2 * limbBytes);
    const left = writeMagnitude(view, 0, x);
    const right = writeMagnitude(view, limbBytes, y);
    const words = Math.max(left, right);
    padMagnitude(view, 0, left, words);
    padMagnitude(view, limbBytes, right, words);
    const length = BigInt(words);
    const result = full ? fn.full_gcd(ptr, length, ptr + gap, length) : fn.limb_gcd(ptr, length, ptr + gap, length);
    if (!Array.isArray(result) || result.length !== 2 || (result[0] !== 1 && result[0] !== 2)
      || typeof result[1] !== 'bigint' || result[1] < 0n || result[1] > length) {
      throw new Error('Invalid limb gcd status');
    }
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), 2 * limbBytes);
    const offset = result[0] === 2 ? limbBytes : 0;
    const n = Number(result[1]);
    if (n && !out.getUint32(offset + 4 * (n - 1), true)) throw new Error('Unnormalized limb gcd');
    const g = readMagnitude(out, offset, n);
    // The other buffer carries the Bézout coefficient of the longer
    // operand (the first on a tie). The independent replay proves both
    // divisibility and maximality, including zero and unit candidates.
    const swapped = left < right;
    const t = readMagnitude(out, limbBytes - offset, words);
    const code = check?.call(({ fn, memory, workspace }) => {
      const width = 2 * words, slot = 4 * width;
      const { ptr, buffer } = workspace(5 * slot);
      const frame = new DataView(buffer, Number(ptr), 5 * slot);
      const stage = (at: number, value: bigint) =>
        padMagnitude(frame, at, writeMagnitude(frame, at, value), width);
      stage(0, swapped ? y : x);
      stage(slot, swapped ? x : y);
      stage(2 * slot, g);
      const count = writeMagnitude(frame, 3 * slot, t);
      const w = BigInt(width), gap = BigInt(slot);
      const status = fn.audit_gcd(ptr,w,ptr+gap,w,ptr+2n*gap,w,ptr+3n*gap,BigInt(count),
        ptr+4n*gap,w,+((result[0] === 1) !== swapped));
      if (memory.buffer !== buffer || (status !== 1 && status !== 2 && status !== 3)
          || readMagnitude(frame,0,width) !== (swapped ? y : x)
          || readMagnitude(frame,slot,width) !== (swapped ? x : y)
          || readMagnitude(frame,2*slot,width) !== g
          || readMagnitude(frame,3*slot,count) !== t) throw new Error('Invalid gcd audit frame');
      return status;
    });
    if (code === undefined) return;
    if (code === 2) throw new Error('Invalid limb gcd divisor');
    if (code !== 1) throw new Error('Invalid limb gcd witness');
    return g;
  });
}

// Replaying a mandatory budget must not depend on the availability of
// the optional Euclidean block audit. Both use audit_span with private
// Wasm memory. The replay sees the original ordered inputs, never the
// mutated producer buffers. Its Remaining contract covers both the last
// free zero test and the exact divisor of a bounded 32-step prefix.
const creditReviewer = runtime('limbgcd.credit', wasm);
function reviewCredit(a: bigint, b: bigint, fuel: number, credit: number, factor: bigint) {
  const steps = credit ? fuel + 1 - credit : fuel;
  return creditReviewer.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(2 * fullBytes);
    const view = new DataView(buffer,Number(ptr),2 * fullBytes);
    const n = writeMagnitude(view,0,a), m = writeMagnitude(view,fullBytes,b);
    const result = fn.audit_span(ptr,BigInt(n),ptr+BigInt(fullBytes),BigInt(m),BigInt(steps));
    if (memory.buffer !== buffer || !Array.isArray(result) || result.length !== 3)
      throw new Error('Invalid credit replay');
    const [side,p,q] = result;
    // Reaching zero before the claimed step count disproves the claim.
    if (Object.is(side,0) && p === 0n && q === 0n) return false;
    if (side !== 1 + (steps & 1) || typeof p !== 'bigint' || p < 0n || p > BigInt(n)
        || typeof q !== 'bigint' || q < 0n || q > BigInt(m))
      throw new Error('Malformed credit replay');
    const x = p ? readMagnitude(view,0,Number(p)) : 0n;
    const y = q ? readMagnitude(view,fullBytes,Number(q)) : 0n;
    const u = side === 1 ? x : y, v = side === 1 ? y : x;
    if (!credit) return v !== 0n && v === factor;
    return v === 0n && u === factor && (!steps || u !== 0n);
  });
}

// A credit of zero is an exhausted prefix, never a missing receipt.
// In the even steps A holds the last dividend, in odd steps B holds it.
// An unfinished prefix selects the other buffer (the current divisor).
function orderedPrefix(a: bigint, b: bigint, fuel: 32 | 4095, g: bigint) {
  if (!creditReviewer.enabled || !fitsFull(a) || !fitsFull(b) || a < 0n || b < 0n || !fitsFull(g) || g < 0n) return;
  return rt.isolated('dedicated','ordered_credit')?.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(2 * fullBytes);
    const view = new DataView(buffer, Number(ptr), 2 * fullBytes);
    const n = writeMagnitude(view, 0, a), m = writeMagnitude(view, fullBytes, b);
    const result = fn.ordered_credit(ptr, BigInt(n), ptr + BigInt(fullBytes), BigInt(m), BigInt(fuel));
    if (!Array.isArray(result) || result.length !== 3) throw new Error('Missing ordered division credit');
    const [code, side, length] = result;
    if (typeof code !== 'bigint' || code < 0n || code > BigInt(fuel + 1)
      || (Number(code) === fuel + 1) !== !b || (b && a < b && a && Number(code) >= fuel)
      || side !== 1 + ((fuel + 1 - Number(code)) & 1)
      || typeof length !== 'bigint' || length < 0n || length > BigInt(side === 1 ? n : m)) {
      throw new Error('Invalid ordered division credit');
    }
    const out = new DataView(memory.buffer, Number(ptr), 2 * fullBytes);
    const factor = readMagnitude(out, side === 1 ? 0 : fullBytes, Number(length));
    if (code ? factor !== g : !g || !factor || factor > b) {
      throw new Error('Invalid ordered division factor');
    }
    if (!code) {
      const checked = rt.isolated('dedicated', 'audit_multiple')?.call(({fn,workspace,memory}) => {
        const {ptr,buffer} = workspace(2 * fullBytes);
        const v = new DataView(buffer,Number(ptr),2 * fullBytes);
        const x = writeMagnitude(v,0,factor), y = writeMagnitude(v,fullBytes,g);
        const valid = fn.audit_multiple(ptr,BigInt(x),ptr+BigInt(fullBytes),BigInt(y));
        if (memory.buffer !== buffer || (valid !== 0 && valid !== 1) ||
            readMagnitude(v,fullBytes,y) !== g) throw new Error('Invalid division audit frame');
        return !!valid;
      });
      if (checked === undefined) return;
      if (!checked) throw new Error('Invalid ordered division factor');
    }
    const reviewed = reviewCredit(a,b,fuel,Number(code),factor);
    if (reviewed === undefined) return;
    if (!reviewed) throw new Error('Invalid ordered division replay');
    return { credit: Number(code), factor };
  });
}

export function orderedCredit(a: bigint, b: bigint, g: bigint) {
  return orderedPrefix(a, b, 4095, g)?.credit;
}

export function prefixFactor(a: bigint, b: bigint) {
  const g = limbGcd(a,b);
  return g === undefined ? undefined : orderedPrefix(a,b,32,g)?.factor;
}

const sparseBound = 1n << 1280n;
// Private packet owned for one synchronous rt.call, including its audit.
const sparsePacket = new Uint32Array(97 * 40);
const sparseView = new DataView(sparsePacket.buffer);

/** Independent check of a decoded sparse tuple. Start at the denominator
 * and fold the nonzero magnitudes in reverse order. The signed-cell pass
 * checks the full tuple separately in its original order. */
export function limbPrimitive(xs: readonly bigint[], d: bigint): boolean {
  if (!Array.isArray(xs) || !xs.length || xs.length > 96
      || typeof d !== 'bigint' || d <= 0n || d >= sparseBound) return false;
  return rt.call(({ fn, memory, workspace }) => {
    if (typeof fn.limb_content !== 'function') return;
    let peak = d;
    const values: bigint[] = [];
    for (let i = xs.length - 1; i >= 0; i--) {
      const v = xs[i];
      if (typeof v !== 'bigint') return;
      if (!v) continue;
      const x = v < 0n ? -v : v;
      if (x > peak) peak = x;
      values.push(x);
    }
    if (peak >= sparseBound) return;
    if (!values.length) values.push(0n);
    const n = values.length, width = Math.ceil(peak.toString(16).length / 8);
    const used = n * width, bytes = 4 * (used + 2 * width);
    const { ptr, buffer } = workspace(bytes);
    const words = new Uint32Array(buffer, Number(ptr), used + width);
    sparsePacket.fill(0, 0, used + width);
    for (let i = 0; i < n; i++) writeMagnitude(sparseView, i * width * 4, values[i]);
    writeMagnitude(sparseView, used * 4, d);
    words.set(sparsePacket.subarray(0, used + width));
    const pos = ptr + BigInt(4 * used), w = BigInt(width), count = BigInt(n);
    const stop = fn.limb_content(ptr, BigInt(used), pos, w, pos + 4n * w, w, count);
    if (stop === 0n) return;
    if (typeof stop !== 'bigint' || stop <= 0n || stop > count || memory.buffer !== buffer || words[used] !== 1)
      throw new Error('Invalid limb content receipt');
    for (let i = 0; i < used; i++) if (words[i] !== sparsePacket[i]) throw new Error('Changed content input');
    for (let j = 1; j < width; j++) if (words[used + j]) throw new Error('Invalid limb content value');
    return true;
  }) === true;
}

const gridWords = 23, gridLimit = 1n << 736n;
const gridPacket = new Uint32Array(192 * gridWords);
const gridView = new DataView(gridPacket.buffer);

/** One ordered LCM of the original denominators including unreduced
 * zeros. The receipt must divide through to a primitive vector. */
export function limbGrid(den: readonly bigint[]): bigint | undefined {
  if (!rt.enabled || !Array.isArray(den)) return;
  const n = den.length;
  if (!n || n > 192) return;
  let entered = false;
  const answer = rt.call(({ fn, memory, workspace }) => {
    entered = true;
    const used = n * gridWords;
    gridPacket.fill(0, 0, used);
    const input: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const b = den[i];
      if (typeof b !== 'bigint' || b <= 0n || b >= gridLimit) return;
      input.push(b);
      writeMagnitude(gridView, i * 4 * gridWords, b);
    }
    const bytes = 4 * (used + gridWords);
    const { ptr, buffer } = workspace(bytes);
    const words = new Uint32Array(buffer, Number(ptr), used + gridWords);
    words.set(gridPacket.subarray(0, used));
    words.fill(0, used);
    const status = fn.limb_grid(ptr, BigInt(used), ptr + BigInt(4 * used), BigInt(gridWords), BigInt(n));
    if (memory.buffer !== buffer || (status !== 0 && status !== 1)) throw new Error('Invalid grid status');
    for (let i = 0; i < used; i++) if (words[i] !== gridPacket[i]) throw new Error('Changed grid input');
    if (!status) return;
    const d = readMagnitude(new DataView(buffer, Number(ptr), bytes), used * 4, gridWords);
    if (!d || den.length !== n) throw new Error('Invalid grid denominator');
    // Independent reverse replay divides d by every denominator and
    // checks that the quotients have gcd one. Even a unit prefix must
    // not hide a bad denominator later in the packet.
    for (let i = 0; i < n; i++) {
      const j = n - 1 - i;
      if (den[j] !== input[j]) throw new Error('Changed grid denominator');
      words.set(gridPacket.subarray(j * gridWords, (j + 1) * gridWords), i * gridWords);
    }
    const verified = fn.audit_grid(ptr, BigInt(used), ptr + BigInt(4 * used), BigInt(gridWords), BigInt(n));
    if (memory.buffer !== buffer || verified !== 1
      || readMagnitude(new DataView(buffer, Number(ptr), bytes), used * 4, gridWords) !== d)
      throw new Error('Invalid grid multiple or content');
    for (let i = 0; i < n; i++) {
      const j = n - 1 - i;
      if (den[j] !== input[j]) throw new Error('Changed grid denominator');
      for (let k = 0; k < gridWords; k++)
        if (words[i * gridWords + k] !== gridPacket[j * gridWords + k]) throw new Error('Changed grid audit input');
    }
    return d;
  });
  // A damaged grid cannot disable the independent scalar calculation.
  // Never retry a damaged scalar export or use its instance for a grid.
  if (entered && rt.failed) scalar = rt.isolated() ?? rt;
  return answer;
}

// Bind the independent endpoint before any gcd can own the primary
// scratch. Its Wasm and memory are still instantiated on the first span.
const spanChannel = rt.isolated('dedicated','audit_span');

// One independent pass checks the exact Euclidean pair at the claimed
// charge. The accelerated block and its (possibly abbreviated) high
// digits never enter this instance. An unavailable verifier is a decline.
export function auditSpan(a: bigint,b: bigint,steps: number,next: bigint,rest: bigint) {
  if (!fitsLimbs(a) || !fitsLimbs(b) || a <= b || b <= 0n || next <= 0n || rest < 0n || next <= rest
      || !Number.isInteger(steps) || steps < 1 || steps > 20576) return false;
  return spanChannel?.call(({fn,memory,workspace}) => {
    const bytes = 2 * limbBytes;
    const { ptr,buffer } = workspace(bytes);
    const frame = new DataView(buffer,Number(ptr),bytes);
    const n = writeMagnitude(frame,0,a), m = writeMagnitude(frame,limbBytes,b);
    const result = fn.audit_span(ptr,BigInt(n),ptr+BigInt(limbBytes),BigInt(m),BigInt(steps));
    if (!Array.isArray(result) || result.length !== 3) throw new Error('Invalid Euclidean audit');
    const [tag,p,q] = result;
    if (tag === 0 && p === 0n && q === 0n) return false;
    if (tag !== 1 + (steps & 1) || typeof p !== 'bigint' || typeof q !== 'bigint'
        || p < 0n || p > BigInt(n) || q < 0n || q > BigInt(m)) throw new Error('Invalid Euclidean charge');
    const out = new DataView(memory.buffer,Number(ptr),bytes);
    const x = p ? readMagnitude(out,0,Number(p)) : 0n;
    const y = q ? readMagnitude(out,limbBytes,Number(q)) : 0n;
    return tag === 1 ? x === next && y === rest : y === next && x === rest;
  });
}
