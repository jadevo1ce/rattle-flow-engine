import { rationalGcd, rationalParts, type SourceRational } from '../exact/rational';
import { legacySolve, rattleOnly, scopeToken } from './execution';
import { kernelFailureEpoch } from './runtime';
import { gcdInteger, unitGcdArithmetic } from './extendedInteger';
import { batchExactDivide } from './limbdiv';
import { limbFuse } from './limbfuse';
import { limbGcd, orderedCredit } from './limbgcd';
import { doubleReduce, smallReduce } from './smallint';
import { limbMul } from './limbmul';
import { wideMulSub } from './wide';
import { wordCheck } from './wordcheck';
import { orderedStart } from './extcontrol';
import { fractionGate, fractionSteps, fractionTerm, type Parts } from './fractionplan';

const limit = 1n << 4096n, floor = -limit;
const small = 1n << 682n, low = -small;
const fits = (x: bigint) => typeof x === 'bigint' && x > floor && x < limit;
const short = ({ numerator: a, denominator: b }: Parts) => a > low && a < small && b < small;

// Undefined is the ordinary source limit. Null is a missing or invalid
// receipt. Optional proposals may be discarded, while a publication must
// not silently switch to rounded values on a kernel failure.
type Result = SourceRational | null | undefined;
function required(result: Result) {
  if (result === null && rattleOnly) legacySolve('quantity.unavailable');
  return result ?? undefined;
}

function product(a: bigint, b: bigint) {
  // limbMul validates the full signed product through word_check.
  return limbMul(a, b) ?? null;
}
function denominator(a: bigint, b: bigint) {
  return a === 1n ? b : b === 1n ? a : product(a, b);
}

// The limb receipt already certifies maximality, including g=1. Only
// check whether the ordered source budget admits it. Once b/g < 2^k,
// two divisions more than halve a nonzero divisor, so 2k suffice.
// Reserve the last check for b=0 and count an initial zero quotient.
export function orderedGcd(a: bigint, b: bigint, extended: boolean | 'unit' = false) {
  const unit = extended === 'unit';
  const g = unit ? unitGcdArithmetic.gcd(a,b) : extended ? gcdInteger(a, b) : limbGcd(a, b);
  if (g === undefined) return null;
  if (!rattleOnly) {
    const check = rationalGcd(a, b);
    return check === undefined || check === g ? check : null;
  }
  if (a < 0n) a = -a;
  if (b < 0n) b = -b;
  const initial = orderedStart(a,b);
  if (!initial) return null;
  if (initial[0] === 1) return g;
  const credit = orderedCredit(a,b,g);
  return credit === undefined ? null : credit ? g : undefined;
}

// Keep the signed numerator and the positive denominator in their
// original order. At most 682 bits cannot exhaust the ordered gcd
// budget. A hit skips only the already certified reduction of this pair.
type Reduction = readonly [bigint, bigint];
const reductions = new Map<bigint, readonly [bigint, Reduction]>();
let owner: symbol | undefined, epoch = 0, reducing = false;

function cancel(a: bigint, b: bigint): Reduction | null | undefined {
  if (b === 1n || a === 1n || a === -1n) return [a, b];
  const token = rattleOnly && !reducing && a > low && a < small && b > 0n && b < small && scopeToken();
  if (!token) return reduce(a, b);
  const now = kernelFailureEpoch();
  if (owner !== token || epoch !== now) {
    reductions.clear();
    owner = token;
    epoch = now;
  }
  const prior = reductions.get(a);
  if (prior && prior[0] === b) return prior[1];
  reducing = true;
  try {
    const pair = reduce(a, b);
    if (pair && now === kernelFailureEpoch()) {
      if (reductions.size === 256) reductions.clear();
      reductions.set(a, [b, pair]);
    }
    return pair;
  } finally {
    reducing = false;
  }
}

function reduce(a: bigint, b: bigint): Reduction | null | undefined {
  // At most 128-bit inputs cannot exceed the ordered gcd step cap.
  // A missing short result still needs a complete multiword receipt.
  if (rattleOnly) {
    const pair = smallReduce(a, b) ?? doubleReduce(a, b);
    if (pair) return pair;
  }
  const g = orderedGcd(a, b);
  if (g === undefined) return;
  if (!g) return null;
  if (g === 1n) return [a, b];
  const pair = batchExactDivide([a, b], g);
  return pair ? [pair[0], pair[1]] : null;
}

