import { rationalParts, type SourceRational } from './exact/rational';
import { cutSweep } from './rt/cutsweep';
import { rattleOnly } from './rt/execution';
import { smallAdd } from './rt/smallint';
import { cutStep, eventStep, intervalStep, radicalFormula, radicalStep, rootHalf, rootStep, runRadical } from './rt/sturmcontrol';
import { quadraticDiscriminant, quadraticRootSign, integerSqrtFloor } from './rt/quadratic';
import {
  addInteger as add, subtractInteger as sub, multiplyInteger as mul, fuseInteger as fuse,
  quotientInteger as div, divideInteger, compareInteger, compareProducts, gcdInteger as gcd,
} from './rt/compactInteger';

type Coefficient = SourceRational | bigint;
/** Conjunction of rows a*x² + b*x + c op 0 over the real line. */
export type QuadraticConstraint = Readonly<{
  a: Coefficient;
  b: Coefficient;
  c: Coefficient;
  op: '=' | '!=' | '<' | '<=' | '>' | '>=';
}>;
export type QuadraticBoundary = Readonly<{
  /** Exact for rational values. Otherwise strict enclosing bounds, disjoint
   * from the enclosure of every other distinct root in this solve. */
  lower: SourceRational;
  upper: SourceRational;
} & (
  | { kind: 'rational'; value: SourceRational }
  // Primitive polynomial, a > 0, branch -1 means the smaller root.
  | { kind: 'quadratic'; a: string; b: string; c: string; branch: -1 | 1 }
)>;
export type QuadraticInterval = {
  /** Null denotes an infinite, open endpoint. A singleton has two closed ends. */
  lower: QuadraticBoundary | null;
  upper: QuadraticBoundary | null;
  lowerClosed: boolean;
  upperClosed: boolean;
};
export type QuadraticDirection = 'min' | 'max' | 'constant';
export type QuadraticOptimum =
  | { status: 'attained' | 'unattained'; point: QuadraticBoundary }
  | { status: 'unbounded'; point: null };
export type QuadraticDomain = {
  status: 'invalid' | 'infeasible' | 'feasible';
  intervals: QuadraticInterval[];
  optimum?: QuadraticOptimum;
};

type Sign = -1 | 0 | 1;
type Fraction = { p: bigint; q: bigint };
// (p + branch * sqrt(d)) / q, q positive. d = 0 represents a rational.
type Root = Fraction & { d: bigint; branch: -1 | 1 };
type Event = { root: Root; at: number; after: number; degree: number; end: boolean };
type Box = { lower: Fraction; upper: Fraction; bits: number };
const invalid = new RangeError('Invalid or oversized quadratic domain');
// A direct comparison is mandatory when choosing between incumbents.
// Domain callers instead return invalid so the projection can decline.
export const missingQuadraticReceipt = new RangeError('Unverified quadratic step');
const limit = 1n << 4096n;
const lowerLimit = -limit;
const sign = (x: bigint): Sign => x < 0n ? -1 : x > 0n ? 1 : 0;
function required<T>(receipt: T | undefined): T {
  if (receipt === undefined) throw missingQuadraticReceipt;
  return receipt;
}
function checked(x: bigint) {
  if (x <= lowerLimit || x >= limit) throw invalid;
  return x;
}
function fraction(x: Coefficient): Fraction {
  if (typeof x === 'bigint') return { p: checked(x), q: 1n };
  const parts = rationalParts(x);
  if (!parts) throw invalid;
  return { p: parts.numerator, q: parts.denominator };
}
function encode({ p, q }: Fraction): SourceRational {
  const g = gcd(p, q);
  return { numerator: String(checked(div(p, g))), denominator: String(checked(div(q, g))) };
}
const discriminant = (a: bigint, b: bigint, c: bigint) =>
  quadraticDiscriminant(a, b, c) ?? fuse(b, b, mul(-4n, a), c);

