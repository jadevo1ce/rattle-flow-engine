import { flowKernelEnabled } from '../flow-kernel';
import { wasm } from './limbfuse.generated';
import { fullCheck } from './fullcheck';
import { fullBytes, fitsFull, fitsLimbs, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { runtime, type KernelApi } from './runtime';
import { wordCheck, wordCheckBatch, type WordRelation } from './wordcheck';

const rt = runtime('limbfuse',wasm);
const words = 1024, slot = words * 4, stride = BigInt(slot);
const limit = 1n << 32768n, floor = -limit;
const fits = (x: bigint) => typeof x === 'bigint' && x > floor && x < limit;
const threshold = 1n << 1024n, low = -threshold;
const large = (x: bigint) => x >= threshold || x <= low;
const trivial = (x: bigint) => x >= -1n && x <= 1n;

// Both products use a common output length. Put as much padding as
// possible on the longer factor to keep narrow multipliers cheap.
function extend(view: DataView, offset: number, a: number, b: number, length: number, slot: number) {
  const words = slot / 4;
  if (a+b === length) return a;
  const width = a >= b ? Math.min(words,length-b) : Math.max(a,length-words);
  padMagnitude(view,offset,a,width);
  padMagnitude(view,offset+slot,b,length-width);
  return width;
}

/** Exact signed a*b + c*d, including the carry above both products.
 * The user's arithmetic budget applies only after cancellation. */
export function limbFuse(a: bigint,b: bigint,c: bigint,d: bigint): bigint | undefined {
  return fuse(a,b,c,d,false);
}

export function fullFuse(a: bigint,b: bigint,c: bigint,d: bigint) {
  return fuse(a,b,c,d,true);
}

function fuse(a: bigint,b: bigint,c: bigint,d: bigint,full: boolean): bigint | undefined {
  const within = full ? fitsFull : fits;
  if (!rt.enabled || !within(a) || !within(b) || !within(c) || !within(d)) return;
  const slot = full ? fullBytes : words * 4, stride = BigInt(slot);
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(10*slot+4);
    const view = new DataView(buffer,Number(ptr),10*slot+4);
    const na = writeMagnitude(view,0,a < 0n ? -a : a);
    const nb = writeMagnitude(view,slot,b < 0n ? -b : b);
    const nc = writeMagnitude(view,2*slot,c < 0n ? -c : c);
    const nd = writeMagnitude(view,3*slot,d < 0n ? -d : d);
    const length = Math.max(na+nb,nc+nd);
    const x = extend(view,0,na,nb,length,slot), y = extend(view,2*slot,nc,nd,length,slot);
    const n = BigInt(length);
    const carry = 8*slot+4*length;
    view.setUint32(carry,2,true);
    const code = full ? fn.full_fuse(ptr,BigInt(x),ptr+stride,BigInt(length-x),
      ptr+2n*stride,BigInt(y),ptr+3n*stride,BigInt(length-y),
      ptr+4n*stride,n,ptr+6n*stride,n,ptr+8n*stride,n+1n,
      +((a < 0n) !== (b < 0n)),+((c < 0n) !== (d < 0n))) :
      fn.limb_fuse(ptr,BigInt(x),ptr+stride,BigInt(length-x),
      ptr+2n*stride,BigInt(y),ptr+3n*stride,BigInt(length-y),
      ptr+4n*stride,n,ptr+6n*stride,n,ptr+8n*stride,n+1n,
      +((a < 0n) !== (b < 0n)),+((c < 0n) !== (d < 0n)));
    if (code === 0) return;
    const out = memory.buffer === buffer ? view : new DataView(memory.buffer,Number(ptr),10*slot+4);
    if ((code !== 1 && code !== 2) || out.getUint32(carry,true) > 1) throw new Error('Invalid fused sum');
    const magnitude = readMagnitude(out,8*slot,length+1);
    const result = code === 1 ? magnitude : -magnitude;
    if (!magnitude && code === 2) throw new Error('Incorrect fused sum');
    const checked = (full ? fullCheck : wordCheck)(a, b, c, d, result);
    if (checked === false) throw new Error('Incorrect fused sum');
    return checked === true ? result : undefined;
  });
}

