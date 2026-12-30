import * as exactInt from './replayInteger';
import { rationalGcd } from './replayRational';
import { wasm } from './stepgap.generated';
import { legacyCalculation, rattleOnly } from './execution';
import { limbAdd, limbSub } from './limbadd';
import { limbDivRem, limbExactDivide } from './limbdiv';
import { limbGcd } from './limbgcd';
import { limbMul } from './limbmul';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('stepgap',wasm);
const broad = runtime('stepgap.wide',wasm);
const narrow = 1n << 64n, wide = 1n << 4096n;
type Pair = readonly [bigint,bigint];
type Gap = {
  scale: bigint; required: bigint; step: bigint;
  remainder: bigint; lower: bigint; upper: bigint;
};

function snapshot(input: readonly Pair[], limit: bigint): Pair[] | undefined {
  if (!Array.isArray(input)) return;
  const size = input.length;
  if (size < 2 || size > 8193) return;
  const high = limit === narrow ? limit/2n : limit;
  const low = limit === narrow ? -high : 1n-high;
  const row: Pair[] = [];
  for (let i = 0; i < size; i++) {
    const pair = input[i];
    if (!Array.isArray(pair) || pair.length !== 2) return;
    const n = pair[0], d = pair[1];
    if (typeof n !== 'bigint' || typeof d !== 'bigint' ||
        n < low || n >= high || d <= 0n || d >= limit) return;
    row.push([n,d]);
  }
  return row;
}

// Only the explicit comparison mode keeps this independent oracle.
// The RHS participates in the common denominator, never in the GCD
// of the possible changes. No rounding is used to detect divisibility.
function comparison(row: Pair[], limit: bigint): Gap | undefined {
  let scale = 1n;
  for (const [,d] of row) {
    const g = rationalGcd(scale,d);
    if (!g) return;
    scale = exactInt.mul(exactInt.quot(scale, g), d);
    if (scale >= limit) return;
  }
  let required = 0n, step = 0n;
  for (let i = 0; i < row.length; i++) {
    const [n,d] = row[i];
    const amount = exactInt.mul(n < 0n ? -n : n, exactInt.quot(scale, d));
    if (amount >= limit) return;
    if (i === 0) required = amount;
    else {
      const g = rationalGcd(step,amount);
      if (g == null) return;
      step = g;
    }
  }
  if (step === 0n) return;
  const remainder = exactInt.rem(required, step), lower = exactInt.sub(required, remainder);
  const upper = remainder ? exactInt.add(lower, step) : lower;
  if (upper >= limit) return;
  return { scale, required, step, remainder, lower, upper };
}

type Receipt = { code: 1 | 2; plan: Gap };

function invalid(): never {
  throw new Error('Invalid step gap receipt');
}

// A single primitive per instruction. The second family checks the
// diagnostic limb result against an independently evaluated operation.
// limbDivRem already certifies both outputs by the product identity
// and the strict remainder bound, including an exact division.
function perform(op: number, a: bigint, b: bigint) {
  switch (op) {
    case 1: return rationalGcd(a,b);
    case 2: return exactInt.quot(a,b);
    case 3: return exactInt.mul(a,b);
    case 4: return exactInt.rem(a,b);
    case 5: return exactInt.sub(a,b);
    case 6: return exactInt.add(a,b);
    case 7: return a;
    case 8: {
      const g = limbGcd(a,b);
      if (g != null && g === rationalGcd(a,b)) return g;
      return;
    }
    case 9: {
      const n = limbMul(a,b);
      if (n != null && n === exactInt.mul(a,b)) return n;
      return;
    }
    case 10: return limbExactDivide(a,b);
    case 11: return limbDivRem(a,b)?.remainder;
    case 12: {
      const n = limbSub(a,b);
      if (n === exactInt.sub(a,b)) return n;
      return;
    }
    case 13: {
      const n = limbAdd(a,b);
      if (n === exactInt.add(a,b)) return n;
      return;
    }
    default: invalid();
  }
}

function field(x: unknown, bound: number): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < bound && !Object.is(x,-0);
}

