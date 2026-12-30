import type { runtime } from './runtime';
import { receiptWord } from './replayReceipt';
import * as integer from './replayInteger';
import { divideInteger } from './compactInteger';
import { fitsLimbs } from './limbCodec';

// Identifiers only. The operands, operation order and padding are all
// supplied by affinewide and confirmed before a page enters the cache.
const pages = {
  eliminate: 1, multiple: 2, form: 3, pair: 4,
  project: 5, original: 6, bounds: 7, expanded: 8,
  radicand: 9, above: 10, below: 11, bracket: 12,
  reduce: 13, cut: 14, contrast: 15, squares: 16,
  positive: 17, negative: 18, integral: 19, box: 20,
  delta: 21, roots: 22, negativeDen: 23, candidate: 24,
} as const;
type Page = keyof typeof pages;
const gridUnit = 1n << 80n, squareUnit = 1n << 160n;
export const affineDeclined = Symbol('incomplete affine receipt');

const uint = (x: number) => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff;
function unsigned(name: string, x: unknown) {
  if (typeof x !== 'number' || !uint(x) || Object.is(x,-0)) throw new Error('Invalid ' + name + ' word');
  return x;
}

export type LineCursor = readonly [number, number, number];
function packet(name: string, result: unknown): [number, number, number] {
  if (!Array.isArray(result) || result.length !== 3) throw new Error('Invalid ' + name);
  if (!Object.hasOwn(result,0) || !Object.hasOwn(result,1) || !Object.hasOwn(result,2))
    throw new Error('Missing ' + name + ' field');
  return [unsigned(name,result[0]),unsigned(name,result[1]),unsigned(name,result[2])];
}

function decode(words: number[]): readonly number[] {
  const steps: number[] = [];
  for (const [i,w] of words.entries()) {
    if (!w) continue;
    const op = w >>> 20, a = w >>> 15 & 31, b = w >>> 10 & 31, c = w >>> 5 & 31, d = w & 31;
    if (i !== steps.length || op < 1 || op > 10 || Math.max(a,b,c,d) >= 14+i)
      throw new Error('Invalid line_program instruction');
    steps.push(w);
  }
  if (!steps.length) throw new Error('Empty line_program');
  return Object.freeze(steps);
}

// Both division opcodes require exact quotients. A nonzero signed
// remainder rejects the entire page before the next instruction.
function quotient(a: bigint, b: bigint) {
  if (!b) throw affineDeclined;
  const result = divideInteger(a,b);
  if (result.remainder) throw affineDeclined;
  return result.quotient;
}

// The same register ABI is interpreted in Flow.AffineNative. No JS
// division, products or sums implement the exact integer instructions.
// Execute *after* leaving the staging call, so very wide operands can
// enter another Rattle module without retaining a Wasm workspace.
function apply(steps: readonly number[], args: bigint[]) {
  const r = args;
  r[8] = 0n; r[9] = 1n; r[10] = -1n; r[11] = 2n;
  r[12] = gridUnit; r[13] = squareUnit;
  for (let pos = 0; pos < steps.length; pos++) {
    const w = steps[pos], a = r[w >>> 15 & 31], b = r[w >>> 10 & 31];
    const dst = 14 + pos;
    switch (w >>> 20) {
      case 1: r[dst] = integer.gcd(a,b); break;
      case 2: r[dst] = quotient(a,b); break;
      case 3: r[dst] = -quotient(a,b); break;
      case 4: r[dst] = integer.mul(a,b); break;
      case 5: r[dst] = integer.fuse(a,b,r[w >>> 5 & 31],r[w & 31]); break;
      case 6: r[dst] = integer.sub(a,b); break;
      case 7: r[dst] = integer.add(a,b); break;
      case 8: r[dst] = -a; break;
      case 9: r[dst] = integer.rem(a,b); break;
      case 10:
        r[dst] = integer.mul(a,b);
        if (!fitsLimbs(r[dst])) throw affineDeclined;
        break;
      default: throw affineDeclined;
    }
  }
  return r.slice(14);
}

