import { wasm } from './countgap.generated';
import { runtime } from './runtime';
import { compareInteger, multiplyInteger } from './compactInteger';
import { limbCross } from './limbcross';
import { roundRatio } from './limbdiv';
import { wideGapReceipt } from './rankdiag';

const rt = runtime('countgap', wasm);
const limit = 1n << 64n;

type Counts = { code: 1 | 2 | 3; minimum: bigint; maximum: bigint };

function valid(p: bigint, q: bigint, r: bigint, s: bigint) {
  return typeof p === 'bigint' && typeof q === 'bigint' && typeof r === 'bigint' && typeof s === 'bigint'
    && p >= 0n && q > 0n && r >= 0n && s > 0n;
}

// 1 disjoint even for real counts, 2 contains an integer, 3 integer gap.
export function exactCountGap(p: bigint, q: bigint, r: bigint, s: bigint): Counts | undefined {
  if (!valid(p,q,r,s)) return;
  const minimum = (p+q-1n)/q, maximum = r/s;
  return {code:p*s > r*q ? 1 : minimum <= maximum ? 2 : 3, minimum, maximum};
}

function unsigned(x: unknown) {
  if (typeof x !== 'bigint' || BigInt.asIntN(64,x) !== x) throw new Error('Invalid count_gap word');
  return BigInt.asUintN(64,x);
}

/** The exact interval is [p/q, r/s]. Check the returned integer bounds
 * by multiplication, including the predecessor and successor. */
export function countGapPlan(p: bigint, q: bigint, r: bigint, s: bigint): Counts | undefined {
  if (!rt.enabled || !valid(p,q,r,s) || p >= limit || q >= limit || r >= limit || s >= limit) return;
  return rt.call(({fn}): Counts | undefined => {
    const out = fn.count_gap(p,q,r,s);
    if (!Array.isArray(out) || out.length !== 3) throw new Error('Invalid count_gap result');
    const code = out[0], minimum = unsigned(out[1]), maximum = unsigned(out[2]);
    if (code === 0 && !minimum && !maximum) return;
    if ((code !== 1 && code !== 2 && code !== 3) || fn.verify_gap(p,q,r,s,code,minimum,maximum) !== 1) {
      throw new Error('Invalid count_gap certificate');
    }
    return {code,minimum,maximum};
  });
}

// Authored decimals can exceed count_gap's u64 inputs even at a small
// displayed count. Require a real interval plus two verified integer cuts.
export function wideCountGap(p: bigint, q: bigint, r: bigint, s: bigint): Counts | undefined {
  if (!valid(p,q,r,s) || (p < limit && q < limit && r < limit && s < limit)) return;
  const order = limbCross(p,s,r,q);
  if (order == null) return;
  const checked = compareInteger(multiplyInteger(p,s),multiplyInteger(r,q));
  const minimum = roundRatio(p,q,'ceil'), maximum = roundRatio(r,s,'floor');
  if (minimum == null || maximum == null || !wideGapReceipt(order,checked,minimum,maximum)) return;
  return {code:3, minimum, maximum};
}
