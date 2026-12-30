import * as exactInt from './rt/replayInteger';
import { affinePlan } from './rt/affinewide';
import { affineDeclined, type LineCursor } from './rt/affinewidePlan';
import { rattleOnly, refuseLegacy } from './rt/execution';
import { flowKernelEnabled } from './flow-kernel';
import type { Constraint, GlobalModel, GlobalResult, Polynomial, Rational } from './globalTypes';
import { solveQuadraticDomain, type QuadraticBoundary, type QuadraticConstraint, type Radical } from './quadraticDomain';
import { linePivot, lineVertex, lineRoots, lineAccept } from './rt/globalplan';
import { compareLine, evaluateLine, lineBudget } from './rt/lineEvaluation';
import { lexBatch } from './rt/lexplan';
import { rtAffineProjection } from './rt/reduction';
import { integerSqrtFloor, quadraticDiscriminant, quadraticRootSign } from './rt/quadratic';
import { limbCross } from './rt/limbcross';
import { fitsLimbs } from './rt/limbCodec';
import {
  addInteger, compareProducts, divideInteger, fuseInteger as fuse, gcdInteger as gcd,
  multiplyInteger as mul, quotientInteger as div, subtractInteger as sub,
} from './rt/compactInteger';

type Row = Map<number, bigint>;
type Affine = { slope: bigint; offset: bigint };
type Quadratic = { a: bigint; b: bigint; c: bigint };
type Test = Quadratic & { op: Constraint['op'] };

const { execute } = affinePlan;
const abs = (n: bigint) => n < 0n ? -n : n;
function fraction(numerator: bigint, denominator: bigint): Rational {
  if (rattleOnly) {
    if (!denominator) throw affineDeclined;
    const [,n,d] = execute(denominator < 0n ? 'negativeDen' : 'reduce',numerator,denominator);
    return { numerator: n, denominator: d };
  }
  const common = gcd(numerator, denominator);
  const divisor = denominator < 0n ? -common : common;
  return { numerator: div(numerator, divisor), denominator: div(denominator, divisor) };
}

function add(row: Row, column: number, value: bigint) {
  const next = addInteger(row.get(column) ?? 0n, value);
  if (next) row.set(column, next);
  else row.delete(column);
}

// Substitute singleton boxes before choosing pivots. Opposite occurrences
// of x*y and y*x may cancel, leaving a linear equality.
function linearRow(poly: Polynomial, fixed: readonly (bigint | undefined)[]): Row | undefined {
  const row: Row = new Map(), products: Row = new Map();
  for (let [k, i, j] of poly) {
    if (i !== -1 && fixed[i] !== undefined) { k = mul(k, fixed[i]!); i = -1; }
    if (j !== -1 && fixed[j] !== undefined) { k = mul(k, fixed[j]!); j = -1; }
    if (i === -1 || j === -1) add(row, Math.max(i, j), k);
    else add(products, Math.min(i, j) * fixed.length + Math.max(i, j), k);
  }
  return products.size ? undefined : row;
}

const limit = 1n << 8192n;
const exhausted = Symbol('affine work limit');
function bounded(value: bigint) {
  if (abs(value) >= limit) throw exhausted;
  return value;
}

