import { wasm } from './wordcheck.generated';
import { kernelScratch, runtime, type KernelApi } from './runtime';

const rt = runtime('wordcheck', wasm);
const adapt = 1n << 2048n, pair = 1n << 52n;
const short = 1n << 64n, factor = 1n << 32768n, target = 1n << 65537n;
const radix = 67108864, maxWords = 1048576, maxRow = 5 + 4*1261 + 2521;
const abs = (x: bigint) => x < 0n ? -x : x;
const mismatch = (): never => { throw new Error('Invalid arithmetic verification receipt'); };

export type WordRelation = readonly [bigint, bigint, bigint, bigint, bigint];

function accepted(answer: unknown, count: number, tags = false): boolean | undefined {
  if (!Array.isArray(answer) || answer.length !== 2) return mismatch();
  const [code, completed] = answer;
  if (code === 1 && completed === count) return true;
  if (code === 0 && Object.is(completed, 0)) return;
  if (code === 2 && Number.isInteger(completed) && completed >= 0 && completed < (tags ? 1 : count)
      && !Object.is(completed, -0)) return false;
  return mismatch();
}

// Independent staging. Never pass an address from the proposing kernel.
// The same module can be live in several domains during a nested solve.
// Keep this packet intact across zero-tag checks and both word passes.
type Packet = { packed: Uint32Array };
const scratch = kernelScratch<Packet>(() => ({ packed: new Uint32Array(0) }));
function reserve(packet: Packet, size: number) {
  const { packed } = packet;
  if (packed.length >= size) return packed;
  const next = new Uint32Array(Math.max(size, Math.min(maxWords, 2*packed.length)));
  next.set(packed);
  packet.packed = next;
  return next;
}

// A full 52-bit pair contributes both radix words, including zeros.
// The final nonzero chunk fits exactly in a Number and may use one word.
// For wide fields read the same pairs as 13 hexadecimal digits.
function put(packed: Uint32Array, pos: number, x: bigint): number {
  if (!x) {
    packed[pos] = 0;
    return pos+1;
  }
  const header = pos++, negative = x < 0n;
  let m = negative ? -x : x;
  if (m < adapt) {
    while (m >= pair) {
      const bits = Number(BigInt.asUintN(52,m));
      packed[pos++] = bits & (radix-1);
      packed[pos++] = Math.floor(bits / radix);
      m >>= 52n;
    }
    const top = Number(m);
    packed[pos++] = top & (radix-1);
    if (top >= radix) packed[pos++] = Math.floor(top / radix);
  } else {
    const hex = m.toString(16);
    for (let end = hex.length; end > 0; end -= 13) {
      const bits = Number.parseInt(hex.slice(Math.max(0,end-13),end),16);
      packed[pos++] = bits & (radix-1);
      if (end > 13 || bits >= radix) packed[pos++] = Math.floor(bits / radix);
    }
  }
  packed[header] = 2*(pos-header-1) + Number(negative);
  return pos;
}

function pack(packed: Uint32Array, start: number, a: bigint, b: bigint, c: bigint, d: bigint, z: bigint) {
  const u = put(packed,start,a), v = put(packed,u,b);
  const x = put(packed,v,c), y = put(packed,x,d);
  return put(packed,y,z);
}

// Check the copy against the private packet after each full pass.
// The second traversal adds every column from the other end.
function intact(words: Uint32Array, packed: Uint32Array) {
  for (let i=0; i<words.length; i++) if (words[i] !== packed[i]) return false;
  return true;
}

function verify(api: KernelApi, packed: Uint32Array, length: number, count: number) {
  const {buffer,ptr} = api.workspace(length*4);
  const words = new Uint32Array(buffer,Number(ptr),length);
  // Most verification packets are short. Avoid a temporary source view.
  if (length <= 64) {
    for (let i=0; i<length; i++) words[i] = packed[i];
  } else words.set(packed.subarray(0,length));
  const result = accepted(api.fn.word_check(ptr,BigInt(length),BigInt(count)),count);
  if (api.memory.buffer !== buffer || !intact(words,packed)) return mismatch();
  if (result && (api.fn.confirm_words(ptr,BigInt(length),BigInt(count)) !== 1
      || api.memory.buffer !== buffer || !intact(words,packed))) return mismatch();
  return result;
}