/** Integer Newton iteration, starting above the nonnegative square root. */
function sqrtFloor(n: bigint) {
  if (n < 2n) return n;
  const exact = integerSqrtFloor(n);
  if (exact != null) return exact;
  const bits = n.toString(2).length;
  if (rattleOnly) {
    const init = required(rootStep(3, 2, bits));
    let x = 1n << BigInt(init.shift), stages = init.stages;
    for (;;) {
      const step = required(rootStep(4, 2, stages));
      if (!step.action) throw invalid;
      stages = step.stages;
      const next = required(rootHalf(add(x, div(n, x))));
      if (required(rootStep(5, 2, 0, next >= x)).action === 2) return x;
      x = next;
    }
  }
  let x = 1n << BigInt(Math.ceil(bits / 2));
  for (;;) {
    const next = div(add(x, div(n, x)), 2n);
    if (next >= x) return x;
    x = next;
  }
}
// 0..2 are a final shifted sign. Only opposite signs request the
// norm comparison (3 forward or 4 reversed).
function order(s: Sign, v: bigint, d: bigint) {
  if (rattleOnly) return required(radicalStep('order',s+1,sign(v)+1,+!!d))[0];
  return !d || !v ? s+1 : !s || s === sign(v) ? sign(v)+1 : s > 0 ? 3 : 4;
}
function radicalSign(u: bigint, v: bigint, d: bigint): Sign {
  const exact = u && d && v ? quadraticRootSign(u, v, d) : undefined;
  if (exact != null) return exact;
  const action = order(sign(u),v,d);
  if (action <= 2) return (action-1) as Sign;
  const square = mul(v, v);
  return action === 4 ? compareProducts(square, d, u, u) : compareProducts(u, u, square, d);
}
// A single sort may compare thousands of pairs in the same field
// shape. Reuse its detached, fully checked instruction words only for
// this sweep. No ordering, numerical result or refusal is cached.
type Programs = { aligned:number[]; fields:number[][]; difference:number[][]; norm?:number[] };
function fieldPrograms(): Programs { return {aligned:[],fields:[],difference:[]}; }

// The coefficients of two unrelated radicals need not be absorbed
// into either radicand. Clear both denominators once, compare signs,
// and expand a norm only in the two opposite-sign cases.
function compareField(x: Fraction & { d: bigint }, y: Fraction & { d: bigint }, xv: bigint, yv: bigint,
                      programs?: Programs): Sign {
  const equal = +(x.d === y.d), left = +!!x.d, right = +!!y.d;
  const shape = (equal << 2) | (left << 1) | right;
  const field = programs?.fields[shape] ?? required(radicalStep('common',equal,left,right,1));
  if (programs) programs.fields[shape] = field;
  const [together,rational] = field;
  if (rational) return compareProducts(x.p,y.q,y.p,x.q);
  const raw = programs?.difference[together] ?? required(radicalFormula('difference',!!together));
  if (programs) programs.difference[together] = raw;
  const r = required(runRadical(raw,fuse,x.p,y.p,x.q,y.q,x.d ? xv : 0n,y.d ? yv : 0n));
  const u = r[9], v = r[10], w = r[11];
  const s = radicalSign(u,v,x.d || y.d);
  if (together) return s;
  const action = order(s,w,y.d);
  if (action <= 2) return (action-1) as Sign;
  const tape = programs?.norm ?? required(radicalFormula('square'));
  if (programs) programs.norm = tape;
  const norm = required(runRadical(tape,fuse,u,v,w,x.d,y.d,0n));
  const delta = radicalSign(norm[9],norm[10],x.d);
  return (required(radicalStep('norm',s+1,delta+1))[0]-1) as Sign;
}
function compareRoots(x: Root, y: Root, programs = fieldPrograms()): Sign {
  if (rattleOnly) {
    const p = +(x.p === y.p), q = +(x.q === y.q), a = +(x.branch > 0), b = +(y.branch > 0);
    const shape = (p << 3) | (q << 2) | (a << 1) | b;
    const aligned = programs.aligned[shape] ??= required(radicalStep('aligned',p,q,a,b))[0];
    if (aligned === 1) return compareInteger(x.d,y.d);
    if (aligned === 2) return compareInteger(y.d,x.d);
    return compareField(x,y,BigInt(x.branch),BigInt(y.branch),programs);
  }
  // Clear positive denominators. Compare U = u + v*sqrt(d) with -w*sqrt(e).
  // Squaring is order-preserving only after separating opposite signs.
  const u = fuse(x.p, y.q, -y.p, x.q);
  const v = x.branch === 1 ? y.q : -y.q;
  const w = y.branch === 1 ? -x.q : x.q;
  if (x.d === y.d) return radicalSign(u, add(v, w), x.d);
  const s = radicalSign(u, v, x.d);
  const action = order(s,w,y.d);
  if (action <= 2) return (action-1) as Sign;
  const squares = fuse(mul(v, v), x.d, -mul(w, w), y.d);
  const difference = radicalSign(fuse(u, u, squares, 1n), mul(mul(2n, u), v), x.d);
  return difference === 0 ? 0 : s === difference ? 1 : -1;
}
const rational = (p: bigint, q: bigint): Root => ({ p, q, d: 0n, branch: 1 });
function decode(boundary: QuadraticBoundary): Root {
  if (boundary.kind === 'rational') {
    const { p, q } = fraction(boundary.value);
    return rational(p, q);
  }
  const integer = (numerator: string) => fraction({ numerator, denominator: '1' }).p;
  const a = integer(boundary.a), b = integer(boundary.b), c = integer(boundary.c);
  const d = discriminant(a, b, c);
  if (a <= 0n || d < 0n || (boundary.branch !== -1 && boundary.branch !== 1)) throw invalid;
  return { p: -b, q: mul(2n, a), d, branch: boundary.branch };
}
/** Works across independent solves. Enclosing intervals need not be disjoint. */
export function compareQuadraticBoundaries(x: QuadraticBoundary, y: QuadraticBoundary): Sign {
  return compareRoots(decode(x), decode(y));
}

