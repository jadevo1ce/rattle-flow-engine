import type { EmptyBoxBinding } from './discretebox';
import { wordCheck } from './wordcheck';
import { wasm } from './boxsplit.generated';
import { limbAdd } from './limbadd';
import { limbFuse } from './limbfuse';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('boxsplit', wasm, 65536, 'order_slice', 'review_order_slice');
type Functions = KernelApi['fn'];
type Pair = readonly [bigint,bigint];

function invalid(): never { throw new Error('Invalid split_box receipt'); }

// Snapshot only own data words, before a second Wasm call can coerce
// arguments or read the same array through a different iterator.
function field(tuple: unknown, size: number, index: number): unknown {
  if (!Array.isArray(tuple) || tuple.length !== size) return invalid();
  return Object.getOwnPropertyDescriptor(tuple,index)?.value;
}

function code(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || Object.is(value,-0)
    || value < 0 || value > 0xffff_ffff) return invalid();
  return value;
}

const signed = (value: unknown): value is bigint =>
  typeof value === 'bigint' && BigInt.asIntN(64,value) === value;
function digit(value: unknown): bigint {
  if (typeof value !== 'bigint' || BigInt.asUintN(63,value) !== value) return invalid();
  return value;
}

function narrow(fn: Functions, lo: bigint, hi: bigint, integral: boolean): Pair | undefined {
  const reply = fn.split_box(lo,hi,+integral);
  const ok = code(field(reply,3,0));
  const left = field(reply,3,1), right = field(reply,3,2);
  if (ok > 1 || !signed(left) || !signed(right) ||
      fn.accept_box(lo,hi,+integral,ok,left,right) !== 1) return invalid();
  return ok ? [left,right] : undefined;
}

/**
 * Signed i64 transport. The inverse predicate independently checks the
 * floor, adjacency, interval and legitimacy of a zero-status reply.
 */
export function splitBox(lo: bigint, hi: bigint, integral: boolean): Pair | undefined {
  if (!rt.enabled || !signed(lo) || !signed(hi) || typeof integral !== 'boolean') return;
  return rt.call(({fn}) => narrow(fn,lo,hi,integral));
}

// Signed base 2^63, little endian. Every wire has at least one digit.
// Group shifts in 1008-bit pages so very large inputs need only one
// whole-bigint shift per sixteen words. Padding is pure sign extension.
const bits = 63, size = 16, page = BigInt(bits*size);
const edge = 1n << page, mask = BigInt.asUintN(bits,-1n);
type Wire = { value: bigint; words: bigint[]; negative: boolean };
function encode(value: bigint): Wire {
  const negative = value < 0n, sign = negative ? -1n : 0n;
  const words: bigint[] = [];
  let x = value;
  while (x < -edge || x >= edge) {
    let part = BigInt.asUintN(Number(page),x);
    for (let i=0; i<size; i++) {
      words.push(BigInt.asUintN(bits,part));
      part >>= 63n;
    }
    x >>= page;
  }
  do {
    words.push(BigInt.asUintN(bits,x));
    x >>= 63n;
  } while (x !== sign);
  return { value,words,negative };
}
const read = (w: Wire, i: number) => w.words[i] ?? (w.negative ? mask : 0n);

function decode(words: bigint[], tail: number): Wire {
  let value = BigInt(tail);
  for (let end=words.length; end>0;) {
    const count = Math.min(size,end);
    let part = 0n;
    for (let i=0; i<count; i++) part = (part << 63n) | words[--end];
    value = (value << BigInt(bits*count)) | part;
  }
  return encode(value);
}

function streamed(fn: Functions, a: Wire, b: Wire): Wire {
  const n = Math.max(a.words.length,b.words.length);
  const out = new Array<bigint>(n);
  let carry = 0;
  for (let i=0; i<n; i++) {
    const x = read(a,i), y = read(b,i);
    const pair = fn.add_digit(x,y,carry);
    const low = digit(field(pair,2,0)), high = code(field(pair,2,1));
    if (fn.accept_digit(x,y,carry,low,high) !== 1) return invalid();
    out[i] = low;
    carry = high;
  }
  const args = [+a.negative,+b.negative,carry] as const;
  const tail = fn.add_tail(...args);
  if (typeof tail !== 'number' || !Number.isInteger(tail) ||
      !Object.is(tail,fn.review_tail(...args))) return invalid();
  return decode(out,tail);
}

function translate(fn: Functions, a: Wire, b: Wire): Wire | undefined {
  const x = a.words.length, y = b.words.length;
  for (const tried of [0,1]) {
    const mode = code(fn.sum_route(x,y,tried));
    if (fn.accept_sum(x,y,tried,mode) !== 1) return invalid();
    switch (mode) {
      case 1: {
        const sum = limbAdd(a.value,b.value);
        if (sum !== undefined && wordCheck(sum,1n,b.value,-1n,a.value) === true) return encode(sum);
        break;
      }
      case 2: {
        const sum = limbFuse(a.value,1n,b.value,1n);
        return sum === undefined ? undefined : encode(sum);
      }
      case 3: return streamed(fn,a,b);
      default: return invalid();
    }
  }
  return invalid();
}

