import { denseFee, quoteCharge } from './certcontrol';
import { wordCheck } from './wordcheck';
// Large mixed certificates can exceed the i64 elimination range even with
// only two live entries per row. Keep the wide-integer path sparse. As for
// the Wasm solver, the caller must check every original equation afterwards.
import { legacyCalculation, rattleOnly, scopeToken } from './execution';
import { op } from './sparseTape';
import { checkedBasis, type BasisEntries } from './exactbasis';
import { rationalGcd } from './replayRational';
import { wideMulSub } from './wide';
import { checkedLimbFuse, limbFuse } from './limbfuse';
import { limbMul } from './limbmul';
import { limbSub } from './limbadd';
import { orderedGcd } from './strictRational';
import { certificateDivide } from './widediv';
import { multiplyInteger, subtractInteger } from './extendedInteger';
import { withSparsePlan, type SparsePlan } from './sparseplan';
import { kernelFailureEpoch } from './runtime';
import { sparseWide } from './sparsewide';
import { replaySparseSystem } from './sparsecheck';

// The compatibility route stages only genuinely wide two-product updates.
const WIDE_MIN = 1n << 255n;
const WIDE_NEGATIVE = -WIDE_MIN;
const FACTOR_LIMIT = 1n << 8192n;
const FACTOR_LOWER = -FACTOR_LIMIT;
const PRODUCT_LIMIT = FACTOR_LIMIT * FACTOR_LIMIT;
const PRODUCT_LOWER = -PRODUCT_LIMIT;
const LONG_LIMIT = 1n << (16384n - 255n);
const LONG_LOWER = -LONG_LIMIT;
const DIVIDE_MIN = 1n << 256n;
const DIVIDE_NEGATIVE = -DIVIDE_MIN;
const wide = (x: bigint) => x >= WIDE_MIN || x <= WIDE_NEGATIVE;
const safeFactor = (x: bigint) => FACTOR_LOWER < x && x < FACTOR_LIMIT;
const narrowProduct = (x: bigint, y: bigint) =>
  (!wide(x) && y > LONG_LOWER && y < LONG_LIMIT) || (!wide(y) && x > LONG_LOWER && x < LONG_LIMIT);

// One ordered kernel request, including the terminal check. Decline
// the optional tape as a whole if its independent witness is missing.
function tapeGcd(x: bigint, y: bigint) {
  return rattleOnly ? orderedGcd(x, y, 'unit') ?? undefined : rationalGcd(x, y);
}

// Keep the kernel value only after replay against the private operands.
function product(a: bigint, b: bigint) {
  if (!rattleOnly) return multiplyInteger(a, b);
  if (!a || !b) return 0n;
  if (a === 1n) return b;
  if (b === 1n) return a;
  const result = limbMul(a, b);
  if (result !== undefined && wordCheck(a,b,0n,0n,result) === true) return result;
}

function difference(a: bigint, b: bigint) {
  if (!rattleOnly) return subtractInteger(a, b);
  if (!b) return a;
  const result = limbSub(a, b);
  if (result !== undefined && wordCheck(a,1n,b,-1n,result) === true) return result;
}

// Divisors are signed gcds or previously checked positive units.
function divideByGcd(n: bigint, d: bigint): bigint | undefined {
  if (d === 1n) return n;
  if (d === -1n) return -n;
  if (n === d) return 1n;
  if (n === -d) return -1n;
  if (rattleOnly) return certificateDivide(n, d);
  // Compatibility callers may also use wider limits than the certificate.
  if (n > DIVIDE_NEGATIVE && n < DIVIDE_MIN) return n / d;
  if (n <= PRODUCT_LOWER || n >= PRODUCT_LIMIT) return n / d;
  // Dyadic rows often share whole zero words. Since d divides n, removing
  // the lowest set bit's power of two from both is exact for either sign.
  if ((d & 0xffff_ffffn) === 0n) {
    const shift = BigInt((d & -d).toString(2).length - 1);
    d >>= shift;
    n >>= shift;
    if (d === 1n) return n;
    if (d === -1n) return -n;
  }
  return certificateDivide(n, d);
}