/** (p + v*sqrt(d))/q with q positive and d nonnegative. */
export type Radical = Readonly<{ p: bigint; v: bigint; d: bigint; q: bigint }>;
export function boundaryRadical(boundary: QuadraticBoundary): Radical {
  const { p, q, d, branch } = decode(boundary);
  return { p, q, d, v: d ? BigInt(branch) : 0n };
}
export function compareRadicals(x: Radical, y: Radical): Sign {
  if (x.q <= 0n || y.q <= 0n || x.d < 0n || y.d < 0n) throw invalid;
  if (rattleOnly) return compareField(x,y,x.v,y.v);
  if (x.d === y.d || !x.d || !y.d) {
    const v = fuse(x.d ? x.v : 0n, y.q, y.d ? -y.v : 0n, x.q);
    return radicalSign(fuse(x.p, y.q, -y.p, x.q), v, x.d || y.d);
  }
  const root = ({ p, q, d, v }: Radical): Root => ({ p, q, d: mul(mul(v, v), d), branch: v < 0n ? -1 : 1 });
  return compareRoots(root(x), root(y));
}

// Each root stores the change in the number of violated rows on arrival
// from the left, and the further change when leaving the root to the right.
function addRow(row: QuadraticConstraint, events: Event[], prior: number): number {
  if (!row) throw invalid;
  const x = fraction(row.a), y = fraction(row.b), z = fraction(row.c);
  const a = mul(mul(x.p, y.q), z.q), b = mul(mul(y.p, x.q), z.q), c = mul(mul(z.p, x.q), y.q);
  const content = a || b ? gcd(gcd(a,b),c) : 0n;
  const op = ['=','!=','<','<=','>','>='].indexOf(row.op);
  const [width,leading] = rattleOnly ? required(radicalStep('leading',sign(a)+1,sign(b)+1,sign(c)+1))
    : [a ? 3 : b ? 2 : 1,sign(a || b || c)+1];
  // The event command also accumulates the left-ray count. Above its
  // 4M input window advance the full count with a separate i64 receipt.
  const inside = prior <= 4_000_000;
  const initial = required(eventStep(op,leading,width,0,inside ? prior : 0));
  const failures = inside ? initial.failures : advance(prior,initial.failures);
  if (width === 1) return failures;
  const factor = mul(BigInt(leading-1),content);
  const A = checked(div(a, factor)), B = checked(div(b, factor)), C = checked(div(c, factor));
  let previous = initial.sign;
  function event(root: Root, multiplicity: number) {
    const next = required(eventStep(op,previous+1,width,multiplicity,0));
    // Equal priority keeps the first occurrence, including roots
    // shared between a linear and a quadratic row.
    events.push({ root, at:next.at, after:next.after, degree:0, end:true });
    previous = next.sign;
  }
  if (width === 2) {
    event(rational(-C,B),1);
    return failures;
  }
  const d = discriminant(A, B, C);
  if (rattleOnly ? required(rootStep(6, 2, 0, d < 0n)).action === 8 : d < 0n) return failures;
  const s = sqrtFloor(d), exact = mul(s, s) === d;
  const choice = rattleOnly ? required(rootStep(7, 2, 0, exact, !!s)).action : !s ? 0 : exact ? 10 : 11;
  const q = mul(2n, A);
  if (!choice) event(rational(-B, q), 2);
  else {
    const square = choice === 10;
    const root = (branch: -1 | 1): Root => square
      ? rational(add(-B, branch === 1 ? s : -s), q)
      : { p: -B, q, d, branch };
    event(root(-1),1);
    event(root(1),1);
  }
  return failures;
}

