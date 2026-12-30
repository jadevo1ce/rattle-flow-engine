import * as exactInt from './replayInteger';
import type { GlobalModel, Polynomial, Rational, Variable } from '../globalTypes';
import { fixedScales, fixedScores } from './fixedplan';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { wasm } from './fixedwide.generated';
import { runtime } from './runtime';

const rt = runtime('fixedwide', wasm);
const operators = ['=','<=','>='] as const;
const source = 1n << 4096n;
const scaleLimit = 1n << (63n * 32n);
const abs = (x: bigint) => x < 0n ? -x : x;
const width = (x: bigint) => x <= 0xffff_ffffn ? 1 : Math.ceil(x.toString(16).length / 8);

// Read the original input before any arithmetic dispatch. A reentrant
// callback can still reach the caller's objects but cannot change these
// factors, denominators, bounds or row assignments.
function coordinates(model: GlobalModel, point: readonly Rational[]) {
  const values: Rational[] = [];
  const boxes: Variable[] = [];
  for (let i = 0; i < point.length; i++) {
    const v = model.variables[i], x = point[i];
    if (!v || !x) return;
    const {lo,hi,integer} = v;
    if (typeof lo !== 'bigint' || typeof hi !== 'bigint' || lo > hi ||
        lo <= -source || hi >= source || (integer !== undefined && typeof integer !== 'boolean')) return;
    const {numerator:n,denominator:b} = x;
    if (typeof n !== 'bigint' || typeof b !== 'bigint' || b <= 0n || b >= scaleLimit ||
        abs(n) >= scaleLimit || (integer && b !== 1n)) return;
    values.push({numerator:n,denominator:b});
    boxes.push({lo,hi,integer});
  }
  return {values,boxes};
}

// A point outside its original box is an invalid input to this kernel,
// not a negative row receipt. Check the two cross-products before
// clearing denominators, with the existing exact comparison primitive.
function scalesOf(values: Rational[], boxes: Variable[]) {
  for (let i = 0; i < values.length; i++) {
    const {numerator:n,denominator:b} = values[i];
    if (exactInt.cross(n,1n,boxes[i].lo,b) < 0 || exactInt.cross(n,1n,boxes[i].hi,b) > 0) return;
  }
  const scales = fixedScales(values,scaleLimit);
  if (!scales) return;
  let largest = 0n;
  for (const z of scales) {
    const magnitude = abs(z);
    if (magnitude >= scaleLimit) return;
    if (magnitude > largest) largest = magnitude;
  }
  return {scales,s:width(largest)};
}

// Widths count magnitude words. Each zero-padded slot starts with a
// separate sign tag and stores its unsigned magnitude least word first.
function pack(view: DataView, at: number, x: bigint) {
  if (!x) return;
  view.setUint32(4*at,x < 0n ? 2 : 1,true);
  writeMagnitude(view,4*(at+1),abs(x));
}

function unpack(view: DataView, at: number, stride: number) {
  const sign = view.getUint32(4*at,true);
  const value = readMagnitude(view,4*(at+1),stride-1);
  if (sign > 2 || (sign === 0) !== (value === 0n)) throw new Error('Invalid fixedwide sign');
  return sign === 2 ? -value : value;
}

/** Replay the original rows at a single rational point. A declined replay
 * or infeasible point gives no information about other feasible points. */
export function replayWide(model: GlobalModel, point: readonly Rational[]): Rational[] | undefined {
  return replayWidePoint(model,point) ?? undefined;
}

