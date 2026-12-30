import * as exactInt from './replayInteger';
import { flowKernelEnabled } from '../flow-kernel';
import { limbDivRem } from './limbdiv';
import { limbFuse, limbPanel } from './limbfuse';
import {
  divideRational, multiplyRational, rationalFromIntegers, subtractRational,
  type SourceRational as Q,
} from './replayRational';
import { rationalGcd, rationalFromIntegers as normalized } from './sourceArithmetic';
import { independentRows } from './rowplan';
import { legacyCalculation, rattleOnly } from './execution';
import { wasm } from './chainlinear.generated';
import { runtime } from './runtime';

const rt = runtime('chainlinear', wasm);
// The narrow reducer owns mutable matrix storage. Its quarantine must
// not disable independently checked, full-width diagnostic operations.
const control = runtime('chainlinear.control', wasm);
const narrow = 1n << 63n, wide = 1n << 4096n;
type Matrix = readonly (readonly bigint[])[];
type Plan = { matrix: bigint[][]; swaps: number[] };

function snapshot(input: Matrix, limit: bigint) {
  if (!Array.isArray(input)) return;
  const m = input.length;
  if (m < 2 || m > 64) return;
  const min = limit === narrow ? -limit : 1n-limit;
  const matrix: bigint[][] = [];
  for (let i = 0; i < m; i++) {
    const row = input[i];
    if (!Array.isArray(row)) return;
    const width = row.length;
    if (width < 3 || width > 33 || width > m+1 || (i && width !== matrix[0].length)) return;
    const copy: bigint[] = [];
    for (let j = 0; j < width; j++) {
      const x = row[j];
      if (typeof x !== 'bigint' || x < min || x >= limit) return;
      copy.push(x);
    }
    matrix.push(copy);
  }
  return matrix;
}

// Compatibility reference only. Includes the last column and every
// redundant row. An inconsistent RHS is a valid full-rank receipt.
function reduce(matrix: bigint[][], limit: bigint): Plan | undefined {
  const n = matrix[0].length-1, min = limit === narrow ? -limit : 1n-limit;
  const swaps: number[] = [];
  let previous = 1n;
  for (let k = 0; k < n; k++) {
    let r = k;
    while (r < matrix.length && matrix[r][k] === 0n) r++;
    if (r === matrix.length) return;
    swaps.push(r);
    [matrix[k],matrix[r]] = [matrix[r],matrix[k]];
    const pivot = matrix[k];
    for (let i = k+1; i < matrix.length; i++) {
      const row = matrix[i];
      for (let j = k+1; j <= n; j++) {
        const value = exactInt.fuse(row[j], pivot[k], row[k], -pivot[j]);
        if (exactInt.rem(value, previous) !== 0n) return;
        const quotient = exactInt.quot(value, previous);
        if (quotient < min || quotient >= limit) return;
        row[j] = quotient;
      }
      row[k] = 0n;
    }
    previous = pivot[k];
  }
  return { matrix, swaps };
}

// An operation names one exact primitive, never a host-controlled loop
// over a pivot, an equation, or a return path. The marker vector identifies
// nonzero entries of the current column or of the current replay row.
const enum Op {
  Unavailable, Decline, Done, Select, Swap, Probe, Update, Clear, Pivot,
  Redundant, Attribute, Scale, Panel, Normalize, Begin, Term, Coordinate,
  Residual, Forward = 100, Backward = 101,
}
type Ticket = [Op,number,number,number];
type Reply = { x: number; y: number; z: number; flags: Uint8Array };
type Dispatch = (ticket: Ticket, out: Reply) => void;
const empty = new Uint8Array(0);

