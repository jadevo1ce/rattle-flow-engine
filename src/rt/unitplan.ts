// Scaling is advisory. A missing or invalid instruction discards the
// proposal. The ordered Rattle operations preserve the source GCD's
// 4096-step ceiling even when a narrow arithmetic kernel applies.
import { multiplyInteger, quotientInteger, remainderInteger, optionalCompare, optionalMultiply, optionalExactQuotient } from './extendedInteger';
import { rattleOnly } from './execution';
import { smallGcd, smallDivRem } from './smallint';
import { orderedGcd } from './strictRational';
import { runtime, type KernelApi } from './runtime';
import { wasm } from './unitplan.generated';
import { receiptWord } from './replayReceipt';

const rt = runtime('unitplan', wasm);
function invalid(): never { throw Error('Invalid pivot unit receipt'); }
// The second export can veto an instruction. Its input never contains
// the first result. A mismatch quarantines this optional planner.
function checked(value: unknown, replay: unknown, upper: number) {
  const code = receiptWord('unitplan', value, replay);
  if (code > upper) invalid();
  return code;
}

// Tags use the dyadic decoder's 2^-1074 origin. A carry-in minimum
// preserves a single common exponent when a long row spans many calls.
export function unitExponent(xs: readonly {exponent:number}[], seed: number) {
  if (xs.length > 262144 || !Number.isInteger(seed) || seed < -1074 || seed > 1024) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(4*xs.length);
    const tags = new Uint32Array(buffer,Number(ptr),xs.length);
    for (let i=0;i<xs.length;i++) {
      const e = xs[i].exponent;
      if (!Number.isInteger(e) || e < -1074 || e > 1023) return;
      tags[i] = e + 1074;
    }
    const intact = () => {
      if (memory.buffer !== buffer) invalid();
      for (let i = 0; i < xs.length; i++) if (tags[i] !== xs[i].exponent + 1074) invalid();
    };
    const args = [ptr, BigInt(xs.length), seed + 1074] as const;
    const code = fn.unit_exponent(...args);
    intact();
    const replay = fn.review_unit_exponent(...args);
    intact();
    return checked(code, replay, 2098) - 1074;
  });
}

type List = readonly bigint[];

// Keep all row positions, including inactive equations and the lower
// endpoint. Only Rattle chooses the maximum of the live exponents.
export function unitWitnessExponent(exponents: readonly number[], witness: List): number | undefined {
  const size = exponents.length;
  if (witness.length !== size) return;
  return rt.call(({ fn, workspace, memory }) => {
    const width = size > 262144 ? 262144 : size;
    const { ptr, buffer } = workspace(width * 5);
    const marks = ptr + 4n * BigInt(width);
    const tags = new Uint32Array(buffer, Number(ptr), width);
    const live = new Uint8Array(buffer, Number(marks), width);
    let seed = 0, start = 0;
    do {
      const count = size - start > width ? width : size - start;
      for (let i = 0; i < count; i++) {
        const exponent = exponents[start + i], weight = witness[start + i];
        if (!Number.isInteger(exponent) || exponent < -1074 || exponent > 1024 || typeof weight !== 'bigint') return;
        tags[i] = exponent + 1074;
        live[i] = Number(weight !== 0n);
      }
      const intact = () => {
        if (memory.buffer !== buffer) invalid();
        for (let i = 0; i < count; i++) {
          if (tags[i] !== exponents[start + i] + 1074 || live[i] !== Number(witness[start + i] !== 0n)) invalid();
        }
      };
      const len = BigInt(count);
      const args = [ptr, len, marks, len, seed] as const;
      const code = fn.unit_witness(...args);
      intact();
      const replay = fn.review_unit_witness(...args);
      intact();
      seed = checked(code, replay, 2098);
      start += count;
    } while (start < size);
    return seed - 1074;
  });
}

// mode 0: ordinary terms, 1: priced column contents, 2: nontrivial
// denominators of live coordinates. Each step reads the next one-based
// cursor from Rattle. Check against the original values, not Wasm flags.
function cursor(api: KernelApi, mode: 0|1|2, xs: List, partner?: List) {
  const size = xs.length;
  if (size>262144 || (mode && partner?.length!==size)) invalid();
  const {ptr,buffer} = api.workspace(size);
  const flags = new Uint8Array(buffer,Number(ptr),size);
  const tag = (i:number) => Number(xs[i]!==0n) + 2*Number(!!partner?.[i]) + 4*Number(partner?.[i]===1n);
  for (let i=0;i<size;i++) flags[i] = tag(i);
  let start = 0;
  return (done: boolean) => {
    const args = [ptr, BigInt(size), mode, start, +done] as const;
    const next = api.fn.unit_next(...args);
    if (api.memory.buffer !== buffer) invalid();
    const replay = api.fn.review_unit_next(...args);
    if (api.memory.buffer !== buffer) invalid();
    const index = checked(next, replay, size);
    if (index && index <= start) invalid();
    // Inspect each consumed interval, then the complete source on exit.
    // Scanning the entire buffer at every step would be quadratic.
    if (index) {
      for (let i = start; i < index; i++) if (flags[i] !== tag(i)) invalid();
    } else {
      for (let i = 0; i < size; i++) if (flags[i] !== tag(i)) invalid();
    }
    start = index;
    return start;
  };
}