// The existing short, unit and square paths avoid general multiplication.
// Products outside the old limb range already stay local to BigInt.
export function checkedLimbFuse(a: bigint,b: bigint,c: bigint,d: bigint,subtract: boolean) {
  if (!flowKernelEnabled || typeof subtract !== 'boolean' ||
      !fitsLimbs(a) || !fitsLimbs(b) || !fitsLimbs(c) || !fitsLimbs(d) ||
      !(large(a) || large(b) || large(c) || large(d)) ||
      trivial(a) || trivial(b) || trivial(c) || trivial(d) || (a === b && c === d)) return;
  return limbFuse(a,b,subtract ? -c : c,d);
}

const dotLimit = 1n << 16384n;
let readingDot = false;
export const limbDotEnabled = () => !readingDot && rt.enabled;

function dotSign(x: bigint, y: bigint, i: number) {
  return +(((x < 0n) !== (y < 0n)) !== (i > 0));
}

// The last prefix is the actual dot/panel receipt. Ask the same module
// only for the missing witnesses. A separate arithmetic kernel checks
// every transition against the *original* signed operands. A forged or
// stale prefix cannot turn an out-of-budget cancellation into a success.
function prefixBytes(n: number, span: number) {
  return 4 * (n - 1) * (span + 1);
}

function replay(api: KernelApi, ptr: bigint, view: DataView, wx: number, wy: number,
  a: bigint[], b: bigint[], cap: bigint, result: bigint, error: string): bigint | undefined {
  const n = a.length, k = n - 1;
  if (!k) {
    const checked = wordCheck(a[0], b[0], 0n, 1n, result);
    if (checked === false) throw new Error(error);
    return checked === true && result > -cap && result < cap ? result : undefined;
  }
  if (typeof api.fn.limb_prefix !== 'function') return;
  const span = wx + wy + 1;
  const digits = view.byteLength - prefixBytes(n, span), codes = digits + 4 * k * span;
  const y = 4 * n * wx, signs = y + 4 * n * wy;
  const work = signs + 4 * n, acc = work + 4 * span, next = acc + 4 * span;
  const words = BigInt(span);
  new Uint32Array(view.buffer, Number(ptr) + codes, k).fill(0);
  const ok = api.fn.limb_prefix(ptr, BigInt(k * wx), ptr + BigInt(y), BigInt(k * wy),
    ptr + BigInt(signs), BigInt(k), ptr + BigInt(work), words, ptr + BigInt(acc), words,
    ptr + BigInt(next), words + 1n, ptr + BigInt(digits), BigInt(k * span),
    ptr + BigInt(codes), BigInt(k), BigInt(wx), BigInt(wy));
  if (ok === 0) return;
  if (ok !== 1 || api.memory.buffer !== view.buffer) throw new Error('Invalid prefix receipt');
  const checks = new Array<WordRelation>(n);
  let previous = 0n, bounded = true;
  for (let i = 0; i < n; i++) {
    let z = result;
    if (i < k) {
      const code = view.getUint32(codes + 4 * i, true);
      const value = readMagnitude(view, digits + 4 * i * span, span);
      if (code !== 1 && (code !== 2 || !value)) throw new Error(error);
      z = code === 1 ? value : -value;
    }
    checks[i] = [i ? -a[i] : a[i], b[i], previous, 1n, z];
    if (z >= cap || z <= -cap) bounded = false;
    previous = z;
  }
  // A legitimate prefix refusal must not hide a malformed final receipt.
  const checked = wordCheckBatch(checks);
  if (checked === false) throw new Error(error);
  return checked === true && bounded ? result : undefined;
}

/** Bareiss back substitution, x[0]*y[0] minus the remaining products.
 * Bound each running difference in order. A product may exceed the
 * bound and still cancel against the previous prefix. */