export function makeAffinePlan(rt: ReturnType<typeof runtime>) {
  const cache = new Map<Page, readonly number[]>();
  function execute(kind: Page, ...args: bigint[]) {
    if (!rt.enabled || args.length > 8) throw affineDeclined;
    let steps = cache.get(kind);
    if (!steps) {
      const id = pages[kind];
      steps = rt.call(({ fn }) => {
        const words = packet('line_program',fn.line_program(id,0))
          .concat(packet('line_program',fn.line_program(id,1)));
        if (fn.confirm_program(id,...words) !== 1) throw new Error('Inconsistent line_program');
        return decode(words);
      });
      if (!steps) throw affineDeclined;
      cache.set(kind,steps);
    }
    return apply(steps,args);
  }

  function debit(mode: number, n: number, a: number, b: number, remaining: number) {
    const args = [mode,n,a,b,remaining];
    if (!args.every(uint)) return;
    return rt.call(({ fn }) => {
      const result = fn.line_meter(...args);
      const ticket = unsigned('line_meter',result);
      if (ticket > remaining+1 || fn.check_meter(...args,ticket) !== 1)
        throw new Error('Inconsistent line_meter');
      return ticket ? ticket-1 : undefined;
    });
  }

  function layout(n: number, c: number, p: number) {
    if (![n,c,p].every(uint)) return;
    return rt.call(({ fn }) => {
      const shape = packet('line_layout',fn.line_layout(n,c,p));
      if (fn.check_layout(n,c,p,...shape) !== 1) throw new Error('Inconsistent line_layout');
      return shape;
    });
  }

  function axis(columns: Uint8Array) {
    if (columns.length > 64) return;
    return rt.call(({ fn, workspace, memory }) => {
      const n = columns.length, { ptr, buffer } = workspace(Math.max(n,1));
      new Uint8Array(buffer,Number(ptr),n).set(columns);
      const answer = fn.free_axis(ptr,BigInt(n));
      const check = () => {
        const data = new Uint8Array(memory.buffer,Number(ptr),n);
        for (let i = 0; i < n; i++) if (data[i] !== columns[i]) throw new Error('Modified free_axis input');
      };
      check();
      const index = receiptWord('free_axis',answer,fn.review_axis(ptr,BigInt(n)));
      check();
      if (index > 65 || (index < 64 && columns[index] !== 1)) throw new Error('Invalid free_axis');
      return index;
    });
  }

  function row(rank: number, count: number, equality: boolean) {
    const args = [rank,count,Number(equality)];
    return rt.call(({ fn }) => receiptWord('line_row',fn.line_row(...args),fn.review_row(...args)));
  }

  function witness(floor: bigint, d: bigint) {
    if (!rt.enabled) return;
    const [,gap,next] = execute('bracket',floor,d);
    const args = [Number(floor < 0n),Number(gap > 0n),Number(next > 0n),Number(!gap)];
    return rt.call(({ fn }) => receiptWord('line_witness',fn.line_witness(...args),fn.review_witness(...args)));
  }

  function gate(hasGoal: boolean, equality: boolean, known: boolean, preferred: boolean) {
    const args = [hasGoal,equality,known,preferred].map(Number);
    return rt.call(({ fn }) => receiptWord('line_gate',fn.line_gate(...args),fn.review_gate(...args)));
  }

  function step(cursor: LineCursor, event: number, rows: number, roots: number,
      cuts: number, seen: boolean, known: boolean): LineCursor | undefined {
    const phase = cursor[0], index = cursor[1], side = cursor[2], s = Number(seen), k = Number(known);
    if (!rt.enabled || typeof seen !== 'boolean' || typeof known !== 'boolean'
      || !uint(phase) || !uint(index) || !uint(side)
      || !uint(event) || !uint(rows) || !uint(roots) || !uint(cuts)) return;
    return rt.call(({ fn }) => {
      const next = packet('line_step',fn.line_step(phase,index,side,event,rows,roots,cuts,s,k));
      if (fn.check_step(phase,index,side,event,rows,roots,cuts,s,k,next[0],next[1],next[2]) !== 1)
        throw new Error('Inconsistent line_step');
      return next;
    });
  }

  return { execute, debit, layout, row, axis, witness, gate, step, get failed() { return rt.failed; } };
}