function schedule(m: number, n: number, start: Op, dispatch: Dispatch) {
  return control.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(64);
    const flags = new Uint8Array(buffer, Number(ptr), 64);
    const reply: Reply = { x: 0, y: 0, z: 0, flags: empty };
    let ticket: Ticket = [start,0,0,0];
    // At most two actions per entry below a pivot, one clear per row,
    // and three per pivot. Replay needs at most 96 rows of 32 terms.
    // This guard also prevents a damaged pair of exports from spinning.
    for (let fuel = 70000; fuel; fuel--) {
      const { x, y, z, flags: expected } = reply;
      const length = BigInt(expected.length);
      const [op,a,b,c] = ticket;
      flags.set(expected);
      const t = fn.chain_schedule(m,n,op,a,b,c,x,y,z,ptr,length);
      if (!Array.isArray(t) || t.length !== 4 || buffer !== memory.buffer
          || expected.some((bit,i) => bit !== flags[i])) invalid();
      for (let i=0; i<4; i++) {
        const word = t[i];
        if (typeof word !== 'number' || !Number.isInteger(word) || word < 0 || word > 64 || Object.is(word,-0)) invalid();
      }
      const [code,u,v,w] = t as Ticket;
      if (fn.verify_schedule(m,n,op,a,b,c,x,y,z,ptr,length,code,u,v,w) !== 1
          || buffer !== memory.buffer || expected.some((bit,i) => bit !== flags[i])) invalid();
      if (code <= Op.Done) return code;
      ticket = [code,u,v,w];
      reply.x = reply.y = reply.z = 0;
      reply.flags = empty;
      dispatch(ticket,reply);
    }
    return invalid();
  });
}

// Serialize the exact division receipt. Rattle decides which widths fit
// and whether a nonzero remainder is a checked decline or a broken proof.
function division(numerator: bigint | undefined, divisor: bigint, out: Reply) {
  const result = numerator != null ? limbDivRem(numerator,divisor) : undefined;
  if (!result) return;
  const { quotient, remainder } = result;
  out.x = 1;
  out.y = +(remainder !== 0n);
  out.z = quotient.toString(16).length - +(quotient < 0n);
  return quotient;
}

// Only arithmetic and data transfer happen in the callback. The native
// cursor supplies every index, pivot choice and continuation. Zero flags
// avoid reducing the original column modulo the row selector's prime.
function widePlan(matrix: bigint[][]): Plan | false | undefined {
  const n = matrix[0].length-1;
  const swaps: number[] = [];
  let previous = 1n;
  const status = schedule(matrix.length,n,Op.Forward,([op,k,i,j],out) => {
    switch (op) {
      case Op.Select: {
        const support = matrix.slice(k).map(row => [row[k] === 0n ? 0n : 1n]);
        out.flags = Uint8Array.from(support,([v]) => Number(v));
        const pick = independentRows(support);
        out.x = !pick || pick.length > 1 ? 0xffff_ffff : pick.length ? pick[0]+1 : 0;
        break;
      }
      case Op.Swap:
        swaps[k] = i;
        [matrix[k],matrix[i]] = [matrix[i],matrix[k]];
        break;
      case Op.Probe:
        out.x = +(matrix[i][j] !== 0n);
        out.y = +(matrix[i][k] !== 0n);
        out.z = +(matrix[k][j] !== 0n);
        break;
      case Op.Update: {
        const row = matrix[i], pivot = matrix[k];
        const value = limbFuse(row[j],pivot[k],-row[k],pivot[j]);
        const q = division(value,previous,out);
        if (q != null) row[j] = q;
        break;
      }
      case Op.Clear:
        matrix[i][k] = 0n;
        break;
      case Op.Pivot:
        previous = matrix[k][k];
        break;
      default: invalid();
    }
  });
  if (status === Op.Done) return {matrix,swaps};
  if (status === Op.Decline || (status == null && rattleOnly)) return;
  return false;
}

type Coordinates = { values: Q[]; pivots: number[] };