function isolate(root: Root, bits: number): Box {
  if (!root.d) return { lower: root, upper: root, bits: 0 };
  const q = 1n << BigInt(bits);
  const floor = sqrtFloor(mul(root.d, mul(q, q)));
  // d is not a square. Arithmetic floor is essential on the negative branch.
  const reverse = rattleOnly ? required(radicalStep('grid',root.branch+1,1))[0] : root.branch < 0;
  const n = fuse(root.p, q, reverse ? sub(-floor,1n) : floor, 1n);
  const { quotient, remainder } = divideInteger(n, root.q);
  const down = rattleOnly ? required(radicalStep('grid',1,sign(remainder)+1))[1] : remainder < 0n;
  const p = down ? sub(quotient, 1n) : quotient;
  return { lower: { p, q }, upper: { p: add(p, 1n), q }, bits };
}
function boundary(root: Root, box: Box): QuadraticBoundary {
  const lower = encode(box.lower);
  if (!root.d) return { kind: 'rational', lower, upper: lower, value: lower };
  return {
    kind: 'quadratic', a: String(div(root.q, 2n)), b: String(-root.p),
    c: String(div(fuse(root.p, root.p, -root.d, 1n), mul(2n, root.q))), branch: root.branch,
    lower, upper: encode(box.upper),
  };
}
// The zero-change probe has no boundary. Its right bit certifies the
// whole line, including the empty conjunction and constant contradictions.
const probe = { at: 0, after: 0, degree: 0, end: true };
function advance(n: number, delta: number) {
  return rattleOnly ? Number(required(smallAdd(BigInt(n),BigInt(delta)))) : n + delta;
}
function actions(events: Event[], groups: Event[], violations: number, packed: boolean) {
  if (packed) return required(cutSweep(events.length ? events : [probe], violations)).map(cut => cut.action);
  // There is no row cap on the public quadratic API. Beyond the packed
  // scan bounds, advance both counts by audited i64 receipts per group.
  return (groups.length ? groups : [probe]).map(({ at, after }) => {
    const left = violations, point = advance(left, at);
    violations = advance(point, after);
    return required(cutStep(6,+!!left,+!!point,+!!violations));
  });
}

// Preserve the first representative on every tie. A nondecreasing run
// needs only one pass, also for repeated roots beyond the packed cap.
function ordered(events: Event[], programs: Programs) {
  if (!rattleOnly) return events.sort((a,b) => compareRoots(a.root,b.root,programs));
  if (events.length < 2) return events;
  const pick = (a: Event, b: Event) => required(radicalStep('merge',1,1,compareRoots(a.root,b.root,programs)+1))[0];
  let cuts = [0];
  for (let i=1;i<events.length;i++) if (pick(events[i-1],events[i]) === 2) cuts.push(i);
  cuts.push(events.length);
  let out: Event[] | undefined, next = [0], k = 0;
  for (;;) {
    const [stage,width] = required(radicalStep('runs',cuts.length-1,k));
    if (stage === 0) return events;
    if (stage === 1) {
      if (!out) throw invalid;
      [events,out] = [out,events];
      cuts = next;
      next = [0];
      k = 0;
      continue;
    }
    out ??= new Array<Event>(events.length);
    const mid = cuts[k+1], end = cuts[k+width];
    let i = cuts[k], j = mid, dst = i;
    if (stage === 3) {
      while (i < mid && j < end) out[dst++] = pick(events[i],events[j]) === 1 ? events[i++] : events[j++];
    }
    while (i < mid) out[dst++] = events[i++];
    while (j < end) out[dst++] = events[j++];
    next.push(end);
    k += width;
  }
}

function refinement(a: number, b: number, gap: Sign) {
  if (rattleOnly) return required(radicalStep('refine',a,b,gap+1));
  if (gap < 0) return [0,0];
  const bits = Math.min(a || 4095,b || 4095);
  return bits === 4095 ? [4,0] : [+(a===bits)+2*+(b===bits),Math.min(4095,2*bits)];
}
function publish(mask: number) {
  if (rattleOnly) return required(radicalStep('publish',mask));
  if (mask === 7 || !mask) return [0,0];
  return [mask === 2 ? 2 : ((mask & 4) >> 2) | ((mask & 1) << 2),+(!!(mask & 2))];
}

