// Decisions for the optional scaled Bareiss solve. A receipt can only
// decline the narrow path, or select an ordering for checked arithmetic.
// It never certifies the solution or charges an elimination.
import { fitsLimbs, limbBytes, padMagnitude, readMagnitude, writeMagnitude } from './limbCodec';
import { limbMul } from './limbmul';
import { wordCheck } from './wordcheck';
import { limbDivRem } from './limbdiv';
import { prefixFactor } from './limbgcd';
import { orderedGcd } from './strictRational';
import { rattleOnly } from './execution';
import { runtime, type KernelApi } from './runtime';
import { wasm } from './scaleplan.generated';
import type { BasisEntries } from './exactbasis';

const rt = runtime('scaleplan', wasm);
const I64 = 1n << 63n, U128 = 1n << 128n;
const abs = (x: bigint) => x < 0n ? -x : x;
const word = (x: unknown): x is bigint => typeof x === 'bigint' && BigInt.asIntN(64, x) === x;
const code = (x: unknown, maximum: number): x is number =>
  typeof x === 'number' && Number.isInteger(x) && !Object.is(x,-0) && x >= 0 && x <= maximum;

function stage(workspace: KernelApi['workspace'], words: number) {
  const {ptr,buffer} = workspace(words*16+8);
  const base = (ptr+15n) & ~15n;
  return { base, view: new DataView(buffer,Number(base),words*16) };
}

function put(view: DataView, i: number, x: bigint) {
  view.setBigUint64(i * 16, x, true);
  view.setBigUint64(i * 16 + 8, x >> 64n, true);
}

function invalid(): never { throw new Error('Invalid scaleplan receipt'); }

// All exports in this module share one non-reentrant runtime. Save an
// independent copy of the input, accept writes to the declared output
// span once, and require both panels to stay intact during the review.
let saved = new Uint32Array(0);
function frame(memory: WebAssembly.Memory, view: DataView) {
  const actual = new Uint32Array(view.buffer, view.byteOffset, view.byteLength / 4);
  const count = actual.length;
  if (count <= 65536 && count > saved.length) saved = new Uint32Array(Math.min(65536, Math.max(256, count * 2)));
  const copy = count > saved.length ? actual.slice() : saved;
  if (copy === saved) copy.set(actual);
  return (first = 0, writes = 0) => {
    if (actual.buffer !== memory.buffer) return invalid();
    for (let i = 0; i < first; i++) if (actual[i] !== copy[i]) return invalid();
    if (writes) copy.set(actual.subarray(first, first+writes), first);
    for (let i = first+writes; i < count; i++) if (actual[i] !== copy[i]) return invalid();
  };
}

function unchanged<T>(values: readonly T[], before: readonly T[]) {
  if (values.length !== before.length) return invalid();
  for (let i = 0; i < before.length; i++) if (values[i] !== before[i]) return invalid();
}

// The selected coordinate is omitted on both axes. The kernel's
// reviewer replays the original 32-step prefixes using quotient products,
// then checks the signed bound by multiplication rather than division.
export function probeScale(entries: BasisEntries, i: number, k: number) {
  if (!rt.enabled || !Number.isInteger(i) || i < 0 || i >= entries.end.length ||
      !Number.isInteger(k) || k < 0 || k >= entries.values.length) return;
  const end = entries.end.slice(), index = entries.index.slice(), values = entries.values.slice();
  const start = i ? end[i-1] : 0, stop = end[i], j = index[k];
  const z = values[k];
  if (typeof z !== 'bigint' || !z || abs(z) >= U128 || index.length !== values.length ||
      !Number.isInteger(start) || !Number.isInteger(stop) || start < 0 || stop > values.length ||
      k < start || k >= stop) return;
  const row: bigint[] = [], column: bigint[] = [];
  for (let p = 0; p < values.length; p++) {
    if (p === k) continue;
    const here = start <= p && p < stop;
    if (!here && index[p] !== j) continue;
    const v = values[p];
    if (typeof v !== 'bigint' || abs(v) >= U128) return;
    (here ? row : column).push(abs(v));
  }
  return rt.call(({workspace,fn,memory}) => {
    const {base:ptr,view} = stage(workspace,1 + row.length + column.length);
    put(view,0,abs(z));
    let cursor = 1;
    for (const v of row) put(view,cursor++,v);
    for (const v of column) put(view,cursor++,v);
    const check = frame(memory,view);
    const input = [ptr,1n,ptr+16n,BigInt(row.length),
      ptr+BigInt(16*(1+row.length)),BigInt(column.length),Number(z < 0n)] as const;
    const status = fn.probe_scale(...input);
    check();
    if (!code(status,1) || fn.review_probe_scale(...input,status) !== 1) return invalid();
    check();
    unchanged(entries.end,end);
    unchanged(entries.index,index);
    unchanged(entries.values,values);
    return status === 1;
  });
}