export function limbDot(xs: readonly bigint[], ys: readonly bigint[], limit: bigint): bigint | undefined {
  if (!limbDotEnabled() || typeof limit !== 'bigint' || limit <= 0n || limit > dotLimit) return;
  readingDot = true;
  try {
    if (!Array.isArray(xs) || !Array.isArray(ys)) return;
    const n = xs.length;
    if (!Number.isInteger(n) || n < 1 || n > 193 || ys.length !== n) return;
    // Keep independent operands for verification, including zero terms.
    const a = new Array<bigint>(n), b = new Array<bigint>(n);
    let peak = 0n;
    for (let i = 0; i < n; i++) {
      const x = xs[i], y = ys[i];
      if (!fitsLimbs(x) || !fitsLimbs(y)) return;
      a[i] = x;
      b[i] = y;
      const ax = x < 0n ? -x : x, ay = y < 0n ? -y : y;
      if (ax > peak) peak = ax;
      if (ay > peak) peak = ay;
    }
    const width = Math.ceil(peak.toString(16).length / 8);
    const terms = n * width;
    if (terms * width > 1048576) return;
    return rt.call(api => {
      const { fn, workspace, memory } = api;
      // Offsets are bytes. Work and accumulator each include a carry word.
      const span = 2 * width + 1;
      const y0 = 4 * terms, signs = 2 * y0, work = signs + 4 * n;
      const acc = work + 4 * span, next = acc + 4 * span;
      const size = next + 4 * (span + 1) + prefixBytes(n, span);
      const { ptr, buffer } = workspace(size);
      const view = new DataView(buffer, Number(ptr), size);
      for (let i = 0; i < n; i++) {
        const x = a[i], y = b[i], offset = 4 * i * width;
        const nx = writeMagnitude(view, offset, x < 0n ? -x : x);
        const ny = writeMagnitude(view, y0 + offset, y < 0n ? -y : y);
        padMagnitude(view, offset, nx, width);
        padMagnitude(view, y0 + offset, ny, width);
        view.setUint32(signs + 4 * i, dotSign(x, y, i), true);
      }
      // The sum of n magnitudes below 2^(64*width) has top word < n.
      view.setUint32(acc + 4 * (span - 1), n, true);
      const length = BigInt(terms), words = BigInt(span);
      const code = fn.limb_dot(ptr, length, ptr + BigInt(y0), length, ptr + BigInt(signs), BigInt(n),
        ptr + BigInt(work), words, ptr + BigInt(acc), words, ptr + BigInt(next), words + 1n, BigInt(width));
      if (code === 0) return;
      if (code !== 1 && code !== 2) throw new Error('Invalid dot product status');
      const out = memory.buffer === buffer ? view : new DataView(memory.buffer, Number(ptr), size);
      const magnitude = readMagnitude(out, acc, span);
      const result = code === 1 ? magnitude : -magnitude;
      if (code === 2 && !magnitude) throw new Error('Incorrect dot product');
      for (let i = 0; i < n; i++) {
        if (out.getUint32(signs + 4 * i, true) !== dotSign(a[i], b[i], i)) throw new Error('Changed dot sign');
      }
      const z = replay(api, ptr, out, width, width, a, b, limit, result, 'Incorrect dot product');
      if (xs.length !== n || ys.length !== n) return;
      for (let i = 0; i < n; i++) {
        if (a[i] !== xs[i] || b[i] !== ys[i]) return;
      }
      return z;
    });
  } finally {
    readingDot = false;
  }
}

const minorLimit = 1n << (255n * 32n);
const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
let readingTriples = false, missingTriples = false;
export const batchTriplesEnabled = () => !readingTriples && !missingTriples && rt.enabled;

// Copy the proposed digits and signs out of the reusable Wasm workspace.
function copyWords(view: DataView, offset: number, count: number): Uint32Array {
  const result = new Uint32Array(count);
  if (littleEndian) result.set(new Uint32Array(view.buffer, view.byteOffset + offset, count));
  else for (let i = 0; i < count; i++) result[i] = view.getUint32(offset + 4 * i, true);
  return result;
}

/** For [p, x0, f0, y0, ...], propose x*p - f*y for each triple.
 * Division must verify every quotient and undivided magnitude against
 * the original cells before any update or charge can be committed. */