// Each row still denotes a homogeneous equation with column -1 fixed to 1.
// Preserve integers by cancelling the pivot gcd before cross multiplication.
type PivotSelector = (live: Uint8Array, nonzeroConstant: boolean) => number | undefined;
function eliminate(model: GlobalModel, choose?: PivotSelector) {
  // The explicit Rattle line entry also exercises these decisions in
  // comparison builds. The reference reduction has no native selector.
  const native = rattleOnly || choose === linePivot;
  const fixed = model.variables.map(v => v.lo === v.hi ? v.lo : undefined);
  const columns = fixed.flatMap((v, i) => v === undefined ? [i] : []);
  const basis = new Map<number, Row>();
  let work = 1_000_000;

  function cancel(row: Row, pivot: Row, column: number) {
    const value = row.get(column);
    if (!value) return;
    const lead = pivot.get(column)!;
    if (native) {
      const next = affinePlan.debit(0,0,row.size,pivot.size,work);
      if (next === undefined) throw exhausted;
      work = next;
      const [,scale,weight] = execute('eliminate',value,lead);
      // The union does not omit a pivot-only column, including -1.
      const indices = new Set([...row.keys(), ...pivot.keys()]);
      for (const i of indices) {
        const [k] = execute('pair',scale,row.get(i) ?? 0n,weight,pivot.get(i) ?? 0n);
        if (k) row.set(i,k);
        else row.delete(i);
      }
    } else {
      work -= row.size + pivot.size;
      if (work < 0) throw exhausted;
      const common = gcd(value, lead);
      const scale = div(lead, common), factor = div(value, common);
      for (const [i, k] of row) row.set(i, mul(k, scale));
      for (const [i, k] of pivot) add(row, i, mul(-factor, k));
    }
    let divisor = 0n;
    for (const k of row.values()) {
      divisor = gcd(divisor, k);
      if (divisor === 1n) break;
    }
    for (const [i, k] of row) row.set(i, bounded(div(k, divisor)));
  }

  for (const { op, terms } of model.constraints) {
    if (native) {
      const task = affinePlan.row(basis.size,columns.length,op === '=');
      if (task === 0) break;
      if (task === 1) continue;
      if (task !== 2) return;
    } else {
      if (basis.size === columns.length) break;
      if (op !== '=') continue;
    }
    const row = linearRow(terms, fixed);
    if (!row) continue;
    for (const [column, pivot] of basis) cancel(row, pivot, column);
    let column: number | undefined;
    if (choose) {
      const live = Uint8Array.from(fixed, (_, i) => Number(row.has(i)));
      const picked = choose(live, row.has(-1));
      if (picked === undefined) return;
      if (picked === 65) return 'infeasible';
      if (picked === 64) continue;
      column = picked;
    } else {
      column = columns.find(i => row.has(i));
      if (column === undefined) {
        if (row.has(-1)) return 'infeasible';
        continue;
      }
    }
    for (const existing of basis.values()) cancel(existing, row, column);
    basis.set(column, row);
  }

  let axis: number | undefined;
  if (native) {
    const free = Uint8Array.from(fixed, (v,i) => Number(v === undefined && !basis.has(i)));
    const index = affinePlan.axis(free);
    if (index === undefined || index > 64) return;
    axis = index === 64 ? undefined : index;
  } else {
    const free = columns.filter(i => !basis.has(i));
    if (free.length > 1) return;
    axis = free[0];
  }
  // Shared D > 0 gives x_i = (slope_i * t + offset_i) / D. A polynomial
  // multiplied by D² has integral coefficients and the same sign.
  let denominator = 1n;
  for (const [column, row] of basis) {
    const lead = abs(row.get(column)!);
    denominator = bounded(native ? execute('multiple',denominator,lead)[2]
      : mul(div(denominator, gcd(denominator, lead)), lead));
  }
  const forms = fixed.map((value, i): Affine => {
    if (value !== undefined) return { slope: 0n, offset: mul(value, denominator) };
    if (i === axis) return { slope: denominator, offset: 0n };
    const row = basis.get(i)!;
    const k = axis === undefined ? 0n : row.get(axis) ?? 0n, c = row.get(-1) ?? 0n;
    if (native) {
      const [,slope,offset] = execute('form',denominator,row.get(i)!,k,c);
      return { slope, offset };
    }
    const scale = div(-denominator, row.get(i)!);
    return { slope: mul(scale,k), offset: mul(scale,c) };
  });
  return { denominator, forms, unique: axis === undefined };
}

function substitute(poly: Polynomial, forms: readonly Affine[], unit: Affine): Quadratic {
  let a = 0n, b = 0n, c = 0n;
  for (const [k, i, j] of poly) {
    const left = i === -1 ? unit : forms[i], right = j === -1 ? unit : forms[j];
    if (rattleOnly) {
      [,,,a,b,c] = execute('project',k,left.slope,left.offset,right.slope,right.offset,a,b,c);
      continue;
    }
    a = fuse(k, mul(left.slope, right.slope), a, 1n);
    b = fuse(k, fuse(left.slope, right.offset, left.offset, right.slope), b, 1n);
    c = fuse(k, mul(left.offset, right.offset), c, 1n);
  }
  return { a, b, c };
}