// One producer and one verifier for all rows, or all reduced columns.
// Spans include their seed. Batch zero is the legacy wire code for the
// unit on an all-zero line. A broken batch publishes no partial factors.
export function batchContents(lines: bigint[][], seeds?: bigint[]) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 192 ||
      (seeds !== undefined && (!Array.isArray(seeds) || seeds.length !== lines.length))) return;
  const n = lines.length, rhs = seeds?.slice();
  const original: bigint[][] = [];
  let size = n;
  for (let i = 0; i < n; i++) {
    const line = lines[i];
    if (!Array.isArray(line) || line.length > 192 ||
        (rhs && (typeof rhs[i] !== 'bigint' || abs(rhs[i]) >= U128))) return;
    const copy = line.slice();
    for (const x of copy) if (typeof x !== 'bigint' || abs(x) >= U128) return;
    original.push(copy);
    size += copy.length;
  }
  return rt.call(({workspace,fn,memory}) => {
    const words = size + n + Math.ceil(n/2);
    const {base,view} = stage(workspace,words);
    const ranges = (size+n)*16;
    let pos = 0;
    for (let i = 0; i < n; i++) {
      view.setUint32(ranges+8*i,pos,true);
      put(view,pos++,abs(rhs?.[i] ?? 0n));
      for (const x of original[i]) put(view,pos++,abs(x));
      view.setUint32(ranges+8*i+4,pos,true);
    }
    const count = BigInt(n), output = base + BigInt(size*16);
    const args = [base,BigInt(size),base+BigInt(ranges),count,output,count] as const;
    const check = frame(memory,view);
    if (fn.common_batch(...args) !== 1) return invalid();
    check(size*4,n*4);
    if (fn.review_common_batch(...args) !== 1) return invalid();
    check();
    if (lines.length !== n) return invalid();
    if (seeds && rhs) unchanged(seeds,rhs);
    const out = new DataView(memory.buffer,Number(output),n*16);
    const factors: bigint[] = [];
    for (let i = 0; i < n; i++) {
      unchanged(lines[i],original[i]);
      const g = out.getBigUint64(i*16,true) | (out.getBigUint64(i*16+8,true) << 64n);
      factors.push(g || 1n);
    }
    return factors;
  }) ?? null;
}

// Undefined requests the arbitrary-width route. Null rejects a failed
// receipt. The scalar ABI returns the normalized factor, including one.
export function scaleContent(values: bigint[], seed: bigint, start: number, end: number) {
  if (!Array.isArray(values) || typeof seed !== 'bigint' || abs(seed) >= U128 ||
      !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
      end > values.length || end - start > 192) return;
  const n = values.length, input = values.slice(start,end);
  for (const x of input) if (typeof x !== 'bigint' || abs(x) >= U128) return;
  return rt.call(({workspace,fn,memory}) => {
    const size = input.length + 1;
    const {base:ptr,view} = stage(workspace,size);
    put(view,0,abs(seed));
    for (let k = 0; k < input.length; k++) put(view,k+1,abs(input[k]));
    const check = frame(memory,view);
    const count = BigInt(size);
    const response = fn.common_scale(ptr,count);
    check();
    if (!Array.isArray(response) || response.length !== 2) return invalid();
    const lo = response[0], hi = response[1];
    if (!word(lo) || !word(hi) || fn.review_common_scale(ptr,count,lo,hi) !== 1) return invalid();
    check();
    if (response[0] !== lo || response[1] !== hi || response.length !== 2 || values.length !== n) return invalid();
    for (let k = 0; k < input.length; k++) if (values[start+k] !== input[k]) return invalid();
    const out = [lo,hi] as const;
    return BigInt.asUintN(64,out[0]) | (BigInt.asUintN(64,out[1]) << 64n);
  }) ?? null;
}

