import { limbAdd, limbSub, limbCompare, limbSign } from './limbadd';
import { limbMul, limbSquare } from './limbmul';
import { fullDivision, limbDivRem } from './limbdiv';
import { wideDivisionReceipt } from './widediv';
import { fullGcd, limbGcd } from './limbgcd';
import { checkedLimbCross, limbCross, replayProducts } from './limbcross';
import { fullFuse, limbFuse } from './limbfuse';
import { fitsLimbs } from './limbCodec';
import { wordCheck } from './wordcheck';
import { legacyCalculation, rattleOnly } from './execution';

// Preserve the old crossover only for the two comparison builds. A strict
// operation either obtains a kernel result or blocks the publication scope.
const threshold = 1n << 1024n;
const negThreshold = -threshold;
const large = (n: bigint) => n >= threshold || n <= negThreshold;
const smallDivisor = 1n << 256n;
const abs = (a: bigint) => a < 0n ? -a : a;
const order = (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0;

// Sturm/CAD allow 32,768-bit working coefficients. Leave room for products,
// cancellation and two further guard widths. Individual algorithms retain
// their own (usually much smaller) result, bit and work limits.
const fuseLimit = 1n << 32768n;

// Each operation has one owner, including all carries and Euclidean
// reductions. A declined full-width call never supplies a partial result.
function fused(a: bigint,b: bigint,c: bigint,d: bigint) {
  return [a,b,c,d].every(x => abs(x) < fuseLimit) ? limbFuse(a,b,c,d) : fullFuse(a,b,c,d);
}

function divide(a: bigint,d: bigint,optional = false) {
  if (!fitsLimbs(a) || !fitsLimbs(d)) return fullDivision(a,d);
  return optional ? unitDivision(a,d) : limbDivRem(a,d);
}

function kernelGcd(a: bigint,b: bigint) {
  // A failed short producer may use the isolated full export with its
  // own divisibility and Bézout replay. Never retry a failed full call.
  return limbGcd(a,b) ?? fullGcd(a,b);
}

// Optional pivot scaling is the only caller allowed to retry a missing
// Euclidean division against the short/seeded kernel. Mandatory arithmetic
// keeps its original failure route.
function unitDivision(a: bigint,d: bigint) {
  return limbDivRem(a,d) ?? wideDivisionReceipt(a,d);
}

export const unitGcdArithmetic = Object.freeze({
  gcd(x: bigint,y: bigint) {
    if (!rattleOnly) return;
    let a = abs(x), b = abs(y);
    if (a < b) [a,b] = [b,a];
    if (!b || a === b) return a;
    if (b === 1n) return 1n;
    return kernelGcd(a,b);
  },
  fuse: (a: bigint,b: bigint,c: bigint,d: bigint) => rattleOnly ? fused(a,b,c,d) : undefined,
  remainder: (a: bigint,b: bigint) => rattleOnly && a >= 0n && b > 0n ? divide(a,b,true)?.remainder : undefined,
});

export function gcdInteger(x: bigint,y: bigint): bigint {
  let a = abs(x), b = abs(y);
  if (a < b) [a,b] = [b,a];
  if (!b || a === b) return a;
  if (b === 1n) return 1n;
  const g = rattleOnly ? kernelGcd(a,b) : a >= threshold && b >= smallDivisor ? limbGcd(a,b) : undefined;
  if (g !== undefined) return g;
  return legacyCalculation('extended.gcd', () => {
    while (b) [a,b] = [b,a % b];
    return a;
  });
}

export function addInteger(a: bigint,b: bigint) {
  if (!b) return a;
  if (!a) return b;
  if (rattleOnly || large(a) || large(b)) {
    const sum = limbAdd(a,b);
    if (sum !== undefined && (rattleOnly ? wordCheck(a,1n,b,1n,sum) === true : sum-b === a)) return sum;
    if (rattleOnly) {
      const other = fused(a,1n,b,1n);
      if (other !== undefined) return other;
    }
  }
  return legacyCalculation('extended.add', () => a+b);
}

function checkedDifference(a: bigint,b: bigint) {
  const diff = limbSub(a,b);
  if (diff !== undefined && (rattleOnly ? wordCheck(a,1n,b,-1n,diff) === true : diff+b === a)) return diff;
  if (rattleOnly) return fused(a,1n,-b,1n);
}

export function subtractInteger(a: bigint,b: bigint) {
  if (!b) return a;
  if (!a) return -b;
  if (rattleOnly || large(a) || large(b)) {
    const diff = checkedDifference(a,b);
    if (diff !== undefined) return diff;
  }
  return legacyCalculation('extended.subtract', () => a-b);
}

function checkedOrder(a: bigint,b: bigint) {
  if (a === b) return 0;
  if (rattleOnly || large(a) || large(b)) {
    const value = limbCompare(a,b);
    if (value !== undefined && (rattleOnly || value === order(a,b))) return value;
    if (rattleOnly) {
      const diff = fused(a,1n,-b,1n);
      if (diff !== undefined) return limbSign(diff);
    }
  }
}

export function compareInteger(a: bigint,b: bigint) {
  return checkedOrder(a,b) ?? legacyCalculation('extended.compare', () => order(a,b));
}

export function compareProducts(a: bigint,b: bigint,c: bigint,d: bigint): -1 | 0 | 1 {
  if (b === d) {
    if (a === c || !b) return 0;
    return b > 0n ? compareInteger(a,c) : compareInteger(c,a);
  }
  if (rattleOnly || (large(a) && large(b)) || (large(c) && large(d))) {
    if (rattleOnly) {
      // A matching independent receipt is mandatory, even when the
      // proposed order came from full multiplication after a head tie.
      const receipt = checkedLimbCross(a,b,c,d);
      if (receipt?.confirmed) return receipt.value;
      const value = receipt?.value;
      if (value === 0 && wordCheck(a,b,-c,d,0n) === true) return value;
      const diff = fused(a,b,-c,d);
      const recovered = diff === undefined ? undefined : limbSign(diff);
      if (recovered !== undefined) return recovered;
      // Close products can defeat both head bounds. If the fused
      // checker is unavailable, verify the proposed order against two
      // independent full products. limbMul checks each via wordCheck.
      if (value !== undefined) {
        const left = limbMul(a,b);
        const right = left !== undefined ? limbMul(c,d) : undefined;
        if (left !== undefined && right !== undefined && replayProducts(a,b,c,d,left,right,value)) return value;
      }
    } else {
      const value = limbCross(a,b,c,d);
      if (value !== undefined && value === order(a*b,c*d)) return value;
    }
  }
  return legacyCalculation('extended.products', () => order(a*b,c*d));
}

function checkedProduct(a: bigint,b: bigint) {
  if (!a || !b) return 0n;
  if (a === 1n || a === -1n) return a === 1n ? b : -b;
  if (b === 1n || b === -1n) return b === 1n ? a : -a;
  if (rattleOnly || large(a) || large(b)) {
    const product = a === b ? limbSquare(a) : limbMul(a,b);
    // limbMul and limbSquare both require a positive wordCheck.
    if (product !== undefined && (rattleOnly || product === a*b)) return product;
    if (rattleOnly) {
      const other = fused(a,b,0n,0n);
      if (other !== undefined) return other;
    }
  }
}

export function multiplyInteger(a: bigint,b: bigint) {
  return checkedProduct(a,b) ?? legacyCalculation('extended.multiply', () => a*b);
}

// Optional scaling discards an entire trial if neither implementation
// can provide the required comparison or product.
export const optionalCompare = (a: bigint,b: bigint) => rattleOnly ? checkedOrder(a,b) : undefined;
export const optionalMultiply = (a: bigint,b: bigint) => rattleOnly ? checkedProduct(a,b) : undefined;

// Optional scaling can decline a trial without entering a mandatory
// arithmetic scope. Null proves non-divisibility. Undefined means there
// is no receipt and can justify only an independent check or refusal.
export function optionalExactQuotient(a: bigint,b: bigint): bigint | null | undefined {
  if (!rattleOnly || !b) return;
  if (!a) return 0n;
  if (b === 1n || b === -1n) return b === 1n ? a : -a;
  const value = divide(abs(a),abs(b),true);
  if (!value) return;
  if (value.remainder) return null;
  return (a < 0n) === (b < 0n) ? value.quotient : -value.quotient;
}

// An actual nonzero remainder is a completed answer. A missing receipt is
// a different condition, never evidence that an exact quotient cannot exist.
export function exactQuotient(a: bigint,b: bigint) {
  if (!b) return;
  if (!a) return 0n;
  if (b === 1n || b === -1n) return b === 1n ? a : -a;
  if (rattleOnly) {
    const value = divide(abs(a),abs(b));
    if (value) {
      if (value.remainder) return;
      return (a < 0n) === (b < 0n) ? value.quotient : -value.quotient;
    }
  } else if (large(a) || large(b)) {
    const value = limbDivRem(a,b);
    if (value) return value.remainder === 0n ? value.quotient : undefined;
  }
  return legacyCalculation('extended.quotient', () => a % b === 0n ? a/b : undefined);
}

// Signed quotient truncating toward zero. A nonzero remainder has the
// dividend's sign. Preserve the BigInt division by zero contract before
// taking a zero or unit shortcut. The only division in the strict path
// is the same checked kernel used for exact quotients.
export function divideInteger(a: bigint,b: bigint): { quotient: bigint; remainder: bigint } {
  if (!b) throw new RangeError('Division by zero');
  if (!a) return { quotient:0n, remainder:0n };
  if (b === 1n || b === -1n) return { quotient:b === 1n ? a : -a, remainder:0n };
  if (rattleOnly) {
    const value = divide(abs(a),abs(b));
    if (value) return {
      quotient:(a < 0n) === (b < 0n) ? value.quotient : -value.quotient,
      remainder:a < 0n ? -value.remainder : value.remainder,
    };
  } else if (large(a) || large(b)) {
    const value = limbDivRem(a,b);
    if (value) return value;
  }
  return legacyCalculation('extended.divRem', () => ({ quotient:a/b, remainder:a%b }));
}

export function quotientInteger(a: bigint,b: bigint) {
  return divideInteger(a,b).quotient;
}

export function remainderInteger(a: bigint,b: bigint) {
  return divideInteger(a,b).remainder;
}

// Preserve cancellation in one Rattle call. If the fused routine is
// unavailable, use the independently checked multiplication and addition.
export function fuseInteger(a: bigint,b: bigint,c: bigint,d: bigint) {
  if (!a || !b) return multiplyInteger(c,d);
  if (!c || !d) return multiplyInteger(a,b);
  if (rattleOnly) {
    const value = fused(a,b,c,d);
    if (value !== undefined) return value;
  }
  return addInteger(multiplyInteger(a,b),multiplyInteger(c,d));
}