export function batchTriples(cells: readonly bigint[], count: number):
  { words: Uint32Array; codes: Uint32Array; width: number } | undefined {
  if (!batchTriplesEnabled() || !Number.isInteger(count) || count < 1 || count > 8192) return;
  const size = 1 + 3 * count;
  readingTriples = true;
  try {
    if (!Array.isArray(cells) || cells.length !== size) return;
    const source = new Array<bigint>(size);
    let peak = 0n;
    for (let i = 0; i < size; i++) {
      if (!Object.hasOwn(cells, i)) return;
      const x = cells[i];
      if (typeof x !== 'bigint') return;
      source[i] = x;
      if (!x) continue;
      const magnitude = x < 0n ? -x : x;
      if (magnitude >= minorLimit) return;
      if (magnitude > peak) peak = magnitude;
    }
    const w = Math.ceil(peak.toString(16).length / 8);
    if (count * w * w > 1048576) return;
    const proposal = rt.call(({ fn, workspace, memory }) => {
      if (typeof fn.batch_triples !== 'function') {
        missingTriples = true;
        return;
      }
      // Byte offsets. Each difference can carry one bit above two w-word factors.
      const width = 2 * w + 1, terms = count * width;
      const signs = 4 * size * w, left = signs + 4 * size, right = left + 8 * w;
      const out = right + 8 * w, codes = out + 4 * terms, bytes = codes + 4 * count;
      const { ptr, buffer } = workspace(bytes);
      const view = new DataView(buffer, Number(ptr), bytes);
      if (w === 1 && littleEndian) {
        // Every magnitude fits one unsigned word. Clear both planes before
        // writing nonzero pairs so a previous frame cannot leave stale bits.
        const slots = new Uint32Array(buffer, Number(ptr), 2 * size);
        slots.fill(0);
        for (let i = 0; i < size; i++) {
          const x = source[i];
          if (!x) continue;
          const v = Number(x);
          slots[i] = Math.abs(v);
          slots[size + i] = +(v < 0);
        }
      } else for (let i = 0; i < size; i++) {
        const x = source[i], offset = 4 * i * w;
        const used = writeMagnitude(view, offset, x < 0n ? -x : x);
        padMagnitude(view, offset, used, w);
        view.setUint32(signs + 4 * i, Number(x < 0n), true);
      }
      // Reject stale carry words and missing signs even on a reused workspace.
      new Uint32Array(buffer, Number(ptr) + out, terms).fill(0xffff_ffff);
      new Uint32Array(buffer, Number(ptr) + codes, count).fill(0);
      const scratch = BigInt(2 * w);
      const status = fn.batch_triples(ptr, BigInt(size * w), ptr + BigInt(signs), BigInt(size),
        ptr + BigInt(left), scratch, ptr + BigInt(right), scratch, ptr + BigInt(out), BigInt(terms),
        ptr + BigInt(codes), BigInt(count), BigInt(count), BigInt(w));
      if (status !== 1 || memory.buffer !== buffer) return;
      const digits = copyWords(view, out, terms), tags = copyWords(view, codes, count);
      for (let i = 0; i < count; i++) {
        const code = tags[i], end = (i + 1) * width;
        if ((code !== 1 && code !== 2) || digits[end - 1] > 1) return;
        if (code === 2) {
          let k = end - width;
          while (k < end && !digits[k]) k++;
          if (k === end) return;
        }
      }
      return { words: digits, codes: tags, width };
    });
    if (!proposal || cells.length !== size) return;
    for (let i = 0; i < size; i++) {
      if (!Object.hasOwn(cells, i) || cells[i] !== source[i]) return;
    }
    if (cells.length === size) return proposal;
  } catch {
    // A throwing accessor cannot supply a stable batch.
    return;
  } finally {
    readingTriples = false;
  }
}

const panelLimit = 1048576;
let readingPanel = false, missingPanel = false;
let panelInputs: Uint32Array | undefined;
export const limbPanelEnabled = () => !readingPanel && !missingPanel && rt.enabled;

// Preserve the original operands for replay. The two packed columns
// carry only unsigned magnitudes, with the larger one on the left.
function panelSlot(view: DataView, words: Uint32Array, at: number, width: number,
  value: bigint, previous: bigint | undefined) {
  if (!value) {
    words.fill(0, at, at + width);
    return;
  }
  if (width > 1 && value === previous) {
    words.copyWithin(at, at - width, at);
    return;
  }
  const used = writeMagnitude(view, 4 * at, value);
  padMagnitude(view, 4 * at, used, width);
}

/** Same ordered difference of products as limbDot, with two independent
 * word widths. A zero product still contributes a signed term in order. */