// Keep an actual negative receipt separate from lack of capacity.
export function replayWidePoint(model: GlobalModel, point: readonly Rational[]): Rational[] | null | undefined {
  if (!rt.enabled || !Array.isArray(model?.variables) || !Array.isArray(point) ||
      point.length !== model.variables.length || point.length > 64 ||
      !Array.isArray(model.constraints) || model.constraints.length > 512 ||
      (model.objectives !== undefined && (!Array.isArray(model.objectives) || model.objectives.length > 16)))
    return;
  const original = coordinates(model,point);
  if (!original) return;
  const {values,boxes} = original;
  const ops = new Uint8Array(model.constraints.length);
  const polys: Polynomial[] = [];
  for (let i = 0; i < ops.length; i++) {
    const row = model.constraints[i];
    if (!row || (row.op !== '=' && row.op !== '<=' && row.op !== '>=')) return;
    ops[i] = row.op === '=' ? 0 : row.op === '<=' ? 1 : 2;
    polys.push(row.terms);
  }
  const goals = model.objectives?.length;
  polys.push(...(model.objectives ?? []));
  let total = 0;
  for (const p of polys) if (!Array.isArray(p) || (total += p.length) > 8192) return;

  const tags = new Uint32Array(3*total);
  const weights = new Array<bigint>(total);
  let largest = 0n, index = 0;
  for (let row = 0; row < polys.length; row++) {
    for (const term of polys[row]) {
      if (!Array.isArray(term) || term.length !== 3) return;
      const [c,i,j] = term;
      if (typeof c !== 'bigint' || !Number.isInteger(i) || i < -1 || i >= values.length ||
          !Number.isInteger(j) || j < -1 || j >= values.length) return;
      const magnitude = abs(c);
      if (magnitude > largest) largest = magnitude;
      tags[3*index] = i+1;
      tags[3*index+1] = j+1;
      tags[3*index+2] = row;
      weights[index++] = c;
    }
  }
  // Each term is strictly below 2^(32*(2*s+k)). The extra magnitude
  // word covers all 8192 summands and every suffix undone by Rattle.
  const scaled = scalesOf(values,boxes);
  if (!scaled) return;
  const {scales,s} = scaled;
  const limit = 1n << BigInt(32 * (127 - 2*s));
  if (largest >= limit) return;

  // Verify object contents, not identities. These loops only compare
  // against the captured input, including empty rows and tied objectives.
  function unchanged() {
    if (!Array.isArray(model.variables) || model.variables.length !== boxes.length ||
        point.length !== values.length || !Array.isArray(model.constraints) ||
        model.constraints.length !== ops.length || model.objectives?.length !== goals ||
        (goals === undefined ? model.objectives !== undefined : !Array.isArray(model.objectives))) return false;
    for (let i = 0; i < boxes.length; i++) {
      const v = model.variables[i], x = point[i];
      if (!v || !x || v.lo !== boxes[i].lo || v.hi !== boxes[i].hi || v.integer !== boxes[i].integer ||
          x.numerator !== values[i].numerator || x.denominator !== values[i].denominator) return false;
    }
    let at = 0;
    for (let r = 0; r < polys.length; r++) {
      const row = model.constraints[r];
      if (r < ops.length && row?.op !== operators[ops[r]]) return false;
      const terms = r < ops.length ? row.terms : model.objectives?.[r-ops.length];
      if (!Array.isArray(terms)) return false;
      for (const term of terms) {
        if (!Array.isArray(term) || term.length !== 3 || term[0] !== weights[at] ||
            term[1] !== tags[3*at]-1 || term[2] !== tags[3*at+1]-1 || tags[3*at+2] !== r) return false;
        at++;
      }
    }
    return at === total;
  }

  const k = width(largest), stride = 2*s + k + 2;
  const ns = scales.length * (s+1), nw = total * (k+1), no = polys.length * stride;
  const output = ns + nw + tags.length, end = output + no;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(4*end + ops.length);
    const words = new Uint32Array(buffer,Number(ptr),end);
    const input = new DataView(buffer,Number(ptr),4*(ns+nw));
    words.fill(0,0,ns+nw);
    for (let i = 0; i < scales.length; i++) pack(input,i*(s+1),scales[i]);
    for (let i = 0; i < total; i++) pack(input,ns+i*(k+1),weights[i]);
    words.set(tags,ns+nw);
    words.fill(0xffff_ffff,output);
    new Uint8Array(buffer,Number(ptr)+4*end,ops.length).set(ops);
    const out = ptr + BigInt(4*output);
    // External probes and memory growth must not change which problem
    // either pass checks. Keep sign and routing words detached from Wasm.
    const snapshot = words.slice(0,output);
    const base = Number(ptr);
    function stable() {
      const input = new Uint32Array(memory.buffer,base,output);
      const sourceOps = new Uint8Array(memory.buffer,base+4*end,ops.length);
      for (let i = 0; i < output; i++) if (input[i] !== snapshot[i]) invalid();
      for (let i = 0; i < ops.length; i++) if (sourceOps[i] !== ops[i]) invalid();
    }
    const args = [ptr,BigInt(ns),ptr+BigInt(4*ns),BigInt(nw),ptr+BigInt(4*(ns+nw)),
      BigInt(tags.length),ptr+BigInt(4*end),BigInt(ops.length),out,BigInt(no),BigInt(s),BigInt(k)];
    const status = fn.replay_wide(...args);
    if (status !== 1 && status !== 2) invalid();
    stable();

    // Save only the objective slots. The inverse verifier consumes the
    // whole proposed table, including conflict rows and every padding bit.
    const sums: bigint[] = [];
    if (status === 1) {
      const receipt = new DataView(memory.buffer,Number(out),4*no);
      for (let row = ops.length; row < polys.length; row++) sums.push(unpack(receipt,row*stride,stride));
    }
    if (fn.confirm_wide(...args) !== status) invalid();
    stable();
    const residual = new Uint32Array(memory.buffer,Number(out),no);
    for (let i = 0; i < no; i++) if (residual[i]) invalid();
    const result = status === 1 ? fixedScores(scales[0],sums) : null;
    if (!unchanged()) invalid();
    return result;
  });
}

function invalid(): never { throw new Error('Inconsistent fixedwide receipt'); }
