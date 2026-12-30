import * as exactInt from './rt/replayInteger';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { reduceAffine, reduceRattleLine } from './affineReduction';
import { reduceDuty } from './dutyReduction';
import { mcCormickRows, productBounds } from './rt/envelope';
import { planeRange, wideInterval } from './rt/rangeBatch';
import { polynomialBounds } from './rt/polybox';
import { splitBox, splitGlobalBox } from './rt/boxsplit';
import { replayScaled } from './rt/fixedplan';
import { replayWide, replayWidePoint } from './rt/fixedwide';
import { replayPointBlocks } from './rt/pointBatch';
import { discreteSolve } from './rt/discretebox';
import {
  conclude, corner, cutAxis, cutFactorizer, cuts, cutSide, cutTail, lineDomain, plan, pointAxis,
  pointBound, pointRoute, pointStep, preference, probeAxis, repeatCut, settle, splitState, tighter,
  visit, workPacket, workStep, type WorkProgram,
} from './rt/globalplan';
import { replayRecipe } from './rt/fractionplan';
import { lexBetter, lexOrder, lexPossible } from './rt/lexplan';
import { axisPlan, rightFirst } from './rt/axisplan';
import { boxQueue } from './rt/boxqueue';
import { compareInteger, compareProducts, gcdInteger as gcd } from './rt/compactInteger';
import { addInteger, divideInteger, fuseInteger, multiplyInteger, quotientInteger } from './rt/extendedInteger';
import { flowKernelEnabled } from './flow-kernel';
import type { GlobalModel, GlobalOptions, GlobalResult, Polynomial, Rational, Term } from './globalTypes';

export type { GlobalModel, GlobalOptions, GlobalResult, Polynomial, Rational, Term } from './globalTypes';

type Box = { lo: Rational[]; hi: Rational[]; depth: number[] };
type Range = readonly [Rational, Rational];
const LIMIT = 1n << 4096n;
const LOWER_LIMIT = -LIMIT;
const within = (n: bigint) => typeof n === 'bigint' && n > LOWER_LIMIT && n < LIMIT;
const budget = (value: number, max: number) => Number.isSafeInteger(value) && value >= 0 && value <= max;
export function validModel(model: GlobalModel) {
  if (!model || !Array.isArray(model.variables) || !Array.isArray(model.constraints) ||
      model.variables.length > 64 || model.constraints.length > 512 ||
      (model.objectives !== undefined && (!Array.isArray(model.objectives) || model.objectives.length > 16))) return false;
  const index = (i: number) => Number.isInteger(i) && i >= -1 && i < model.variables.length;
  let remaining = 8192;
  const polynomial = (terms: Polynomial) => {
    if (!Array.isArray(terms) || (remaining -= terms.length) < 0) return false;
    for (const t of terms) {
      if (!Array.isArray(t) || t.length !== 3 || !within(t[0]) || !index(t[1]) || !index(t[2])) return false;
    }
    return true;
  };
  for (const v of model.variables) {
    if (!v || !within(v.lo) || !within(v.hi) || v.lo > v.hi ||
      (v.integer !== undefined && typeof v.integer !== 'boolean')) return false;
  }
  for (const c of model.constraints) {
    if (!c || !['=', '<=', '>='].includes(c.op) || !polynomial(c.terms)) return false;
  }
  for (const obj of model.objectives ?? []) if (!polynomial(obj)) return false;
  return true;
}

// Keep direct BigInt evaluation confined to the two comparison builds.
// In particular, do not add legacy arithmetic events to their LP traces.
const { sum, product, quotient, fused, order } = rattleOnly
  ? { sum:addInteger, product:multiplyInteger, quotient:quotientInteger, fused:fuseInteger, order:compareInteger }
  : {
      sum:(a: bigint,b: bigint) => a+b,
      product:(a: bigint,b: bigint) => a*b,
      quotient:(a: bigint,b: bigint) => a/b,
      fused:(a: bigint,b: bigint,c: bigint,d: bigint) => a*b+c*d,
      order:(a: bigint,b: bigint) => a < b ? -1 : +(a > b),
    };

const overflow = Symbol('rational capacity');
const noReceipt = Symbol('missing search receipt');
function unavailable(): never { throw noReceipt; }
const zero = { numerator: 0n, denominator: 1n };
const one = { numerator: 1n, denominator: 1n };
const workLimit = 1n << 16384n;
const i64Limit = 1n << 63n;
function decide(...args: Parameters<typeof workStep>): number {
  return workStep(...args) ?? unavailable();
}

// The global workspace is wider than the model-literal ABI. Keep the
// slots as bigints and execute the native program through the existing
// checked integer primitives. The diagonal product uses the same Rattle
// instructions and proof as fraction replay, without its literal gate.
function calculate(program: WorkProgram | 'product', a: bigint, b: bigint, c = 0n, d = 1n) {
  const words = (program === 'product' ? replayRecipe(true) : workPacket(program)) ?? unavailable();
  const slots = [a,b,c,d];
  for (const w of words) {
    const u = slots[(w >>> 4) & 15], v = slots[w & 15];
    if (u === undefined || v === undefined) return unavailable();
    switch (w >>> 8) {
      case 1: slots.push(gcd(u,v)); break;
      case 2: {
        const mode = decide('quotient',!v,u === v,u === -v);
        if (!mode) return unavailable();
        slots.push(mode === 1 ? 1n : mode === 2 ? -1n : quotient(u,v));
        break;
      }
      case 3: slots.push(product(u,v)); break;
      case 4: slots.push(sum(u,v)); break;
      case 5: return [u,v] as const;
      case 6: slots.push(fused(a,u,c,v)); break;
      default: return unavailable();
    }
  }
  return unavailable();
}

