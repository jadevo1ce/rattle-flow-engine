import * as exactInt from './replayInteger';
import { flowKernelEnabled } from '../flow-kernel';
import type { Rational, Term } from '../globalTypes';
import { fieldWide } from './fieldwide';
import { fixedSums } from './fixedplan';
import { limbFuse } from './limbfuse';
import { limbSign } from './limbadd';
import { rattleOnly } from './execution';
import { kernelFailureEpoch } from './runtime';
import { affinePlan } from './affinewide';
import { affineDeclined } from './affinewidePlan';

type Row = { a: bigint; b: bigint; c: bigint };
type Values = { numerators: bigint[]; denominator: bigint };
const capacity = 1 << 25;
const limit = 1n << 32768n;
const abs = (x: bigint) => x < 0n ? -x : x;
const word = (x: bigint) => typeof x === 'bigint' && x > -limit && x < limit;
const bits = (x: bigint) => abs(x).toString(2).length;
const words = (bits: number) => Math.ceil(bits / 32);

// One account for all candidates and all objective comparisons on the line.
// Exhaustion declines this reduction and cannot establish infeasibility.
export const lineBudget = () => ({ remaining: capacity });
type Budget = ReturnType<typeof lineBudget>;
function spend(budget: Budget, mode: number, n: number, a = 0, b = 0) {
  if (!budget) return false;
  const remaining = budget.remaining;
  const next = affinePlan.debit(mode,n,a,b,remaining);
  if (next === undefined || budget.remaining !== remaining) return false;
  budget.remaining = next;
  return true;
}

function debitFusion(a: bigint, b: bigint, c: bigint, d: bigint, budget: Budget) {
  // limb_fuse pads both products to the longer pair's total word count.
  return spend(budget, 3, 0, words(bits(a)) + words(bits(b)), words(bits(c)) + words(bits(d)));
}

function fused(a: bigint, b: bigint, c: bigint, d: bigint, budget: Budget) {
  if (!word(a) || !word(b) || !word(c) || !word(d)) return;
  if (debitFusion(a, b, c, d, budget)) return limbFuse(a, b, c, d);
}

/** Exact cross difference. Use the checked two-product export even for
 * opposite signs, so a missing comparison never becomes a tie. */
export function compareLine(x: Rational, y: Rational, budget: Budget): -1 | 0 | 1 | undefined {
  if (!flowKernelEnabled || !x || !y) return;
  const { numerator: a, denominator: b } = x, { numerator: c, denominator: d } = y;
  if (!word(a) || !word(c) || !word(b) || !word(d) || b <= 0n || d <= 0n) return;
  const epoch = kernelFailureEpoch();
  if (!debitFusion(a, d, -c, b, budget)) return;
  // Both receipts belong to this one debit. A nested evaluation must not
  // substitute a different pair or silently consume the rest of the account.
  const remaining = rattleOnly ? budget.remaining : 0;
  const intact = () => x.numerator === a && x.denominator === b && y.numerator === c && y.denominator === d
    && (!rattleOnly || (budget.remaining === remaining && kernelFailureEpoch() === epoch));
  const delta = limbFuse(a, d, -c, b);
  if (delta === undefined || !intact()) return;
  if (!rattleOnly) return delta < 0n ? -1 : delta > 0n ? 1 : 0;
  const order = limbSign(delta);
  if (order !== undefined && intact()) return order;
}

function narrow(rows: readonly Row[], n: bigint, d: bigint, budget: Budget): Values | undefined {
  // Three terms per numerator, plus d². Both the fold and its reverse
  // confirmation use checked signed 64-bit arithmetic.
  if (!spend(budget, 1, rows.length)) return;
  const terms: Term[] = [], slots: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    const { a, b, c } = rows[i];
    terms.push([a,0,0], [b,0,1], [c,1,1]);
    slots.push(i,i,i);
  }
  terms.push([1n,1,1]);
  slots.push(rows.length);
  const sums = fixedSums([1n,n,d], terms, slots, rows.length + 1);
  if (sums) return { denominator: sums.pop()!, numerators: sums };
}