export function limbPanel(
  xs: readonly bigint[], ys: readonly bigint[], limit: bigint, workLimit = panelLimit,
): bigint | undefined {
  if (!limbPanelEnabled() || typeof limit !== 'bigint' || limit <= 0n || limit > dotLimit
      || !Number.isSafeInteger(workLimit) || workLimit < 1 || workLimit > panelLimit) return;
  readingPanel = true;
  try {
    if (!Array.isArray(xs) || !Array.isArray(ys)) return;
    const n = xs.length;
    if (!Number.isInteger(n) || n < 1 || n > 193 || ys.length !== n || n > workLimit) return;
    const a = new Array<bigint>(n), b = new Array<bigint>(n);
    let large = 0n, small = 0n;
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(xs, i) || !Object.hasOwn(ys, i)) return;
      const x = xs[i], y = ys[i];
      if (!fitsLimbs(x) || !fitsLimbs(y)) return;
      a[i] = x;
      b[i] = y;
      if (!x || !y) continue;
      const ax = x < 0n ? -x : x, ay = y < 0n ? -y : y;
      const high = ax >= ay ? ax : ay, low = ax >= ay ? ay : ax;
      if (high > large) large = high;
      if (low > small) small = low;
    }
    let wx = Math.ceil(large.toString(16).length / 8), wy = Math.ceil(small.toString(16).length / 8);
    if ((wx + wy) & 1) {
      if (wx < 512) wx++;
      else wy++;
    }
    if (n * wx * wy > workLimit) return;
    return rt.call(api => {
      const { fn, workspace, memory } = api;
      if (typeof fn.limb_panel !== 'function') {
        missingPanel = true;
        return;
      }
      // All offsets here count u32 words. Each accumulator needs a
      // carry word above the product, and next needs one more.
      const span = wx + wy + 1, y0 = n * wx, signs = y0 + n * wy;
      const work = signs + n, acc = work + span, next = acc + span;
      const bytes = 4 * (next + span + 1) + prefixBytes(n, span);
      const { ptr, buffer } = workspace(bytes);
      const view = new DataView(buffer, Number(ptr), bytes);
      const inputs = new Uint32Array(buffer, Number(ptr), work);
      let lastX: bigint | undefined, lastY: bigint | undefined;
      for (let i = 0; i < n; i++) {
        const x = a[i], y = b[i];
        const ax = !y ? 0n : x < 0n ? -x : x, ay = !x ? 0n : y < 0n ? -y : y;
        const high = ax >= ay ? ax : ay, low = ax >= ay ? ay : ax;
        panelSlot(view, inputs, i * wx, wx, high, lastX);
        panelSlot(view, inputs, y0 + i * wy, wy, low, lastY);
        view.setUint32(4 * (signs + i), dotSign(x, y, i), true);
        lastX = high;
        lastY = low;
      }
      // Only the current prefix is live. The non-reentrant call owns
      // this private mirror until all three input slices are checked.
      if (!panelInputs || panelInputs.length < work) panelInputs = new Uint32Array(work);
      panelInputs.set(inputs);
      // A sum of n products has carry < n. Detect unwritten output.
      view.setUint32(4 * (acc + span - 1), n, true);
      const length = BigInt(span);
      const code = fn.limb_panel(ptr, BigInt(y0), ptr + BigInt(4 * y0), BigInt(n * wy),
        ptr + BigInt(4 * signs), BigInt(n), ptr + BigInt(4 * work), length,
        ptr + BigInt(4 * acc), length, ptr + BigInt(4 * next), length + 1n, BigInt(wx), BigInt(wy));
      if (code === 0) return;
      if ((code !== 1 && code !== 2) || memory.buffer !== buffer
          || view.getUint32(4 * (acc + span - 1), true) >= n) throw new Error('Invalid panel result');
      for (let i = 0; i < work; i++) {
        if (inputs[i] !== panelInputs[i]) throw new Error('Changed panel input');
      }
      const magnitude = readMagnitude(view, 4 * acc, span);
      const result = code === 1 ? magnitude : -magnitude;
      if (code === 2 && !magnitude) throw new Error('Incorrect panel sum');
      const z = replay(api, ptr, view, wx, wy, a, b, limit, result, 'Incorrect panel sum');
      for (let i = 0; i < work; i++) {
        if (inputs[i] !== panelInputs[i]) throw new Error('Changed panel input');
      }
      // A changing caller cannot supply a stable pair.
      try {
        if (xs.length !== n || ys.length !== n) return;
        for (let i = 0; i < n; i++) {
          if (!Object.hasOwn(xs, i) || !Object.hasOwn(ys, i) || xs[i] !== a[i] || ys[i] !== b[i]) return;
        }
        if (xs.length !== n || ys.length !== n) return;
      } catch {
        return;
      }
      return z;
    });
  } catch {
    // Reject detached or throwing input readers without disabling other uses.
    return;
  } finally {
    readingPanel = false;
  }
}
