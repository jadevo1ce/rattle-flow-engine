import * as exactInt from './replayInteger';
import { wasm } from './polybox.generated';
import { runtime } from './runtime';

const rt = runtime('polybox', wasm);
const MAX_TERMS = 8192;
const ROW_WORDS = 6;
const DATA_WORDS = MAX_TERMS * ROW_WORDS;
const WORD = BigInt64Array.BYTES_PER_ELEMENT;
const LIMIT = 1n << 63n;
const MIN = -LIMIT;
const signed = (n: bigint) => typeof n === 'bigint' && n >= MIN && n < LIMIT;
const at = (xs: readonly bigint[], i: number) => i === -1 ? 1n : xs[i];

/**
 * Closed integer enclosure, accumulated in source order. A factor index of
 * -1 denotes one. Passing the same point for both endpoints evaluates the
 * original expression exactly. An unsupported input leaves the caller's
 * arbitrary-precision fallback in charge, including intermediate overflow.
 */
export function polynomialBounds(
  lo: readonly bigint[],
  hi: readonly bigint[],
  terms: readonly (readonly [bigint, number, number])[],
): readonly [bigint, bigint] | undefined {
  if (!rt.enabled || !Array.isArray(lo) || !Array.isArray(hi) || !Array.isArray(terms)
    || lo.length !== hi.length || terms.length > MAX_TERMS) return undefined;
  for (let i = 0; i < lo.length; i++) {
    if (!signed(lo[i]) || !signed(hi[i]) || lo[i] > hi[i]) return undefined;
  }
  return rt.call<readonly [bigint, bigint] | undefined>(api => {
    const { ptr, buffer } = api.workspace((DATA_WORDS + 2) * WORD);
    const rows = new BigInt64Array(buffer, Number(ptr), DATA_WORDS + 2);
    let lower = 0n, upper = 0n, fits = true;
    for (let t = 0; t < terms.length; t++) {
      const term = terms[t];
      if (!Array.isArray(term) || term.length !== 3) return undefined;
      const k = term[0], i = term[1], j = term[2];
      if (!signed(k) || !Number.isInteger(i) || i < -1 || i >= lo.length
        || !Number.isInteger(j) || j < -1 || j >= lo.length) return undefined;
      const a = at(lo,i), b = at(hi,i);
      const c = at(lo,j), d = at(hi,j);
      const p = ROW_WORDS * t;
      rows[p] = k;
      rows[p + 1] = a;
      rows[p + 2] = b;
      rows[p + 3] = c;
      rows[p + 4] = d;
      rows[p + 5] = i === j && i !== -1 ? 1n : 0n;

      // Compute both witnesses from the source before handing over memory.
      // The extrema bound all four products, including a square's mixed
      // corner whose magnitude is at most the larger endpoint square.
      if (!fits) continue;
      let left: bigint, right: bigint;
      if (i < 0) { left = c; right = d; }
      else if (j < 0) { left = a; right = b; }
      else if (a === b && c === d) left = right = exactInt.mul(a, c);
      else if (i === j) {
        const aa = exactInt.mul(a, a), bb = exactInt.mul(b, b);
        left = a >= 0n ? aa : b <= 0n ? bb : 0n;
        right = aa > bb ? aa : bb;
      } else {
        const ac = exactInt.mul(a, c), ad = exactInt.mul(a, d), bc = exactInt.mul(b, c), bd = exactInt.mul(b, d);
        const l = ac < ad ? ac : ad, r = bc < bd ? bc : bd;
        const u = ac > ad ? ac : ad, v = bc > bd ? bc : bd;
        left = l < r ? l : r;
        right = u > v ? u : v;
      }
      // A zero coefficient or later cancellation cannot erase a checked
      // product or prefix overflow in the kernel's source-order contract.
      const negative = k < 0n;
      const low = exactInt.mul(k, negative ? right : left);
      const high = left === right ? low : exactInt.mul(k, negative ? left : right);
      lower = exactInt.add(lower, low);
      upper = exactInt.add(upper, high);
      fits = left >= MIN && right < LIMIT && low >= MIN && high < LIMIT && lower >= MIN && upper < LIMIT;
    }
    const out = ptr + BigInt(DATA_WORDS * WORD);
    // Neither untouched word can agree with the independently computed endpoint.
    rows[DATA_WORDS] = ~lower;
    rows[DATA_WORDS + 1] = ~upper;
    const status = api.fn.bounds(ptr, BigInt(terms.length), out);
    if (status === 0) return undefined;
    const result = rows.length ? rows : new BigInt64Array(api.memory.buffer, Number(ptr), DATA_WORDS + 2);
    const l = result[DATA_WORDS], h = result[DATA_WORDS + 1];
    if (status !== 1 || !fits || l !== lower || h !== upper)
      throw new Error('Invalid polybox receipt');
    return [l, h];
  });
}
