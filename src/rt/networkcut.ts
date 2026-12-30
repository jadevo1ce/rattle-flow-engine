import { rationalFromIntegers, rationalGcd, rationalParts, type SourceRational as Q } from './sourceArithmetic';
import { multiplyInteger, quotientInteger } from './extendedInteger';
import { limbDot } from './limbfuse';
import { wasm } from './networkcut.generated';
import { runtime } from './runtime';
import { legacyCalculation, rattleOnly } from './execution';

const rt = runtime('networkcut',wasm);
type Terms = readonly (readonly [number,bigint])[];
const signed = 1n << 63n, unsigned = 1n << 64n;

function valid(weights: readonly bigint[], terms: Terms, ends: Uint32Array, narrow: boolean) {
  if (!Array.isArray(weights) || !weights.length || weights.length > 65536 ||
      !Array.isArray(terms) || terms.length > 262144 ||
      !(ends instanceof Uint32Array) || !ends.length || ends.length > 65536) return false;
  for (const w of weights) if (typeof w !== 'bigint' || w <= 0n || (narrow && w >= unsigned)) return false;
  for (const term of terms) {
    if (!Array.isArray(term) || term.length !== 2 || !Number.isInteger(term[0]) || term[0] < 0 ||
        term[0] >= weights.length || typeof term[1] !== 'bigint' ||
        (narrow && (term[1] < -signed || term[1] >= signed))) return false;
  }
  let start = 0;
  for (const end of ends) {
    if (end < start) return false;
    start = end;
  }
  return start === terms.length;
}

export function exactNetworkCut(weights: readonly bigint[], terms: Terms, ends: Uint32Array): bigint[] | undefined {
  if (!valid(weights,terms,ends,false)) return;
  const result: bigint[] = [];
  let cursor = 0;
  for (const end of ends) {
    let value = 0n;
    while (cursor < end) {
      const [index,coefficient] = terms[cursor++];
      value += weights[index]*coefficient;
    }
    result.push(value);
  }
  return result;
}

// Each sparse column is an exact dot product. A checked intermediate
// can overflow i128 even if the fully reduced result fits.
export function networkCutPlan(weights: readonly bigint[], terms: Terms, ends: Uint32Array): bigint[] | undefined {
  if (!rt.enabled || !valid(weights,terms,ends,true)) return;
  return rt.call(({fn,workspace,memory}) => {
    const pairs = 8*weights.length;
    const cols = pairs+16*terms.length;
    const out = Math.ceil((cols+ends.byteLength)/16)*16;
    const size = out+16*ends.length;
    const {ptr,buffer} = workspace(size+15);
    const base = (ptr+15n) & -16n;
    const data = new DataView(buffer,Number(base),size);
    for (let i = 0; i < weights.length; i++) data.setBigUint64(i*8,weights[i],true);
    for (let i = 0; i < terms.length; i++) {
      data.setBigUint64(pairs+16*i,BigInt(terms[i][0]),true);
      data.setBigInt64(pairs+16*i+8,terms[i][1],true);
    }
    for (let i = 0; i < ends.length; i++) data.setUint32(cols+4*i,ends[i],true);
    new Uint8Array(buffer,Number(base)+out,16*ends.length).fill(0xa5);
    const length = BigInt(ends.length);
    const args = [base,BigInt(weights.length),base+BigInt(pairs),BigInt(terms.length),
      base+BigInt(cols),length,base+BigInt(out),length] as const;
    function readInputs() {
      // A grow(0) can also invalidate the old view.
      const view = new DataView(memory.buffer,Number(base),size);
      for (let i = 0; i < weights.length; i++) {
        if (view.getBigUint64(i*8,true) !== weights[i]) throw new Error('Changed network_cut weight');
      }
      for (let i = 0; i < terms.length; i++) {
        if (view.getBigUint64(pairs+16*i,true) !== BigInt(terms[i][0]) ||
            view.getBigInt64(pairs+16*i+8,true) !== terms[i][1]) throw new Error('Changed network_cut term');
      }
      for (let i = 0; i < ends.length; i++) {
        if (view.getUint32(cols+4*i,true) !== ends[i]) throw new Error('Changed network_cut column');
      }
      return view;
    }
    function read(view: DataView, i: number) {
      return (view.getBigInt64(out+16*i+8,true) << 64n) | view.getBigUint64(out+16*i,true);
    }
    const status = fn.network_cut(...args);
    const before = readInputs();
    if (status === 0) return;
    if (status !== 1) throw new Error('Invalid network_cut status');
    const result = new Array<bigint>(ends.length);
    for (let i=0;i<result.length;i++) result[i] = read(before,i);
    if (fn.review_network_cut(...args) !== 1) throw new Error('Invalid network_cut sum');
    const after = readInputs();
    for (let i=0;i<result.length;i++) {
      if (read(after,i) !== result[i]) throw new Error('Changed network_cut review');
    }
    return result;
  });
}