export function sparseBasis(
  matrix: bigint[][], rhs: bigint[], limit: bigint,
): { numerators: bigint[]; denominator: bigint } | undefined {
  const n = matrix.length;
  if (rhs.length !== n || matrix.some(row => row.length !== n)) return;
  if (!n) return { numerators: [], denominator: 1n };
  return withSparsePlan(n, plan => eliminate(matrix, rhs, limit, plan));
}

// Retain at most two checked systems from the immediately preceding LP.
// Keys are owner-private and are closed on exit or reentry. Neither a
// candidate nor the contents of a caller's budget can grant a receipt.
type Slot = { entries: BasisEntries; rhs: bigint[]; answer: NonNullable<ReturnType<typeof sparseWide>> };
type Window = { slots: Slot[]; owner?: symbol; generation?: symbol; epoch: number; next: number };
const windows = new WeakMap<object, Window>();
const stageLimit = 1n << 16384n;
function valid(w: Window) {
  return w.next >= 0 && w.owner === scopeToken() && w.epoch === kernelFailureEpoch();
}
function reset(w: Window) {
  w.next = -1;
  w.generation = undefined;
  w.slots.length = 0;
}
export function sparseStages() {
  const w: Window = { slots: [], epoch: -1, next: -1 };
  const token = {
    clear() { reset(w); },
    begin() {
      const owner = scopeToken(), epoch = kernelFailureEpoch();
      if (w.next >= 0 || !owner || owner !== w.owner || epoch !== w.epoch) reset(w);
      w.owner = owner;
      w.epoch = epoch;
      w.generation = owner ? Symbol() : undefined;
      w.next = owner ? 0 : -1;
    },
    end(complete: boolean) {
      if (!complete || !valid(w)) reset(w);
      else { w.slots.length = w.next; w.next = -1; w.generation = undefined; }
    },
  };
  windows.set(token, w);
  return token;
}
export type SparseStage = ReturnType<typeof sparseStages>;

// Numeric LP stages have no ordered stage handle. Their fully charged
// mixed solves can nevertheless revisit an identical integer system.
// Keep only independently accepted answers and private input snapshots.
type History = { owner: symbol; epoch: number; slots: Slot[] };
let history: History | undefined, active = false;
const upper = 1n << 127n, lower = -upper;
const fits = (x: bigint) => x >= lower && x < upper;
const copy = (x: Slot['answer']) => ({ denominator: x.denominator, numerators: x.numerators.slice() });

function revisit(entries: BasisEntries, rhs: bigint[], owner: symbol, epoch: number,
  budget: { operations: number; exhausted?: boolean }, paid: number) {
  if (active) {
    history = undefined;
    return sparseWide(entries, rhs, stageLimit);
  }
  if (history?.owner !== owner || history.epoch !== epoch) history = { owner, epoch, slots: [] };
  const current = history, { slots } = current;
  const intact = () => history === current && scopeToken() === owner && kernelFailureEpoch() === epoch &&
    !budget.exhausted && budget.operations === paid;
  active = true;
  try {
    const system = { entries, rhs };
    for (const old of slots) {
      if (old.rhs.length !== rhs.length || old.entries.index.length !== entries.index.length) continue;
      if (replaySparseSystem(old, system) && intact()) return copy(old.answer);
      if (!intact()) break;
    }
    const answer = sparseWide(entries, rhs, stageLimit);
    if (answer && intact() && rhs.every(fits) && entries.values.every(fits)) {
      if (slots.length === 16) slots.shift();
      slots.push({ entries, rhs, answer: copy(answer) });
    }
    return answer;
  } finally {
    active = false;
  }
}