function batched(rows: readonly Row[], n: bigint, d: bigint,
    firstWidth: number, secondWidth: number, budget: Budget): Values | undefined {
  const signed = (x: bigint) => !n ? 0n : n < 0n ? -x : x;
  const scale = n ? abs(n) : 1n;
  const numerators: bigint[] = [];
  let denominator = 0n;
  for (let i = 0; i < rows.length; i += 256) {
    const block = rows.slice(i, i + 256), k = block.length;
    // fieldWide(p,u,q,v) returns p*v+q*u with trailing zeroes removed.
    // First compute a*n+b*d, c*d and d². Then multiply by n and d.
    if (!spend(budget, 2, k, firstWidth, secondWidth)) return;
    const p = block.map(row => row.b).concat(block.map(row => row.c), d);
    const first = fieldWide(p, scale, block.map(row => signed(row.a)), d);
    if (!first || first.p.length !== 2*k+1) return;
    denominator = first.p[2*k];
    if (denominator !== exactInt.mul(d, d)) return;
    const second = fieldWide(first.p.slice(k, 2*k), scale, first.p.slice(0,k).map(signed), d);
    if (!second) return;
    for (let j = 0; j < k; j++) numerators.push(second.p[j] ?? 0n);
  }
  return { numerators, denominator };
}

function large(rows: readonly Row[], n: bigint, d: bigint, budget: Budget): Values | undefined {
  const denominator = fused(d,d,0n,0n,budget);
  if (denominator === undefined) return;
  const numerators: bigint[] = [];
  for (const { a,b,c } of rows) {
    const h = fused(a,n,b,d,budget);
    if (h === undefined) return;
    const value = fused(h,n,c,denominator,budget);
    if (value === undefined) return;
    numerators.push(value);
  }
  return { numerators, denominator };
}

/** Evaluate up to 512 constraints, 128 box faces and 16 objectives at
 * t=n/d. Return the unreduced common denominator and every signed
 * numerator. Only a checked complete packet may enter the line planner. */
export function evaluateLine(input: readonly Row[], t: Rational, budget: Budget): Values | undefined {
  if (!flowKernelEnabled || !t || !Array.isArray(input) || input.length > 656) return;
  const { numerator: n, denominator: d } = t;
  if (!word(n) || !word(d) || d <= 0n) return;
  let peak = 0n;
  const rows: Row[] = [];
  for (let i = 0, count = input.length; i < count; i++) {
    const row = input[i];
    if (!row) return;
    const { a, b, c } = row;
    if (!word(a) || !word(b) || !word(c)) return;
    rows.push({ a, b, c });
    if (abs(a) > peak) peak = abs(a);
    if (abs(b) > peak) peak = abs(b);
    if (abs(c) > peak) peak = abs(c);
  }
  const coeff = bits(peak), point = Math.max(bits(n),bits(d));
  const shape = affinePlan.layout(rows.length,coeff,point);
  if (!shape) return;
  const [mode,w,h] = shape;
  const values = mode === 1 ? narrow(rows,n,d,budget)
    : mode === 2 ? batched(rows,n,d,w,h,budget)
    : mode === 3 ? large(rows,n,d,budget) : undefined;
  if (!values || values.denominator !== exactInt.mul(d, d) || values.numerators.length !== rows.length
    || input.length !== rows.length || t.numerator !== n || t.denominator !== d) return;
  // Independent original-polynomial replay, including zero and cancelled
  // rows. A corrupted coefficient must never make a candidate infeasible.
  try {
    for (let i = 0; i < rows.length; i++) {
      const { a,b,c } = rows[i], row = input[i];
      if (!row || row.a !== a || row.b !== b || row.c !== c
        || values.numerators[i] !== affinePlan.execute('expanded',a,b,c,n,d,values.denominator)[3]) return;
    }
  } catch (error) {
    if (error !== affineDeclined) throw error;
    return;
  }
  return values;
}