function offset(fn: Functions, width: Wire): Wire {
  const out = new Array<bigint>(width.words.length);
  for (let i=0; i<out.length; i++) {
    const x = read(width,i), y = read(width,i+1), first = +(i === 0);
    const word = digit(fn.offset_digit(first,x,y));
    if (fn.accept_offset(first,x,y,word) !== 1) return invalid();
    out[i] = word;
  }
  return decode(out,0);
}

// Check both original equations on every digit, then close the three
// carry streams against the four *signed* high parts. No second split.
function audited(fn: Functions, x: Wire, y: Wire, l: Wire, r: Wire, integral: boolean): Pair {
  const n = Math.max(x.words.length,y.words.length,l.words.length,r.words.length);
  let state = 0;
  for (let i=0; i<n; i++) {
    const a = read(x,i), b = read(y,i), c = read(l,i), d = read(r,i);
    const reply = code(fn.audit_digit(a,b,c,d,state,+integral));
    if (!reply || fn.accept_audit(a,b,c,d,state,+integral,reply) !== 1) return invalid();
    state = reply;
  }
  const args = [+x.negative,+y.negative,+l.negative,+r.negative,state] as const;
  if (fn.audit_end(...args) !== 1 || fn.review_end(...args) !== 1) return invalid();
  return [l.value,r.value];
}

/** Split any signed endpoints using one split_box call. The kernel
 * chooses the original or translated grid and emits the slot sequence.
 * No alternate split may be attempted after a refusal. */
export function splitGlobalBox(lo: bigint, hi: bigint, integral: boolean): Pair | undefined {
  if (!rt.enabled || typeof lo !== 'bigint' || typeof hi !== 'bigint' || typeof integral !== 'boolean') return;
  return rt.call(({fn}) => {
    const x = encode(lo), y = encode(hi);
    const args = [x.words.length,y.words.length,x.words[0],y.words[0],+integral] as const;
    const route = code(fn.box_route(...args));
    if (fn.accept_route(...args,route) !== 1) return invalid();
    if (route === 0) return;
    if (route === 1) return narrow(fn,lo,hi,integral);
    const slots = [x,y,encode(1n)];
    for (let stage=0; stage<8; stage++) {
      const negative = +(slots[4]?.negative ?? false);
      const op = code(fn.box_step(stage,+integral,negative));
      if (fn.accept_step(stage,+integral,negative,op) !== 1) return invalid();
      if (!op) return;
      const a = slots[(op >>> 4) & 15], b = slots[op & 15];
      if (!a || !b) return invalid();
      switch (op >>> 8) {
        case 1:
        case 2: {
          const sum = translate(fn,a,(op >>> 8) === 1 ? b : encode(-b.value));
          if (!sum) return;
          slots.push(sum);
          break;
        }
        case 3: {
          const pair = narrow(fn,-1n,a.words[0],integral);
          if (!pair) return;
          slots.push(encode(pair[0]),encode(pair[1]));
          break;
        }
        case 4: slots.push(offset(fn,a)); break;
        case 5: slots.push(a); break;
        case 6: return audited(fn,x,y,a,b,integral);
        default: return invalid();
      }
    }
    return invalid();
  });
}

// Both validators read the discrete_check matrix in its original layout.
// Append the dense source rows after the full fixed-size box packet, so
// even unused bytes stay protected against writes in either replay.
export function bindOrderSlice(basis: BigInt64Array, side: number, ranks: number): EmptyBoxBinding {
  return (nodes, write, check) => {
    if (nodes !== ranks || !Number.isSafeInteger(side) || side < 0 || side > 0xffff_ffff || Object.is(side, -0)) return;
    const main = rt.isolated('dedicated', 'order_slice');
    const review = rt.isolated('dedicated', 'review_order_slice');
    function prepare(api: KernelApi) {
      const { args, tail, unchanged } = write(api, basis.byteLength);
      const [widths, n, coefs, terms, indices, ids, lows, axes, rows, size, , goals, limit] = args;
      if (goals !== 0n || limit !== 1024) return;
      const source = () => new BigInt64Array(api.memory.buffer, Number(tail), basis.length);
      source().set(basis);
      const intact = () => {
        if (!unchanged()) return false;
        const live = source();
        for (let i = 0; i < basis.length; i++) if (live[i] !== basis[i]) return false;
        return true;
      };
      return { intact, words: [
        tail, BigInt(basis.length), widths, n, coefs, terms, indices, ids, lows, axes, rows, size, side,
      ] as const };
    }
    return main?.call(first => {
      if (typeof first.fn.order_slice !== 'function') return;
      const a = prepare(first);
      if (!a || first.fn.order_slice(...a.words) !== 1 || !a.intact()) return;
      return review?.call(second => {
        if (first.memory === second.memory || typeof second.fn.review_order_slice !== 'function'
            || first.fn.order_slice === second.fn.review_order_slice) return;
        const b = prepare(second);
        if (!b || second.fn.review_order_slice(...b.words) !== 1 || !a.intact() || !b.intact()) return;
        check();
        if (a.intact() && b.intact()) return true;
      });
    });
  };
}
