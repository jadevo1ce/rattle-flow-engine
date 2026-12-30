import type { SourceRational } from './exact/rational';
import { rationalParts } from './exact/rational';
import { solveGlobal, validModel } from './globalSolve';
import { addInteger, divideInteger, multiplyInteger } from './rt/extendedInteger';
import { rattleOnly } from './rt/execution';
import { withdrawalPoint } from './rt/loadplan';
import type { Constraint, Term, Variable } from './globalTypes';

// A failed optimization cannot justify omitting a physical equation.
// Keep this distinct from an inapplicable or provably empty withdrawal.
export class UnverifiedWithdrawal extends Error {}

// Preserve the comparison builds' arithmetic trace. In strict builds
// even short lanes and final coordinate quotients require a receipt.
const mul = rattleOnly ? multiplyInteger : (a: bigint, b: bigint) => a*b;

function upperBound(n: bigint, d: bigint) {
  if (!rattleOnly) return (n+d-1n)/d;
  const { quotient:floor, remainder } = divideInteger(n,d);
  return remainder ? addInteger(floor,1n) : floor;
}

/**
 * A closed withdrawal C has C = sum x_i and Q = sum d_i x_i. For an
 * ordinary pool try the no-spill domain first, exactly as in the material
 * planner. Positive d_i and Q (or their joint negatives) bound each x_i.
 * A direct fixed source is an equality. A metered inventory upstream can
 * retain its excess and is therefore only an upper bound.
 */
export type WithdrawalFeed = {
  intensity: SourceRational;
  supply?: SourceRational;
  mayRetain: boolean;
};

export function closedWithdrawal(feeds: WithdrawalFeed[], duty: SourceRational) {
  const q = rationalParts(duty);
  if (!q || q.numerator === 0n || feeds.length !== 2) return;
  const positive = q.numerator > 0n;
  const load = positive ? q.numerator : -q.numerator;
  const variables: Variable[] = [], rows: Constraint[] = [];
  const rates: [bigint,bigint][] = [];
  const supplies: [bigint, bigint][] = [];
  let fixed = 0;
  for (const [i, feed] of feeds.entries()) {
    const d = rationalParts(feed.intensity);
    if (!d) return;
    const k = positive ? d.numerator : -d.numerator;
    if (k <= 0n) return;
    // Both oriented inputs are positive. A nonzero remainder needs
    // one more unit of capacity, including for a sub-unit duty.
    const upper = upperBound(mul(load,d.denominator), mul(q.denominator,k));
    variables.push({ lo: 0n, hi: upper });
    rates.push([k, d.denominator]);
    if (!feed.supply) continue;
    const s = rationalParts(feed.supply);
    if (!s || s.numerator < 0n) return;
    supplies[i] = [s.numerator, s.denominator];
    if (!feed.mayRetain) fixed |= 1 << i;
    rows.push({ op: feed.mayRetain ? '<=' : '=',
      terms: [[s.denominator, i, -1], [-s.numerator, -1, -1]] });
  }
  const heat: Term[] = rates.map(([n],i) => [mul(mul(n,rates[1-i][1]),q.denominator), i, -1]);
  heat.push([-mul(mul(load,rates[0][1]),rates[1][1]), -1, -1]);
  rows.push({op:'=', terms:heat});
  // If both pump outputs are fixed, every solution with a spill at this
  // pool has effective flows x'_i=x_i*C/sum(x) within the same caps. Its
  // throughput C cannot beat this closed withdrawal maximum.
  const goal: Term[] = [[-1n,0,-1],[-1n,1,-1]];
  const model = { variables, constraints: rows, objectives: [goal] };
  if (!validModel(model)) return;

  // Clear the two inventory denominators too. Every lane is the product
  // of at most three validated integers, each strictly below 2^4096.
  const u = supplies[0]?.[1] ?? 1n, v = supplies[1]?.[1] ?? 1n;
  const scale = mul(u,v);
  const a = mul(heat[0][0],scale), b = mul(heat[1][0],scale), total = -mul(heat[2][0],scale);
  const ca = supplies[0] ? mul(mul(heat[0][0],supplies[0][0]),v) : total;
  const cb = supplies[1] ? mul(mul(heat[1][0],supplies[1][0]),u) : total;
  const checked = withdrawalPoint(a,b,total,ca,cb,fixed,{variables,supplies,heat});
  if (checked === null) return;
  if (checked) return checked;
  const solution = solveGlobal(model, {maxNodes:8, maxDepth:0});
  if (solution.status === 'infeasible') return;
  if (solution.status !== 'optimal' || !solution.point) throw new UnverifiedWithdrawal(solution.reason);
  return solution.point;
}
