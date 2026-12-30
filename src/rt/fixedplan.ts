import * as exactInt from './replayInteger';
import type { GlobalModel, Polynomial, Rational, Term } from '../globalTypes';
import { gcdInteger, multiplyInteger, quotientInteger } from './extendedInteger';
import { wasm } from './fixedplan.generated';
import { runtime } from './runtime';

const rt = runtime('fixedplan', wasm);
const fits = (x: bigint) => typeof x === 'bigint' && x >= -(1n << 63n) && x < (1n << 63n);

/** Fold one model's terms into distinct row-local slots. A failed call
 * returns no partial sums. The first scale represents the implicit factor 1. */
export function fixedSums(
  scales: readonly bigint[], terms: Polynomial, slots: readonly number[], count: number,
): bigint[] | undefined {
  if (!rt.enabled || !Array.isArray(scales) || !Array.isArray(terms) || !Array.isArray(slots) ||
      scales[0] !== 1n || count > terms.length) return;
  return batch(scales,terms,slots,count);
}

function batch(scales: readonly bigint[], terms: Polynomial, slots: readonly number[], count: number,
               ops?: Uint8Array): bigint[] | undefined {
  const n = scales.length, m = terms.length;
  if (!rt.enabled || n < 1 || n > 65 || m > 8192 || slots.length !== m
      || !Number.isInteger(count) || count < 0 || count > 8192) return;
  for (const s of scales) if (!fits(s)) return;
  return rt.call(({ fn, workspace, memory }) => {
    const opCount = ops?.length ?? 0;
    const { ptr, buffer } = workspace(8 * (n + m + count) + 12 * m + opCount);
    const words = new BigInt64Array(buffer, Number(ptr), n + m + count);
    words.set(scales);
    const weights = ptr + BigInt(8 * n);
    const output = weights + BigInt(8 * m);
    const tags = output + BigInt(8 * count);
    const indices = new Uint32Array(buffer, Number(tags), 3 * m);
    for (let i = 0; i < m; i++) {
      if (!Array.isArray(terms[i]) || terms[i].length !== 3) return;
      const [k, x, y] = terms[i], j = slots[i];
      if (!fits(k) || !Number.isInteger(x) || x < -1 || x >= n - 1
          || !Number.isInteger(y) || y < -1 || y >= n - 1
          || !Number.isInteger(j) || j < 0 || j >= count) return;
      words[n + i] = k;
      indices[3*i] = x + 1;
      indices[3*i + 1] = y + 1;
      indices[3*i + 2] = j;
    }
    const at = tags + BigInt(12*m);
    const oper = BigInt(opCount), size = BigInt(count);
    if (ops) new Uint8Array(buffer,Number(at),opCount).set(ops);
    words.fill(0n, n + m);

    // The forward export owns the workspace during its call. Keep a
    // detached copy of all inputs, including slot numbers and comparisons.
    const inputs = new Uint8Array(buffer,Number(ptr),8*(n+m)).slice();
    const routing = new Uint8Array(buffer,Number(tags),12*m+opCount).slice();
    const args = [ptr,BigInt(n),weights,BigInt(m),tags,BigInt(3*m)];
    const status = ops ? fn.replay(...args,at,oper,output,size) : fn.fold(...args,output,size);
    if (status === 0) return;
    if (status !== 1) throw new Error('Invalid fixedplan status');

    const report = Array.from(new BigInt64Array(memory.buffer,Number(output),count));
    new Uint8Array(memory.buffer,Number(ptr),inputs.length).set(inputs);
    new Uint8Array(memory.buffer,Number(tags),routing.length).set(routing);
    // Check constraints and undo the terms in reverse order. A successful
    // forward checked sum has a representable prefix at every reverse step.
    if (fn.confirm(...args,at,oper,output,size) !== 1 ||
        new BigInt64Array(memory.buffer,Number(output),count).some(x => x !== 0n))
      throw new Error('Inconsistent fixedplan receipt');
    return report;
  });
}

// Both replay kernels evaluate the same homogeneous substitution.
// Keep every denominator, including those of zero or unused coordinates.
// Callers have already checked their input format and word limits.
export function fixedScales(point: readonly Rational[], limit: bigint) {
  let d = 1n;
  for (const { denominator: b } of point) {
    if (b === d || b === 1n) continue;
    const g = gcdInteger(d,b);
    if (g === b) continue;
    d = multiplyInteger(d,quotientInteger(b,g));
    if (d >= limit) return;
  }
  const scales = [d];
  for (const { numerator: n, denominator: b } of point) {
    const z = !n || b === d ? n : multiplyInteger(n,quotientInteger(d,b));
    if (exactInt.mul(z, b) !== exactInt.mul(n, d)) return;
    scales.push(z);
  }
  return scales;
}

// Only checked objective slots reach this conversion. Their shared
// denominator is D² even for a constant or a linear monomial.
export function fixedScores(d: bigint, sums: readonly bigint[]): Rational[] {
  if (!sums.length) return [];
  const squared = multiplyInteger(d,d);
  return sums.map(n => {
    if (!n) return {numerator:0n,denominator:1n};
    const g = gcdInteger(n,squared);
    return {numerator:quotientInteger(n,g),denominator:quotientInteger(squared,g)};
  });
}

/** Replay all original rows together after the caller checked the box
 * and integrality. A false verdict is a decline, never a proof of emptiness.
 * D clears the point denominators. Every product, including a constant
 * term, has denominator D². */
export function replayScaled(model: GlobalModel, point: readonly Rational[]): Rational[] | undefined {
  if (!rt.enabled || !Array.isArray(point) || !Array.isArray(model?.variables) ||
      point.length !== model.variables.length || point.length > 64 ||
      !Array.isArray(model.constraints) || model.constraints.length > 512 ||
      (model.objectives !== undefined && (!Array.isArray(model.objectives) || model.objectives.length > 16))) return;
  const values: Rational[] = [];
  for (const x of point) {
    if (!x) return;
    const { numerator, denominator } = x;
    if (!fits(numerator) || !fits(denominator) || denominator <= 0n) return;
    values.push({ numerator, denominator });
  }
  const scales = fixedScales(values,1n << 63n);
  if (!scales) return;
  const terms: Term[] = [], slots: number[] = [];
  const append = (poly: Polynomial, index: number) => {
    for (const term of poly) {
      terms.push(term);
      slots.push(index);
    }
  };
  const ops = new Uint8Array(model.constraints.length);
  for (const [j,row] of model.constraints.entries()) {
    if (!row || !Array.isArray(row.terms) || row.terms.length + terms.length > 8192 ||
        (row.op !== '=' && row.op !== '<=' && row.op !== '>=')) return;
    ops[j] = row.op === '=' ? 0 : row.op === '<=' ? 1 : 2;
    append(row.terms,j);
  }
  const goals = model.objectives ?? [];
  for (const [j,p] of goals.entries()) {
    if (!Array.isArray(p) || p.length + terms.length > 8192) return;
    append(p,ops.length+j);
  }
  const result = batch(scales,terms,slots,ops.length+goals.length,ops);
  if (!result) return;
  return fixedScores(scales[0],result.slice(ops.length));
}