// Internal operands are in lowest terms with positive denominators. Apply
// the capacity check after cancellation, exactly as for a fresh fraction.
function reduced(numerator: bigint, denominator: bigint, source = false): Rational {
  if (rattleOnly) {
    if (!decide('admit',source,numerator > -workLimit && numerator < workLimit,
      denominator < workLimit,denominator > 0n)) throw overflow;
  } else if (!source && (numerator >= workLimit || numerator <= -workLimit || denominator >= workLimit)) {
    throw overflow;
  }
  return { numerator, denominator };
}
function rational(n: bigint, d = 1n, source = false): Rational {
  if (rattleOnly) {
    switch (decide('normalize',!d,!n,d < 0n,d === 1n || d === -1n || n === 1n || n === -1n)) {
      case 0: throw overflow;
      case 1: return zero;
      case 2: return reduced(n,d,source);
      case 3: return reduced(-n,-d,source);
      case 4: return reduced(...calculate('normalize',n,d),source);
      case 5: return reduced(...calculate('normalize',-n,-d),source);
      default: return unavailable();
    }
  }
  if (!d) throw overflow;
  if (!n) return zero;
  if (d < 0n) { n = -n; d = -d; }
  const g = d === 1n || n === 1n || n === -1n ? 1n : gcd(n, d);
  if (g !== 1n) {
    n = n === g ? 1n : n === -g ? -1n : quotient(n,g);
    d = d === g ? 1n : quotient(d,g);
  }
  // Replay can have an unused coordinate wider than any evaluated term.
  return source ? { numerator: n, denominator: d } : reduced(n, d);
}
const cmp = (x: Rational, y: Rational) => {
  if (rattleOnly) {
    const mode = decide('compare',x === y,!x.numerator || !y.numerator,
      (x.numerator < 0n) !== (y.numerator < 0n),x.denominator === y.denominator);
    if (mode === 1) return 0;
    if (mode === 2) return order(x.numerator,y.numerator);
  } else {
    if (x === y) return 0;
    if (x.denominator === y.denominator) return order(x.numerator,y.numerator);
  }
  return compareProducts(x.numerator,y.denominator,y.numerator,x.denominator);
};
function lex(x: Rational[], y: Rational[]) {
  const order = lexOrder(x,y);
  if (order !== undefined) return order;
  if (rattleOnly) return unavailable();
  for (let k = 0; k < x.length; k++) {
    const c = cmp(x[k], y[k]);
    if (c) return c;
  }
  return 0;
}
function add(x: Rational, y: Rational, subtract = false): Rational {
  const a = x.numerator, b = x.denominator, c = subtract ? -y.numerator : y.numerator, d = y.denominator;
  if (rattleOnly) {
    switch (decide('plus',!a,!c,b === d,subtract)) {
      case 1: return x;
      case 2: return y;
      case 3: return reduced(c,d);
      case 4: return reduced(...calculate('common',a,b,c,d));
      case 5: return reduced(...calculate('combine',a,b,c,d));
      default: return unavailable();
    }
  }
  if (!y.numerator) return x;
  if (!a) return subtract ? reduced(c, d) : y;
  if (b === d) return rational(sum(a,c), b);
  if (b === 1n) return reduced(fused(a,d,c,1n), d);
  if (d === 1n) return reduced(fused(a,1n,c,b), b);
  // With g=gcd(b,d), only factors of g can divide the scaled numerator.
  const g = gcd(b, d);
  if (g === 1n) return reduced(fused(a,d,c,b),product(b,d));
  const left = quotient(b,g);
  const n = fused(a,quotient(d,g),c,left);
  if (!n) return zero;
  const h = gcd(n, g);
  return h === 1n ? reduced(n,product(left,d)) : reduced(quotient(n,h),product(left,quotient(d,h)));
}
const sub = (x: Rational, y: Rational) => add(x, y, true);
function scale(x: Rational, k: bigint): Rational {
  if (!k || !x.numerator) return zero;
  if (k === 1n) return reduced(x.numerator, x.denominator);
  if (k === -1n) return reduced(-x.numerator, x.denominator);
  const g = x.denominator === 1n ? 1n : gcd(k, x.denominator);
  return g === 1n ? reduced(product(x.numerator,k), x.denominator)
    : reduced(product(x.numerator,quotient(k,g)),quotient(x.denominator,g));
}
function mul(x: Rational, y: Rational): Rational {
  const a = x.numerator, b = x.denominator, c = y.numerator, d = y.denominator;
  if (b === 1n) return scale(y, a);
  if (d === 1n) return scale(x, c);
  if (b === d) return reduced(product(a,c),product(b,d));
  const g = gcd(a, d), h = gcd(c, b);
  return reduced(product(quotient(a,g),quotient(c,h)), product(quotient(b,h),quotient(d,g)));
}
function tightening(c: Rational, a: Rational, current: Rational, lower: boolean, integral: boolean) {
  // Compare -c/a before reducing. Integer bounds are already integral, so
  // ceil/floor cannot turn a non-improving bound into an improvement.
  const n = product(-c.numerator,a.denominator), d = product(c.denominator,a.numerator);
  if (rattleOnly) {
    const delta = !n ? order(0n,d < 0n ? -current.numerator : current.numerator)
      : !current.numerator ? order(n,0n)
      : compareProducts(n,current.denominator,current.numerator,d);
    if (!(tighter(lower,d > 0n,delta) ?? unavailable())) return;
    switch (decide('divide',integral,d < 0n)) {
      case 1: return rational(round({numerator:n,denominator:d},lower));
      case 2: return rational(round({numerator:-n,denominator:-d},lower));
      case 3: return reduced(...calculate('product',-c.numerator,c.denominator,a.denominator,a.numerator));
      case 4: return reduced(...calculate('product',c.numerator,c.denominator,a.denominator,-a.numerator));
      default: return unavailable();
    }
  } else {
    const delta = n * current.denominator - current.numerator * d;
    if (!delta || (delta > 0n) !== (lower === (d > 0n))) return;
  }
  if (integral) {
    const q = d < 0n ? { numerator: -n, denominator: -d } : { numerator: n, denominator: d };
    return rational(round(q,lower));
  }
  if (!n) return zero;
  if (a.denominator === 1n && (a.numerator === 1n || a.numerator === -1n)) return scale(c, -a.numerator);
  const g = gcd(c.numerator, a.numerator), h = gcd(c.denominator, a.denominator);
  if (g === 1n && h === 1n) return d < 0n ? reduced(-n,-d) : reduced(n,d);
  const num = product(-quotient(c.numerator,g),quotient(a.denominator,h));
  const den = product(quotient(c.denominator,h),quotient(a.numerator,g));
  return den < 0n ? reduced(-num, -den) : reduced(num, den);
}
// d is positive. Truncation needs one outward step only when the
// remainder is nonzero and has the requested rounding direction.
function round({numerator:n, denominator:d}: Rational, up: boolean) {
  if (!rattleOnly && (d === 1n || !n)) return n;
  if (!rattleOnly) return up ? (n > 0n ? (n+d-1n)/d : n/d) : (n < 0n ? (n-d+1n)/d : n/d);
  const {quotient:q,remainder:r} = divideInteger(n,d);
  const carry = tighter(up,true,order(r,0n)) ?? unavailable();
  return carry ? sum(q,up ? 1n : -1n) : q;
}
const min = (x: Rational, y: Rational) => cmp(x, y) < 0 ? x : y;
const max = (x: Rational, y: Rational) => cmp(x, y) > 0 ? x : y;