// Keep the support private and bound to this system. Only run the fallback
// after the caller has charged it. A bad frame retries from the same values.
export function prepareSparseBasis(
  matrix: bigint[][], rhs: bigint[], limit: bigint,
  budget: { operations: number; exhausted?: boolean }, maxOperations: number, stage?: SparseStage,
) {
  // A deferred consumer belongs to this invocation of begin(), not to
  // the reusable handle. Snapshot it before reading any caller data.
  const window = stage && windows.get(stage);
  const generation = window?.generation;
  const n = matrix.length;
  if (n < 12 || rhs.length !== n) return;
  const target = new Array<bigint>(n);
  for (let i = 0; i < n; i++) target[i] = rhs[i];
  // A nested call cannot benefit from the enclosing comparison or
  // re-enable it when returning to the same scope.
  if (active) history = undefined;
  const token = rattleOnly && !stage && n <= 24 && limit === stageLimit && scopeToken();
  const start = token ? budget.operations : -1;
  const epoch = token ? kernelFailureEpoch() : -1;
  const i = window && generation && window.generation === generation && valid(window) &&
    window.next < 2 && limit === stageLimit && n <= 96
    ? window.next++ : -1;
  const old = window && i >= 0 && i < window.slots.length && Object.hasOwn(window.slots, i) ? window.slots[i] : undefined;
  const check = checkedBasis(matrix, target, limit, budget, maxOperations, old);
  // A reentrant stage (or another kernel failure) inside the optional
  // comparison revokes its grant before even the narrow probe is skipped.
  const matched = old && window && check && 'entries' in check && Object.hasOwn(check, 'replayed') && check.replayed;
  const prepared = matched && window && (window.generation !== generation || !valid(window))
    ? checkedBasis(matrix, target, limit, budget, maxOperations) : check;
  if (!prepared || 'exact' in prepared) {
    if (window && i !== -1 && window.generation === generation) reset(window);
    return prepared;
  }
  const { entries } = prepared;
  return {
    sparse: (receipt?: { checked: ReturnType<typeof sparseWide> }) => {
      if (receipt && matched && prepared === check && old && window && window.generation === generation && valid(window)) {
        return receipt.checked = { denominator: old.answer.denominator, numerators: old.answer.numerators.slice() };
      }
      // The caller has already paid dense elimination. Never reuse a
      // solution if the original full verification would only fit partly.
      const paid = token && Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(maxOperations) && maxOperations >= 0
        ? quoteCharge(start, maxOperations, denseFee(n))?.total : undefined;
      const verified = token && receipt && entries.index.length <= 96 &&
        !budget.exhausted && paid !== undefined && budget.operations === paid &&
        quoteCharge(paid, maxOperations, n, n)?.funded && token === scopeToken() && epoch === kernelFailureEpoch()
        ? revisit(entries, target, token, epoch, budget, paid)
        : sparseWide(entries, target, limit);
      if (receipt) receipt.checked = verified;
      if (window && i !== -1 && window.generation === generation) {
        if (receipt && verified && valid(window) && 2 + 3 * (n + entries.index.length) <= 4096) {
          // checkedBasis owns these entries and the RHS is our private
          // snapshot. Preserve a separate copy of the verified answer.
          window.slots[i] = { entries, rhs: target,
            answer: { denominator: verified.denominator, numerators: verified.numerators.slice() } };
        } else reset(window);
      }
      return verified ?? withSparsePlan(n, plan => eliminate(matrix, target, limit, plan, entries));
    },
  };
}

