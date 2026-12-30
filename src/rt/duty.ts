import * as exactInt from './replayInteger';
import { wasm } from './duty.generated';
import { runtime, type KernelApi } from './runtime';
import { projectWide } from './dutyWide';
import { rattleOnly } from './execution';
import {
  addInteger, compareInteger, exactQuotient, fuseInteger, gcdInteger, multiplyInteger, subtractInteger,
} from './extendedInteger';
import type { GlobalModel, GlobalResult, Polynomial } from '../globalTypes';

const rt = runtime('duty', wasm);
const offset = 1n << 53n;

// Preserve the two reference builds' call traces. These operations select
// and construct witnesses, independently of the projection receipt checks.
const compare = rattleOnly ? compareInteger : (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;
const line = rattleOnly ? fuseInteger : (s: bigint, n: bigint, r: bigint, k: bigint) => s*n + r*k;

type Bounds<T> = readonly [T, T];
type Problem<T> = {
  mass: Bounds<T>;
  temperature: Bounds<T>;
  heat: Bounds<T>;
  minimum?: T;
  target?: T;
  duty?: Bounds<T>;
};
export type DutyProblem = Problem<number>;
export type DutyFraction = { numerator: bigint; denominator: bigint };
type Range = [DutyFraction, DutyFraction];
export type DutyWitness = {
  mass: DutyFraction;
  temperature: DutyFraction;
  heat: DutyFraction;
  duty?: DutyFraction;
};
export type DutyResult =
  | { status: 'infeasible' }
  | { status: 'feasible'; mass: Range; witness: DutyWitness; maxWitness: DutyWitness; temperature?: Range };

function fraction(numerator: bigint, denominator: bigint): DutyFraction {
  if (rattleOnly) {
    const g = gcdInteger(numerator, denominator);
    const n = exactQuotient(numerator, g), d = exactQuotient(denominator, g);
    if (n === undefined || d === undefined || d <= 0n || exactInt.mul(n, g) !== numerator || exactInt.mul(d, g) !== denominator) {
      throw new Error('Invalid duty fraction');
    }
    return { numerator: n, denominator: d };
  }
  let a = numerator < 0n ? -numerator : numerator, b = denominator;
  while (b) [a, b] = [b, a % b];
  return { numerator: numerator / a, denominator: denominator / a };
}

function bounds<T>(xs: Bounds<T>, valid: (x: T) => boolean): Bounds<T> | undefined {
  if (!Array.isArray(xs) || xs.length !== 2) return;
  const lo = xs[0], hi = xs[1];
  if (valid(lo) && valid(hi)) return [lo, hi];
}

/**
 * Exact continuous projection with closed integer input bounds. In compatible
 * units H = m*T and Q = H - target*m (positive cooling, negative heating).
 * minimum is a hard inlet temperature floor. A target alone only reports Q.
 *
 * The two witnesses attain the minimum and maximum mass. Only a fixed positive
 * mass gives a reported temperature interval. A zero-flow witness chooses a
 * legal setting for T without inferring a temperature from H = Q = 0.
 * Unsupported input or an unavailable kernel returns undefined.
 */
export function solveDuty(problem: DutyProblem): DutyResult | undefined {
  if (!rt.enabled || !problem) return;
  const { minimum, target, duty: limits } = problem;
  const safe = Number.isSafeInteger;
  const mass = bounds(problem.mass, safe), temperature = bounds(problem.temperature, safe);
  const heat = bounds(problem.heat, safe), duty = limits === undefined ? undefined : bounds(limits, safe);
  if (!mass || !temperature || !heat
    || (minimum !== undefined && !Number.isSafeInteger(minimum))
    || (target !== undefined && !Number.isSafeInteger(target))
    || (limits !== undefined && (target === undefined || !duty))) return;

  const exact = ([lo, hi]: Bounds<number>): Bounds<bigint> => [BigInt(lo), BigInt(hi)];
  return rt.call(api => project(api,exact(mass),exact(temperature),exact(heat),
    minimum === undefined ? undefined : BigInt(minimum),
    target === undefined ? undefined : BigInt(target),duty && exact(duty),false));
}

// The model permits 4096-bit inputs. Derived heat bands can be wider than
// twice that after summing coefficients and multiplying by the mass box.
const limit = 1n << 16384n;
const valid = (x: bigint) => typeof x === 'bigint' && x > -limit && x < limit;
const wide = (x: bigint) => x <= -offset || x >= offset;
function needsWide(mass: Bounds<bigint>, temperature: Bounds<bigint>, heat: Bounds<bigint>,
    minimum: bigint | undefined, target: bigint | undefined, duty: Bounds<bigint> | undefined) {
  return mass.some(wide) || temperature.some(wide) || heat.some(wide)
    || wide(minimum ?? 0n) || wide(target ?? 0n) || !!duty?.some(wide);
}

export function solveDutyExact(problem: Problem<bigint>): DutyResult | undefined {
  if (!rt.enabled || !problem) return;
  const { minimum, target, duty: limits } = problem;
  const mass = bounds(problem.mass, valid), temperature = bounds(problem.temperature, valid);
  const heat = bounds(problem.heat, valid), duty = limits === undefined ? undefined : bounds(limits, valid);
  if (!mass || !temperature || !heat || (minimum !== undefined && !valid(minimum))
    || (target !== undefined && !valid(target)) || (limits !== undefined && (target === undefined || !duty))) return;
  // Select by representability before either call. A narrow failure can
  // never authorize a second attempt through the wide ABI.
  const useWide = needsWide(mass,temperature,heat,minimum,target,duty);
  return rt.call(api => project(api,mass,temperature,heat,minimum,target,duty,useWide));
}

// The adapter supplies only fixed-width tags and the results of checked
// integer operations. Slot numbers refer to the columns [unused,1,m,m*T].
// The first nonzero objective slope fixes the endpoint. Later goals are
// still examined because any unsupported term disqualifies this shortcut.
const steps = { column:0, direction:1, corners:2, band:3, restrict:4, close:5,
  clamp:6, domain:7, take:8, endpoint:9, fixed:10, inside:12 } as const;
const sign = (n: bigint) => n === 0n ? 0 : n < 0n ? 1 : 2;
const order = (a: bigint,b: bigint) => {
  const c = compare(a,b);
  return c === 0 ? 0 : c < 0 ? 1 : 2;
};

function choice(api: KernelApi, request: keyof typeof steps, a: number, b: number, c = 0, d = 0) {
  const step = steps[request];
  const code = request === 'take' ? api.fn.duty_take(a,b)
    : request === 'endpoint' ? api.fn.duty_end(a,b,c,d) : api.fn.duty_step(step,a,b,c,d);
  if (typeof code !== 'number' || !Object.is(code,code >>> 0) ||
      api.fn.confirm_step(step,a,b,c,d,code) !== 1) throw new Error('Invalid duty command: '+request);
  return code;
}

// Each coefficient is a signed integer in the original unit system. Keep
// the wider arithmetic path for long sums and for shifted products.
const add = rattleOnly ? addInteger : exactInt.add;
const sub = rattleOnly ? subtractInteger : exactInt.sub;
const mul = rattleOnly ? multiplyInteger : exactInt.mul;
const divide = rattleOnly ? exactQuotient : (a: bigint,b: bigint) =>
  b && !exactInt.rem(a,b) ? exactInt.quot(a,b) : undefined;

type Interval = [bigint,bigint];

// Called on a validated two-variable model with nonnegative mass.
// A declined classification and an empty physical interval have different
// receipts. Only a fully normalized model can publish infeasibility.
export function solveDutyModel(model: GlobalModel): GlobalResult | undefined {
  if (!rt.enabled || !model || !Array.isArray(model.variables) || model.variables.length !== 2
      || !Array.isArray(model.constraints) || !model.constraints.length
      || (model.objectives !== undefined && !Array.isArray(model.objectives))
      || model.variables.some(v => !v || v.integer || !valid(v.lo) || !valid(v.hi) || v.lo > v.hi)
      || model.variables[0].lo < 0n) return;
  return rt.call<GlobalResult | null | undefined>(api => {
    const [m,t] = model.variables;
    const mass: Interval = [m.lo,m.hi], temperature: Interval = [t.lo,t.hi];
    function columns(terms: Polynomial, objective: boolean) {
      if (!Array.isArray(terms)) return;
      const result = [0n,0n,0n,0n];
      for (const term of terms) {
        if (!Array.isArray(term) || term.length !== 3) return;
        const [k,i,j] = term;
        if (!valid(k) || !Number.isInteger(i) || !Number.isInteger(j) || i < -1 || j < -1 || i > 1 || j > 1) return;
        const slot = choice(api,'column',i+1,j+1,+objective);
        if (!slot) return;
        // The constant part of an objective cannot affect the ordering.
        if (slot !== 1 || !objective) result[slot] = add(result[slot],k);
      }
      return result;
    }
    let direction = 0;
    for (const goal of model.objectives ?? []) {
      const terms = columns(goal,true);
      if (!terms) return null;
      direction = choice(api,'direction',direction,sign(terms[2]));
    }
    function band(offset: bigint): Interval {
      const l = sub(t.lo,offset), h = sub(t.hi,offset);
      const corners = choice(api,'corners',sign(l),sign(h));
      return [mul(l,mass[corners & 1]),mul(h,mass[corners >>> 1])];
    }
    const heat = band(0n);
    let target: bigint | undefined, load: Interval | undefined;
    for (const constraint of model.constraints) {
      if (!constraint) return null;
      const {terms,op} = constraint;
      if (op !== '=' && op !== '<=' && op !== '>=') return null;
      const row = columns(terms,false);
      if (!row) return null;
      const [,c,b,a] = row;
      const offset = divide(-b,a);
      if (offset === undefined) return null;
      const rhs = divide(-c,a);
      if (rhs === undefined) return null;
      const coeff = sign(a);
      const route = choice(api,'band',coeff,sign(offset),+(target !== undefined),+(target === offset));
      if (route === 0) return null;
      if (route === 2) { target = offset; load = band(offset); }
      const bounds = route === 1 ? heat : load!;
      const update = choice(api,'restrict',op === '=' ? 0 : op === '<=' ? 1 : 2,coeff,
        order(rhs,bounds[0]),order(rhs,bounds[1]));
      if (update & 1) bounds[0] = rhs;
      if (update & 2) bounds[1] = rhs;
    }
    if (!heat.every(valid) || !valid(target ?? 0n) || (load && !load.every(valid))) return null;
    const close = choice(api,'close',order(...heat),load ? order(...load) : 0,direction);
    const empty = {status:'infeasible',nodes:1} as const;
    if (close === 0) return empty;
    const wideABI = needsWide(mass,temperature,heat,undefined,target,load);
    const projection = project(api,mass,temperature,heat,undefined,target,load,wideABI);
    if (!projection) return;
    if (projection.status === 'infeasible') return empty;
    const endpoint = close === 2 ? projection.maxWitness : projection.witness;
    return {status:'optimal',nodes:1,point:[endpoint.mass,endpoint.temperature]};
  }) ?? undefined;
}

function projectNarrow(api: KernelApi, lo: bigint, hi: bigint, bands: bigint[][]) {
  const { ptr, buffer } = api.workspace(32 * (bands.length + 1));
  const data = new BigUint64Array(buffer, Number(ptr), 4 * bands.length);
  // Map the signed 54-bit interval to offset binary by flipping its sign bit.
  // The common translation of both lines cancels in their differences.
  for (let i = 0; i < bands.length; i++) {
    for (let j = 0; j < 4; j++) data[4 * i + j] = BigInt.asUintN(54, bands[i][j]) ^ offset;
  }
  const out = ptr + BigInt(data.byteLength);
  new BigUint64Array(buffer, Number(out), 4).fill(0n);
  const ok = api.fn.project(lo, hi, ptr, BigInt(bands.length), out);
  const after = new BigUint64Array(api.memory.buffer, Number(ptr), 4 * bands.length);
  for (let i = 0; i < bands.length; i++) {
    for (let j = 0; j < 4; j++) {
      if (BigInt.asIntN(54, after[4 * i + j] ^ offset) !== bands[i][j] || after[4 * i + j] >> 54n) throw new Error('Invalid duty input');
    }
  }
  const [a, b, c, d] = new BigUint64Array(api.memory.buffer, Number(out), 4);
  if (!b || !d || typeof ok !== 'number' || (!Object.is(ok,0) && ok !== 1)
      || api.fn.confirm_projection(lo,hi,ptr,BigInt(bands.length),a,b,c,d,ok) !== 1)
    throw new Error('Invalid duty projection');
  // A checker may not change the source on which the endpoint relies.
  const checked = new BigUint64Array(api.memory.buffer, Number(ptr), 4 * bands.length);
  for (let i = 0; i < bands.length; i++) for (let j = 0; j < 4; j++) {
    if (checked[4*i+j] !== (BigInt.asUintN(54,bands[i][j]) ^ offset))
      throw new Error('Changed projection source');
  }
  return ok === 0 ? null : [a, b, c, d] as const;
}

function project(api: KernelApi, mass: Bounds<bigint>, temperature: Bounds<bigint>, heat: Bounds<bigint>,
    minimum: bigint | undefined, target: bigint | undefined, duty: Bounds<bigint> | undefined,
    useWide: boolean): DutyResult | undefined {
  const clamp = choice(api,'clamp',sign(mass[0]),minimum === undefined ? 0 : order(minimum,temperature[0]));
  const lo = clamp & 1 ? 0n : mass[0], hi = mass[1];
  const cold = clamp & 2 ? minimum! : temperature[0], hot = temperature[1];
  const goal = target ?? 0n;
  // A reversed temperature interval is empty even at a stopped inlet.
  if (!choice(api,'domain',order(lo,hi),order(cold,hot))) return {status:'infeasible'};
  // Each band [a,b,c,d] is a*m+b <= H <= c*m+d. At m=n/k its
  // endpoints are integers in units of 1/k, including for negative H.
  const bands = [[cold, 0n, hot, 0n], [0n, heat[0], 0n, heat[1]]];
  if (duty) bands.push([goal, duty[0], goal, duty[1]]);
  const projected = useWide ? projectWide(api, lo, hi, bands) : projectNarrow(api, lo, hi, bands);
  if (projected === undefined) return;
  if (projected === null) return { status: 'infeasible' };
  const [a, b, c, d] = projected;

  // Recover and check the witnesses in the original signed coordinates.
  // Choosing max(lower) is legal exactly when it clears every upper bound.
  function endpoint(m: DutyFraction) {
    const { numerator: n, denominator: k } = m;
    const inside = choice(api,'inside',order(n,exactInt.mul(lo,k)),order(n,exactInt.mul(hi,k)));
    let low = line(cold, n, 0n, k), high = line(hot, n, 0n, k);
    for (let i = 1; i < bands.length; i++) {
      const [s, r, t, u] = bands[i];
      const left = line(s, n, r, k), right = line(t, n, u, k);
      const higher = compare(left,low) > 0, lower = compare(right,high) < 0;
      const take = choice(api,'take',+higher,+lower);
      if (take === 1 || take === 3) low = left;
      if (take === 2 || take === 3) high = right;
    }
    const ordered = compare(low,high) <= 0, origin = !low && !high;
    const action = choice(api,'endpoint',inside,+ordered,+(!n),+origin);
    if (!action) return;
    const at: DutyWitness = {
      mass: m, temperature: action === 2 ? fraction(low, n) : fraction(cold, 1n), heat: fraction(low, k),
    };
    if (target !== undefined) at.duty = fraction(line(-goal, n, low, 1n), k);
    return { at, high };
  }
  const first = endpoint(fraction(a, b)), last = endpoint(fraction(c, d));
  if (!first || !last) throw new Error('Invalid duty endpoint');
  const result: DutyResult = {
    status: 'feasible', mass: [first.at.mass, last.at.mass], witness: first.at, maxWitness: last.at,
  };
  // The masses are now canonical, so equality needs no cross product.
  if (choice(api,'fixed',Number(!!a),+(first.at.mass.numerator === last.at.mass.numerator),
      +(first.at.mass.denominator === last.at.mass.denominator))) {
    result.temperature = [first.at.temperature, fraction(first.high, first.at.mass.numerator)];
  }
  return result;
}