function times(a: Rational, b: Rational, c: Rational, d: Rational): Range {
  if (a === b && c === d) {
    const point = mul(a, c);
    return [point, point];
  }
  if (flowKernelEnabled && a.denominator < i64Limit && b.denominator < i64Limit &&
      c.denominator < i64Limit && d.denominator < i64Limit) {
    const bounds = productBounds(exactInt.mul(a.numerator, b.denominator), exactInt.mul(b.numerator, a.denominator),
      exactInt.mul(c.numerator, d.denominator), exactInt.mul(d.numerator, c.denominator));
    if (bounds) {
      const unit = exactInt.mul(exactInt.mul(exactInt.mul(a.denominator, b.denominator), c.denominator), d.denominator);
      return [rational(bounds[0], unit), rational(bounds[1], unit)];
    }
  }
  // Only two intervals straddling zero require all four corner products.
  if (a.numerator >= 0n) return [mul(c.numerator >= 0n ? a : b, c), mul(d.numerator >= 0n ? b : a, d)];
  if (b.numerator <= 0n) return [mul(d.numerator >= 0n ? a : b, d), mul(c.numerator >= 0n ? b : a, c)];
  if (c.numerator >= 0n) return [mul(a, d), mul(b, d)];
  if (d.numerator <= 0n) return [mul(b, c), mul(a, c)];
  return [min(mul(a,d), mul(b,c)), max(mul(a,c), mul(b,d))];
}

// Clear a common denominator D before calling the proved i64 kernel.
// Row units are D² for degree two. An affine row can instead use
// units D, so its scaled coordinates already have the correct weight.
function scaledInterval(terms: Polynomial, lo: Rational[], hi: Rational[]): Range | undefined {
  let d = 1n, factors = false, constant = false, quadratic = !rattleOnly;
  // Mark the referenced axes in the future low buffer. A zero coefficient
  // cannot introduce a denominator. Keep the original axis/endpoint order.
  const low = Array<bigint>(lo.length).fill(0n);
  for (const [k, i, j] of terms) {
    if (i >= 0 && j >= 0) quadratic = true;
    if (!k) continue;
    if (i < 0 && j < 0) constant = true;
    for (let side = 0; side < 2; side++) {
      const index = side === 0 ? i : j;
      if (index < 0) { factors = true; continue; }
      if (low[index]) continue;
      low[index] = 1n;
      for (let end = 0; end < 2; end++) {
        const q = (end === 0 ? lo : hi)[index].denominator;
        if (rattleOnly) {
          switch (decide('denominator',q >= i64Limit,q === 1n || q === d,d === 1n)) {
            case 0: return;
            case 1: continue;
            case 2: d = q; continue;
            case 3: d = calculate('grid',d,q)[0]; break;
            default: return unavailable();
          }
          if (d >= i64Limit) return;
          continue;
        }
        if (q === 1n || q === d) continue;
        if (q >= i64Limit) return;
        if (d === 1n) d = q;
        else {
          const g = gcd(d,q);
          if (g === q) continue;
          d = g === d ? q : product(quotient(d,g),q);
        }
        if (d >= i64Limit) return;
      }
    }
  }
  const high = lo === hi ? low : Array<bigint>(lo.length).fill(0n);
  const coordinate = (v: Rational) => d === v.denominator ? v.numerator
    : rattleOnly ? calculate('coordinate',v.numerator,v.denominator,d)[0]
    : product(v.numerator,quotient(d,v.denominator));
  for (let i = 0; i < low.length; i++) {
    if (!low[i]) continue;
    low[i] = coordinate(lo[i]);
    if (high !== low) high[i] = hi[i] === lo[i] ? low[i] : coordinate(hi[i]);
  }
  const mode = rattleOnly ? decide('row',quadratic,d !== 1n,factors,constant)
    : d !== 1n && factors ? 4 : 3;
  const unit = mode >= 3 ? product(d,d) : d;
  let row = terms;
  if (mode === 2 || mode === 4) {
    // In a quadratic row represent the unit as an extra fixed coordinate
    // D. Then k·X·D and k·D² are part of the checked interval calculation,
    // without one scalar multiplication per term. For an affine row only
    // the constant term needs this extra coordinate, exactly once.
    const axis = low.length;
    if (rattleOnly) {
      low.push(d);
      if (high !== low) high.push(d);
    }
    row = terms.map(term => {
      const [k,i,j] = term;
      if (i >= 0 && j >= 0) return term;
      if (!rattleOnly) return [product(k,i < 0 && j < 0 ? unit : d),i,j] as const;
      if (mode === 4) return [k,i < 0 ? axis : i,j < 0 ? axis : j] as const;
      return i < 0 && j < 0 ? [k,axis,-1] as const : term;
    });
  }
  const r = polynomialBounds(low, high, row);
  if (!r) return;
  const left = rational(r[0],unit);
  return [left, r[0] === r[1] ? left : rational(r[1],unit)];
}