// Each producer and its reviewer share one private latch and workspace.
// The three pairs remain independent of a quarantined narrow dot product.
type Channel = 'network_first' | 'network_search' | 'network_scale';
let firstChannel: ReturnType<typeof runtime> | undefined;
let searchChannel: ReturnType<typeof runtime> | undefined;
let scaleChannel: ReturnType<typeof runtime> | undefined;
function endpoint(name: Channel) {
  if (!rt.enabled && !rt.failed) return;
  switch (name) {
    case 'network_first': return firstChannel ??= runtime('networkcut.network_first',wasm);
    case 'network_search': return searchChannel ??= runtime('networkcut.network_search',wasm);
    case 'network_scale': return scaleChannel ??= runtime('networkcut.network_scale',wasm);
  }
}

// Signed tags 0/1/2 = zero/negative/positive, 3 = bounded driver.
// Positive outputs are one-based so zero unambiguously means no blocker.
export function networkFirst(tags: readonly number[]): number | undefined {
  if (!Array.isArray(tags) || tags.length > 65536) return;
  const saved = new Uint32Array(tags.length);
  for (let i=0;i<saved.length;i++) {
    const tag = tags[i];
    if (!Number.isInteger(tag) || tag < 0 || tag > 3) return;
    saved[i] = tag;
  }
  const result = endpoint('network_first')?.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(saved.byteLength || 4);
    const input = new Uint32Array(buffer,Number(ptr),saved.length);
    input.set(saved);
    const length = BigInt(saved.length);
    function unchanged() {
      if (memory.buffer !== buffer || tags.length !== saved.length)
        throw new Error('Invalid network_first receipt');
      for (let i=0;i<saved.length;i++) {
        if (saved[i] !== tags[i] || input[i] !== saved[i])
          throw new Error('Changed network_first input');
      }
    }
    const packet = fn.network_first(ptr,length);
    if (!Array.isArray(packet) || packet.length !== 2 || packet[0] !== 1)
      throw new Error('Invalid network_first receipt');
    const index = packet[1];
    unchanged();
    if (typeof index !== 'number' || !Object.is(index,index>>>0) || index > saved.length ||
        fn.review_network_first(ptr,length,index) !== 1)
      throw new Error('Invalid network_first index');
    unchanged();
    return index;
  });
  if (result !== undefined || rattleOnly) return result;
  return legacyCalculation('diagnostics.networkFirst',()=>saved.indexOf(2)+1);
}

type Action = [action:number, parameter:number, balance:number, next:number];

// Retained for the explicit comparison build alone.
function replay(phase:number,a:number,b:number,c:number,d:number,e:number,f:number): Action {
  switch (phase) {
    case 0: // cursor, queue length, work, row count, incumbent size
      if (a >= b || a >= 512 || !c) return [1,0,0,0];
      return [d > e ? 2 : d > 1 ? 4 : 3,a+1,0,0];
    case 1: { // size tie on the same demand requires a margin comparison
      if (a > 96 || b > 65536) return [0,0,0,0];
      if (d === 1) return [!e && !b ? 5 : 4,0,0,0];
      const size = a+b;
      if (size === c && f === 1) return [6,0,0,0];
      if (size < c || (size === c && f === 2)) return [size === 2 ? 3 : 2,size,0,0];
      return [1,0,0,0];
    }
    case 2: return [a < b && c < 512 && (!!d || e === 2) && f !== 1 ? 2 : 1,0,0,0];
    case 3: return [a > 96 || a >= b || c >= 512 || d === 1 ? 1 : c === 511 ? 3 : 2,0,0,0];
    case 4: return [a < b ? 1 : 2,0,Math.abs(a-b),0];
    case 5: // first debit work, then decide whether to try a second row
      if (!a) return [1,0,1,0];
      return [d === 1 || (b === 2) === (c === 2) ? 2 : e === 1 && f ? 4 : 3,0,a-1,0];
    case 6:
      if (!a) return [1,0,1,0];
      return [c === 1 || d === 1 || b !== 1 ? 2 : 3,0,a-1,0];
    case 7: // advance a triangular enumeration in (i,j) order
      if (b >= d || c >= b || (!c && !a)) return [1,0,a,0];
      if (!a) return [2,0,1,0];
      return c+1 === b ? [3,b+1,a-1,0] : [3,b,a-1,c+1];
    case 8: // nonzero, positive pair, another column, crossing row
      if (!a) return [b ? 2 : 1,0,0,0];
      if (a === 1) return [b === 2 && c === 2 ? 2 : 1,0,0,0];
      if (a === 2) return [!b ? 1 : c === 1 ? 2 : 3,0,0,0];
      if (a === 3) return b ? [c === 1 ? 2 : 3,0,b-1,0] : [1,0,1,0];
  }
  return [0,0,0,0];
}