// Preserve the original restoration ABI. Only the comparison build
// computes its own choice. The strict adapter sends saturated magnitudes
// and keeps the original order, with the RHS separate from the score.
export function restorePlan(factors: bigint[], h: bigint) {
  if (!Array.isArray(factors) || typeof h !== 'bigint' || h <= 0n || factors.length > 384) return;
  const original = factors.slice();
  for (const x of original) if (typeof x !== 'bigint' || x <= 1n) return;
  if (!rattleOnly) return !original.length && h === 1n ? 0
    : original.length < 128 && h < I64 && original.every(g => g < I64) ? 2 : 1;
  return rt.call(({workspace,fn,memory}) => {
    const count = original.length;
    const {ptr,buffer} = workspace(Math.max(8,count*12));
    const view = new DataView(buffer,Number(ptr),count*12);
    for (let k = 0; k < count; k++) view.setBigUint64(k*8,capped(original[k]),true);
    const check = frame(memory,view);
    const n = BigInt(count), tags = ptr+BigInt(count*8);
    const inputs = [ptr,n,capped(h),tags,n] as const;
    const rhs = fn.restore_tags(...inputs);
    check(2*count,count);
    if (!code(rhs,128)) return invalid();
    const plan = fn.restore_plan(tags,n,rhs);
    check();
    if (!code(plan,2) || fn.review_restore_plan(...inputs,rhs,plan) !== 1) return invalid();
    check();
    unchanged(factors,original);
    return plan;
  });
}

const U64_MAX = (1n << 64n) - 1n, SOURCE_LIMIT = 1n << 4096n;
const capped = (x: bigint) => x > U64_MAX ? U64_MAX : x;

// Wide inputs use the existing audited limb modules. Interning records
// exact identity only. In particular, different large values must not
// become equal because both saturate to the same machine word.
function tokens() {
  const ids = new Map<bigint,number>([[0n,0],[1n,1]]);
  return (x: bigint) => {
    const id = ids.get(x);
    if (id !== undefined) return id;
    const next = ids.size;
    ids.set(x,next);
    return next;
  };
}

// Both width guards fit inside the short limb ABI. Larger inputs carry
// an overflow length, while equal values still keep their original token.
const packet = new DataView(new ArrayBuffer(limbBytes));
const words = (x: bigint) => fitsLimbs(x) ? writeMagnitude(packet,0,x) : limbBytes/4+1;

function unit(api: KernelApi, ids: number[]) {
  const {fn,memory,workspace} = api;
  const {ptr,buffer} = workspace(ids.length*4);
  const view = new DataView(buffer,Number(ptr),ids.length*4);
  for (let j = 0; j < ids.length; j++) view.setUint32(4*j,ids[j],true);
  const check = frame(memory,view);
  const n = BigInt(ids.length);
  const found = fn.scale_unit(ptr,n);
  check();
  if (!code(found,1) || fn.review_scale_unit(ptr,n,found) !== 1) return invalid();
  check();
  return found === 1;
}

function resolve(api: KernelApi, status: number, id: number, width: number) {
  const {fn} = api;
  const op = fn.scale_resolve(status,id,width);
  if (!code(op,2) || fn.review_scale_resolve(status,id,width,op) !== 1) return invalid();
  return op;
}

function advance(api: KernelApi, mode: 0 | 1, key: ReturnType<typeof tokens>, x: bigint, y: bigint) {
  const {fn} = api;
  const a = key(x), b = key(y), width = mode ? words(y) : 0;
  const op = fn.scale_pair(mode,a,b,width);
  if (!code(op,5) || fn.review_scale_pair(mode,a,b,width,op) !== 1) return invalid();
  if (op === 1) return {value:x,skip:true};
  if (op === 2) return {value:y};
  if (op === 3) return {value:1n,unit:true};
  if (op !== 4 && op !== 5) return invalid();
  // orderedGcd distinguishes a broken receipt (null) from a checked
  // exhaustion (undefined). A 32-step prefix has no exhaustion signal.
  const result = op === 4 ? orderedGcd(x,y) : prefixFactor(x,y) ?? null;
  const status = result === null ? 0 : result === undefined ? 1 : 2;
  const next = resolve(api,status,key(result ?? 0n),0);
  if (next === 1) return {value:1n,unit:true};
  if (next === 2 && result != null) return {value:result};
}

