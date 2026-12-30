import type { Rational } from '../globalTypes';
import { wasm } from './lexplan.generated';
import { compareProducts } from './extendedInteger';
import { isLegacySolveBlocked, rattleOnly } from './execution';
import { runtime } from './runtime';

const rt = runtime('lexplan', wasm);
type Row = readonly [op: string, lowNumerator: bigint, highNumerator: bigint];
type Sign = -1 | 0 | 1;
type Decision = { feasible: boolean; order: Sign; take: boolean };
const sign = (x: bigint): Sign => x < 0n ? -1 : x > 0n ? 1 : 0;
const code = (direction: Sign) => direction < 0 ? 1 : direction > 0 ? 2 : 0;

// Choose the comparator once per realm. No arithmetic from the comparison
// harness belongs in the public runtime, even if the bundler inlines decision.
function referenceProductOrder(a: bigint, b: bigint, c: bigint, d: bigint): Sign {
  return b === d ? sign(a - c) : sign(a * b - c * d);
}
const productOrder = rattleOnly ? compareProducts : referenceProductOrder;

// One private snapshot, independent of the Wasm arena. Cover collection
// while reading arrays or fractions that can re-enter another lex helper.
const packet = new Uint8Array(512 + 16);
const views = new WeakMap<ArrayBuffer, { ptr: bigint; bytes: Uint8Array }>();
let active = false;
function collect(read: () => Decision | undefined): Decision | undefined {
  if (active || !rt.enabled) return;
  active = true;
  try {
    return read();
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return;
  } finally {
    active = false;
  }
}

function decide(n: number, m: number, present: boolean, feasible: boolean, first: Sign) {
  return rt.call(({ fn, workspace, memory }): Decision => {
    const size = n + m;
    const { ptr, buffer } = workspace(packet.length);
    let page = views.get(buffer);
    if (!page || page.ptr !== ptr || page.bytes.buffer !== buffer || page.bytes.length !== packet.length) {
      page = { ptr, bytes: new Uint8Array(buffer, Number(ptr), packet.length) };
      views.set(buffer, page);
    }
    const { bytes } = page;
    for (let i = 0; i < size; i++) bytes[i] = packet[i];
    const count = BigInt(n);
    const result = fn.decide(ptr, count, ptr + count, BigInt(m), +present);
    if (!Array.isArray(result) || result.length !== 3) throw new Error('Invalid lexplan tuple');
    const possible = result[0], direction = result[1], take = result[2];
    const current = memory.buffer;
    const input = current === buffer ? bytes : new Uint8Array(current, Number(ptr), size);
    for (let i = 0; i < size; i++) {
      if (input[i] !== packet[i]) throw new Error('Changed lexplan input');
    }
    if (!Object.is(possible, +feasible) || !Object.is(direction, code(first)) ||
        !Object.is(take, +(feasible && (!present || first < 0))))
      throw new Error('Inconsistent lexplan decision');
    return { feasible: possible === 1, order: direction === 1 ? -1 : direction === 2 ? 1 : 0, take: take === 1 };
  });
}

function writeRow(i: number, op: string, low: bigint, high: bigint): boolean | undefined {
  const relation = op === '=' ? 0 : op === '<=' ? 1 : op === '>=' ? 2 : -1;
  if (relation < 0 || typeof low !== 'bigint' || typeof high !== 'bigint') return;
  const lo = sign(low), hi = sign(high);
  if (lo > hi) return;
  packet[i] = relation * 9 + (lo + 1) * 3 + hi + 1;
  return (op === '>=' || lo <= 0) && (op === '<=' || hi >= 0);
}

/**
 * Endpoints may have different positive denominators. Only their signs
 * matter when testing a row against zero. Objective signs compare the
 * offered vector with the current one, in minimization priority order.
 */
export function lexBatch(rows: readonly Row[], signs: readonly number[], hasReference: boolean): Decision | undefined {
  return collect(() => {
    if (!Array.isArray(rows) || !Array.isArray(signs) || typeof hasReference !== 'boolean') return;
    const n = rows.length, m = signs.length;
    if (!Number.isInteger(n) || n < 0 || n > 512 || !Number.isInteger(m) || m < 0 || m > 16) return;
    let feasible = true;
    for (let i = 0; i < n; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length !== 3) return;
      const possible = writeRow(i, row[0], row[1], row[2]);
      if (possible === undefined) return;
      if (!possible) feasible = false;
    }
    let first: Sign = 0;
    for (let i = 0; i < m; i++) {
      const direction = signs[i];
      if (direction !== -1 && direction !== 0 && direction !== 1) return;
      if (!first && direction) first = direction;
      packet[n + i] = code(direction);
    }
    return decide(n, m, hasReference, feasible, first);
  });
}

export function lexPossible(lo: bigint, hi: bigint, op: string): boolean | undefined {
  // This hot single-row path reads primitives only. The runtime itself
  // guards the call, and active guards against nested input accessors.
  if (active || !rt.enabled) return;
  const possible = writeRow(0, op, lo, hi);
  if (possible === undefined) return;
  return decide(1, 0, false, possible, 0)?.feasible;
}

function decision(left: readonly Rational[], right: readonly Rational[] | undefined): Decision | undefined {
  return collect(() => {
    if (!Array.isArray(left)) return;
    const n = left.length;
    if (!Number.isInteger(n) || n < 0 || n > 16 ||
        (right !== undefined && (!Array.isArray(right) || right.length !== n))) return;
    let first: Sign = 0;
    for (let i = 0; i < n; i++) {
      const x: Rational = left[i];
      const a = x?.numerator, b = x?.denominator;
      if (typeof a !== 'bigint' || typeof b !== 'bigint' || b <= 0n) return;
      if (right !== undefined) {
        const y: Rational = right[i];
        const c = y?.numerator, d = y?.denominator;
        if (typeof c !== 'bigint' || typeof d !== 'bigint' || d <= 0n) return;
        const direction = productOrder(a, d, c, b);
        if (!first && direction) first = direction;
        packet[i] = code(direction);
      }
    }
    return decide(0, right === undefined ? 0 : n, right !== undefined, true, first);
  });
}

export function lexOrder(left: readonly Rational[], right: readonly Rational[]): Sign | undefined {
  if (right === undefined) return;
  return decision(left, right)?.order;
}

// Use the same strict improvement test for incumbent replacement, the
// minimum pending bound, a box's ability to improve and child ordering.
export function lexBetter(left: readonly Rational[], right?: readonly Rational[]): boolean | undefined {
  return decision(left, right)?.take;
}