// A full-rank plan may contain a contradictory extra equation. The
// schedule must discharge every such row, recheck every coordinate by
// ordered rational arithmetic, then replay all original equations.
export function chainCoordinates(input: Matrix, {matrix,swaps}: Plan): Coordinates | false | undefined {
  const m = input.length, n = input[0].length-1;
  const order = input.map((_,i) => i);
  const numerators = Array<bigint>(n), values = Array<Q>(n);
  let scale = 0n, rhs: Q | undefined;
  let row: readonly bigint[] = [], presence = empty;
  const status = schedule(m,n,Op.Backward,([op,i,j,phase],out) => {
    switch (op) {
      case Op.Redundant:
        out.x = +(matrix[i][n] !== 0n);
        break;
      case Op.Attribute: {
        const r = swaps[i];
        [order[i],order[r]] = [order[r],order[i]];
        break;
      }
      case Op.Scale: {
        const d = matrix[i][i];
        scale = d < 0n ? -d : d;
        break;
      }
      case Op.Panel: {
        // At most 32 terms of 4096 by 8192 bits each, including D*b.
        const source = matrix[i];
        const xs = [source[n], ...source.slice(j,n)];
        const ys = [scale, ...numerators.slice(j)];
        const num = division(limbPanel(xs,ys,1n << 12293n),source[i],out);
        if (num != null) numerators[i] = num;
        break;
      }
      case Op.Normalize: {
        const num = numerators[i], g = rationalGcd(num,scale);
        const value = g && normalized(exactInt.quot(num,g),exactInt.quot(scale,g));
        if (value) { values[i] = value; out.x = 1; }
        break;
      }
      case Op.Begin:
        row = (phase ? input : matrix)[i];
        presence = Uint8Array.from(row.slice(0,n),x => +(x !== 0n));
        rhs = rationalFromIntegers(row[n]);
        out.flags = presence;
        out.x = +(rhs != null);
        break;
      case Op.Term: {
        const coefficient = rationalFromIntegers(row[j]);
        const term = coefficient && multiplyRational(coefficient,values[j]);
        rhs = rhs && term && subtractRational(rhs,term);
        out.flags = presence;
        out.x = +(rhs != null);
        break;
      }
      case Op.Coordinate: {
        const pivot = rationalFromIntegers(row[i]);
        const q = rhs && pivot && divideRational(rhs,pivot);
        out.x = +(q?.numerator === values[i].numerator);
        out.y = +(q?.denominator === values[i].denominator);
        break;
      }
      case Op.Residual:
        out.x = +(rhs?.numerator === '0');
        break;
      default: invalid();
    }
  });
  if (status === Op.Done) return {values,pivots:order.slice(0,n)};
  if (status === Op.Decline || (status == null && rattleOnly)) return;
  return false;
}

export function exactChainLinearPlan(input: Matrix): Plan | undefined {
  const matrix = snapshot(input,wide);
  if (!matrix) return;
  if (flowKernelEnabled) {
    const result = widePlan(matrix.map(row => row.slice()));
    if (result !== false) return result;
  }
  return legacyCalculation('rt.chainlinear.reduce', () => reduce(matrix,wide));
}

function invalid(): never {
  throw new Error('Invalid chain linear receipt');
}

/** An augmented matrix with one RHS column. Swap indices refer to the
 * current row order immediately before each pivot. */
export function chainLinearPlan(input: Matrix): Plan | undefined {
  if (!rt.enabled) return;
  const original = snapshot(input,narrow);
  if (!original) return;
  return rt.call(({fn,workspace,memory}) => {
    const m = original.length, n = original[0].length-1, size = m*(n+1);
    const {ptr} = workspace(8*size+4*n);
    const offset = Number(ptr)+8*size;
    const run = (review: boolean) => {
      const data = new BigInt64Array(memory.buffer,Number(ptr),size);
      for (let i = 0; i < m; i++) data.set(original[i],i*(n+1));
      new Uint32Array(memory.buffer,offset,n).fill(0xffff_ffff);
      const args = [m,n,ptr,BigInt(size),BigInt(offset),BigInt(n)] as const;
      const status = review ? fn.review_chain(...args) : fn.chain_linear(...args);
      if (status !== 1 && status !== 0) invalid();
      // A legitimate memory.grow may have detached both views.
      return status === 1 ? {
        data:new BigInt64Array(memory.buffer,Number(ptr),size).slice(),
        swaps:new Uint32Array(memory.buffer,offset,n).slice(),
      } : undefined;
    };
    const first = run(false), second = run(true);
    if (!first && !second) return;
    if (!first || !second || !first.data.every((v,i) => v === second.data[i])
        || !first.swaps.every((v,i) => v === second.swaps[i])) invalid();
    const matrix = Array.from({length:m},(_,i) =>
      Array.from(first.data.subarray(i*(n+1),(i+1)*(n+1))));
    return { matrix, swaps:Array.from(first.swaps) };
  });
}