function word(x:number) { return Number.isInteger(x) && x >= 0 && x <= 0xffffffff; }

// Preserve signed i32 on the wire, including -1 for u32::MAX. Snapshot
// the producer's words before entering the independent implementation.
function receipt(name: string, raw: unknown, review: () => unknown): Action {
  if (!Array.isArray(raw) || raw.length !== 4) throw new Error('Invalid '+name+' receipt');
  const saved: Action = [raw[0],raw[1],raw[2],raw[3]];
  const checked = review();
  if (!Array.isArray(checked) || checked.length !== 4) throw new Error('Invalid '+name+' review');
  for (let i=0;i<4;i++) {
    const x = saved[i];
    if (typeof x !== 'number' || !Object.is(x,x|0) || !Object.is(x,checked[i]))
      throw new Error('Invalid '+name+' transition');
    saved[i] = x>>>0;
  }
  return saved;
}

export function networkSearch(phase:number,a:number,b=0,c=0,d=0,e=0,f=0): Action | undefined {
  if (!word(phase) || phase > 8 || !word(a) || !word(b) || !word(c) || !word(d) || !word(e) ||
      !word(f) || (phase === 8 && a > 3) || (phase === 1 && (a > 96 || b > 65536))) return;
  const result = endpoint('network_search')?.call(({fn}) =>
    receipt('network_search',fn.network_search(phase,a,b,c,d,e,f),
      ()=>fn.review_network_search(phase,a,b,c,d,e,f)));
  if (result !== undefined || rattleOnly) return result;
  return legacyCalculation('diagnostics.networkSearch',()=>replay(phase,a,b,c,d,e,f));
}

export function networkScale(kind:number,a=0,b=0,c=0,d=0): Action | undefined {
  if (!word(kind) || kind > 6 || !word(a) || !word(b) || !word(c) || !word(d)) return;
  return endpoint('network_scale')?.call(({fn}) =>
    receipt('network_scale',fn.network_scale(kind,a,b,c,d),()=>fn.review_network_scale(kind,a,b,c,d)));
}

type Column = readonly (readonly [number,Q])[];
type Entry = [number,bigint];
const unverified = Symbol('network scale unavailable');
function command(...args: Parameters<typeof networkScale>) {
  const plan = networkScale(...args);
  if (!plan) throw unverified;
  return plan;
}

// Interpret the same slot format as replayRational. These operands may
// exceed the source width before reduction, so use the extended integer
// operations and the ordered gcd, not a source fraction at every step.
function execute(program: Action, slots: bigint[]): bigint | Q | undefined {
  for (const word of program) {
    if (!word) break;
    const x = slots[(word>>>4)&15], y = slots[word&15];
    if (x === undefined || y === undefined) return;
    switch (word>>>8) {
      case 1: {
        const g = rationalGcd(x,y);
        if (!g) return;
        slots.push(g);
        break;
      }
      case 2: slots.push(quotientInteger(x,y)); break;
      case 3: slots.push(multiplyInteger(x,y)); break;
      case 4: return rationalFromIntegers(x,y);
      default: return;
    }
  }
  return slots[slots.length-1];
}

// Keep verified programs local to one vector. Equal control inputs can
// reuse a program, never a gcd, coefficient, sum or refusal. Each new
// vector still enters both endpoints, even on a graph with identical rows.
function columnEncoder(clear: Action) {
  const common: Action[] = [];
  let admittedWidth = -1;
  return (column: Column, dest: Entry[]) => {
    const parts = [];
    let d = 1n;
    for (const [index,value] of column) {
      const part = rationalParts(value);
      if (!part) return;
      const key = Number(!!part.numerator);
      const plan = common[key] ??= command(0,key);
      if (!plan[0]) continue;
      const next = execute(plan,[d,part.denominator]);
      if (typeof next !== 'bigint') return;
      const width = next.toString(2).length;
      if (width !== admittedWidth) {
        if (!command(4,width)[0]) return;
        admittedWidth = width;
      }
      d = next;
      parts.push({index,...part});
    }
    for (const {index,numerator,denominator} of parts) {
      const coefficient = execute(clear,[numerator,denominator,d]);
      if (typeof coefficient !== 'bigint') return;
      dest.push([index,coefficient]);
    }
    return d;
  };
}