// A source-limit refusal on a mandatory row or ray aborts the trial.
// Optional column and price reductions can use the conservative unit.
function finish(api: KernelApi, mode: 0|1|2|3, value: bigint | undefined) {
  if (value !== undefined && value < 0n) invalid();
  const args = [mode, +(value === undefined), +(value === 0n), +(value === 1n)] as const;
  return checked(api.fn.unit_finish(...args), api.fn.review_unit_finish(...args), 3);
}

// The unsigned word kernel and its independent audit preserve the
// original order. Two Euclidean steps more than halve a nonzero divisor:
// even with the initial swap, 64-bit magnitudes cannot spend 4096 steps.
function commonUnit(a: bigint, b: bigint) {
  return (rattleOnly ? smallGcd(a,b) : undefined) ?? orderedGcd(a,b,'unit');
}

function content(api: KernelApi, values: List) {
  const next = cursor(api,0,values);
  let g: bigint | undefined = 0n;
  for (;;) {
    const i = next(g===1n || g===undefined);
    if (!i) return g;
    const d = commonUnit(g!,values[i-1]);
    if (d === null) return null;
    g = d;
  }
}

// Every unit divides its operand exactly. A checked nonzero remainder
// rules out this plan. Only a missing division receipt permits the
// independent short/seeded division kernels to verify a quotient.
function divideUnit(x: bigint, d: bigint) {
  if (d <= 0n) return;
  return optionalExactQuotient(x,d) ?? undefined;
}

function divideRow(api: KernelApi, row: List, divisor: bigint | List) {
  const result: bigint[] = [];
  // Variable column units can require a division for each nonzero cell.
  // A short receipt includes the signed remainder and its independent audit.
  const columns = rattleOnly && typeof divisor !== 'bigint';
  for (let j=0;j<row.length;j++) {
    const x = row[j], d = typeof divisor === 'bigint' ? divisor : divisor[j];
    const args = [+columns, +(x !== 0n), +(d > 0n), +(d === 1n)] as const;
    const route = checked(api.fn.unit_division(...args), api.fn.review_unit_division(...args), 2);
    if (!route) return;
    const short = route === 2 ? smallDivRem(x,d) : undefined;
    if (short?.remainder) return;
    const q = short?.quotient ?? divideUnit(x,d);
    if (q === undefined) return;
    result.push(q);
  }
  return result;
}

export function unitPrimitive(row: bigint[]) {
  return rt.call(api => {
    const g = content(api,row);
    if (g === null) return;
    switch (finish(api,0,g)) {
      case 2: return row;
      case 3: return divideRow(api,row,g!);
    }
  });
}

// Normalize signs for the unsigned comparison ABI. The selected index
// is a native command; zero names the initial zero magnitude.
const magnitude = (x: bigint) => x < 0n ? -x : x;
function peak(api: KernelApi, xs: List) {
  const next = cursor(api,0,xs);
  let index = 0;
  for (;;) {
    const i = next(false), held = index ? magnitude(xs[index - 1]) : 0n;
    if (!i) return held;
    const order = optionalCompare(magnitude(xs[i - 1]), held);
    if (order === undefined) return;
    const args = [index, i, order + 1] as const;
    const id = checked(api.fn.unit_peak(...args), api.fn.review_unit_peak(...args), i);
    if (id !== index && id !== i) invalid();
    index = id;
  }
}

function below(api: KernelApi, a: bigint | undefined, b: bigint | undefined) {
  if (a === undefined || b === undefined) return;
  const order = optionalCompare(a,b);
  if (order === undefined) return;
  return checked(api.fn.unit_below(order + 1), api.fn.review_unit_below(order + 1), 1) === 1;
}

export function unitBlock(a: List, block: List | undefined, rhs: List | undefined) {
  return rt.call(api => {
    const both = !!block && !!rhs;
    const smaller = both && below(api, peak(api,block), peak(api,a));
    if (smaller === undefined) return;
    const fits = smaller && below(api, peak(api,rhs), 0x8000_0000_0000_0000n);
    if (fits === undefined) return;
    const args = [+both, +smaller, +fits] as const;
    return checked(api.fn.unit_choose(...args), api.fn.review_unit_choose(...args), 2) === 2;
  });
}