/** Verify a*b+c*d=z. The caller must require true, and separately check
 * the remainder interval, division signs and any operation-specific caps. */
export function wordCheck(a: bigint,b: bigint,c: bigint,d: bigint,z: bigint): boolean | undefined {
  if (!rt.enabled || typeof a !== 'bigint' || typeof b !== 'bigint' || typeof c !== 'bigint'
      || typeof d !== 'bigint' || typeof z !== 'bigint') return;
  const u = abs(a), v = abs(b), x = abs(c), y = abs(d), t = abs(z);
  if (u < short && v < short && x < short && y < short && t < short) {
    const mask = Number((a < 0n) !== (b < 0n)) + 2*Number((c < 0n) !== (d < 0n)) + 4*Number(z < 0n);
    return rt.call(({fn}) => {
      const result = accepted(fn.small_check(u,v,x,y,t,mask),1);
      if (result && fn.confirm_small(u,v,x,y,t,mask) !== 1) return mismatch();
      return result;
    });
  }
  if (u >= factor || v >= factor || x >= factor || y >= factor || t >= target) return;
  return rt.call(api => {
    const packed = reserve(scratch(),maxRow);
    const length = pack(packed,0,a,b,c,d,z);
    return verify(api,packed,length,1);
  });
}

/** Check a complete sequence. A partial success can never discharge a batch. */
export function wordCheckBatch(rows: readonly WordRelation[]): boolean | undefined {
  if (!rt.enabled) return;
  return rt.call(api => {
    if (!Array.isArray(rows)) return;
    const n = rows.length;
    if (!Number.isInteger(n) || n < 1 || n > 8192) return;
    const packet = scratch();
    let pos = 0, count = 0;
    let tags = 0;
    let lastA = 0n, lastB = 0n, lastC = 0n, lastD = 0n, lastZ = 0n;
    for (let i=0; i<n; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length !== 5) return;
      const a = row[0], b = row[1], c = row[2], d = row[3], z = row[4];
      // Consecutive identical equations share one proof within this call.
      // Compare the five primitive values, never the caller's row object.
      if (i > 0 && a === lastA && b === lastB && c === lastC && d === lastD && z === lastZ) continue;
      lastA = a; lastB = b; lastC = c; lastD = d; lastZ = z;
      if (typeof a !== 'bigint' || typeof b !== 'bigint' || typeof c !== 'bigint'
          || typeof d !== 'bigint' || typeof z !== 'bigint' || abs(a) >= factor || abs(b) >= factor
          || abs(c) >= factor || abs(d) >= factor || abs(z) >= target) return;
      // With a zero target and one vanishing product, the complete
      // equation depends only on which factors are nonzero. Keep all
      // observed patterns. Two live products can cancel and stay wide.
      if (!z && (!a || !b || !c || !d)) {
        const tag = (a ? 1 : 0) | (b ? 2 : 0) | (c ? 4 : 0) | (d ? 8 : 0);
        tags |= 1 << tag;
        continue;
      }
      if (pos+maxRow > maxWords) {
        const result = verify(api,packet.packed,pos,count);
        if (result !== true) return result;
        pos = count = 0;
      }
      pos = pack(reserve(packet,pos+maxRow),pos,a,b,c,d,z);
      count++;
    }
    if (tags) {
      const receipt = accepted(api.fn.zero_check(tags),tags,true);
      if (receipt === undefined) return;
      // Replay the two disjoint groups of forbidden patterns. Either
      // direction of disagreement invalidates the entire packet.
      if (!Object.is(api.fn.review_zero(tags), receipt ? 1 : 0)) return mismatch();
      if (!receipt || !count) return receipt;
    }
    if (count) return verify(api,packet.packed,pos,count);
  });
}
