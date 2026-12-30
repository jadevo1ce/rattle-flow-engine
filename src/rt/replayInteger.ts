// Arithmetic for independent receipt replays. Keep the historical
// comparison build usable with Wasm disabled. In the strict engine
// every nontrivial result comes from a proved operation and its checker.
// These are values, not proposal hints: a missing required operation
// blocks the enclosing verification scope.
import { rattleOnly } from './execution';
import * as kernel from './compactInteger';

export const add = rattleOnly ? kernel.addInteger : (a: bigint, b: bigint) => a + b;
export const sub = rattleOnly ? kernel.subtractInteger : (a: bigint, b: bigint) => a - b;
export const mul = rattleOnly ? kernel.multiplyInteger : (a: bigint, b: bigint) => a * b;
export const quot = rattleOnly ? kernel.quotientInteger : (a: bigint, b: bigint) => a / b;
export const rem = rattleOnly ? kernel.remainderInteger : (a: bigint, b: bigint) => a % b;
export const cross = rattleOnly ? kernel.compareProducts : (a: bigint,b: bigint,c: bigint,d: bigint) =>
  a * b < c * d ? -1 : a * b === c * d ? 0 : 1;
export const fuse = rattleOnly ? kernel.fuseInteger : (a: bigint,b: bigint,c: bigint,d: bigint) => a * b + c * d;
export const square = (x: bigint) => mul(x,x);
export const gcd = rattleOnly ? kernel.gcdInteger : (a: bigint,b: bigint) => {
  while (b) [a,b] = [b,a%b];
  return a < 0n ? -a : a;
};