// Return null for a verified identity, undefined for a missing plan.
export function unitColumns(A: bigint[][], cost: bigint[]) {
  if (!A.length || A.length>24 || !cost.length || cost.length>32 || A.some(row=>row.length!==cost.length)) return;
  return rt.call(api => {
    const units: bigint[] = [];
    let price = 0n;
    for (let j=0;j<cost.length;j++) {
      const g = content(api,A.map(row=>row[j]));
      if (g === null) return;
      const unit = finish(api,1,g)===1 ? 1n : g!;
      units.push(unit);
      // Keep the original interleaving of column and price GCDs.
      const next = cursor(api,1,[unit],[cost[j]]);
      if (next(price===1n)) {
        const common = commonUnit(price,unit);
        if (common === null) return;
        price = finish(api,2,common)===1 ? 1n : common!;
        next(false);
      }
    }
    if (finish(api,2,price)===1) price = 1n;
    const reduced = cost.slice();
    for (let j=0;j<cost.length;j++) {
      const c = cost[j], g = units[j];
      const args = [+(c !== 0n), +(g !== 0n)] as const;
      const code = checked(api.fn.unit_column(...args), api.fn.review_unit_column(...args), 4);
      switch (code) {
        case 1: units[j]=1n; break;
        case 2: break;
        case 3: units[j]=price; break;
        case 4: {
          const ratio = divideUnit(g,price);
          if (ratio === undefined) return;
          const split = commonUnit(ratio,c);
          if (split === null) return;
          const h = finish(api,1,split)===1 ? 1n : split!;
          const scale = optionalMultiply(price,h);
          if (scale === undefined) return;
          units[j] = scale;
          const value = divideUnit(c,h);
          if (value === undefined) return;
          reduced[j] = value;
          break;
        }
      }
    }
    const changed = cursor(api,2,units,units);
    if (!changed(false)) return null;
    changed(true);
    const table: bigint[][] = [];
    for (const row of A) {
      const scaled = divideRow(api,row,units);
      if (!scaled) return;
      table.push(scaled);
    }
    return {A:table, cost:reduced, units};
  });
}

export function unitRay(ray: List, units: List, fits: (x: bigint) => boolean) {
  if (ray.length !== units.length || units.some(u=>u<=0n)) return;
  return rt.call(api => {
    const next = cursor(api,2,ray,units);
    let common = 1n;
    for (;;) {
      const k = next(false);
      if (!k) break;
      const u = units[k-1];
      const g = orderedGcd(common,u,'unit');
      if (g === null) return;
      if (!finish(api,3,g)) return;
      const scale = divideUnit(u,g!);
      if (scale === undefined) return;
      const multiple = optionalMultiply(common,scale);
      if (multiple === undefined || !fits(multiple)) return;
      common = multiple;
    }
    const result = ray.slice();
    const active = cursor(api,0,ray);
    for (;;) {
      const index = active(false);
      if (!index) break;
      const j = index - 1;
      const scale = divideUnit(common,units[j]);
      if (scale === undefined) return;
      const value = optionalMultiply(ray[j],scale);
      if (value === undefined) return;
      result[j] = value;
    }
    return result.every(fits) ? result : undefined;
  });
}

// Unlike a pivot unit, reducing the equality witness is optional.
// A spent source-gcd allowance leaves its original scale intact. Missing
// evidence never authorizes a divisor or a normalized vector.
export function unitEquality(weights: bigint[]) {
  return rt.call(api => {
    const g = content(api,weights);
    if (g === null) return;
    const factor = finish(api,1,g) === 1 ? 1n : g;
    switch (finish(api,0,factor)) {
      case 2: return weights;
      case 3: return divideRow(api,weights,factor!);
    }
  });
}

// The machine chooses each arithmetic request and its exact debit.
// A cursor visits only nonzero prices. Both scans see the original
// order, and the second starts only after completing the first.
export function unitPriceWeights(weights: List, units: List, debit: (value: bigint) => boolean) {
  if (weights.length !== units.length || weights.length > 262144) return;
  return rt.call(api => {
    const prices = weights.slice(), scales = units.slice(), out = prices.slice();
    const advance = (stage: number, fact: number) => {
      const code = api.fn.unit_price(stage, fact);
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 7
          || Object.is(code,-0) || api.fn.confirm_price(stage, fact, code) !== 1) invalid();
      return code;
    };
    let command = 1, common = 1n, k = 0, divisor = 0n;
    const next = cursor(api,0,prices);
    for (;;) {
      switch (command) {
        case 1: case 4:
          k = next(false);
          command = advance(command,k ? (scales[k-1] > 0n ? 2 : 1) : 0);
          break;
        case 2:
          command = advance(command, +!!remainderInteger(common,scales[k-1]));
          break;
        case 3: {
          const g = orderedGcd(common,scales[k-1],true);
          if (g === null) return;
          divisor = g ?? 0n;
          command = advance(command, +(divisor > 0n));
          break;
        }
        case 5:
          common = multiplyInteger(common,quotientInteger(scales[k-1],divisor));
          command = advance(command,+debit(common));
          break;
        case 6:
          out[k-1] = multiplyInteger(prices[k-1],quotientInteger(common,scales[k-1]));
          command = advance(command,+debit(out[k-1]));
          break;
        case 7:
          if (weights.length !== prices.length || units.length !== scales.length) return;
          for (let i=0;i<prices.length;i++)
            if (weights[i] !== prices[i] || units[i] !== scales[i]) return;
          return out;
        default: return;
      }
    }
  });
}

export function unitRetry(complete: boolean, prior: boolean) {
  return rt.call(({ fn }) => checked(fn.unit_retry(+complete, +prior), fn.review_unit_retry(+complete, +prior), 3));
}
