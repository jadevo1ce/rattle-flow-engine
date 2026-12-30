import {
  addRational, negateRational, rationalFromNumber, rationalFromIntegers, type SourceRational,
} from './rt/sourceArithmetic';
import { limitFraction } from './rt/dyadshift';
import { decodeLpRows } from './rt/dyads';
import { legacyCalculation, rattleOnly } from './rt/execution';
import { mixedApproximation } from './rt/mixedLocks';
import { rtDot } from './rt/reduction';

export type Measurement = { value: number; determined: boolean };
export type FlowReceipt = import('./contract').QuantityReceipt;

// Preserve a checked fraction next to its display value. A plain copy, a
// changed amount or an undetermined result is not evidence for a new solve.
const receipts = new WeakMap<Measurement, FlowReceipt>();
export function readReceipt(item?: Measurement, replayed?: Pick<WeakMap<Measurement, FlowReceipt>, 'get'>) {
  if (!item?.determined) return;
  const receipt = receipts.get(item) ?? replayed?.get(item);
  if (receipt && Object.is(receipt.value, item.value)) return receipt;
}

// The LP limit is the represented binary64 value unless an authored
// fraction overrides it. Keep the pin's signed display zero separately.
function exactLimit(value: number) {
  if (!Number.isFinite(value)) return;
  const part = rattleOnly && decodeLpRows([[value]])?.[0][0];
  const q = part && limitFraction(part.coefficient, part.exponent);
  if (!q) return legacyCalculation('flow.limit', () => rationalFromNumber(value));
  return rationalFromIntegers(q.numerator, q.denominator);
}

// As in subtractRational, reduce the negated right operand first. The
// individual reduction and the addition have separate source limits.
function opposite(q: SourceRational) {
  return rattleOnly ? negateRational(q) : legacyCalculation('flow.negate', () => negateRational(q));
}

function add(x: SourceRational, y: SourceRational) {
  return rattleOnly ? addRational(x, y) : legacyCalculation('flow.add', () => addRational(x, y));
}

function subtract(x: SourceRational, y: SourceRational) {
  const negative = opposite(y);
  return negative && add(x, negative);
}

export function recordAmount(item: Measurement, signed: SourceRational) {
  const quantity = signed.numerator.startsWith('-') ? opposite(signed) : signed;
  if (quantity && item.determined) receipts.set(item, { value: item.value, quantity });
}

// LP uses positive external imports. The canvas uses positive exports.
// Subtract before rounding. Neither pin+net nor the difference of the
// displayed totals is guaranteed to recover the actual exchange.
export function recordExchange(item: Measurement, quantity: SourceRational,
  limit: number, source?: SourceRational) {
  if (!item.determined) return;
  const fixed = source ?? exactLimit(limit);
  const residual = fixed && subtract(fixed, quantity);
  const net = residual && mixedApproximation(residual);
  receipts.set(item, { value: item.value, quantity,
    ...(net != null ? { balance: { pin: -limit, net } } : {}) });
}

// For a direction with several physical ports, round their total only once.
// Store the input order so a numeric projection does not need to be
// computed at all when an exact receipt is available.
export class FlowTotal {
  private readonly terms: number[] = [];
  private quantity: SourceRational | undefined = { numerator: '0', denominator: '1' };

  add(value: number, receipt?: FlowReceipt) {
    this.terms.push(value);
    this.quantity = this.quantity && receipt && Object.is(receipt.value, value)
      ? this.quantity.numerator === '0' ? receipt.quantity : add(this.quantity, receipt.quantity)
      : undefined;
  }

  value() {
    const exact = this.quantity && mixedApproximation(this.quantity);
    if (exact !== undefined) return exact;
    const n = this.terms.length;
    if (!n) return 0;
    // A left fold from +0 maps an isolated -0 to +0.
    if (n === 1) return this.terms[0] === 0 ? 0 : this.terms[0];
    const total = rattleOnly ? rtDot(new Array(n).fill(1), this.terms) : undefined;
    return total ?? legacyCalculation('flow.total', () => this.terms.reduce((sum, value) => sum + value, 0));
  }

  difference(other: FlowTotal) {
    const net = this.quantity && other.quantity && subtract(this.quantity, other.quantity);
    return net && mixedApproximation(net);
  }
}