function interval(terms: Polynomial, lo: Rational[], hi: Rational[]): Range {
  if (!terms.length) return [zero, zero];
  if (terms.length === 1) {
    const [k, i, j] = terms[0];
    if (i < 0 || j < 0) {
      const x = Math.max(i, j);
      const left = lo[x] ?? one, right = hi[x] ?? one;
      const a = scale(k < 0n ? right : left, k);
      return [a, left === right ? a : scale(k < 0n ? left : right, k)];
    }
  }
  if (flowKernelEnabled) {
    const result = scaledInterval(terms, lo, hi);
    if (result) return result;
  }
  let low = zero, high = zero;
  for (const [k,i,j] of terms) {
    if (!k) continue;
    let left: Rational, right: Rational;
    if (i < 0 || j < 0) {
      const x = Math.max(i,j);
      left = lo[x] ?? one;
      right = hi[x] ?? one;
    } else if (i === j && lo[i].numerator < 0n && hi[i].numerator > 0n) {
      left = zero;
      right = max(mul(lo[i], lo[i]), mul(hi[i], hi[i]));
    } else {
      [left, right] = times(lo[i], hi[i], lo[j], hi[j]);
      if (i === j && left.numerator < 0n) left = zero;
    }
    low = add(low, scale(k < 0n ? right : left, k));
    if (lo !== hi) high = add(high, scale(k < 0n ? left : right, k));
  }
  return [low, lo === hi ? low : high];
}

// A separate interval per term forgets shared coordinates. Sum the support
// planes first so terms such as x*y-x-y retain the cancellation. On a
// negative coefficient a lower plane becomes an upper plane and vice versa.
function range(terms: Polynomial, lo: Rational[], hi: Rational[]): Range {
  const mode = rattleOnly ? decide('planes',lo === hi,terms.length >= 2 && terms.length <= 64,
    terms.some(([,i,j]) => i >= 0 && j >= 0),
    lo.every(x => x.denominator === 1n) && hi.every(x => x.denominator === 1n)) : 0;
  const plain = rattleOnly
    ? scaledInterval(terms,lo,hi) ?? wideInterval(terms,lo,hi)
    : interval(terms,lo,hi);
  if (plain === null) throw overflow;
  if (plain === undefined) return unavailable();
  if (rattleOnly) return mode === 1 ? plain : planeRange(terms,lo,hi,plain) ?? unavailable();
  if (lo === hi || terms.length < 2 || terms.length > 64 ||
      !terms.some(([,i,j]) => i >= 0 && j >= 0) ||
      lo.some(x => x.denominator !== 1n) || hi.some(x => x.denominator !== 1n)) return plain;
  const planes = Array.from({length:4}, () => Array<bigint>(lo.length+1).fill(0n));
  for (const [k,i,j] of terms) {
    if (i < 0 || j < 0) {
      for (const p of planes) p[1+Math.max(i,j)] += k;
      continue;
    }
    const a = lo[i].numerator, b = hi[i].numerator, c = lo[j].numerator, d = hi[j].numerator;
    const rows = mcCormickRows(a,b,c,d) ?? [
      {x:c, y:a, rhs:a*c}, {x:d, y:b, rhs:b*d},
      {x:d, y:a, rhs:a*d}, {x:c, y:b, rhs:b*c},
    ];
    for (const [s,p] of planes.entries()) {
      const r = rows[k < 0n ? s ^ 2 : s];
      p[0] -= r.rhs * k;
      p[1+i] += r.x * k;
      p[1+j] += r.y * k;
    }
  }
  const bounds = planes.map((p,s) => {
    let total = p[0];
    for (let i=0; i<lo.length; i++) {
      const k = p[i+1];
      total += k * ((k >= 0n) === (s < 2) ? lo[i] : hi[i]).numerator;
    }
    return rational(total);
  });
  return [max(plain[0],max(bounds[0],bounds[1])), min(plain[1],min(bounds[2],bounds[3]))];
}