// A single primitive shared by the signed cross instructions and the
// disabled-kernel path. Each product must fit before cancellation.
function cross(u: bigint, x: bigint, v: bigint, y: bigint, limit: bigint, lower: bigint, canFuse: boolean) {
  let cell: bigint | undefined;
  if (rattleOnly) {
    // limbFuse replays the difference. Fuse only when the two product
    // bounds follow separately, even if the difference would be small.
    if (x && y && canFuse && safeFactor(x) && safeFactor(y) && safeFactor(u) && safeFactor(v)) {
      cell = limbFuse(u, x, -v, y);
    }
  } else if (!y) cell = multiplyInteger(u, x);
  else if (!x) cell = -multiplyInteger(v, y);
  else if (canFuse && (wide(x) || wide(y) || wide(u) || wide(v))) {
    if (safeFactor(x) && safeFactor(y) && safeFactor(u) && safeFactor(v)) {
      cell = wideMulSub(u, x, v, y);
    } else if (narrowProduct(u, x) && narrowProduct(v, y)) {
      cell = checkedLimbFuse(u, x, v, y, true);
    }
  }
  if (cell === undefined) {
    // An unavailable fused result may still be checked in separate steps.
    const a = product(u, x);
    if (a === undefined || a <= lower || a >= limit) return;
    const b = product(v, y);
    if (b === undefined || b <= lower || b >= limit) return;
    cell = difference(a, b);
  }
  if (cell !== undefined && cell > lower && cell < limit) return cell;
}

// Interpret only the checked program. Arithmetic refusals are final for
// this charged solve. An invalid frame instead drops the entire private
// register file in withSparsePlan, before any answer can escape.
function execute(rows: bigint[][], limit: bigint, plan: SparsePlan, program: NonNullable<SparsePlan['program']>) {
  const n = rows.length, { masks, widths, words } = plan;
  const lower = -limit, canFuse = limit >= PRODUCT_LIMIT;
  const numerators = new Array<bigint>(n).fill(0n);
  const units = new Array<bigint>(n).fill(1n);
  let i = 0, j = 0, u = 0n, v = 0n, value = 0n, peak = 0n, denominator = 1n;
  let tape = program(0), pc = 0;
  while (tape) {
    const code = tape[pc++], k = code & 1023;
    switch (code - k) {
      case op.swap: {
        if (j === k) break;
        [rows[j], rows[k]] = [rows[k], rows[j]];
        [widths[j], widths[k]] = [widths[k], widths[j]];
        for (let w = 0; w < words; w++) {
          const a = j * words + w, b = k * words + w, tmp = masks[a];
          masks[a] = masks[b];
          masks[b] = tmp;
        }
        break;
      }
      case op.ratio: {
        i = k;
        const p = rows[j][j], f = rows[i][j], common = tapeGcd(p, f);
        if (!common) return;
        const left = divideByGcd(p, common), right = divideByGcd(f, common);
        if (left === undefined || right === undefined) return;
        u = left;
        v = right;
        rows[i][j] = 0n;
        widths[i] = 0;
        masks.fill(0, i * words, (i + 1) * words);
        break;
      }
      case op.cross: {
        const cell = cross(u, rows[i][k], v, rows[j][k], limit, lower, canFuse);
        if (cell === undefined) return;
        rows[i][k] = cell;
        if (cell) {
          widths[i]++;
          masks[i * words + (k >>> 5)] |= 1 << (k & 31);
        }
        break;
      }
      case op.seed: {
        i = k;
        const seed = product(rows[i][n], denominator);
        if (seed === undefined || seed <= lower || seed >= limit) return;
        value = seed;
        break;
      }
      case op.sync: {
        // A register stores x / units[k]. The new unit is an exact
        // multiple of the old one. The intervening positive factors
        // have already been checked against the peak at each change.
        if (!numerators[k] || units[k] === denominator) break;
        const scale = divideByGcd(denominator, units[k]);
        if (scale === undefined) return;
        const next = product(numerators[k], scale);
        if (next === undefined || next <= lower || next >= limit) return;
        numerators[k] = next;
        units[k] = denominator;
        break;
      }
      case op.sub: {
        if (!numerators[k]) break;
        const term = product(rows[i][k], numerators[k]);
        if (term === undefined || term <= lower || term >= limit) return;
        const next = difference(value, term);
        if (next === undefined || next <= lower || next >= limit) return;
        value = next;
        break;
      }
      case op.reduce: {
        // The zero fraction is already 0/1. Nonzero fractions use the
        // historical gcd operand order, including the 4096th check.
        if (!value) { u = 1n; v = 1n; break; }
        const diagonal = rows[k][k], common = tapeGcd(value, diagonal);
        if (!common) return;
        const divisor = diagonal < 0n ? -common : common;
        const factor = divideByGcd(diagonal, divisor);
        if (factor === undefined || factor < 1n) return;
        u = factor;
        v = divisor;
        break;
      }
      case op.denominator: {
        if (u === 1n) break;
        const next = product(denominator, u);
        if (next === undefined || next >= limit) return;
        denominator = next;
        break;
      }
      case op.peak: {
        if (u === 1n) break;
        const next = product(peak, u);
        if (next === undefined || next >= limit) return;
        peak = next;
        break;
      }
      case op.store: {
        const stored = divideByGcd(value, v);
        if (stored === undefined) return;
        numerators[k] = stored;
        units[k] = denominator;
        const magnitude = stored < 0n ? -stored : stored;
        if (magnitude > peak) peak = magnitude;
        break;
      }
      case op.next:
        j = k;
        tape = program(j);
        pc = 0;
        break;
      case op.done:
        return { numerators, denominator };
      default:
        throw new Error('Invalid sparse arithmetic opcode');
    }
  }
}

