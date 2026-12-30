import { Duty, inverseDutyStep, meterRoute, Meter } from './rt/outer';
import { exactQuantity } from './exactQuantity';
import { mixedApproximation } from './rt/mixedLocks';
import { isLegacySolveBlocked } from './rt/execution';
import type { FlowReceipt } from './flowReceipt';
import {
  addRational, compareRational, rationalFromNumber, subtractRational, type SourceRational,
} from './rt/sourceArithmetic';
import { kernelFailureEpoch } from './rt/runtime';

const unit = Object.freeze({ numerator: '1', denominator: '1' });

// Bind the fold to indexed terms. An iterator or a prototype value
// cannot replace an absent physical contribution.
function heatSum(terms: readonly number[]) {
  if (!Array.isArray(terms)) return;
  const count = terms.length, values: number[] = [];
  for (let i = 0; i < count; i++) {
    if (!Object.hasOwn(terms, i)) return;
    const value = terms[i];
    if (!Number.isFinite(value)) return;
    values.push(value);
  }
  if (count !== terms.length) return;
  return exactQuantity(values, values.map(() => unit));
}

function heatResidual(sum: SourceRational, pin: SourceRational, symbolic: boolean) {
  const metered = symbolic ? sum : mixedApproximation(sum);
  const left = typeof metered === 'number' ? rationalFromNumber(metered) : metered;
  const result = left && subtractRational(left, pin);
  return result && mixedApproximation(result);
}

/**
 * Sum the signed, metered binary64 duties in Q. Round the measured
 * total once before comparing it with the pin. In a symbolic row
 * subtract the pin in Q before projecting the constant for RREF.
 */
export function heatConstant(terms: readonly number[], pin: number, symbolic: boolean): number | undefined {
  const epoch = kernelFailureEpoch();
  if (!Number.isFinite(pin) || typeof symbolic !== 'boolean') return;
  const sum = heatSum(terms);
  const right = sum && rationalFromNumber(pin);
  const value = sum && right && heatResidual(sum, right, symbolic);
  if (epoch === kernelFailureEpoch()) return value;
}

// Read external receipt fields into a private pair before the fold.
// Check the fields again after both exact comparisons.
function meterPacket(receipt: FlowReceipt) {
  try {
    const { value, quantity } = receipt;
    if (!Number.isFinite(value) || !quantity) return;
    return { value, numerator: quantity.numerator, denominator: quantity.denominator };
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
  }
}

// A feedback supply is a fixed binary64 quantity. Its physical terms
// must total that same rational, not merely round to the same number.
export function checkMeteredSupply(terms: readonly number[], receipt: FlowReceipt): boolean | undefined {
  const epoch = kernelFailureEpoch();
  if (!Array.isArray(terms) || !terms.length || !receipt) return;
  const packet = meterPacket(receipt);
  if (!packet) return;
  const recorded = rationalFromNumber(packet.value);
  const sum = heatSum(terms);
  if (!recorded || !sum) return;
  const submitted = compareRational(packet, recorded);
  const replayed = compareRational(sum, recorded);
  const after = meterPacket(receipt);
  if (!after || !Object.is(after.value, packet.value)
      || after.numerator !== packet.numerator || after.denominator !== packet.denominator) return;
  if (epoch !== kernelFailureEpoch() || submitted == null || replayed == null) return;
  return submitted === 0 && replayed === 0;
}

// A known pin measures the total. Keep a projected branch only if
// it reproduces that observation. Otherwise recover the sole missing
// amount from the other metered duties and check the total again.
export function inverseDuty(others: readonly number[], pin: number, proposal: number): number | undefined {
  const epoch = kernelFailureEpoch();
  if (!Number.isFinite(pin) || !Number.isFinite(proposal)) return;
  // A single frozen exact prefix covers both candidate measurements
  // and the symbolic remainder. Never reuse a rounded prefix here.
  const rest = heatSum(others);
  const target = rest && rationalFromNumber(pin);
  if (!rest || !target || epoch !== kernelFailureEpoch()) return;
  const check = (stage: 0 | 2, value: number) => {
    const part = rationalFromNumber(value);
    const total = part && addRational(rest, part);
    const residual = total && heatResidual(total, target, false);
    if (residual == null || epoch !== kernelFailureEpoch()) return;
    const reply = inverseDutyStep(stage, value, residual);
    if (epoch === kernelFailureEpoch()) return reply;
  };
  const first = check(0, proposal);
  if (first?.[0] === Duty.Accept) return first[1];
  if (first?.[0] !== Duty.Recover) return;
  const remainder = heatResidual(rest, target, true);
  if (remainder == null || epoch !== kernelFailureEpoch()) return;
  const replay = inverseDutyStep(1, first[1], remainder);
  if (replay[0] !== Duty.Replay || epoch !== kernelFailureEpoch()) return;
  const last = check(2, replay[1]);
  if (last?.[0] === Duty.Accept) return last[1];
}

/** Select the row representation before elimination. A null balance means
 * there is no separate measurement. Undefined means its review failed.
 * Never substitute a rounded row for the latter. */
export function meterConstant(fixed: boolean, projected: boolean, parts: readonly number[], pin: number,
  measurement: number | null | undefined): number | undefined {
  const route = meterRoute(fixed, projected, false, false);
  if (route === Meter.Accepted) return 0;
  if (route === Meter.Joint) return heatConstant(parts, pin, true);
  if (route !== Meter.Measure) return;
  const residual = measurement === null ? heatConstant(parts, pin, false) : measurement;
  if (residual == null || !Number.isFinite(residual)) return;
  const action = meterRoute(true, false, true, residual === 0);
  if (action === Meter.Accepted) return 0;
  if (action === Meter.Conflict) return residual;
}

export { relayClosure, transferClosure, type PropertyRelay, type PropertyTransfer } from './propertyPropagation';
export {
  Account, Floor, FlowEligibility, Heat, Overlay, Round, demand, floorRound, floorRow, flowEligible,
  InverseFlow, InverseSide, inverseFlow, inverseRate, inverseTotal,
  heatEquationReady, ledgerValues, Meter, meterRoute, overlay, propagate, relay, rescan, supply,
} from './rt/outer';
export { coordinateMask, propagateScale, floorInput } from './rt/coordinates';