function possible([l,h]: Range, op: string, requireReceipt = false) {
  const answer = lexPossible(l.numerator,h.numerator,op);
  if (answer !== undefined) return answer;
  if (requireReceipt) return unavailable();
  return ((op === '>=' || l.numerator <= 0n) && (op === '<=' || h.numerator >= 0n));
}

// If a row is affine in coordinate x, write A(other)*x+B(other) op 0.
// A sign-stable denominator permits interval division. Dependency between
// A and B only widens the enclosure. No division is performed across zero.
function contract(model: GlobalModel, b: Box, prepare: ReturnType<typeof cutFactorizer> | typeof compatibilitySchedule.cutOrder) {
  const {lo, hi} = b;
  for (let pass = 1; ; pass++) {
    let changed = false;
    for (const {terms, op} of model.constraints) {
      if (!possible(range(terms,lo,hi),op,rattleOnly)) return false;
      const row = prepare(terms);
      if (row === undefined) return unavailable();
      if (row === null) continue;
      for (const tag of row.order) {
        if (!tag) continue;
        const x = tag - 1;
        const fixed = lo[x].denominator === hi[x].denominator
          ? lo[x].numerator === hi[x].numerator : !cmp(lo[x],hi[x]);
        const action = rattleOnly ? cutAxis(row.marks[tag],fixed) ?? unavailable()
          : compatibilitySchedule.cutAxis(row.marks[tag],fixed);
        if (action !== 3) continue;
        // Evaluate both compiled rows on the live box, including every
        // earlier cut even when two axes occur in the same monomial.
        const [a,c] = row.factor(tag) ?? unavailable();
        const coeff = range(a,lo,hi);
        const [al,ah] = coeff;
        // Codes 1..3 mean lower, upper or both for positive A.
        // Codes 4..6 are the same cuts with a negative divisor.
        const choice = rattleOnly
          ? cuts(op,al.numerator > 0n,ah.numerator < 0n) ?? unavailable()
          : compatibilitySchedule.cuts(op,al.numerator,ah.numerator);
        if (!choice) continue;
        const rest = range(c,lo,hi);
        const left = order(rest[0].numerator,0n) >= 0, right = order(rest[1].numerator,0n) >= 0;
        const integral = !!model.variables[x].integer;
        let low = false, high = false;
        for (let side = 1; side <= 2; side++) {
          const mode = rattleOnly ? cutSide(choice,side) ?? unavailable()
            : compatibilitySchedule.cutSide(choice,side);
          if (mode === 1) continue;
          const lower = mode === 2 || mode === 4, positive = mode === 2 || mode === 3;
          const endpoint = lower ? lo : hi;
          const code = rattleOnly
            ? corner(lower,positive,left,right) ?? unavailable()
            : compatibilitySchedule.corner(lower,positive,left,right);
          const next = tightening(rest[code >> 1],coeff[code & 1],endpoint[x],lower,integral);
          if (next) {
            endpoint[x] = next;
            if (lower) low = true; else high = true;
          }
        }
        const relation = cmp(lo[x],hi[x]);
        const tail: number = rattleOnly ? cutTail(relation,changed,low,high) ?? unavailable()
          : compatibilitySchedule.cutTail(relation,changed,low,high);
        if (tail === 1) return false;
        changed = tail === 3;
      }
    }
    if (!(rattleOnly ? repeatCut(pass,changed) ?? unavailable() : changed && pass < 4)) break;
  }
  return true;
}

function midpoint(a: Rational, b: Rational) {
  const sum = add(a,b);
  if (rattleOnly) {
    const half = divideInteger(sum.numerator,2n);
    return decide('half',!!half.remainder) === 2 ? reduced(sum.numerator,product(sum.denominator,2n))
      : reduced(half.quotient,sum.denominator);
  }
  return (sum.numerator & 1n) === 0n
    ? reduced(quotient(sum.numerator,2n),sum.denominator)
    : reduced(sum.numerator,product(sum.denominator,2n));
}
function split(b: Box, i: number, integral: boolean, limit: number) {
  const x = b.lo[i], y = b.hi[i];
  // Use the opposite denominator directly. The continuous grid has
  // a further factor of two to make the exact midpoint representable.
  const [depth,scale] = rattleOnly ? splitState(b.depth[i],limit,integral) ?? unavailable()
    : [b.depth[i]+1,integral ? 1 : 2];
  const leftScale = product(BigInt(scale),y.denominator);
  const rightScale = product(BigInt(scale),x.denominator);
  const d = product(x.denominator,leftScale);
  const pair = (rattleOnly ? splitGlobalBox : splitBox)(
    product(x.numerator,leftScale),product(y.numerator,rightScale),integral);
  if (!pair && rattleOnly) return unavailable();
  const mid = pair ? rational(pair[0],d) : midpoint(x,y);
  const l = integral && !pair ? rational(round(mid,false)) : mid;
  const h = integral ? (pair ? rational(pair[1],d) : rational(sum(l.numerator,1n))) : l;
  const left = { lo: b.lo.slice(), hi: b.hi.slice(), depth: b.depth.slice() };
  const right = { lo: b.lo.slice(), hi: b.hi.slice(), depth: b.depth.slice() };
  left.hi[i] = l;
  right.lo[i] = h;
  left.depth[i] = right.depth[i] = depth;
  return [left, right];
}