export function wideScaleContent(values: bigint[], seed: bigint, start: number, end: number) {
  if (!rattleOnly || typeof seed !== 'bigint' || !Array.isArray(values) ||
      !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start ||
      end > values.length || end-start > 192) return;
  const n = values.length, items = values.slice(start,end);
  for (const x of items) if (typeof x !== 'bigint') return;
  return rt.call(api => {
    const key = tokens();
    const source = [abs(seed),...items.map(abs)];
    const publish = (factor: bigint) => {
      if (values.length !== n) return invalid();
      for (let k = 0; k < items.length; k++) if (items[k] !== values[start+k]) return invalid();
      return factor;
    };
    if (unit(api,source.map(key))) return publish(1n);
    let g = source[0];
    for (let i = 1; i < source.length; i++) {
      const step = advance(api,0,key,g,source[i]);
      if (!step) return;
      if (step.unit) return publish(step.value);
      g = step.value;
    }
    const action = resolve(api,3,key(g),words(g));
    if (action) return publish(action === 1 ? 1n : g);
  });
}

export function scaleProduct(factors: bigint[], h: bigint) {
  if (!rattleOnly || !Array.isArray(factors) || typeof h !== 'bigint' || h <= 0n) return;
  const original = factors.slice();
  for (const x of original) if (typeof x !== 'bigint' || x <= 1n) return;
  return rt.call(({fn}) => {
    const n = original.length, rhs = tokens()(h);
    let result = 1n, factor: bigint | undefined;
    for (let i = 0; i <= n+1; i++) {
      const width = words(result);
      const op = fn.scale_product(n,i,width,rhs);
      if (!code(op,6) || fn.review_scale_product(n,i,width,rhs,op) !== 1) return invalid();
      if (!op) return;
      if (op === 3) {
        if (factor === undefined) return invalid();
        unchanged(factors,original);
        return {factor,full:result};
      }
      if (op === 4) { result = original[i]; continue; }
      if (op !== 1) factor = result;
      if (op === 5) { result = h; continue; }
      if (op === 6) continue;
      const value = op === 1 ? original[i] : h;
      const next = limbMul(result,value);
      if (next === undefined || wordCheck(result,value,0n,0n,next) !== true) return;
      result = next;
    }
    return invalid();
  });
}

function pack256(view: DataView, offset: number, value: bigint) {
  const n = writeMagnitude(view,offset,BigInt.asUintN(256,value));
  padMagnitude(view,offset,n,8);
}

function limit(api: KernelApi, x: bigint, negative: number) {
  const {fn,memory} = api;
  const {base,view} = stage(api.workspace,4);
  const width = words(x);
  pack256(view,0,x);
  const check = frame(memory,view);
  const raw = fn.scale_bound(base,2n,negative,width);
  check();
  if (!Array.isArray(raw) || raw.length !== 4) return invalid();
  const copy = [raw[0],raw[1],raw[2],raw[3]];
  for (let j = 0; j < copy.length; j++) {
    const v = copy[j];
    if (!word(v)) return invalid();
    view.setBigInt64(32+8*j,v,true);
  }
  check(8,8);
  if (fn.review_scale_bound(base,2n,negative,width,BigInt(view.byteOffset+32),2n) !== 1) return invalid();
  check();
  unchanged(raw,copy);
  return readMagnitude(view,32,8);
}

function gate(api: KernelApi, phase: 0 | 1, x: bigint, y: bigint) {
  if (BigInt.asUintN(256,x) !== x || BigInt.asUintN(256,y) !== y) return invalid();
  const {fn,memory} = api;
  const {base,view} = stage(api.workspace,4);
  pack256(view,0,x);
  pack256(view,32,y);
  const check = frame(memory,view);
  const op = fn.scale_gate(base,4n,phase);
  check();
  if (!code(op,3) || fn.review_scale_gate(base,4n,phase,op) !== 1) return invalid();
  check();
  return op;
}

