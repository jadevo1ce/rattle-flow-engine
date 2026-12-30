import type { Rational } from '../globalTypes';
import { isLegacySolveBlocked, rattleOnly } from './execution';
import { compareProducts } from './extendedInteger';
import { wasm } from './axisplan.generated';
import { runtime } from './runtime';

const rt = runtime('axisplan', wasm);
const valid = (x: Rational) =>
  x && typeof x.numerator === 'bigint' && typeof x.denominator === 'bigint' && x.denominator > 0n;

function compare(x: Rational, y: Rational) {
  if (rattleOnly) return compareProducts(x.numerator,y.denominator,y.numerator,x.denominator);
  const a = x.denominator === y.denominator ? x.numerator : x.numerator * y.denominator;
  const b = x.denominator === y.denominator ? y.numerator : y.numerator * x.denominator;
  return a < b ? -1 : a > b ? 1 : 0;
}

// Check the whole read-only input, including words after a decisive
// comparison. The call can grow memory and detach the original view.
function checkWords(memory: WebAssembly.Memory, ptr: bigint, expected: Uint32Array) {
  const actual = new Uint32Array(memory.buffer, Number(ptr), expected.length);
  for (let i = 0; i < expected.length; i++) {
    if (actual[i] !== expected[i]) throw new Error('Modified axisplan input');
  }
}

// A positive rank is at most 64. Only integer axes ignore the depth cap.
function priority(rows: Uint32Array, i: number, limit: number) {
  const rank = rows[3 * i + 2];
  if (!rank) return 0;
  if (rows[3 * i]) return 64 + rank;
  return rows[3 * i + 1] < limit ? rank : 0;
}

/**
 * Encode the exact order of widths independently of variable type and depth.
 * Rattle selects the first maximum among eligible axes. -1 means no split,
 * undefined lets the caller run its original short-circuiting selector.
 */
export function axisPlan(
  variables: readonly { integer?: boolean }[], depths: readonly number[], maxDepth: number,
  width: (i: number) => Rational,
): number | undefined {
  const n = variables.length;
  if (!rt.enabled || n > 64 || depths.length !== n || !Number.isInteger(maxDepth)
    || maxDepth < 0 || maxDepth > 40) return;
  const rows = new Uint32Array(3 * n);
  const order: (Rational & { i: number })[] = [];
  for (let i = 0; i < n; i++) {
    const v = variables[i], depth = depths[i];
    if (!v || (v.integer !== undefined && typeof v.integer !== 'boolean')
      || !Number.isInteger(depth) || depth < 0 || depth > 0xffff_ffff) return;
    rows[3 * i] = Number(v.integer === true);
    rows[3 * i + 1] = depth;
    let w: Rational;
    try { w = width(i); }
    catch (error) {
      if (isLegacySolveBlocked(error)) throw error;
      // The original scan may skip a continuous width that exceeds capacity.
      // Defer to that scan without disabling Wasm for subsequent calls.
      return;
    }
    if (!valid(w)) return;
    if (w.numerator > 0n) order.push({ i, numerator: w.numerator, denominator: w.denominator });
  }
  order.sort(compare);
  let rank = 0;
  for (let j = 0; j < order.length; j++) {
    if (j === 0 || compare(order[j - 1], order[j]) !== 0) rank++;
    rows[3 * order[j].i + 2] = rank;
  }
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(rows.byteLength);
    new Uint32Array(buffer, Number(ptr), rows.length).set(rows);
    const code = api.fn.select_axis(ptr, BigInt(n), maxDepth);
    checkWords(api.memory, ptr, rows);
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > n)
      throw new Error('Invalid select_axis result');
    const chosen = code - 1;
    const score = code === 0 ? 0 : priority(rows, chosen, maxDepth);
    if (code && !score) throw new Error('Ineligible select_axis result');
    for (let i = 0; i < n; i++) {
      const other = priority(rows, i, maxDepth);
      if (other > score || (other === score && i < chosen)) throw new Error('Inconsistent select_axis result');
    }
    return chosen;
  });
}

/** Compare minimization bounds in declared priority order. Ties visit left first. */
export function rightFirst(right: readonly Rational[], left: readonly Rational[]): boolean | undefined {
  const n = right.length;
  if (!rt.enabled || left.length !== n || n > 16) return;
  return rt.call(api => {
    const codes = new Uint32Array(n);
    let first = 0;
    for (let i = 0; i < n; i++) {
      if (!valid(right[i]) || !valid(left[i])) return;
      const sign = compare(right[i], left[i]);
      codes[i] = sign < 0 ? 1 : sign > 0 ? 2 : 0;
      first ||= codes[i];
    }
    const { ptr, buffer } = api.workspace(codes.byteLength);
    new Uint32Array(buffer, Number(ptr), n).set(codes);
    const code = api.fn.right_first(ptr, BigInt(n));
    checkWords(api.memory, ptr, codes);
    if (code !== Number(first === 1)) throw new Error('Inconsistent right_first result');
    return code === 1;
  });
}