// One to three rows: reuse the checked single-row ABI, including linear
// and constant terms. An unsupported row restarts the entire point batch.
function shortPoint(model: GlobalModel, point: Rational[]): Rational[] | null | undefined | typeof noReceipt {
  for (const {terms,op} of model.constraints) {
    const value = scaledInterval(terms,point,point);
    if (!value) return;
    const accept = lexPossible(value[0].numerator,value[1].numerator,op);
    if (accept === undefined) return noReceipt;
    if (!accept) return null;
  }
  const goals: Rational[] = [];
  for (const terms of model.objectives ?? []) {
    const value = scaledInterval(terms,point,point);
    if (!value) return;
    goals.push(value[0]);
  }
  return goals;
}

function score(model: GlobalModel, point: Rational[], requireReceipt = false) {
  for (const [i, v] of model.variables.entries()) {
    const {numerator:n,denominator:d} = point[i];
    const fractional = d !== 1n, unit = n === 1n ? 1 : n === -1n ? -1 : 0;
    const mode = rattleOnly ? pointAxis(!!v.integer,fractional,within(n),unit)
      : compatibilitySchedule.pointAxis(!!v.integer,fractional,unit);
    if (mode === undefined) return requireReceipt ? unavailable() : undefined;
    if (mode === 4) return;
    // An unused coordinate may have a denominator wider than the
    // workspace. The unit cases compare only adjacent integer bounds.
    if (rattleOnly) {
      const bound = (x: bigint, upper: boolean) => {
        const delta = mode === 1 ? order(product(x,d),n) : order(x,0n);
        return pointBound(mode,upper,delta) ?? unavailable();
      };
      if (!bound(v.lo,false) || !bound(v.hi,true)) return;
    } else if (mode === 1) {
      if (order(n,product(v.lo,d)) < 0 || order(n,product(v.hi,d)) > 0) return;
    } else if (order(v.lo,mode === 2 ? 0n : -1n) > 0 || order(v.hi,mode === 2 ? 1n : 0n) < 0) return;
  }
  const count = model.constraints.length + (model.objectives?.length ?? 0);
  if (!rattleOnly) return referencePointCheck(model, point, count, requireReceipt);
  let stage = pointStep(count,0,0,requireReceipt);
  for (;;) {
    if (stage === undefined || stage === pointRoute.missing) return requireReceipt ? unavailable() : undefined;
    // A different engine always restarts the whole point. Only a
    // checked terminal action may publish its entire objective vector.
    const result = stage === pointRoute.short ? shortPoint(model,point)
      : stage === pointRoute.blocks ? replayPointBlocks(model,point)
      : stage === pointRoute.scaled ? replayScaled(model,point)
      : replayWidePoint(model,point);
    const reply = result === undefined ? 0 : result === null ? 1 : result === noReceipt ? 3 : 2;
    stage = pointStep(count,stage,reply,requireReceipt);
    if (stage === pointRoute.reject) return;
    if (stage === pointRoute.take) return Array.isArray(result) ? result : unavailable();
  }
}

function referencePointCheck(model: GlobalModel, point: Rational[], count: number, requireReceipt: boolean) {
  if (flowKernelEnabled && count >= 4) {
    const result = replayScaled(model,point) ?? replayWide(model,point);
    if (result) return result;
  }
  for (const row of model.constraints) if (!possible(range(row.terms, point, point), row.op, requireReceipt)) return;
  return (model.objectives ?? []).map(terms => range(terms, point, point)[0]);
}

/** Cross-check reconstructed coordinates in the original model. This also
 * re-evaluates constant terms removed by the component partition. */
export function replayGlobalPoint(model: GlobalModel, point: Rational[]) {
  if ((rattleOnly && !validModel(model)) || !Array.isArray(point) || point.length !== model.variables.length) return;
  for (const [i, x] of point.entries()) {
    if (!x || typeof x.numerator !== 'bigint' || typeof x.denominator !== 'bigint' ||
        x.denominator <= 0n || (model.variables[i].integer && x.denominator !== 1n)) return;
  }
  try { return score(model, point.map(x => rational(x.numerator, x.denominator, true))); }
  catch (error) { if (error !== overflow && error !== noReceipt) throw error; return undefined; }
}

function compatibilityAxis(model: GlobalModel, box: Box, depth: number) {
  let axis = -1, width = zero, integer = false;
  for (const [i,v] of model.variables.entries()) {
    if (!v.integer && (integer || box.depth[i] >= depth)) continue;
    const w = sub(box.hi[i],box.lo[i]);
    if (w.numerator <= 0n) continue;
    if ((v.integer && !integer) || cmp(w,width) > 0) {
      axis = i;
      width = w;
      integer = !!v.integer;
    }
  }
  return axis;
}

// Eliminate fixed integer choices exactly before trying continuous subdivision.
// Continuous subboxes cannot be rounded to integral endpoints.
function reductionDomain(model: GlobalModel, b: Box) {
  if (rattleOnly) {
    const tags = Uint8Array.from(model.variables,(v,i) =>
      +!!v.integer | (+(b.lo[i].numerator === b.hi[i].numerator) << 1) | (+(b.depth[i] !== 0) << 2));
    if (!(lineDomain(tags) ?? unavailable())) return;
  } else if (model.variables.some((v,i) =>
    v.integer ? b.lo[i].numerator !== b.hi[i].numerator : b.depth[i] !== 0)) return;
  return { ...model, variables: model.variables.map((v,i) => v.integer
    ? { ...v, lo: b.lo[i].numerator, hi: b.hi[i].numerator } : v) };
}

