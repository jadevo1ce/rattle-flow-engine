// Keep the editor's arithmetic separate from solve-time evidence.
// Reconstruct the original cross-products from the submitted operands;
// neither a candidate's reduced factors nor a previous sum are trusted.
import * as model from '../exact/rational';
import { rationalParts, type SourceRational } from '../exact/rational';
import { rattleOnly } from './execution';
import { smallGcd, smallReduce } from './smallint';
import { orderedGcd } from './strictRational';
import { add, cross, mul, quot } from './replayInteger';
import { fractionGate, replayRecipe } from './fractionplan';
import { sourceApproximation } from './mixedLocks';

export { rationalParts, type SourceRational };
export { rationalFromNumber } from './sourceArithmetic';

const limit = 1n << 4096n;
const fits = (x: bigint) => x > -limit && x < limit;
function gcd(a: bigint,b: bigint) {
  // The short case cannot exhaust the 4096-test ordered budget.
  return smallGcd(a,b) ?? orderedGcd(a,b,'unit') ?? undefined;
}

function fraction(n: bigint,d = 1n): SourceRational | undefined {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') return;
  if (d === 1n && fits(n)) return Object.freeze({numerator:String(n),denominator:'1'});
  const gate = fractionGate(n,d);
  if (!gate) return;
  if (gate === 1) return Object.freeze({numerator:'0',denominator:'1'});
  if (gate === 3) { n = -n; d = -d; }
  if (d !== 1n) {
    const reduced = smallReduce(n,d);
    if (reduced) [n,d] = reduced;
    else {
      const g = gcd(n,d);
      if (!g) return;
      n = quot(n,g);
      d = quot(d,g);
    }
  }
  return Object.freeze({numerator:String(n),denominator:String(d)});
}

// Storage and ABI dispatch only. The order, operands and stopping point
// are supplied by the checked Rattle program. All intermediate values
// are results of verified integer operations, never JS products.
function evaluate(x: SourceRational, y: SourceRational, product: boolean) {
  const a = rationalParts(x), b = rationalParts(y);
  if (!a || !b) return;
  const commands = replayRecipe(product);
  if (!commands) return;
  const slots = [a.numerator, a.denominator, b.numerator, b.denominator];
  for (const word of commands) {
    const u = slots[(word >>> 4) & 15], v = slots[word & 15];
    if (u === undefined || v === undefined) return;
    switch (word >>> 8) {
      case 1: {
        const g = gcd(u,v);
        if (!g) return;
        slots.push(g);
        break;
      }
      case 2: slots.push(quot(u,v)); break;
      case 3: slots.push(mul(u,v)); break;
      case 4: slots.push(add(u,v)); break;
      case 5: return fraction(u,v);
      default: return;
    }
  }
}

const plus = (x: SourceRational,y: SourceRational) => evaluate(x,y,false);
const times = (x: SourceRational,y: SourceRational) => evaluate(x,y,true);

function opposite(y: SourceRational) {
  const b = rationalParts(y);
  return b && fraction(-b.numerator,b.denominator);
}

function minus(x: SourceRational,y: SourceRational) {
  const b = opposite(y);
  return b && plus(x,b);
}

function divide(x: SourceRational,y: SourceRational) {
  const b = rationalParts(y);
  const inverse = b && fraction(b.denominator,b.numerator);
  return inverse && times(x,inverse);
}

function compare(x: SourceRational,y: SourceRational) {
  const a = rationalParts(x), b = rationalParts(y);
  if (!a || !b) return;
  return cross(a.numerator,b.denominator,b.numerator,a.denominator);
}

export const rationalGcd = rattleOnly ? gcd : model.rationalGcd;
export const rationalFromIntegers = rattleOnly ? fraction : model.rationalFromIntegers;
export const rationalApproximation = rattleOnly ? sourceApproximation : model.rationalApproximation;
export const compareRational = rattleOnly ? compare : model.compareRational;
export const multiplyRational = rattleOnly ? times : model.multiplyRational;
export const divideRational = rattleOnly ? divide : model.divideRational;
export const negateRational = rattleOnly ? opposite : model.negateRational;
export const addRational = rattleOnly ? plus : model.addRational;
export const subtractRational = rattleOnly ? minus : model.subtractRational;
