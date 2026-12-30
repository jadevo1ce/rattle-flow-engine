import type { Polynomial, Rational } from '../globalTypes';
import { productBounds, mcCormickRows } from './envelope';
import { multiplyInteger } from './extendedInteger';
import { commonUnit, reducedValue, replayPointBlocks, scaledNumerator } from './pointBatch';
import { fixedSums } from './fixedplan';
import { lexOrder } from './lexplan';
import { limbFuse, limbPanel } from './limbfuse';
import { rootBatchCoefficients } from './rootbatch';

type Range = readonly [Rational,Rational];
const limit = 1n << 16384n;
const one = {numerator:1n,denominator:1n};
const zero = {numerator:0n,denominator:1n};

function fraction(n: bigint, d: bigint): Rational | null {
  if (!n) return zero;
  const value = reducedValue(n,d);
  return value.numerator > -limit && value.numerator < limit && value.denominator < limit ? value : null;
}

// Each slot is a signed dot product. One fixedplan report and reverse
// check normally covers all slots. Wide factors use checked limb panels.
function totals(xs: bigint[], ys: bigint[], slots: number[], n: number) {
  if (xs.length <= 64) {
    const out = fixedSums([1n,...ys],xs.map((k,i) => [k,i,-1]),slots,n);
    if (out) return out;
  }
  const a = Array.from({length:n},() => [] as bigint[]);
  const b = Array.from({length:n},() => [] as bigint[]);
  for (let i = 0; i < xs.length; i++) {
    a[slots[i]].push(xs[i]);
    b[slots[i]].push(ys[i]);
  }
  const result: bigint[] = [];
  for (let slot = 0; slot < n; slot++) {
    let carry = 0n;
    const x = a[slot], y = b[slot];
    for (let i = 0; i < x.length; i += 192) {
      // limb_panel subtracts every product after the first one.
      const z = limbPanel([carry,...x.slice(i,i+192).map(k => -k)],[1n,...y.slice(i,i+192)],limit);
      if (z === undefined) return;
      carry = z;
    }
    result.push(carry);
  }
  return result;
}

const corners: Polynomial[] = [[[1n,0,2]],[[1n,1,3]],[[1n,0,3]],[[1n,1,2]]];
function cornerProducts(a: bigint,b: bigint,c: bigint,d: bigint) {
  const batch = rootBatchCoefficients(corners,[1n,a,b,c,d],new Uint8Array(5));
  if (batch) return batch.map(row => row[0]);
  const ac = limbFuse(a,c,0n,0n), bd = limbFuse(b,d,0n,0n);
  const ad = limbFuse(a,d,0n,0n), bc = limbFuse(b,c,0n,0n);
  if (ac !== undefined && bd !== undefined && ad !== undefined && bc !== undefined) return [ac,bd,ad,bc];
}

function ordered(x: bigint,y: bigint) {
  const order = lexOrder([{numerator:x,denominator:1n}],[{numerator:y,denominator:1n}]);
  if (order !== undefined) return order > 0 ? [y,x] : [x,y];
}

function product(a: Rational,b: Rational,c: Rational,d: Rational,square: boolean): Range | null | undefined {
  const l = commonUnit(a.denominator,b.denominator), r = commonUnit(c.denominator,d.denominator);
  const x = scaledNumerator(a,l), y = scaledNumerator(b,l);
  const u = scaledNumerator(c,r), v = scaledNumerator(d,r);
  const pair = productBounds(x,y,u,v);
  let low: bigint, high: bigint;
  if (pair) [low,high] = pair;
  else {
    const values = cornerProducts(x,y,u,v);
    if (!values) return;
    const main = ordered(values[0],values[1]), cross = ordered(values[2],values[3]);
    if (!main || !cross) return;
    const l = ordered(main[0],cross[0]), h = ordered(main[1],cross[1]);
    if (!l || !h) return;
    low = l[0];
    high = h[1];
  }
  // For a square crossing zero the mixed corners are unattainable.
  const unit = multiplyInteger(l,r);
  const left = square && low < 0n ? zero : fraction(low,unit);
  const right = left && !square && low === -high
    ? {numerator:-left.numerator,denominator:left.denominator}
    : fraction(high,unit);
  return left && right ? [left,right] : null;
}

// Only an *actual reduced value* outside the budget is an arithmetic
// overflow. An oversized common scale can still cancel in source order.
function successive(weights: bigint[], ends: Rational[]): Range | null | undefined {
  const out: [Rational,Rational] = [zero,zero];
  for (let i = 0; i < ends.length; i++) {
    const v = ends[i], t = i%2, a = out[t];
    const p = limbFuse(weights[i],v.numerator,0n,0n);
    if (p === undefined) return;
    const b = fraction(p,v.denominator);
    if (!b) return null;
    if (!a.numerator) { out[t] = b; continue; }
    const n = limbFuse(a.numerator,b.denominator,b.numerator,a.denominator);
    const d = limbFuse(a.denominator,b.denominator,0n,0n);
    if (n === undefined || d === undefined) return;
    const value = fraction(n,d);
    if (!value) return null;
    out[t] = value;
  }
  return out;
}

/** The i64 interval adapter declined. Use the same independent term
 * enclosure, materializing each bilinear pair only once per box. */