const holds = (v: bigint, op: Constraint['op']) => op === '=' ? v === 0n : op === '<=' ? v <= 0n : v >= 0n;
const at = ({ a, b, c }: Quadratic, { numerator: n, denominator: d }: Rational) =>
  fuse(fuse(a, n, b, d), n, mul(c, d), d);
const rational = (edge: QuadraticBoundary | null | undefined) => edge?.kind === 'rational'
  ? fraction(BigInt(edge.value.numerator), BigInt(edge.value.denominator)) : undefined;

function better(goals: readonly Quadratic[], x: Rational, y: Rational): boolean {
  for (const goal of goals) {
    const diff = compareProducts(at(goal, x), mul(y.denominator, y.denominator),
      at(goal, y), mul(x.denominator, x.denominator));
    if (diff) return diff < 0;
  }
  return false;
}

function optimize(tests: Test[], goals: Quadratic[]): Rational | 'infeasible' | undefined {
  const rows: QuadraticConstraint[] = [];
  for (const { a, b, c, op } of tests) {
    if (!a && !b) {
      if (!holds(c, op)) return 'infeasible';
      continue;
    }
    const divisor = gcd(gcd(a, b), c);
    rows.push({ a: div(a, divisor), b: div(b, divisor), c: div(c, divisor), op });
  }
  const first = goals.find(g => g.a || g.b);
  // A feasible strictly convex vertex is the unique minimizer, even when
  // other components of the domain have irrational endpoints.
  if (first && first.a > 0n) {
    const vertex = fraction(-first.b, mul(2n, first.a));
    if (tests.every(row => holds(at(row, vertex), row.op))) return vertex;
  }
  const linear = first && !first.a;
  const direction = linear ? first.b < 0n ? 'max' : 'min' : 'constant';
  const result = solveQuadraticDomain(rows, direction);
  if (result.status === 'infeasible') return 'infeasible';
  if (result.status !== 'feasible') return;
  if (!first || linear) {
    if (result.optimum?.status !== 'attained') return;
    return rational(result.optimum.point);
  }

  // Otherwise the minimum is at a closed endpoint. Compare all endpoints
  // lexicographically, never discard a component with an irrational edge.
  let best: Rational | undefined;
  for (const interval of result.intervals) {
    if (!interval.lowerClosed || !interval.upperClosed) return;
    for (const edge of [interval.lower, interval.upper]) {
      const x = rational(edge);
      if (!x) return;
      if (!best || better(goals, x, best)) best = x;
    }
  }
  return best;
}

// Packing the row descriptors costs more than the scalar Rattle program
// for a short stream. Original-value replay has only one sum per term,
// so its crossover is later than that of the three projection sums.
function batchSource(model: GlobalModel, minimum: number) {
  let left = Math.max(minimum, model.constraints.length + (model.objectives?.length ?? 0));
  for (const row of model.constraints) if ((left -= row.terms.length) <= 0) return true;
  for (const goal of model.objectives ?? []) if ((left -= goal.length) <= 0) return true;
  return false;
}

function projectSource(model: GlobalModel, forms: readonly Affine[], d: bigint) {
  const rows = model.constraints.length, goals = model.objectives ?? [];
  // A relaxed fixed box can leave the old candidate feasible while
  // admitting a better one. Keep the box that determined these forms.
  const box = model.variables.map(({ lo, hi, integer }) => ({ lo, hi, integer }));
  const ops = model.constraints.map(row => row.op);
  const polys = [...model.constraints.map(row => row.terms), ...goals];
  const result = rtAffineProjection(forms,d,polys);
  if (model.constraints.length !== rows || (model.objectives?.length ?? 0) !== polys.length - rows) return;
  if (model.variables.length !== box.length) return;
  for (const [i, v] of box.entries()) {
    const x = model.variables[i];
    if (!x || x.lo !== v.lo || x.hi !== v.hi || x.integer !== v.integer) return;
  }
  for (let i = 0; i < rows; i++) {
    if (model.constraints[i]?.terms !== polys[i] || model.constraints[i].op !== ops[i]) return;
  }
  for (let i = rows; i < polys.length; i++) if (model.objectives?.[i-rows] !== polys[i]) return;
  return result;
}