function localReduction(model: GlobalModel, b: Box) {
  const domain = reductionDomain(model,b);
  return domain && reduceAffine(domain);
}

function lineReduction(model: GlobalModel, b: Box) {
  const domain = reductionDomain(model,b);
  return domain && reduceRattleLine(domain);
}

// The old host can supply a missing queue decision in compatibility
// builds. A strict search must receive every scheduling decision from
// Rattle before it can remove a box, accept a point or publish a result.
const compatibilitySchedule = {
  cutSide(choice: number, side: number) {
    const positive = choice <= 3, sides = positive ? choice : choice - 3;
    return sides & side ? (positive ? 1 : 3) + side : 1;
  },
  pointAxis: (integer: boolean, fractional: boolean, unit: number) =>
    !fractional ? 1 : integer ? 4 : unit > 0 ? 2 : unit < 0 ? 3 : 1,
  cutOrder: (terms: Polynomial) => {
    if (terms.length > 64) return null;
    const order = new Set<number>(), marks = new Uint8Array(65);
    for (const [,i,j] of terms) {
      if (i >= 0) order.add(i+1);
      if (j >= 0) order.add(j+1);
      if (i >= 0 && i === j) marks[i+1] = 2;
    }
    return {order,marks,factor:(tag: number) => compatibilitySchedule.factors(terms,tag)};
  },
  cutAxis: (mark: number,fixed: boolean) => fixed ? 1 : mark === 2 ? 2 : 3,
  factors(terms: Polynomial, tag: number) {
    const x = tag-1;
    const a: Term[] = [], c: Term[] = [];
    for (const [k,i,j] of terms) {
      if (i === x || j === x) a.push([k, i === x ? j : i, -1]);
      else c.push([k,i,j]);
    }
    return [a,c] as const;
  },
  cutTail: (order: number,dirty: boolean,lower: boolean,upper: boolean) =>
    order > 0 ? 1 : dirty || lower || upper ? 3 : 2,
  corner: (lower: boolean, positive: boolean, left: boolean, right: boolean) => {
    if (lower) return positive ? (right ? 2 : 3) : (left ? 0 : 1);
    return positive ? (left ? 1 : 0) : (right ? 3 : 2);
  },
  cuts: (op: string, low: bigint, high: bigint) => {
    if (low > 0n) return op === '=' ? 3 : op === '>=' ? 1 : 2;
    if (high < 0n) return op === '=' ? 6 : op === '>=' ? 5 : 4;
    return 0;
  },
  visit: (phase: number, improve: boolean, empty: boolean, verified: boolean) => {
    if (phase === 1) return empty || verified ? 8 : 2;
    if (phase > 2 && phase < 6) return phase+1;
    return improve ? (phase === 6 ? 9 : phase+1) : 7;
  },
  preference: (signs: Uint8Array) => signs.find(x => x !== 0) ?? 0,
  axis: compatibilityAxis,
  reduce: localReduction,
  compare: (a: Rational[], b: Rational[]) => lex(a,b) < 0,
  take: (a: Rational[], b?: Rational[]) => !b || lex(a,b) < 0,
  action: (dominated: boolean, split: boolean) => dominated ? 1 : split ? 2 : 3,
  finish: (pending: boolean, incumbent: boolean) => pending ? 'unknown' as const
    : incumbent ? 'optimal' as const : 'infeasible' as const,
};

/**
 * Closed, bounded boxes over the reals, with any subset restricted to integers.
 * One exact minimizer is sufficient. An unresolved leaf is never a proof of
 * emptiness. A witness in an unknown result is only an upper bound.
 */