function eliminate(
  matrix: bigint[][], rhs: bigint[], limit: bigint, plan: SparsePlan, entries?: BasisEntries,
) {
  const n = rhs.length, { words, masks, widths } = plan;
  const rows = new Array<bigint[]>(n);
  if (entries) {
    const { index, end, values } = entries;
    for (let i = 0, at = 0; i < n; i++) {
      const row = new Array<bigint>(n + 1).fill(0n);
      const base = i * words, start = at;
      for (; at < end[i]; at++) {
        const k = index[at];
        row[k] = values[at];
        masks[base + (k >>> 5)] |= 1 << (k & 31);
      }
      row[n] = rhs[i];
      if (row[n]) masks[base + (n >>> 5)] |= 1 << (n & 31);
      rows[i] = row;
      widths[i] = at - start + (row[n] ? 1 : 0);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const row = matrix[i].slice();
      row[n] = rhs[i];
      let width = 0;
      for (let k = 0; k <= n; k++) {
        if (row[k]) {
          width++;
          masks[i * words + (k >>> 5)] |= 1 << (k & 31);
        }
      }
      rows[i] = row;
      widths[i] = width;
    }
  }
  if (plan.program) return execute(rows, limit, plan, plan.program);

  // The compatibility algorithm is reachable only without a usable
  // sparseplan kernel. The strict build refuses it before the first pivot.
  return legacyCalculation('lp.sparseBasis', () => eliminateHost(rows, limit, plan));
}

