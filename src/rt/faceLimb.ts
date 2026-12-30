import { faceMeter } from './faceplan';
import { fitsLimbs } from './limbCodec';
import { batchExactDivide } from './limbdiv';
import { limbFuse } from './limbfuse';
import { orderedGcd } from './strictRational';
import { sturmWide } from './sturmwide';

type Basis = ReadonlyMap<number, readonly bigint[]>;
type Receipt = bigint[] | null | undefined;

// Undefined means no receipt. Null is a checked refusal of a width,
// Euclidean budget or work limit. Only the latter may commit a debit.
export function facePrimitive(values: bigint[]): Receipt {
  let g = 0n;
  for (const x of values) {
    if (!fitsLimbs(x)) return null;
    if (!x || g === 1n) continue;
    const d = orderedGcd(g, x);
    if (d === undefined) return null;
    if (!d) return;
    g = d;
  }
  if (g > 1n) {
    // 512 cells of 512 words fit a single 262144-word divide.
    for (let i = 0; i < values.length; i += 512) {
      const divided = batchExactDivide(values.slice(i, i + 512), g);
      if (!divided) return;
      for (let j = 0; j < divided.length; j++) values[i + j] = divided[j];
    }
  }
  return values;
}

const half = 1n << 8192n, negativeHalf = -half;

// A fused cancellation alone cannot justify two in-range products.
// Small factors give the bound immediately. For large factors require
// the signed product receipt before the difference can be used.
function productFits(a: bigint, b: bigint) {
  if (a > negativeHalf && a < half && b > negativeHalf && b < half) return true;
  const x = limbFuse(a, b, 0n, 0n);
  return x === undefined ? undefined : fitsLimbs(x);
}

// The two input blocks have equal length, hence sturm_wide has zero
// shift. Its 4096-bit inputs imply both products fit before cancellation.
// Beyond that kernel's capacity use separately checked scalar receipts.
// Both adapters verify every cell against the original signed operands.
export function faceDifference(
  left: bigint[], right: bigint[], scale: bigint, shift: bigint,
): Receipt {
  const diff = sturmWide(left, right, scale, shift);
  if (diff) return diff;
  const out: bigint[] = [];
  for (let k = 0; k < left.length; k++) {
    const a = productFits(left[k], scale);
    if (!a) return a === false ? null : undefined;
    const b = productFits(right[k], shift);
    if (!b) return b === false ? null : undefined;
    const z = limbFuse(left[k], scale, -right[k], shift);
    if (z === undefined) return;
    out.push(z);
  }
  return out;
}

// Physical order includes free columns before the pivot. The pivot
// itself is cleared in the source algorithm without either product.
function eliminate(
  values: bigint[], pivot: readonly bigint[], live: readonly number[],
  index: number, scale: bigint, shift: bigint,
): Receipt {
  values[index] = 0n;
  for (let i = 0; i < live.length; i += 16) {
    const left = values.slice(i, i + 16);
    const right = left.map((_, k) => i + k === index ? 0n : pivot[live[i + k]]);
    const diff = faceDifference(left, right, scale, shift);
    if (!diff) return diff;
    for (let k = 0; k < diff.length; k++) values[i + k] = diff[k];
  }
  return facePrimitive(values);
}

type Window = { before: number; steps: number; first?: ReturnType<typeof faceMeter> };

function reduce(
  row: bigint[], pinned: ReadonlySet<number>, live: readonly number[], basis: Basis, meter: Window,
): Receipt {
  const values: bigint[] = [];
  // Only the unpinned part participates in the ordered content fold.
  for (let j = 0; j < row.length; j++) if (!pinned.has(j)) {
    if (live[values.length] !== j || typeof row[j] !== 'bigint') return;
    values.push(row[j]);
  }
  if (values.length !== live.length) return;
  let changed = false;
  for (let i = 0; i < live.length; i++) {
    const d = values[i], j = live[i];
    if (!d) continue;
    const p = basis.get(j);
    if (!p) continue;
    if (p.length !== row.length || !(p[j] > 0n)) return;
    for (const k of pinned) if (p[k] !== 0n) return;
    const g = orderedGcd(p[j], d);
    if (g === undefined) return null;
    if (!g) return;
    // A rejected gcd precedes the debit. One grant covers all remaining
    // pivots of this row, including newly reached or cancelled columns.
    if (!meter.first) {
      meter.first = faceMeter(row.length,meter.before,1,1,true);
      if (!meter.first) return;
    }
    if (++meter.steps > meter.first.quota) return null;
    const factors = batchExactDivide([p[j], d], g);
    if (!factors) return;
    const next = eliminate(values, p, live, i, factors[0], factors[1]);
    if (!next) return next;
    if (next[i] !== 0n) return;
    changed = true;
  }
  // The last elimination already certified primitive content.
  return changed ? values : facePrimitive(values);
}

// All mutation before commit is confined to private columns and a
// private meter. An absent receipt cannot publish a partial result or
// consume any work. A proven limit consumes the original prefix only.
export function limbFaceRow(
  row: bigint[], pinned: ReadonlySet<number>, live: readonly number[], basis: Basis, counter: { work: number },
): boolean | undefined {
  const meter: Window = { before:counter.work, steps:0 };
  const out = reduce(row, pinned, live, basis, meter);
  if (out === undefined || counter.work !== meter.before) return;
  let total = meter.before;
  if (meter.first) {
    const bill = meter.steps === 1 ? meter.first : faceMeter(row.length,meter.before,1,meter.steps,true);
    if (!bill || counter.work !== meter.before || (bill.action !== 1 && out !== null)) return;
    total = bill.total;
  }
  if (out !== null) {
    for (let i = 0, j = 0; i < row.length; i++) row[i] = i === live[j] ? out[j++] : 0n;
  }
  counter.work = total;
  return out !== null;
}