export function wideInterval(terms: Polynomial, lo: Rational[], hi: Rational[]): Range | null | undefined {
  // A row with only singleton factors is already a point. Replay the
  // entire polynomial at once instead of multiplying four equal corners.
  const fixed = (i: number) => i < 0 || lo[i] === hi[i] ||
    (lo[i].numerator === hi[i].numerator && lo[i].denominator === hi[i].denominator);
  if (terms.length && terms.every(([k,i,j]) => !k || (fixed(i) && fixed(j)))) {
    const values = replayPointBlocks({constraints:[],objectives:[terms]},lo);
    if (values) return [values[0],values[0]];
  }
  const xs: bigint[] = [], ys: bigint[] = [], slots: number[] = [];
  const memo = new Map<number,Range>();
  const ends: Rational[] = [];
  const unit = [1n,1n];
  // Repeated terms share their endpoint objects. Each distinct endpoint
  // contributes its denominator once per side and scales once in that unit.
  const cache = terms.length > 64 ? [new Map<Rational,bigint | undefined>(),new Map<Rational,bigint | undefined>()] : undefined;
  for (const [k,i,j] of terms) {
    if (!k) continue;
    let a: Rational, b: Rational;
    if (i < 0 || j < 0) {
      const t = Math.max(i,j);
      a = t < 0 ? one : lo[t];
      b = t < 0 ? one : hi[t];
    } else {
      const key = 64*Math.min(i,j) + Math.max(i,j);
      const pair = memo.get(key) ?? product(lo[i],hi[i],lo[j],hi[j],i===j);
      if (!pair) return pair;
      memo.set(key,pair);
      [a,b] = pair;
    }
    if (k < 0n) [a,b] = [b,a];
    for (let s = 0; s < 2; s++) {
      const x = s ? b : a;
      if (unit[s] >= limit || unit[s] === x.denominator || cache?.[s].has(x)) continue;
      unit[s] = commonUnit(unit[s],x.denominator);
      cache?.[s].set(x,undefined);
    }
    ends.push(a,b);
    xs.push(k,k);
    slots.push(0,1);
  }
  if (!ends.length) {
    ends.push(zero,zero);
    xs.push(0n,0n);
    slots.push(0,1);
  }
  if (unit[0] >= limit || unit[1] >= limit) return successive(xs,ends);
  for (const [i,x] of ends.entries()) {
    const s = i%2;
    const saved = cache?.[s].get(x);
    const value = saved ?? scaledNumerator(x,unit[s]);
    if (saved === undefined) cache?.[s].set(x,value);
    ys.push(value);
  }
  const out = totals(xs,ys,slots,2);
  if (!out) return;
  const left = fraction(out[0],unit[0]), right = fraction(out[1],unit[1]);
  return left && right ? [left,right] : null;
}

function planes(a: bigint,b: bigint,c: bigint,d: bigint) {
  const direct = mcCormickRows(a,b,c,d);
  if (direct) return direct;
  const z = cornerProducts(a,b,c,d);
  if (z) return [
    {x:c,y:a,rhs:z[0]},{x:d,y:b,rhs:z[1]},
    {x:d,y:a,rhs:z[2]},{x:c,y:b,rhs:z[3]},
  ];
}

/** Sum the four affine envelopes by coordinate before choosing any
 * endpoint. Constant slot zero includes the subtracted corner products. */
export function planeRange(terms: Polynomial, lo: Rational[], hi: Rational[], plain: Range): Range | undefined {
  // A zero-width enclosure contains the whole image of this nonempty
  // box. Intersecting it with any valid support planes cannot tighten it.
  if (plain[0].numerator === plain[1].numerator && plain[0].denominator === plain[1].denominator) return plain;
  const ids = new Map<number,number>([[-1,0]]);
  for (const [,i,j] of terms) {
    if (!ids.has(i)) ids.set(i,ids.size);
    if (!ids.has(j)) ids.set(j,ids.size);
  }
  const xs: bigint[] = [], ys: bigint[] = [], slots: number[] = [];
  for (const [k,i,j] of terms) {
    if (i < 0 || j < 0) {
      const axis = ids.get(Math.max(i,j))!;
      for (let s = 0; s < 4; s++) {
        slots.push(4*axis+s); xs.push(k); ys.push(1n);
      }
      continue;
    }
    const rows = planes(lo[i].numerator,hi[i].numerator,lo[j].numerator,hi[j].numerator);
    if (!rows) return;
    for (let s = 0; s < 4; s++) {
      const row = rows[k < 0n ? s^2 : s];
      slots.push(s,4*ids.get(i)!+s,4*ids.get(j)!+s);
      xs.push(-k,k,k);
      ys.push(row.rhs,row.x,row.y);
    }
  }
  const coeffs = totals(xs,ys,slots,4*ids.size);
  if (!coeffs) return;
  xs.length = ys.length = slots.length = 0;
  for (const [i,id] of ids) for (let s = 0; s < 4; s++) {
    const k = coeffs[4*id+s];
    xs.push(k);
    ys.push(i < 0 ? 1n : ((k >= 0n) === (s < 2) ? lo[i] : hi[i]).numerator);
    slots.push(s);
  }
  const out = totals(xs,ys,slots,4);
  if (!out) return;
  let [lower,upper] = plain;
  for (let s = 0; s < 4; s++) {
    const value = { numerator:out[s],denominator:1n };
    const order = lexOrder([value],[s < 2 ? lower : upper]);
    if (order === undefined) return;
    if (s < 2 ? order > 0 : order < 0) {
      if (s < 2) lower = value;
      else upper = value;
    }
  }
  return [lower,upper];
}