function eliminateHost(rows: bigint[][], limit: bigint, plan: SparsePlan) {
  const n = rows.length, { words, masks, widths, steps } = plan;
  const lower = -limit, canFuse = limit >= PRODUCT_LIMIT;
  const bounded = (v: bigint) => lower < v && v < limit;
  for (let j = 0; j < n; j++) {
    const selected = plan.next(j);
    if (selected < 0) return;
    if (selected !== j) {
      [rows[j], rows[selected]] = [rows[selected], rows[j]];
      [widths[j], widths[selected]] = [widths[selected], widths[j]];
      for (let w = 0; w < words; w++) {
        const a = j * words + w, b = selected * words + w;
        const tmp = masks[a];
        masks[a] = masks[b];
        masks[b] = tmp;
      }
    }
    const pivot = rows[j], p = pivot[j];
    const first = (j + 1) >>> 5, keep = -1 << ((j + 1) & 31);
    for (let t = 0; t < steps[1]; t++) {
      const at = 2 + t * (1 + words), i = steps[at];
      const row = rows[i], f = row[j];
      // Invertible row operation, including the RHS. Unlike a Bareiss
      // update this needs no global rescaling of untouched rows.
      const common = rationalGcd(p, f);
      if (!common) return;
      const u = divideByGcd(p, common), v = divideByGcd(f, common);
      if (u === undefined || v === undefined) return;
      row[j] = 0n;
      const base = i * words;
      masks[base + (j >>> 5)] = 0;
      let width = 0;
      // Visit the union in increasing column order. Only actual nonzero
      // differences survive into the next frame, including column n.
      for (let w = first; w < words; w++) {
        let bits = steps[at + 1 + w], live = 0;
        if (w === first) bits &= keep;
        while (bits) {
          const bit = bits & -bits;
          bits &= bits - 1;
          const k = 32 * w + 31 - Math.clz32(bit);
          const cell = cross(u, row[k], v, pivot[k], limit, lower, canFuse);
          if (cell === undefined) return;
          row[k] = cell;
          if (cell) {
            width++;
            live |= bit;
          }
        }
        masks[base + w] = live;
      }
      widths[i] = width;
    }
  }
  const numerators = new Array<bigint>(n).fill(0n);
  const solved = new Uint32Array(words);
  // Each stored numerator still needs factors[stamp[j]..] to reach the
  // current denominator. Only materialize it when a later dot product
  // reads it, so narrow bands need not rescale the entire solved suffix.
  const stamp = new Uint32Array(n);
  const factors: bigint[] = [];
  let peak = 0n, denominator = 1n;
  for (let i = n - 1; i >= 0; i--) {
    const row = rows[i], diagonal = row[i];
    let value = multiplyInteger(row[n],denominator);
    if (!bounded(value)) return;
    // Solved bits cover nonzero numerators strictly to the right of i.
    // Their intersection with this row also excludes the augmented RHS.
    for (let w = (i + 1) >>> 5; w < words; w++) {
      let bits = masks[i * words + w] & solved[w];
      while (bits) {
        const j = 32 * w + 31 - Math.clz32(bits & -bits);
        bits &= bits - 1;
        if (stamp[j] < factors.length) {
          for (let s = stamp[j]; s < factors.length; s++) {
            numerators[j] = multiplyInteger(numerators[j], factors[s]);
            if (!bounded(numerators[j])) return;
          }
          stamp[j] = factors.length;
        }
        const term = multiplyInteger(row[j],numerators[j]);
        value = subtractInteger(value,term);
        if (!bounded(term) || !bounded(value)) return;
      }
    }
    if (!value) continue;
    const common = rationalGcd(value, diagonal);
    if (!common) return;
    const divisor = diagonal < 0n ? -common : common;
    const factor = divideByGcd(diagonal, divisor);
    if (factor === undefined || factor < 1n) return;
    if (factor !== 1n) {
      denominator = multiplyInteger(denominator,factor);
      if (!bounded(denominator)) return;
      // Since the factor is positive, scaling the largest magnitude
      // checks every existing numerator at this very step, even if its
      // column is never referenced again.
      peak = multiplyInteger(peak, factor);
      if (!bounded(peak)) return;
      factors.push(factor);
    }
    const stored = divideByGcd(value, divisor);
    if (stored === undefined) return;
    numerators[i] = stored;
    const magnitude = numerators[i] < 0n ? -numerators[i] : numerators[i];
    if (magnitude > peak) peak = magnitude;
    stamp[i] = factors.length;
    solved[i >>> 5] |= 1 << (i & 31);
  }
  // One suffix-product pass settles all remaining scales. Every suffix
  // divides the positive final denominator and fits the same limit.
  if (factors.length) {
    for (let i = factors.length - 2; i >= 0; i--) {
      factors[i] = multiplyInteger(factors[i + 1], factors[i]);
      if (!bounded(factors[i])) return;
    }
    for (let j = 0; j < n; j++) if (stamp[j] < factors.length && numerators[j]) {
      numerators[j] = multiplyInteger(numerators[j], factors[stamp[j]]);
      if (!bounded(numerators[j])) return;
    }
  }
  return { numerators, denominator };
}