// Replay the original terms independently of polynomial substitution.
function publish(model: GlobalModel, forms: Affine[], d: bigint, t: Rational,
    projected?: readonly Rational[]): GlobalResult | undefined {
  const scale = mul(d, t.denominator);
  const x = forms.map(({ slope, offset }) => rattleOnly
    ? execute('pair',slope,t.numerator,offset,t.denominator)[0]
    : fuse(slope,t.numerator,offset,t.denominator));
  const evaluate = (terms: Polynomial) => {
    let sum = 0n;
    for (const [k, i, j] of terms) {
      const left = i === -1 ? scale : x[i], right = j === -1 ? scale : x[j];
      sum = rattleOnly ? execute('original',k,left,right,sum)[1] : fuse(k,mul(left,right),sum,1n);
    }
    return sum;
  };
  let replay: Quadratic[] | null = null;
  if (rattleOnly) {
    // Up to 3*64 box / integrality checks and up to 512 original rows.
    // Failure here rejects a putative witness, never the model.
    const box: [Constraint['op'],bigint,bigint][] = [];
    for (const [i, { lo, hi, integer }] of model.variables.entries()) {
      const [,,low,high,rem] = execute(integer ? 'integral' : 'bounds',lo,hi,scale,x[i]);
      box.push(['>=',low,low],['>=',high,high]);
      if (integer) box.push(['=',rem,rem]);
    }
    if (!lexBatch(box,[],false)?.feasible) return;
    // Constant forms substitute the unnormalized witness directly
    // into the source rows. No projected coefficient enters this pass.
    const original = batchSource(model, 64)
      ? projectSource(model, x.map(offset => ({ slope: 0n, offset })), scale) : null;
    if (original === undefined || original?.some(row => row.a || row.b)) return;
    replay = original;
    const rows = model.constraints.map(({ terms, op }, i) => {
      const value = replay?.[i].c ?? evaluate(terms);
      return [op,value,value] as const;
    });
    if (!lexBatch(rows,[],false)?.feasible) return;
  } else {
    for (const [i, { lo, hi, integer }] of model.variables.entries()) {
      if (x[i] < exactInt.mul(lo, scale) || x[i] > exactInt.mul(hi, scale)
        || (integer && exactInt.rem(x[i], scale) !== 0n)) return;
    }
    for (const row of model.constraints) if (!holds(evaluate(row.terms), row.op)) return;
  }
  const point = x.map(n => fraction(n, scale));
  const goals = model.objectives ?? [];
  const square = goals.length ? mul(scale,scale) : 1n;
  const expected = rattleOnly && goals.length ? exactInt.square(t.denominator) : undefined;
  const values: Rational[] = [];
  for (const [i, goal] of goals.entries()) {
    const value = replay?.[model.constraints.length + i].c ?? evaluate(goal);
    if (rattleOnly) {
      // The projection clears d², so the score is d² times the true
      // objective. Compare to the original numerator over t.denominator².
      const score = projected?.[i];
      if (!score || value !== score.numerator || score.denominator !== expected) return;
    }
    values.push(fraction(value,square));
  }
  return { status: 'optimal', point, values, lower: values, nodes: 1 };
}

/** Linear equations describe either a point, a line, an empty set, or
 * a higher dimensional set which must be delegated to another method.
 * Every remaining constraint and the original box still apply. */
export function projectContinuousLine(model: GlobalModel, choose?: PivotSelector) {
  if (model.variables.some(v => v.integer && v.lo !== v.hi)) return;
  try {
    const reduction = eliminate(model, choose ?? (rattleOnly ? linePivot : undefined));
    if (!reduction || reduction === 'infeasible') return reduction;
    const { forms, denominator: d } = reduction;
    const unit = { slope: 0n, offset: d };
    const projected = rattleOnly && batchSource(model, 12) ? projectSource(model, forms, d) : null;
    if (projected === undefined) return;
    const tests = model.constraints.map(({ terms, op }, i) => ({
      ...(projected?.[i] ?? substitute(terms, forms, unit)), op,
    }));
    for (const [i, { slope: b, offset }] of forms.entries()) {
      const { lo, hi } = model.variables[i];
      const [,,lower,upper] = rattleOnly ? execute('box',lo,hi,d,offset)
        : [0n,0n,fuse(-lo,d,offset,1n),fuse(-hi,d,offset,1n)];
      tests.push({ a: 0n, b, c: lower, op: '>=' }, { a: 0n, b, c: upper, op: '<=' });
    }
    const goals = projected?.slice(model.constraints.length) ??
      (model.objectives ?? []).map(poly => substitute(poly, forms, unit));
    return { ...reduction, tests, goals };
  } catch (error) {
    if (error !== exhausted && error !== affineDeclined) throw error;
    return undefined;
  }
}