function fraction(n: bigint, d: bigint): Result {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') return;
  // Unit-denominator integers are already canonical. In particular the
  // Worker must be able to load its diagnostic constants before Wasm
  // availability is known and before the first solve scope exists.
  if (d === 1n && fits(n)) return Object.freeze({ numerator: String(n), denominator: '1' });
  const gate = rattleOnly ? fractionGate(n,d)
    : !fits(n) || !fits(d) || !d ? 0 : !n ? 1 : d < 0n ? 3 : 2;
  if (gate === undefined) return null;
  if (gate === 0) return;
  if (gate === 1) return Object.freeze({ numerator: '0', denominator: '1' });
  if (gate === 3) { n = -n; d = -d; }
  const pair = cancel(n, d);
  if (!pair) return pair;
  return Object.freeze({ numerator: String(pair[0]), denominator: String(pair[1]) });
}

// Diagnostic sums do not share the panel/dot runtime. Their source
// operands are all below the 4096-bit cap, within the wide input range.
function diagnosticFuse(a: bigint, b: bigint, c: bigint, d: bigint) {
  const n = wideMulSub(a, b, -c, d);
  return n !== undefined && wordCheck(a,b,c,d,n) === true ? n : undefined;
}

function add(a: Parts, b: Parts, direct: boolean, fuse = limbFuse): Result {
  const factors = direct ? [a.denominator, b.denominator] : cancel(a.denominator, b.denominator);
  if (!factors) return factors;
  const n = fuse(a.numerator, factors[1], b.numerator, factors[0]);
  if (n === undefined) return null;
  const d = denominator(factors[0], b.denominator);
  return d === null ? null : fraction(n, d);
}

function sum(left: SourceRational, right: SourceRational, fuse = limbFuse): Result {
  const a = rationalParts(left), b = rationalParts(right);
  if (!a || !b) return;
  if (!rattleOnly) return add(a,b,short(a) && short(b),fuse);
  if (fuse === limbFuse) {
    const q = fractionTerm(a.numerator,a.denominator,1n,1n,b.numerator,b.denominator);
    if (q) return q;
  }
  const steps = fractionSteps(1,a,b);
  return steps ? add(a,b,steps.sum === 1,fuse) : null;
}

export const diagnosticSum = (x: SourceRational, y: SourceRational) => required(sum(x, y, diagnosticFuse));

// Three 682-bit operands give products below 2^2046 and a sum below
// 2^2047. Every two Euclidean divisions more than halve the divisor.
// In this range all original guards pass even before cancellation, so
// a*x + b can be reduced once. Larger values retain every prefix check.
function multiply(left: SourceRational, right: SourceRational, prior?: SourceRational): Result {
  const a = rationalParts(left), b = rationalParts(right);
  if (!a || !b) return;
  let x = a.numerator, u = a.denominator, y = b.numerator, v = b.denominator;
  const p = prior ? rationalParts(prior) : undefined;
  if (prior && !p) return;
  let steps;
  if (rattleOnly) {
    const q = fractionTerm(x,u,y,v,p?.numerator ?? 0n,p?.denominator ?? 1n);
    if (q) return q;
    steps = fractionSteps(p ? 3 : 2,a,b,p);
    if (!steps) return null;
  } else {
    const direct = short(a) && short(b);
    const accumulate = direct && !!p && short(p);
    steps = { cross: !direct, product: accumulate ? 1 : 2, sum: !p ? 0 : accumulate ? 1 : direct ? 2 : 3 };
  }
  if (steps.cross) {
    const first = cancel(x, v);
    if (!first) return first;
    const second = cancel(y, u);
    if (!second) return second;
    [x, v] = first;
    [y, u] = second;
  }
  const n = product(x, y);
  if (n === null) return null;
  const d = denominator(u, v);
  if (d === null) return null;
  if (!p) return fraction(n,d);
  if (steps.product === 1) return add(p,{ numerator:n, denominator:d },true);
  const term = fraction(n,d);
  if (!term) return term;
  const reduced = rationalParts(term);
  if (!reduced) return;
  if (steps.sum === 2) return add(p,reduced,false);
  // The reduced product may itself be short. Repeat the original sum
  // admission with its new width, after all prefix checks have passed.
  if (!rattleOnly) return add(p,reduced,short(p) && short(reduced));
  const next = fractionSteps(1,p,reduced);
  return next ? add(p,reduced,next.sum === 1) : null;
}

export const strictFraction = (n: bigint, d = 1n) => required(fraction(n, d));
export const optionalFraction = (n: bigint, d = 1n) => fraction(n, d) ?? undefined;
export const optionalAdd = (x: SourceRational, y: SourceRational) => sum(x, y) ?? undefined;
export const strictAdd = (x: SourceRational, y: SourceRational) => required(sum(x, y));
export const strictMultiply = (x: SourceRational, y: SourceRational) => required(multiply(x, y));

export function strictTerm(x: SourceRational, y: SourceRational, prior?: SourceRational, use?: 'proposal') {
  const result = multiply(x, y, prior);
  // Only an unavailable receipt may activate the compatibility fold.
  if (!rattleOnly) return result;
  return use === 'proposal' ? result ?? undefined : required(result);
}
