import type { ChainStep } from '../chainRestore';
import type { FanStep } from '../fanRestore';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { wasm } from './pricepivot.generated';
import { runtime } from './runtime';

const rt = runtime('pricepivot',wasm);
type Step = Pick<ChainStep,'x'|'y'|'l'|'k'> | Pick<FanStep,'x'|'weights'>;
type Op = [number,number,bigint,bigint];
const factor = 1n << 63n, marker = -factor;
const bound = 1n << 4096n, lower = -bound;
const positive = (x: bigint) => typeof x === 'bigint' && x > 0n && x < factor;

function invalid(): never {
  throw new Error('Invalid price_pivot receipt');
}

/** Compile only verified steps. The kernel uses physical column slots.
 * The independent price check below works in shrinking dense coordinates. */
export function pricePivot(c: readonly bigint[], steps: readonly Step[]): bigint[] | undefined {
  if (!rt.enabled || !Array.isArray(c) || !Array.isArray(steps) ||
      !c.length || c.length > 32 || steps.length > 16 || steps.length >= c.length) return;
  let peak = 0n;
  for (const z of c) {
    if (typeof z !== 'bigint' || z <= lower || z >= bound) return;
    if (z > peak) peak = z;
    if (-z > peak) peak = -z;
  }
  const bits = peak.toString(2).length;
  const live = c.map((_,j) => j), ops: Op[] = [];
  for (const s of steps) {
    if (!s || typeof s !== 'object' || !Number.isInteger(s.x) || s.x < 0 || s.x >= live.length) return;
    const src = live[s.x];
    if ('weights' in s) {
      const w: bigint[] = s.weights;
      if (!Array.isArray(w) || w.length !== live.length-1) return;
      const before = ops.length;
      for (let i = 0; i < w.length; i++) {
        const a = w[i];
        if (a === 0n) continue;
        if (!positive(a)) return;
        ops.push([src,live[i < s.x ? i : i+1],a,1n]);
      }
      if (before === ops.length) return;
    } else {
      if (!Number.isInteger(s.y) || s.y <= s.x || s.y >= live.length || !positive(s.l) || !positive(s.k)) return;
      ops.push([src,live[s.y],s.l,s.k]);
    }
    ops.push([src,src,0n,0n]);
    live.splice(s.x,1);
  }
  if (ops.length > 512) return;
  return rt.call(({fn,workspace,memory}) => {
    // Reserve for the maximum 4096 + 16*64 bits, but pack and process
    // only the agreed width. Each tape is read-only throughout the call.
    const bytes = ops.length*24, n = c.length, len = BigInt(ops.length);
    const {ptr,buffer} = workspace(2*bytes+4*n*161);
    const start = Number(ptr), second = BigInt(start+bytes), base = start+2*bytes;
    const tape = new DataView(buffer,start,2*bytes);
    let pos = 0;
    const put = (x: number,y: number,l: bigint,k: bigint) => {
      tape.setUint32(pos,x,true);
      tape.setUint32(pos+4,y,true);
      tape.setBigUint64(pos+8,l,true);
      tape.setBigUint64(pos+16,k,true);
      pos += 24;
    };
    for (const op of ops) put(...op);
    // Encode the independent tape straight from the original steps,
    // without consulting the physical addresses or final live columns.
    for (const step of steps) {
      const x = step.x;
      if ('weights' in step) {
        for (let y = 0; y <= step.weights.length; y++) {
          if (y === x) continue;
          const weight = step.weights[y > x ? y-1 : y];
          if (weight !== 0n) put(x,y,weight,1n);
        }
      } else put(x,step.y,step.l,step.k);
      put(x,x,0n,0n);
    }
    if (pos !== 2*bytes) invalid();
    const original = new Uint32Array(buffer,start,pos/4).slice();
    const check = () => {
      const current = new Uint32Array(memory.buffer,start,original.length);
      for (let j = 0; j < original.length; j++) if (current[j] !== original[j]) invalid();
    };
    const words = fn.price_words(n,bits,ptr,len);
    check();
    if (typeof words !== 'number' || !Number.isInteger(words) || words < 1 || words > 160 ||
        fn.review_price_words(n,bits,second,len) !== words) invalid();
    check();

    const stride = words+1, size = n*stride, mod = 1n << BigInt(words*32);
    const input = new Uint32Array(size);
    const row = new DataView(input.buffer);
    for (let j = 0; j < n; j++) {
      const at = 4*j*stride, x = c[j];
      if (!x) continue;
      writeMagnitude(row,at,BigInt.asUintN(words*32,x));
      if (x < 0n) row.setUint32(at+4*words,1,true);
    }
    const prices = () => new Uint32Array(memory.buffer,base,size);
    prices().set(input);
    const ok = fn.price_pivot(n,words,ptr,len,BigInt(base),BigInt(size));
    check();
    if (ok === 0) return;
    if (ok !== 1) invalid();
    const claim = prices().slice();
    prices().set(input);
    if (fn.review_price_pivot(n,words,second,len,BigInt(base),BigInt(size)) !== 1) invalid();
    check();

    // The primary row has holes where the reviewer has a zero tail.
    // Compare every word, including both sets of retired slots.
    const compact = prices();
    let used = 0;
    for (let j = 0; j < n; j++) {
      const keep = live[used] === j;
      for (let i = 0; i < stride; i++) {
        if (claim[j*stride+i] !== (keep ? compact[used*stride+i] : 0)) invalid();
      }
      if (keep) used++;
    }
    if (used !== live.length) invalid();
    for (let i = used*stride; i < size; i++) if (compact[i] !== 0) invalid();

    const out = new DataView(memory.buffer,base,4*size), result = new Array<bigint>(used);
    for (let j = 0; j < used; j++) {
      const at = 4*j*stride, sign = out.getUint32(at+4*words,true);
      const low = readMagnitude(out,at,words);
      if (sign > 1 || (sign && !low)) invalid();
      result[j] = sign ? BigInt.asIntN(words*32+1,low | mod) : low;
    }
    return result;
  });
}

/** Neither selector uses costs to choose pivots. A full-width price, or
 * an overflow during the narrow update, can therefore use the same scan
 * with a zero row. Never forward that row to a child solver. */
export function withPivotPrices<T extends { c: bigint[]; steps: Step[] }>(c: bigint[],
    narrow: (price: bigint[]) => T | null | undefined): T | null | undefined {
  if (!c.some(x => x <= marker || x >= factor)) {
    const plan = narrow(c);
    if (plan !== undefined || !c.some(Boolean)) return plan;
  }
  // A decline can leave partial updates. Each scan stages a fresh table.
  const plan = narrow(c.map(() => 0n));
  if (!plan) return plan;
  const price = pricePivot(c,plan.steps);
  if (price) return { ...plan, c:price };
}