/** The global dispatcher validates the model and charges one node. Unsupported
 * dimensions, integer search or algebraic optima remain with that dispatcher. */
export function reduceAffine(model: GlobalModel): GlobalResult | undefined {
  if (rattleOnly) {
    const answer = reduceRattleLine(model);
    if (!answer && affinePlan.failed) refuseLegacy('affinewide');
    return answer;
  }
  const infeasible: GlobalResult = { status: 'infeasible', nodes: 1 };
  const reduction = projectContinuousLine(model);
  if (!reduction) return;
  if (reduction === 'infeasible') return infeasible;
  const { forms, denominator: d, unique, tests, goals } = reduction;
  if (unique) {
    if (tests.some(({ c, op }) => !holds(c, op))) return infeasible;
    return publish(model, forms, d, fraction(0n, 1n));
  }
  const optimum = optimize(tests, goals);
  if (optimum === 'infeasible') return infeasible;
  return optimum && publish(model, forms, d, optimum);
}

const lineSign = (value: bigint) => value < 0n ? -1 as const : value > 0n ? 1 as const : 0 as const;

// The root set is invariant under a nonzero rescaling. Keep the original
// inequalities for feasibility, even when the leading coefficient is negative.
function lineCandidates({ a, b, c }: Quadratic, cuts: Map<string, Omit<Radical, 'v'>>): Rational[] | undefined {
  if (!a && !b) return [];
  [,,a,b,c] = execute((a || b) < 0n ? 'negative' : 'positive',a,b,c);
  const cap = 1n << 4096n;
  if (abs(a) >= cap || abs(b) >= cap || abs(c) >= cap) return;
  const delta = a ? quadraticDiscriminant(a,b,c) ?? execute('delta',a,b,c,-4n)[1] : 0n;
  const floor = delta > 0n ? integerSqrtFloor(delta) : 0n;
  if (floor === undefined) return;
  const witness = delta > 0n ? affinePlan.witness(floor,delta) : delta === 0n ? 1 : 2;
  if (witness !== 1 && witness !== 2) return;
  const kind = lineRoots(!!a,!!b,lineSign(delta),witness === 1);
  if (kind === 0) return [];
  if (kind === 1) return [fraction(-c,b)];
  if (kind === undefined) return;
  const [p,lower,upper,q] = execute('roots',b,floor,a);
  switch (kind) {
    case 2: return [fraction(p,q)];
    case 3: return [fraction(lower,q),fraction(upper,q)];
    case 4:
      cuts.set(a + '/' + b + '/' + c, { p, q, d: delta });
      return [];
    default: return;
  }
}

// d is a positive nonsquare. Only opposite nonzero signs need a
// magnitude comparison. Check every receipt against the exact identity.
function cutSign(u: bigint, v: bigint, d: bigint) {
  if (!u || !v || (u < 0n) === (v < 0n)) {
    const s = quadraticRootSign(BigInt(lineSign(u)), BigInt(lineSign(v)), 1n);
    return s === lineSign(u || v) ? s : undefined;
  }
  if (!fitsLimbs(u) || !fitsLimbs(v)) return;
  const [vd,uu,vv] = execute('squares',u,v,d);
  if (!fitsLimbs(vd)) return;
  const bound = 1n << 63n;
  // Both squares must fit signed i64 for root_sign. Reverse the exact
  // magnitude comparison when the rational part is negative.
  const s = uu < bound && vv < bound ? quadraticRootSign(u,v,d)
    : u < 0n ? limbCross(v,vd,u,u) : limbCross(u,u,v,vd);
  return s === lineSign(u < 0n ? exactInt.sub(vv, uu) : exactInt.sub(uu, vv)) ? s : undefined;
}