// The controller owns both passes, every operand address, the original
// GCD order, all width cutoffs and the decision to publish. Only a
// reviewed transfer may read a register or invoke a limb operation.
function run({fn}: KernelApi, row: Pair[], kind: 0 | 1 | 2): Receipt | undefined {
  const count = row.length;
  const slots = Array<bigint>(11).fill(0n);
  slots[2] = 1n;
  let state = 0, index = 0, bits = 0, loaded = -1, fit = 0, unit = 0;
  // At most four commands per input per pass, then the two
  // neighbours and a final receipt. This is a structural bound.
  for (let left = 8*count + 3; left > 0; left--) {
    if (loaded !== index) {
      const [n,d] = row[index];
      slots[0] = n < 0n ? -n : n;
      slots[1] = d;
      fit = Number(BigInt.asIntN(64,n) === n) + Number(BigInt.asUintN(64,d) === d);
      unit = Number(d === 1n);
      loaded = index;
    }
    const same = Number(slots[1] === slots[2]);
    const command = fn.step_command(kind,state,index,count,fit,unit,same,bits);
    if (!Array.isArray(command) || command.length !== 3) invalid();
    const [op,next,cursor] = command;
    if (!field(op,65536) || !field(next,29) || !field(cursor,count) ||
        fn.review_step_command(kind,state,index,count,fit,unit,same,bits,op,next,cursor) !== 1) invalid();
    if (!op) return;
    if (op === 1 || op === 2) {
      const [,,scale,required,step,remainder,lower,upper] = slots;
      return {code:op,plan:{scale,required,step,remainder,lower,upper}};
    }
    if (op !== 3) {
      const dest = (op >>> 8) & 15;
      const a = slots[(op >>> 4) & 15], b = slots[op & 15];
      if (dest < 2 || dest >= slots.length || a === undefined || b === undefined) invalid();
      const result = perform(op >>> 12,a,b);
      if (result == null) return;
      if (typeof result !== 'bigint' || result < 0n) invalid();
      slots[dest] = result;
      bits = result ? result.toString(2).length : 0;
    }
    state = next;
    index = cursor;
  }
  invalid();
}

// The explicit exact API also returns divisible rows. Diagnostics can
// only publish a strict gap, and cannot use this API as a second attempt.
export function exactStepGapPlan(input: readonly Pair[]): Gap | undefined {
  const row = snapshot(input,wide);
  if (!row) return;
  return rattleOnly ? broad.call(api => run(api,row,1))?.plan : comparison(row,wide);
}

function compact(input: readonly Pair[]): Receipt | undefined {
  if (!rt.enabled) return;
  const row = snapshot(input,narrow);
  if (!row) return;
  return rt.call(api => {
    // Replay before entering the compact producer. Poison every answer
    // word, including zero and the duplicated divisible upper bound.
    const receipt = run(api,row,0);
    const check = receipt?.plan;
    const expected = check && [check.scale,check.required,check.step,check.remainder,check.lower,check.upper];
    const {fn,memory,workspace} = api;
    const size = 2*row.length;
    const {ptr,buffer} = workspace(8*(size+6));
    const data = new BigUint64Array(buffer,Number(ptr),size+6);
    for (let i = 0; i < row.length; i++) {
      data[2*i] = row[i][0];
      data[2*i+1] = row[i][1];
    }
    for (let i = 0; i < 6; i++) data[size+i] = expected ? expected[i]^1n : narrow-1n;
    const code = fn.step_gap(ptr,BigInt(row.length),ptr+BigInt(8*size),6n);
    const after = new BigUint64Array(memory.buffer,Number(ptr),size+6);
    for (let i = 0; i < row.length; i++) {
      if (BigInt.asIntN(64,after[2*i]) !== row[i][0] || after[2*i+1] !== row[i][1]) invalid();
    }
    if (!Object.is(code,receipt?.code ?? 0)) invalid();
    for (let i = 0; i < 6; i++) if (after[size+i] !== (expected ? expected[i] : narrow-1n)) invalid();
    if (!receipt) return;
    const [scale,required,step,remainder,lower,upper] = after.subarray(size);
    return { code:receipt.code, plan:{scale,required,step,remainder,lower,upper} };
  });
}

/** Signed RHS first, then signed rates for integral driver totals. */
export function stepGapPlan(input: readonly Pair[]): Gap | undefined {
  return compact(input)?.plan;
}

/** A failed compact call and a genuine width refusal both lead to the
 * independent diagnostic channel. Its program enforces actual widening. */
export function diagnosticStepGap(input: readonly Pair[]): Gap | undefined {
  // Both attempts use the same private signed pairs. A reentrant
  // caller cannot substitute a wide row after a compact refusal.
  const row = snapshot(input,wide);
  if (!row) return;
  const answer = compact(row);
  if (answer) return answer.code === 2 ? answer.plan : undefined;
  if (rattleOnly) return broad.call(api => run(api,row,2))?.plan;
  return legacyCalculation('diagnostics.stepGap', () => {
    const plan = comparison(row,wide);
    return plan?.remainder ? plan : undefined;
  });
}
