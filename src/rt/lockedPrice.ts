// Adjacent intermediate prices only. A committed zero-cost point can be
// tested on the extended LP before asking for another simplex solve.
// No basis, status, score or final representative is carried forward.
import type { SourceRational } from '../exact/rational';
import { type Cut, type EmptyPaths, extendsDomain } from './emptyPaths';
import { scopeToken } from './execution';
import { type KernelApi, kernelFailureEpoch } from './runtime';

type Point = { cuts: Cut[]; exact: SourceRational[] };
export type PriceFrame = {
  scope: symbol;
  epoch: number;
  price: number[];
  points: (Point | undefined)[];
  spent: number;
};

// The memory bound is local to the optimization. Long searches keep
// every ordinary solver path and retain no archive of their LPs.
export function openPrice(cost: number[]): PriceFrame | undefined {
  const scope = scopeToken();
  if (!scope || cost.length > 512) return;
  return { scope, epoch: kernelFailureEpoch(), price: cost.slice(), points: [], spent: 0 };
}

export function currentPrice(frame: PriceFrame) {
  return frame.epoch === kernelFailureEpoch() && frame.scope === scopeToken();
}

export function capturePoint(frame: PriceFrame, spent: number, cuts: Cut[], exact: SourceRational[]) {
  if (spent > 8) return;
  frame.points[spent - 1] = {
    cuts: cuts.map(cut => ({ ...cut })),
    exact: exact.map(({ numerator, denominator }) => ({ numerator, denominator })),
  };
}

export function commitPrice(frame: PriceFrame, spent: number, value: SourceRational) {
  if (value.numerator !== '0' || spent > 8 || !currentPrice(frame) || !frame.points[0]) return;
  frame.spent = spent;
  return frame;
}

// Must be called before allocating the path arena. The extension is one
// exact equality, not merely a numerically close RHS or a signed balance.
export function shiftedPrice(api: KernelApi, old: EmptyPaths, now: EmptyPaths, frame: PriceFrame,
  price: number[], budget: number) {
  const i = old.A.length, lock = now.locks.get(i);
  if (!frame.spent || frame.spent > budget || !currentPrice(frame)
    || now.A.length !== i + 1 || !lock || lock.wide || lock.numerator !== 0n || lock.denominator <= 0n
    || now.b[i] !== 0 || price.length !== frame.price.length || typeof api.fn.reprice !== 'function'
    || !extendsDomain(old, now.A, now.b, now.groups, now.locks)) return;
  const row = now.A[i];
  const { ptr, buffer } = api.workspace(16 * price.length);
  const packed = new Float64Array(buffer, Number(ptr), price.length * 2);
  for (let j = 0; j < price.length; j++) {
    if (!Object.is(row[j], frame.price[j])) return;
    packed[2*j] = row[j];
    packed[2*j+1] = price[j];
  }
  const selected = api.fn.reprice(ptr, BigInt(price.length));
  if (typeof selected !== 'bigint' || selected <= 0n || selected > BigInt(price.length)) return;
  const column = Number(selected) - 1;
  for (let j = 0; j < price.length; j++) {
    if (!Object.is(packed[2*j], frame.price[j]) || !Object.is(packed[2*j+1], price[j])
      || (j === column ? !(frame.price[j] > 0 && price[j] > 0) : frame.price[j] !== 0 || price[j] !== 0)) return;
  }
  return (spent: number, cuts: Cut[]) => {
    const point = frame.points[spent - 1];
    if (!point || point.exact[column]?.numerator !== '0' || point.cuts.length !== cuts.length
      || !currentPrice(frame)) return;
    for (let j = 0; j < cuts.length; j++) {
      const a = point.cuts[j], b = cuts[j];
      if (a.group !== b.group || a.low !== b.low || a.high !== b.high || a.upper !== b.upper) return;
    }
    return point.exact;
  };
}