// For t = (p + v sqrt(d)) / q, q > 0, v = ±1, evaluate
// q² f(t). When comparing to r, clear its positive denominator too.
function cutValue(f: Quadratic, {p,v,d,q}: Radical, r?: Rational) {
  const {a,b,c} = f;
  let [,,,,u,w] = execute('cut',a,b,c,p,q,d,v);
  if (r) {
    const { numerator:n, denominator:h } = r;
    const value = execute('expanded',a,b,c,n,h,exactInt.square(h))[3];
    [,,,u,w] = execute('contrast',u,w,h,q,value);
  }
  return cutSign(u,w,d);
}

// A discarded endpoint must either lose to the rational incumbent
// even if feasible, or violate a row. An earlier tie counts as a win.
// False certifies a feasible winner. A missing receipt stays undefined.
function excludesCut(t: Radical, ref: Rational | undefined, goals: Quadratic[], tests: Test[], original: number) {
  if (ref) {
    const signs: number[] = [];
    for (const goal of goals) {
      const s = cutValue(goal,t,ref);
      if (s === undefined) return;
      signs.push(s);
    }
    const rank = lexBatch([], signs, true);
    const [,u,w] = execute('candidate',ref.denominator,t.p,ref.numerator,t.q,t.v);
    const side = cutSign(u,w,t.d);
    if (!rank || side === undefined) return;
    const wins = lineAccept(true,true,rank.order,side < 0);
    if (wins === undefined) return;
    if (!wins) return true;
  }
  // Check the box faces first. Each block fits lexBatch's 512 rows.
  for (const [from,to] of [[original, tests.length], [0, original]]) {
    const rows: [Constraint['op'], bigint, bigint][] = [];
    for (let j = from; j < to; j++) {
      const s = cutValue(tests[j],t);
      if (s === undefined) return;
      rows.push([tests[j].op, BigInt(s), BigInt(s)]);
    }
    const decision = lexBatch(rows, [], false);
    if (!decision) return;
    if (!decision.feasible) return true;
  }
  return false;
}

// A strict bracket determines the two adjacent rational candidates.
// The dispatch ticket selects the grid, side and increment to try.
function innerCell({ p, q, d, v }: Radical) {
  const [radicand] = execute('radicand',d);
  const floor = integerSqrtFloor(radicand);
  if (floor === undefined || affinePlan.witness(floor,radicand) !== 2) return;
  const [left,denominator] = execute(v < 0n ? 'below' : 'above',p,floor,q).slice(-2);
  return { left, denominator };
}

// ABI of affinewide::dispatch. Every command includes an index and side.
const enum Task {
  Stop, Publish, Empty, Begin, Point, Vertex, Row, Candidate, Cut, Gate,
  PrepareGrid, PrepareAdjacent, Grid, Adjacent,
}
const enum Reply { Missing, No, Yes, Skip, Loaded }
const reply = (answer: boolean | undefined) => answer === undefined ? Reply.Missing : answer ? Reply.Yes : Reply.No;

/** On a bounded closed line a minimum is attained at a boundary or at
 * the feasible vertex of the first nonconstant convex objective. Every
 * boundary belongs to an original condition or one of the box faces. */
export function reduceRattleLine(model: GlobalModel, preferDyadic = false): GlobalResult | undefined {
  if (!flowKernelEnabled) return;
  try {
    return checkedLine(model,preferDyadic);
  } catch (error) {
    if (error !== affineDeclined) throw error;
    return;
  }
}