export function solveGlobal(model: GlobalModel, options: GlobalOptions = {}): GlobalResult {
  const { maxNodes = 4096, maxDepth = 12, witness } = options;
  if (!validModel(model) || !budget(maxNodes,65536) || !budget(maxDepth,40)) return { status: 'invalid', nodes: 0 };
  if (!maxNodes) return { status: 'unknown', nodes: 0, reason: 'budget' };
  const finite = discreteSolve(model, maxNodes);
  if (finite) return finite;
  const goals = model.objectives ?? [];
  // Model validation already established bounded integer endpoints.
  // Queue the root before asking the kernel for any search decisions.
  const root: Box = { lo: model.variables.map(v => ({numerator:v.lo,denominator:1n})),
    hi: model.variables.map(v => ({numerator:v.hi,denominator:1n})),
    depth: model.variables.map(() => 0) };
  let nodes = 0;
  let best: { point: Rational[]; values: Rational[] } | undefined;
  const take = (values: Rational[], reference?: Rational[]) => lexBetter(values,reference)
    ?? (rattleOnly ? unavailable() : compatibilitySchedule.take(values,reference));
  const probe = (point: Rational[]) => {
    const values = score(model,point,rattleOnly);
    if (values && take(values,best?.values)) best = { point, values };
    return values !== undefined;
  };
  function arithmeticFailure(error: unknown): GlobalResult {
    if (error === noReceipt) return { status: 'unknown', nodes, reason: 'kernel-unavailable' };
    if (error !== overflow) throw error;
    return { status: 'unknown', nodes, ...best, reason: 'arithmetic-capacity' };
  }
  // A valid duty reduction settles the entire root for one paid visit.
  // The witness (if any) must already have passed the original model.
  function projected(result: GlobalResult) {
    if (rattleOnly) {
      nodes = 1;
      const empty = result.status === 'infeasible';
      if (visit(1,false,empty,!empty) !== 8 || settle(nodes,maxNodes,0,false,false) !== 1 ||
          conclude(false,!empty) !== result.status) return unavailable();
    }
    return result;
  }
  try {
    const projection = reduceDuty(model);
    if (projection?.status === 'infeasible') return projected(projection);
    if (projection?.point) {
      const point = projection.point.map(x => rational(x.numerator,x.denominator));
      const values = score(model,point,rattleOnly);
      if (values) return projected({status:'optimal',nodes:1,point,values,lower:values});
    }
    if (Array.isArray(witness) && witness.length === model.variables.length) {
      const xs = Array.from(witness);
      if (xs.every(x => x && within(x.numerator) && within(x.denominator) && x.denominator > 0n)) {
        try { probe(xs.map(x => rational(x.numerator,x.denominator))); }
        catch (error) { if (error !== overflow) throw error; }
      }
    }
  } catch (error) {
    return arithmeticFailure(error);
  }

  const host = rattleOnly ? undefined : legacyCalculation('global.branchAndBound', () => compatibilitySchedule);
  try {
    const prepare = host?.cutOrder ?? cutFactorizer();
    const step = (phase: number, improve = false, empty = false, verified = false) =>
      (host ? host.visit : visit)(phase,improve,empty,verified) ?? unavailable();
    // Preferences are independent of the subbox. Pack them once, and
    // only when a reduction leaves the first box needing a trial.
    const directions = () => {
      const terms: number[][] = model.variables.map(() => []);
      for (const poly of goals) for (const [k,i,j] of poly) {
        const x = Math.max(i,j);
        if (Math.min(i,j) < 0 && x >= 0) terms[x].push(!k ? 0 : k < 0n ? 2 : 1);
      }
      return terms.map(row => (host ? host.preference : preference)(Uint8Array.from(row)) ?? unavailable());
    };
    let preferred: number[] | undefined;
    let pending: Rational[] | undefined;
    const bound = (b: Box) => goals.map(p => range(p,b.lo,b.hi)[0]);
    const record = (lower: Rational[]) => {
      if (take(lower,pending)) pending = lower;
    };
    const queue = boxQueue(root,maxNodes,host ? undefined : unavailable);
    for (;;) {
      const box = queue.pop();
      if (!box) break;
      nodes = queue.nodes;
      const impossible = !contract(model,box,prepare);
      if (impossible) {
        if ((plan(true,false,false) ?? (host ? 0 : unavailable())) !== 0) throw overflow;
        continue;
      }
      const lower = bound(box);
      let phase = step(0,take(lower,best?.values));
      if (phase === 1) {
        const reduced = host ? host.reduce(model,box) : lineReduction(model,box);
        const verified = reduced?.status === 'optimal' && !!reduced.point && probe(reduced.point);
        phase = step(1,false,reduced?.status === 'infeasible',verified);
      }
      if (phase === 8) continue;
      if (phase === 2) {
        const signs = preferred ??= directions();
        const trial = (stage: number) => box.lo.map((lo,i) => {
          const hi = box.hi[i], integer = !!model.variables[i].integer;
          if (host) {
            if (stage === 4) return lo;
            if (stage === 5) return hi;
            if (stage === 6) {
              const mid = midpoint(lo,hi);
              return integer ? rational(round(mid,false)) : mid;
            }
            if (stage === 3 && !signs[i]) return max(lo,min(zero,hi));
            return signs[i] === 2 ? hi : lo;
          }
          switch (probeAxis(stage,signs[i],integer,lo.numerator > 0n,hi.numerator < 0n)) {
            case 1: return lo;
            case 2: return hi;
            case 3: return zero;
            case 4: return midpoint(lo,hi);
            case 5: return rational(round(midpoint(lo,hi),false));
            default: return unavailable();
          }
        });
        probe(trial(2));
        phase = step(2,take(lower,best?.values));
        while (phase >= 3 && phase <= 6) {
          probe(trial(phase));
          phase = step(phase,phase === 6 && take(lower,best?.values));
        }
      }
      const dominated = phase === 7;
      const axis = dominated ? -1 : axisPlan(model.variables,box.depth,maxDepth,i => sub(box.hi[i],box.lo[i]))
        ?? host?.axis(model,box,maxDepth) ?? unavailable();
      const action = plan(false, dominated, axis !== -1)
        ?? host?.action(dominated,axis !== -1) ?? unavailable();
      if (action === 1) continue;
      if (action === 3) { record(lower); continue; }
      const [left,right] = split(box,axis,!!model.variables[axis].integer,maxDepth);
      const rb = bound(right), lb = bound(left);
      queue.push(left,right,rightFirst(rb,lb) ?? host?.compare(rb,lb) ?? unavailable());
    }
    // The frontier is a cover, not a sampled grid. A bound equal to the
    // incumbent can close a representative query even after a cutoff.
    for (const b of queue.frontier) record(bound(b));
    const better = pending !== undefined && take(pending,best?.values);
    const stop = host ? undefined
      : settle(nodes,maxNodes,queue.frontier.length,pending !== undefined,better) ?? unavailable();
    const unresolved = stop === undefined ? better : stop !== 1;
    const status = conclude(unresolved,!!best)
      ?? host?.finish(unresolved,!!best) ?? unavailable();
    if (status === 'infeasible') return { status, nodes };
    if (status === 'optimal') return { status, nodes, ...best, lower: best!.values };
    const reason = stop === undefined ? queue.reason() : stop === 2 ? 'budget' : 'depth';
    return { status, nodes, ...best, lower: pending, reason };
  } catch (error) {
    return arithmeticFailure(error);
  }
}
