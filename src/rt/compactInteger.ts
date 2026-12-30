import { rattleOnly } from './execution';
import * as wide from './extendedInteger';
import {
  smallAdd, smallCompare, smallCross, smallDivRem, smallFuse, smallGcd, smallMul, smallSub,
} from './smallint';

// A short reply carries only the integer result. Declines and wide values
// resume at the existing arbitrary-precision Rattle implementation.
export const addInteger = !rattleOnly ? wide.addInteger : (a: bigint, b: bigint) =>
  !b ? a : !a ? b : smallAdd(a, b) ?? wide.addInteger(a, b);
export const subtractInteger = !rattleOnly ? wide.subtractInteger : (a: bigint, b: bigint) =>
  !b ? a : !a ? -b : smallSub(a, b) ?? wide.subtractInteger(a, b);
export const compareInteger = !rattleOnly ? wide.compareInteger : (a: bigint, b: bigint) =>
  a === b ? 0 : smallCompare(a, b) ?? wide.compareInteger(a, b);

export const multiplyInteger = !rattleOnly ? wide.multiplyInteger : (a: bigint, b: bigint) => {
  if (!a || !b) return 0n;
  if (a === 1n || a === -1n) return a === 1n ? b : -b;
  if (b === 1n || b === -1n) return b === 1n ? a : -a;
  return smallMul(a, b) ?? wide.multiplyInteger(a, b);
};

export const fuseInteger = !rattleOnly ? wide.fuseInteger : (a: bigint, b: bigint, c: bigint, d: bigint) => {
  if (!a || !b) return multiplyInteger(c, d);
  if (!c || !d) return multiplyInteger(a, b);
  return smallFuse(a, b, c, d) ?? wide.fuseInteger(a, b, c, d);
};

export const compareProducts = !rattleOnly ? wide.compareProducts : (a: bigint, b: bigint, c: bigint, d: bigint) => {
  if (b === d) return !b ? 0 : b > 0n ? compareInteger(a, c) : compareInteger(c, a);
  return smallCross(a, b, c, d) ?? wide.compareProducts(a, b, c, d);
};

export const gcdInteger = !rattleOnly ? wide.gcdInteger : (x: bigint, y: bigint) => {
  const a = x < 0n ? -x : x, b = y < 0n ? -y : y;
  if (!b || a === b) return a;
  if (!a) return b;
  if (a === 1n || b === 1n) return 1n;
  return smallGcd(a, b) ?? wide.gcdInteger(a, b);
};

export const divideInteger = !rattleOnly ? wide.divideInteger : (a: bigint, b: bigint) => {
  if (!a || !b || b === 1n || b === -1n) return wide.divideInteger(a, b);
  return smallDivRem(a, b) ?? wide.divideInteger(a, b);
};
export const quotientInteger = (a: bigint, b: bigint) => divideInteger(a, b).quotient;
export const remainderInteger = (a: bigint, b: bigint) => divideInteger(a, b).remainder;