function checkedLine(model: GlobalModel, preferDyadic: boolean): GlobalResult | undefined {
  const reduction = projectContinuousLine(model, linePivot);
  if (!reduction) return;
  const infeasible: GlobalResult = { status: 'infeasible', nodes: 1 };
  if (reduction === 'infeasible') return infeasible;
  const { forms, denominator: d, unique, tests, goals } = reduction;
  const work = lineBudget(), polynomials = [...tests, ...goals];
  let best: Rational | undefined, previous: Rational[] = [];

  function offer(t: Rational): boolean | undefined {
    const candidate = evaluateLine(polynomials, t, work);
    if (!candidate) return;
    const { numerators, denominator } = candidate;
    // The 512 original rows may acquire up to 128 box faces. Never
    // accept a candidate before the last block has been checked.
    for (let i = 0; i < tests.length; i += 512) {
      const rows = tests.slice(i, i + 512).map(({ op }, j) =>
        [op, numerators[i+j], numerators[i+j]] as const);
      const decision = lexBatch(rows, [], false);
      if (!decision) return;
      if (!decision.feasible) return false;
    }
    const scores = numerators.slice(tests.length).map(numerator => ({ numerator, denominator }));
    let order: -1 | 0 | 1 = 0;
    if (best) {
      const signs = [];
      for (let i = 0; i < scores.length; i++) {
        const sign = compareLine(scores[i], previous[i], work);
        if (sign === undefined) return;
        signs.push(sign);
      }
      const decision = lexBatch([], signs, true);
      if (!decision) return;
      order = decision.order;
    }
    const position = best && order === 0 ? compareLine(t, best, work) : 0;
    if (position === undefined) return;
    const take = lineAccept(true, !!best, order, position < 0);
    if (take === undefined) return;
    if (take) { best = t; previous = scores; }
    return true;
  }

  const seen = new Set<string>(), cuts = new Map<string, Omit<Radical,'v'>>();
  let roots: Rational[] = [], ordered: Omit<Radical,'v'>[] | undefined;
  let cut: Radical | undefined, cell: ReturnType<typeof innerCell>, grid: bigint | undefined;
  let cursor: LineCursor = [Task.Begin,0,0], event: number = reply(unique);
  // Flow.AffineNative.progress bounds the command chain even when all
  // 640 rows and all paired radical cuts are present. A missing receipt
  // can only stop the reduction. The host never advances either cursor.
  for (let step = 0; step < 3207; step++) {
    const next = affinePlan.step(cursor,event,tests.length,roots.length,cuts.size,!!seen.size,!!best);
    if (!next) return;
    cursor = next;
    const [task,i,side] = next;
    switch (task) {
      case Task.Publish:
        return best && publish(model,forms,d,best,previous);
      case Task.Empty:
        return infeasible;
      case Task.Point:
        event = reply(offer(fraction(0n,1n)));
        break;
      case Task.Vertex: {
        const vertex = lineVertex(Uint8Array.from(goals, ({ a,b }) => a > 0n ? 2 : a < 0n ? 3 : Number(!!b)));
        if (vertex === undefined) return;
        if (vertex === 16) { event = Reply.Skip; break; }
        if (!goals[vertex]) return;
        const { a,b } = goals[vertex];
        const [p,,,q] = execute('roots',b,0n,a);
        event = reply(offer(fraction(p,q)));
        break;
      }
      case Task.Row: {
        if (!tests[i]) return;
        const row = lineCandidates(tests[i],cuts);
        if (!row) return;
        roots = row;
        event = Reply.Loaded;
        break;
      }
      case Task.Candidate: {
        const t = roots[side];
        if (!t) return;
        const key = t.numerator + '/' + t.denominator;
        if (seen.has(key)) { event = Reply.Skip; break; }
        seen.add(key);
        event = reply(offer(t));
        break;
      }
      case Task.Cut: {
        ordered ??= Array.from(cuts.values());
        if (!ordered[i]) return;
        cut = { ...ordered[i], v: side ? 1n : -1n };
        event = reply(excludesCut(cut,best,goals,tests,model.constraints.length));
        break;
      }
      case Task.Gate:
        event = affinePlan.gate(goals.some(({ a,b }) => a || b),
          tests.some(({ op,a,b }) => op === '=' && (a || b)),!!best,preferDyadic) ?? Reply.Missing;
        break;
      case Task.PrepareGrid:
      case Task.PrepareAdjacent: {
        if (!cut) return;
        cell = innerCell(cut);
        if (!cell) return;
        if (task === Task.PrepareGrid) {
          const { quotient, remainder } = divideInteger(cell.left,cut.q);
          grid = quotient;
          event = reply(remainder < 0n);
        } else event = Reply.Loaded;
        break;
      }
      case Task.Grid:
        if (grid === undefined) return;
        event = reply(offer(fraction(addInteger(grid,BigInt(side)),1n << 80n)));
        break;
      case Task.Adjacent:
        if (!cell) return;
        event = reply(offer(fraction(addInteger(cell.left,BigInt(side)),cell.denominator)));
        break;
      default:
        return;
    }
  }
  return;
}