function dotColumns(weights: bigint[], terms: Entry[], ends: Uint32Array) {
  const narrow = weights.every(w => BigInt.asUintN(64,w) === w) &&
    terms.every(([,x]) => BigInt.asIntN(64,x) === x);
  const [route] = command(5,weights.length,terms.length,ends.length,Number(narrow));
  if (route === 1) return networkCutPlan(weights,terms,ends);
  if (route !== 2 || !valid(weights,terms,ends,false)) return;
  const sums: bigint[] = [];
  let i = 0;
  for (const end of ends) {
    const [op,flip,bits] = command(6,end-i);
    if (op === 1) { sums.push(0n); continue; }
    if (op !== 2 || bits !== 16384) return;
    const a: bigint[] = [], b: bigint[] = [];
    while (i < end) {
      const [row,x] = terms[i++];
      a.push(weights[row]);
      b.push(b.length >= flip ? -x : x);
    }
    const sum = limbDot(a,b,1n << 16384n);
    if (sum === undefined) return;
    sums.push(sum);
  }
  return sums;
}

// A missing scheduler receipt invalidates a search, including any
// pending offers. A checked decline (e.g. width limit) skips only this
// vector. Only transport and the dispatch of verified primitives live here.
function checkedColumns(multipliers: Column, columns: readonly Column[]): Q[] | null | undefined {
  try {
    const encode = columnEncoder(command(1)), denominator = command(2), reduce = command(3);
    const integers: Entry[] = [], terms: Entry[] = [], denominators: bigint[] = [];
    const scale = encode(multipliers,integers);
    if (!scale || integers.length !== multipliers.length) return;
    const weights = integers.map(pair=>pair[1]);
    const ends = new Uint32Array(columns.length);
    for (const [j,column] of columns.entries()) {
      const d = encode(column,terms);
      if (!d) return;
      const den = execute(denominator,[d,scale]);
      if (typeof den !== 'bigint') return;
      denominators.push(den);
      ends[j] = terms.length;
    }
    const sums = dotColumns(weights,terms,ends);
    if (!sums) return;
    const values: Q[] = [];
    for (const [j,num] of sums.entries()) {
      const value = execute(reduce,[num,denominators[j]]);
      if (!value || typeof value === 'bigint') return;
      values.push(value);
    }
    return values;
  } catch (error) {
    if (error !== unverified) throw error;
    return null;
  }
}

// Comparison-only reference, kept out of the production solve surface.
function comparisonColumns(multipliers: Column, columns: readonly Column[]) {
  function clear(values: Column, dest: Entry[]) {
    const parts = [];
    let d = 1n;
    for (const [i,value] of values) {
      const term = rationalParts(value);
      if (!term) return;
      if (!term.numerator) continue;
      const gcd = rationalGcd(d,term.denominator);
      if (!gcd) return;
      d = (d/gcd)*term.denominator;
      if (d >= 1n << 4096n) return;
      parts.push({i,...term});
    }
    for (const {i,numerator,denominator} of parts) dest.push([i,numerator*(d/denominator)]);
    return d;
  }
  const integers: Entry[] = [], terms: Entry[] = [], denominators: bigint[] = [];
  const scale = clear(multipliers,integers);
  if (!scale || integers.length !== multipliers.length) return;
  const weights = integers.map(pair=>pair[1]);
  const ends = new Uint32Array(columns.length);
  for (const [j,column] of columns.entries()) {
    const d = clear(column,terms);
    if (!d) return;
    denominators.push(d*scale);
    ends[j] = terms.length;
  }
  const sums = networkCutPlan(weights,terms,ends) ??
    legacyCalculation('diagnostics.networkCut', () => exactNetworkCut(weights,terms,ends));
  if (!sums) return;
  const values: Q[] = [];
  for (const [j,num] of sums.entries()) {
    const den = denominators[j], gcd = rationalGcd(num,den);
    const value = gcd && rationalFromIntegers(num/gcd,den/gcd);
    if (!value) return;
    values.push(value);
  }
  return values;
}

export const networkColumns = rattleOnly ? checkedColumns : comparisonColumns;