function sweep(input: Event[], violations: number) {
  const programs = fieldPrograms();
  const events = ordered(input,programs);
  const packed = rattleOnly && required(radicalStep('scan',events.length,violations))[0] === 1;
  const cuts: (Event & { box: Box })[] = [];
  for (const [i, e] of events.entries()) {
    const last = cuts.at(-1);
    if (last && compareRoots(last.root,e.root,programs) === 0) {
      events[i - 1].end = false;
      if (!packed) {
        last.at = advance(last.at,e.at);
        last.after = advance(last.after,e.after);
      }
      continue;
    }
    const cut = { ...e, box: isolate(e.root, 80) };
    // Dyadic refinement is nested, so only the previous neighbor needs checking.
    if (last) {
      for (;;) {
        const gap = compareProducts(last.box.upper.p,cut.box.lower.q,cut.box.lower.p,last.box.upper.q);
        const [refine,next] = refinement(last.box.bits,cut.box.bits,gap);
        if (!refine) break;
        if (refine === 4) throw invalid;
        if (refine & 1) last.box = isolate(last.root,next);
        if (refine & 2) cut.box = isolate(cut.root,next);
      }
    }
    cuts.push(cut);
  }
  const intervals: QuadraticInterval[] = [];
  let lower: QuadraticBoundary | null = null;
  let lowerClosed = false;
  const plan = actions(events,cuts,violations,packed);
  for (const [i, cut] of cuts.entries()) {
    const [action,included] = publish(plan[i]);
    if (!action) continue;
    const point = boundary(cut.root, cut.box);
    if (action & 1) intervals.push({ lower, lowerClosed, upper: point, upperClosed: !!included });
    if (action & 2) intervals.push({ lower: point, upper: point, lowerClosed: true, upperClosed: true });
    if (action & 4) {
      lower = point;
      lowerClosed = !!included;
    }
  }
  if (plan[plan.length - 1] & 1) intervals.push({ lower, lowerClosed, upper: null, upperClosed: false });
  return intervals;
}

const endpoint = (x: QuadraticBoundary | null) => !x ? 0 : x.kind === 'rational' ? 1 : 2;
function witness(intervals: QuadraticInterval[]): QuadraticBoundary {
  // Prefer a rational optimizer whenever possible, including when a different
  // connected component is a singleton with an irrational coordinate.
  for (const i of intervals) {
    const take = required(intervalStep(0,endpoint(i.lower),endpoint(i.upper),i.lowerClosed,i.upperClosed));
    if (take === 1) return i.lower!;
    if (take === 2) return i.upper!;
  }
  for (const [j,i] of intervals.entries()) {
    const take = required(intervalStep(1,endpoint(i.lower),endpoint(i.upper),i.lower === i.upper,j+1 === intervals.length));
    if (!take) continue;
    if (take === 9) return intervals[0].lower!;
    const left = i.lower && fraction(i.lower.upper), right = i.upper && fraction(i.upper.lower);
    // Strict enclosures give an interior rational, and two open
    // rational endpoints admit their mediant.
    let x: Root;
    if (take === 3) x = rational(left!.p,left!.q);
    else if (take === 4) x = rational(right!.p,right!.q);
    else if (take === 5) x = rational(add(left!.p,right!.p),add(left!.q,right!.q));
    else {
      const ray = required(intervalStep(2,left ? sign(left.p)+1 : 3,right ? sign(right.p)+1 : 3));
      const p = ray === 6 ? add(div(left!.p,left!.q),1n) : ray === 7 ? sub(div(right!.p,right!.q),1n) : 0n;
      x = rational(p,1n);
    }
    return boundary(x,isolate(x,0));
  }
  throw invalid;
}

/** Optimize the coordinate itself. Reverse direction for a negative linear
 * coefficient. An open endpoint is a bound, never an attained optimizer.
 * Malformed input or a certificate outside the 4096-bit source contract
 * yields invalid, which must never be interpreted as infeasibility.
 */
export function solveQuadraticDomain(
  rows: readonly QuadraticConstraint[], direction?: QuadraticDirection,
): QuadraticDomain {
  try {
    const goal = [undefined,'constant','min','max'].indexOf(direction);
    if (!Array.isArray(rows) || goal < 0) throw invalid;
    const events: Event[] = [];
    let violations = 0;
    for (const row of rows) violations = addRow(row,events,violations);
    const intervals = sweep(events, violations);
    const first = intervals[0], last = intervals.at(-1);
    const plan = required(intervalStep(3,goal,!first ? 3 : !first.lower ? 0 : first.lowerClosed ? 2 : 1,
      !!last?.upper,!!last?.upperClosed));
    if (!plan) return { status: 'infeasible', intervals };
    const result: QuadraticDomain = { status: 'feasible', intervals };
    if (plan === 2) result.optimum = { status: 'attained', point: witness(intervals) };
    if (plan >= 3) {
      const point = plan <= 5 ? first.lower : last!.upper;
      const status = ['unbounded','unattained','attained'] as const;
      result.optimum = { status:status[(plan-3)%3], point } as QuadraticOptimum;
    }
    return result;
  } catch (error) {
    if (error !== invalid && error !== missingQuadraticReceipt) throw error;
    return { status: 'invalid', intervals: [] };
  }
}
