import { flowKernelEnabled } from './flow-kernel';
import { legacyCalculation, legacySolve, rattleOnly } from './rt/execution';
import { quantityCommands, quantityEntry } from './rt/fractionplan';
import { strictTerm } from './rt/strictRational';
import { radixObjective } from './rt/radixcheck';
import {
  addRational, multiplyRational, rationalFromIntegers, rationalFromNumber, type SourceRational,
} from './rt/sourceArithmetic';

export type SourceTerms = ReadonlyMap<number, SourceRational>;
type Point = readonly (SourceRational | undefined)[];
const zero = { numerator: '0', denominator: '1' };
// Empty folds return this shared identity. Enforce SourceRational's
// readonly contract before any caller can observe it in strict mode.
if (rattleOnly) Object.freeze(zero);

// A hole is neither a zero nor a unit price. Do not coerce an absent
// entry to zero or preclude an authored replacement for that slot.
const priceTag = (x: number) => typeof x === 'number' ? x : NaN;

// A measurement may have authored fractions. A homogeneous LP lock
// instead carries its entire row in integer units. Keep both separate
// from the rounded coefficients used to propose a basis.
export function exactQuantity(
  q: number[], at: Point, source?: SourceTerms, wide?: readonly bigint[], internalObjective = false,
  use?: 'proposal',
) {
  if (!rattleOnly) return referenceQuantity(q, at, source, wide, internalObjective, use);
  const mode = quantityEntry(internalObjective, !!source, !!wide);
  if (!mode) return unavailable(use);
  if (mode === 4) {
    const fast = radixObjective(q, at);
    if (fast) return fast;
  }
  const plan = quantityCommands(mode);
  let value: SourceRational = zero;
  for (let i = 0; i < q.length; i++) {
    const read = plan.read(priceTag(q[i]));
    if (!read) return unavailable(use);
    if (read === 1) continue;

    // Supply tags in the original getter order. A source may have holes.
    // No read of a later coefficient is allowed on a failed prefix.
    const x = at[i], point = !x ? 0 : x.numerator === '0' ? 1 : 2;
    let probe = plan.probe(point, 2), authored = false, price = 0;
    if (probe === 2) {
      authored = !!source!.has(i);
      probe = plan.probe(point, +authored);
    }
    if (probe !== 1 && probe !== 3) return unavailable(use);
    let prefix = value === zero ? 0 : 2;
    if (probe === 3) {
      price = priceTag(q[i]);
      const access = plan.read(price);
      if (!access) return unavailable(use);
      if (access === 2 && value.numerator === '0' && prefix !== 0) prefix = 1;
    }
    const command = plan.term(point, authored, prefix, price);
    if (!command) return unavailable(use);
    if (command === 1) continue;
    if (command === 2) {
      if (!x) return unavailable(use);
      value = x;
      continue;
    }
    // Even missing coordinates resolve the coefficient before stopping.
    // A prior that cancelled to zero is distinct from the initial identity.
    const c = command === 5 || command === 8 || command === 11
      ? rationalFromIntegers(wide![i]) : source?.get(i) ?? rationalFromNumber(q[i]);
    if (command >= 9 || !c) return;
    if (!x) return unavailable(use);
    const next = strictTerm(x, c, command >= 6 ? value : undefined, use);
    if (!next) return;
    value = next;
  }
  return value;
}

function unavailable(use?: 'proposal'): undefined {
  if (use !== 'proposal') legacySolve('quantity.unavailable');
  return undefined;
}

function referenceQuantity(
  q: number[], at: Point, source?: SourceTerms, wide?: readonly bigint[], internalObjective = false,
  use?: 'proposal',
) {
  if (internalObjective && !source && !wide) {
    const fast = radixObjective(q, at);
    if (fast) return fast;
  }
  const checked = flowKernelEnabled;
  let value: SourceRational = zero;
  for (let i = 0; i < q.length; i++) if (q[i] !== 0) {
    const x = at[i];
    if (x?.numerator === '0') continue;
    if (!wide && !source?.has(i) && q[i] === 1 && value.numerator === '0' && x) {
      value = x;
      continue;
    }
    const c = wide ? rationalFromIntegers(wide[i]) : source?.get(i) ?? rationalFromNumber(q[i]);
    if (!x || !c) return;
    let next = checked ? strictTerm(x, c, value === zero ? undefined : value, use) : null;
    if (next === null) {
      next = legacyCalculation('quantity.rationalFold', () => {
        const product = multiplyRational(x, c);
        return product && addRational(value, product);
      });
    }
    if (!next) return;
    value = next;
  }
  return value;
}