// The two axes retain the original independent stopping positions.
// Only an approved column hit may skip the optional narrow solve.
export function wideScaleProbe(matrix: bigint[][], i: number, j: number, value: bigint) {
  if (!rattleOnly || !Array.isArray(matrix) || matrix.length > 192 ||
      !Number.isInteger(i) || !Number.isInteger(j) || i < 0 || j < 0 ||
      i >= matrix.length || j >= matrix.length || typeof value !== 'bigint' ||
      matrix[i]?.[j] !== value) return;
  const n = matrix.length;
  const row = Array.from({length:n},(_,t)=>matrix[i]?.[t]);
  const col = Array.from({length:n},(_,t)=>matrix[t]?.[j]);
  const sample = (x: bigint | undefined) => typeof x === 'bigint' ? abs(x) : 0n;
  return rt.call(api => {
    const x = abs(value), key = tokens();
    const threshold = limit(api,x,Number(value < 0n));
    if (!threshold) return false;
    let r = x;
    for (let k = 0; k < n; k++) if (k !== j) {
      const step = advance(api,1,key,r,sample(row[k]));
      if (!step) return;
      r = step.value;
      if (step.unit) break;
    }
    const op = gate(api,0,r,threshold);
    if (!op) return false;
    const bound = op === 1 ? threshold : limbDivRem(threshold,r)?.quotient;
    if (bound === undefined) return;
    let c = x;
    for (let k = 0; k < n; k++) if (k !== i) {
      const step = advance(api,1,key,c,sample(col[k]));
      if (!step) return;
      if (step.skip) continue;
      c = step.value;
      if (gate(api,1,c,bound) === 3) {
        if (matrix.length !== n) return invalid();
        for (let t = 0; t < n; t++)
          if (matrix[i]?.[t] !== row[t] || matrix[t]?.[j] !== col[t]) return invalid();
        return true;
      }
    }
    return false;
  });
}

// The signed batch may have declined for reasons unrelated to width.
// Only a checked wide reply authorizes the optional two-module lift.
// Saturation preserves both i64 boundaries. If common is representable,
// every denominator is too, and a representable x is stored exactly.
export function sourceWidth(nums: readonly bigint[], ds: readonly bigint[], common: bigint) {
  if (!rt.enabled || !Array.isArray(nums) || !Array.isArray(ds) ||
      typeof common !== 'bigint' || common <= 0n || common >= SOURCE_LIMIT) return;
  const n = nums.length;
  if (!Number.isInteger(n) || n < 1 || n > 513 || ds.length !== n) return;
  return rt.call(({fn,workspace,memory}) => {
    if (typeof fn.source_width !== 'function' || typeof fn.review_source_width !== 'function') return;
    const {ptr,buffer} = workspace(n * 24);
    const rows = new DataView(buffer,Number(ptr),n * 24);
    const saved = new Array<bigint>(2 * n);
    for (let i = 0; i < n; i++) {
      const x = nums[i], d = ds[i];
      if (typeof x !== 'bigint' || typeof d !== 'bigint' || abs(x) >= SOURCE_LIMIT ||
          d <= 0n || d > common) return;
      saved[i] = x;
      saved[n+i] = d;
      rows.setBigUint64(i*24,capped(abs(x)),true);
      rows.setBigUint64(i*24+8,capped(d),true);
      rows.setBigUint64(i*24+16,x < 0n ? 1n : 0n,true);
    }
    const input = [ptr, BigInt(n), capped(common)] as const;
    const intact = () => {
      const current = memory.buffer;
      const after = current === buffer ? rows : new DataView(current, Number(ptr), n * 24);
      if (nums.length !== n || ds.length !== n) return false;
      for (let i = 0; i < n; i++) {
        const x = saved[i], d = saved[n+i];
        if (nums[i] !== x || ds[i] !== d) return false;
        if (after.getBigUint64(i*24, true) !== capped(abs(x)) ||
            after.getBigUint64(i*24+8, true) !== capped(d) ||
            after.getBigUint64(i*24+16, true) !== (x < 0n ? 1n : 0n))
          throw new Error('Modified source width frame');
      }
      return true;
    };
    const code = fn.source_width(...input);
    if (!intact() || Object.is(code, 0)) return;
    // A declined optional lift costs no product. A real decision is
    // replayed using exclusive signed bounds on the unchanged input.
    if (code !== 1 && code !== 2 || fn.review_source_width(...input, code) !== 1)
      throw new Error('Invalid source width');
    if (!intact()) return;
    return code === 2;
  });
}
