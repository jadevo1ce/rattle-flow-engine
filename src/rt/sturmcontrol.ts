import { receiptWord, receiptWords } from './replayReceipt';
import { flowKernelEnabled } from '../flow-kernel';
import { wasm } from './sturmcontrol.generated';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { runtime } from './runtime';
import { legacyCalculation, rattleOnly } from './execution';

const rt = runtime('sturmcontrol',wasm);
const abs = (x: bigint) => x < 0n ? -x : x;
const cap = 1n << 31n;
const natural = (x: number, high: number) => Number.isInteger(x) && x >= 0 && x <= high;
const fits = (x: bigint) => x >= 0n && x < cap;
const block = 1n << 256n, plan = 1n << 512n;
const size = (x: bigint) => x < block ? 0 : x < plan ? 256 : 512;

// A corrupt reply is an ordinary declined step. Actual Wasm traps still
// escape to runtime(), which quarantines the instance. The second call is
// an independently exported execution of the same proved transition.
function words(count: number, first: unknown, second: unknown) {
  try { return receiptWords('Sturm step', count, first, second); } catch { return; }
}
function word(first: unknown, second: unknown) {
  try { return receiptWord('Sturm step', first, second); } catch { return; }
}
function mixed(count: number, start64: number, first: unknown, second: unknown) {
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== count || second.length !== count) return;
  const packet = new Array<number|bigint>(count);
  for (let i=0;i<count;i++) {
    if (!Object.hasOwn(first,i) || !Object.hasOwn(second,i)) return;
    const value = first[i];
    if (i === start64 || i === start64 + 1) {
      if (typeof value !== 'bigint' || value < 0n || value !== second[i]) return;
    } else if (word(value,second[i]) === undefined) return;
    packet[i] = value;
  }
  return packet;
}

const radicalCommands = {
  order:0, common:1, norm:2, leading:3, refine:4, lex:5, bounds:6, support:7,
  settle:8, vertex:9, endpoints:10, merge:11, publish:12, grid:13, axis:14, scan:15, runs:16, aligned:17,
} as const;

/** Only tags cross this interface. Wide coefficients remain lossless in
 * the integer kernels. The second word carries the new state or precision. */
export function radicalStep(command: keyof typeof radicalCommands, x:number, y=0, z=0, t=0) {
  if (!rt.enabled || !Object.hasOwn(radicalCommands,command) || !natural(x,0xffff_ffff)
      || !natural(y,0xffff_ffff) || !natural(z,0xffff_ffff) || !natural(t,0xffff_ffff)) return;
  return rt.call(({fn}) => {
    const args = [radicalCommands[command],x,y,z,t] as const;
    return words(2,fn.radical_step(...args),fn.review_radical_step(...args));
  });
}

/** Five packed multiply-add transfers. An opcode of zero leaves all
 * registers untouched, including the two accumulators. */
export function radicalTape(lift:boolean, live:boolean, constant:boolean, field:boolean, right:boolean) {
  if (!rt.enabled || typeof lift !== 'boolean' || typeof live !== 'boolean' || typeof constant !== 'boolean'
      || typeof field !== 'boolean' || typeof right !== 'boolean') return;
  return transfers(+lift,live,constant,field,right);
}

export function radicalFormula(operation: 'difference' | 'square', common=false) {
  if (!rt.enabled || (operation !== 'difference' && operation !== 'square') || typeof common !== 'boolean') return;
  return transfers(operation === 'difference' ? 2 : 3,true,common,false,false);
}

function transfers(mode:number, live:boolean, constant:boolean, field:boolean, right:boolean) {
  return rt.call(({fn}) => {
    const args = [mode,+live,+constant,+field,+right] as const;
    return words(5,fn.radical_tape(...args),fn.review_radical_tape(...args));
  });
}

type Fuse = (a:bigint,b:bigint,c:bigint,d:bigint) => bigint;

// The low five nibbles select a destination and four input registers.
// Bit 20 flips one sign before issuing the exact multiply-add. Keeping
// all opcodes in Rattle prevents the host from choosing a cheaper formula.
export function runRadical(tape:readonly number[], fuse:Fuse, k:bigint, a:bigint, b:bigint, c:bigint,
                           e:bigint, d:bigint, square=0n, p=0n, v=0n) {
  const r = [0n,1n,k,a,b,c,e,d,square,p,v,0n,0n,0n];
  for (const op of tape) {
    if (op === 0) continue;
    const dst = (op >>> 16) & 15;
    const i = (op >>> 12) & 15, j = (op >>> 8) & 15, u = (op >>> 4) & 15, w = op & 15;
    if (op >= 0x200000 || dst < 9 || dst >= r.length || Math.max(i,j,u,w) >= r.length) return;
    r[dst] = fuse(r[i],r[j],op & 0x100000 ? -r[u] : r[u],r[w]);
  }
  return r;
}

export type Fraction = { n: bigint; d: bigint };
type Digit = { x: bigint; y: bigint; quotient: bigint; remainder: bigint };
type Midpoint = { kind:'word'; n:bigint; d:bigint } |
  { kind:'grid'; left:bigint; right:bigint; shift:bigint } | { kind:'wide' };

function exponent(d: bigint) {
  if ((d & -d) !== d) return 4096;
  return Math.min(4096,d.toString(2).length-1);
}

// Keep the unreduced cross products. Cancelling even a shared power of
// two at this point would change the Euclidean trace paid by the caller.
export function midpointPlan(lo: Fraction, hi: Fraction, grid: boolean): Midpoint | undefined {
  if (lo.d <= 0n || hi.d <= 0n) return;
  const a = abs(lo.n), b = abs(hi.n);
  const word = a < cap && b < cap && lo.d < cap && hi.d < cap;
  const l = !word && grid ? exponent(lo.d) : 4096, r = !word && grid ? exponent(hi.d) : 4096;
  const result = rt.call<Midpoint | undefined>(({fn}) => {
    const args = [word ? Number(a) : 0,word ? Number(lo.d) : 0,word ? Number(b) : 0,
      word ? Number(hi.d) : 0,+(lo.n<0n),+(hi.n<0n),+word,l,r] as const;
    const packet = mixed(5,2,fn.midpoint(...args),fn.review_midpoint(...args));
    if (!packet) return;
    const [kind,sign,x,y,k] = packet as [number,number,bigint,bigint,number];
    if (kind === 1) return {kind:'word',n:sign ? -x : x,d:y};
    if (kind === 2) return {kind:'grid',left:x,right:y,shift:BigInt(k)};
    if (kind === 3) return {kind:'wide'};
  });
  if (result || rattleOnly) return result;
  return legacyCalculation<Midpoint>('sturmcontrol.middle',() =>
    grid && (lo.d & -lo.d) === lo.d && (hi.d & -hi.d) === hi.d
      ? {kind:'grid',left:BigInt(hi.d.toString(2).length-1),right:BigInt(lo.d.toString(2).length-1),
        shift:BigInt(lo.d.toString(2).length+hi.d.toString(2).length-1)}
      : {kind:'wide'});
}

// Wasm computes both recurrences and the Euclidean digit.
export function wordDigit(n:bigint,d:bigint,a:bigint,b:bigint,c:bigint,e:bigint): Digit | undefined {
  if (!fits(n) || !fits(d) || !d || !fits(a) || !fits(b) || !fits(c) || !fits(e)) return;
  const digit = rt.call(({fn}) => {
    const args = [Number(n),Number(d),Number(a),Number(b),Number(c),Number(e)] as const;
    const packet = mixed(4,2,fn.convergent(...args),fn.review_convergent(...args));
    if (!packet) return;
    const [t,r,x,y] = packet as [number,number,bigint,bigint];
    return {x,y,quotient:BigInt(t),remainder:BigInt(r)};
  });
  if (digit || rattleOnly) return digit;
  return legacyCalculation('sturmcontrol.digit',() => {
    const t = n/d;
    return {x:a+t*b,y:c+t*e,quotient:t,remainder:n%d};
  });
}

const actions = ['stop','word','wide','advance','probe','bound','take','second','cap','retain'] as const;
export function continued(phase: 0|1|2|3|4|5|6, root:boolean, x:boolean, y=false) {
  if (!natural(phase,6)) return;
  const checked = rt.call(({fn}) => {
    const args = [phase,+root,+x,+y] as const;
    const p = words(2,fn.refine(...args),fn.review_refine(...args));
    if (p) return {action:actions[p[0]],cost:p[1]};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.refine',() => {
    const code = phase === 0 ? x ? y ? 1 : 2 : 0
      : phase === 1 ? x ? root ? 0 : 5 : root ? 4 : 3
      : phase === 2 ? x && y ? 6 : root ? 3 : 7
      : phase === 3 ? x ? 6 : 0
      : phase === 6 ? x && y ? 6 : 3 : x && (phase === 4 || y) ? 8 : 9;
    const cost = +(phase === 0 && x);
    return {action:actions[code],cost};
  });
}

type Debit = {action:number; units:number; bulk:number};
function debit(first: unknown, second: unknown): Debit | undefined {
  const packet = words(3,first,second);
  if (packet) return {action:packet[0],units:packet[1],bulk:packet[2]};
}

export function euclidStart(a:bigint,b:bigint,blocks:boolean,plans:boolean,cache:number) {
  if (a < 0n || b < 0n || !natural(cache,20576)) return;
  const checked = rt.call(({fn}) => {
    const args = [size(a),size(b),+blocks,+plans,cache] as const;
    return debit(fn.euclid_start(...args),fn.review_euclid_start(...args));
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.start',() => {
    const hot = a >= block && b >= block && (blocks || (a >= plan && b >= plan && plans));
    const take = hot && blocks && cache > 0;
    const action = take ? 3 : hot ? 2 : a < block && b < block ? 1 : 0;
    const units = hot ? 4 : 0, bulk = take ? cache : 0;
    return {action,units,bulk};
  });
}

// Phases: scalar dispatch, short reply, wide dispatch, wide reply,
// approximate plan reply, leading-word loop. Unit debits always precede
// the bulk one and are never coalesced, even on a cache hit.
export function euclidNext(phase: 0|1|2|3|4|5, steps:number,x=false,y=false,z=false,w=false) {
  if (!natural(phase,5) || !natural(steps,20576)) return;
  const checked = rt.call(({fn}) => {
    const args = [phase,steps,+x,+y,+z,+w] as const;
    return debit(fn.euclid_next(...args),fn.review_euclid_next(...args));
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.next',() => {
    let action = 0, units = 0, bulk = 0;
    switch (phase) {
      case 0: action = x ? 0 : y ? 2 : z ? 3 : w ? 4 : 1; units = +!x; break;
      case 1: action = steps ? 0 : 1; units = Math.max(0,steps-1); break;
      case 2: action = x && y ? 5 : 6; break;
      case 3: action = x && y && z ? 7 : steps >= 512 && w ? 5 : 6; bulk = steps; break;
      case 4: action = x ? 9 : y ? 1 : 8; units = +(!x && y); bulk = x ? steps : 0; break;
      case 5: action = x && y ? 9 : 8; break;
    }
    return {action,units,bulk};
  });
}

const signedLimit = 1n << 16383n;

// One spare sign bit in the two's-complement encoding. Replay in a
// separate region with a different sentinel, and verify the input bytes.
export function rootHalf(value: bigint): bigint | undefined {
  if (typeof value !== 'bigint' || value < -signedLimit || value >= signedLimit) return;
  const checked = rt.call(({fn,workspace,memory}) => {
    const neg = value < 0n;
    const words = Math.ceil(((neg ? ~value : value).toString(2).length + 1) / 32);
    const width = 32 * words, n = BigInt(words), bytes = 4 * words;
    const {ptr,buffer} = workspace(bytes * 3);
    const view = new DataView(buffer,Number(ptr),3 * bytes);
    const encoded = BigInt.asUintN(width,value);
    const used = writeMagnitude(view,0,encoded);
    for (let i=used;i<words;i++) view.setUint32(i*4,0,true);
    view.setUint32(2*bytes-4,0x80000000,true);
    view.setUint32(3*bytes-4,0x7fffffff,true);
    const status = word(fn.root_half(ptr,n,+neg,ptr+BigInt(bytes),n),
      fn.review_root_half(ptr,n,+neg,ptr+BigInt(2*bytes),n));
    if (status !== 1 && status !== 2) return;
    const current = memory.buffer;
    const result = current === buffer ? view : new DataView(current,Number(ptr),3*bytes);
    if (readMagnitude(result,0,words) !== encoded) return;
    const q = readMagnitude(result,bytes,words);
    if (q === readMagnitude(result,2*bytes,words)) return BigInt.asIntN(width,q);
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.half',() => value >> 1n);
}

type RootMove = { action:number; shift:number; stages:number; fee:number };

// The same guards validate a receipt before the caller spends, branches
// or publishes. In particular the Newton bound is prepaid only once.
export function rootStep(phase:number, degree:number, bits:number, x=false, y=false): RootMove | undefined {
  if (!natural(phase,9) || !natural(degree,256) || degree < 2 || !natural(bits,32768) ||
      typeof x !== 'boolean' || typeof y !== 'boolean') return;
  const checked = rt.call(({fn}) => {
    const args = [phase,degree,bits,+x,+y] as const;
    const p = words(4,fn.root_step(...args),fn.review_root_step(...args));
    if (p) return {action:p[0],shift:p[1],stages:p[2],fee:p[3]};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.root',() => {
    let action=0, shift=0, stages=0, fee=0;
    switch (phase) {
      case 0: action=1; shift=Math.ceil(bits/degree); break;
      case 1: action=x ? 2 : 3; fee=!x && y ? degree+1 : 0; break;
      case 2: action=x ? 4 : 5; break;
      case 3:
        if (bits <= 1) { action=2; break; }
        action=1;
        shift=Math.ceil(bits/2);
        stages=33-Math.clz32(bits+1);
        fee=3*stages;
        break;
      case 4: action=bits ? 6 : 0; stages=bits ? bits-1 : 0; break;
      case 5: action=x ? 2 : 7; break;
      case 6: action=x ? 8 : 9; break;
      case 7: action=x ? y ? 10 : 0 : 11; break;
      case 8: action=x ? 12 : degree%2 ? y ? 14 : 15 : y ? 8 : 13; fee=degree+1; break;
      case 9: action=1; shift=81*degree; fee=2*degree+1; break;
    }
    return {action,shift,stages,fee};
  });
}

type RowMove = { action:number; offset:number; width:number; fee:number };
type LayerMove = { action:number; value:number; fee:number };
type Price = { head:number; tail:number; bits:number };

// A successful command fixes the sign, destination window and debit.
// The gcd and exact-division callbacks still have their own failure points.
export function rowStep(phase:0|1|2|3,n:number,m:number,negative=false): RowMove | undefined {
  if (!natural(phase,3) || !natural(n,512) || !natural(m,512) || typeof negative !== 'boolean') return;
  const checked = rt.call(({fn}) => {
    const args = [phase,n,m,+negative] as const;
    const p = words(4,fn.row_step(...args),fn.review_row_step(...args));
    if (p) return {action:p[0],offset:p[1],width:p[2],fee:p[3]};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.row',() => {
    const action = phase < 2 ? !m ? 0 : n < m ? 1 : phase === 1 ? 4 : negative ? 3 : 2
      : !m ? phase === 2 && negative ? 5 : 1 : phase === 2 ? 6 : 7;
    const offset = phase < 2 && m && n >= m ? n-m : 0;
    const width = phase < 2 && m && n >= m ? phase === 0 ? n : m : 0;
    return {action,offset,width,fee:width};
  });
}

// Invalid answers never authorize a change to a root or a debit. A
// comparison has code 0/1/2 for negative, zero or positive respectively.
export function layerStep(phase:0|1|2|3|4|5,n:number,m:number,u=0,x=false,y=false): LayerMove | undefined {
  if (!natural(phase,5) || !natural(n,512) || !natural(m,8192) || !natural(u,256) ||
      typeof x !== 'boolean' || typeof y !== 'boolean') return;
  const checked = rt.call(({fn}) => {
    const args = [phase,n,m,u,+x,+y] as const;
    const p = words(3,fn.layer_step(...args),fn.review_layer_step(...args));
    if (p) return {action:p[0],value:p[1],fee:p[2]};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.layer',() => {
    let action=0, value=0, fee=0;
    switch (phase) {
      case 0: action = m <= 1 ? 1 : 2; break;
      case 1: action = m <= 1 || m > n ? 0 : m === n ? 3 : 4; break;
      case 2:
        if (m === 3 || m === 4) {
          action = 5;
          value = u + Number(y);
          if (m === 3) fee = (n+1)*(x ? 1 : 2);
        }
        break;
      case 3:
        action = u ? 6 : 1;
        if (u) { value = Number(n !== 0) + 2*Number(m !== 0); fee = 1; }
        break;
      case 4: action = n === 1 ? 0 : n === m ? 7 : 8; break;
      case 5: action = n !== 1 && x && y ? 9 : 10; if (action === 9) fee=m; break;
    }
    return {action,value,fee};
  });
}

const windowCommands = {
  align:0, depth:1, child:2, probe:3, narrow:4, enter:5, cross:6, slope:7, simple:8, chain:9,
} as const;
const windowActions = ['stop','align','depth','advance','checkLower','recover','bisect','exact',
  'lower','upper','endpoints','derivative','valid','chain','squareFree','count'] as const;
type WindowMove = { action: typeof windowActions[number]; value: number };
type WindowCommand = keyof typeof windowCommands;
// Keep replies in the vocabulary of the issuing command. In particular
// a stale "valid" packet must never skip the endpoint or derivative test.
const windowReplies: Record<WindowCommand,readonly WindowMove['action'][]> = {
  align:['align'], depth:['depth'], child:['advance','checkLower'], probe:['recover','bisect'],
  narrow:['exact','lower','upper'], enter:['endpoints','derivative'], cross:['valid','derivative','chain'],
  slope:['squareFree','chain'], simple:['endpoints','valid','chain'], chain:['count','valid'],
};

// A zero status is a checked refusal. No packet is a lost receipt, even
// if the other export suggested a safe shortcut or an exact midpoint.
export function windowStep(command:WindowCommand, x:number, y:number, z=0, t=0): WindowMove | undefined {
  if (!Object.hasOwn(windowCommands,command) || !natural(x,32768) || !natural(y,32768) ||
      !natural(z,32768) || !natural(t,32768)) return;
  const checked = rt.call(({fn}) => {
    if (typeof fn.window_step !== 'function' || typeof fn.review_window_step !== 'function') return;
    const args = [windowCommands[command],x,y,z,t] as const;
    const p = words(2,fn.window_step(...args),fn.review_window_step(...args));
    if (!p || p[0] >= windowActions.length || p[1] > 32768) return;
    const action = windowActions[p[0]], value = p[1];
    if (action === 'stop') return value ? undefined : {action,value};
    if (!windowReplies[command].includes(action)) return;
    if (command === 'narrow' && (action === 'exact' ? value !== 0 : value !== t+1)) return;
    if (command === 'simple' && (action === 'chain' ? value !== 0 : !value || value > 18915)) return;
    return {action,value};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation<WindowMove>('sturmcontrol.window',() => {
    let op = 0, value = 0;
    switch (command) {
      case 'align':
        if (x && y) { op = 1; value = Math.max(0,x-y); }
        break;
      case 'depth':
        if (x < 32768 && y <= 2) { op = 2; value = x + +(y !== 0); }
        break;
      case 'child':
        if (y <= 3) { op = !x && (y === 0 || y === 2) ? 4 : 3; value = Math.max(0,x-1); }
        break;
      case 'probe':
        if (y <= 192) { op = x ? 6 : 5; value = Math.max(0,x-1); }
        break;
      case 'narrow':
        if ((x-1)*(y-1) === -1 && z <= 2 && t <= 192) {
          op = z === 1 ? 7 : z === x ? 8 : 9;
          if (z !== 1) value = t+1;
        }
        break;
      case 'enter':
        if (!y) op = z === 1 && x >= 2 && x <= 257 ? 10 : !z && x >= 3 && x <= 97 ? 11 : 0;
        break;
      case 'cross':
        if ((y-1)*(z-1) === -1 && x >= 2 && x <= 257 && t <= 2)
          op = !t ? x >= 3 && x <= 97 ? 12 : 0 : t === 1 && x >= 9 && x <= 97 ? 11 : 13;
        break;
      case 'slope':
        if (x <= 2 && y <= 1) op = x !== 1 ? 14 : y ? 13 : 0;
        break;
      case 'simple':
        if (x >= 3 && x <= 97 && z <= 1 && y <= 1) {
          op = y ? z ? 12 : 10 : z ? 13 : 0;
          if (y) value = 2*x*x+x;
        }
        break;
      case 'chain':
        if (x === 1) op = !y ? 15 : y === 1 && z === 257 ? 12 : 0;
        break;
    }
    return {action:windowActions[op],value};
  });
}

// A certified single-root probe may skip the tail evaluations, never
// their price. Zero bits disables the shortcut even at numerator zero.
export function chainPrice(widths:readonly number[], modest:boolean): Price | undefined {
  if (!Array.isArray(widths) || !widths.length || widths.length > 97 || typeof modest !== 'boolean') return;
  const input = new Uint32Array(widths.length);
  for (let i=0;i<input.length;i++) {
    const n = widths[i];
    if (!natural(n,97) || n < (i ? 1 : 2)) return;
    input[i] = n;
  }
  const checked = rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(input.byteLength);
    const view = new Uint32Array(buffer,Number(ptr),input.length);
    view.set(input);
    const args = [ptr,BigInt(input.length),+modest] as const;
    const packet = words(3,fn.chain_price(...args),fn.review_chain_price(...args));
    if (!packet || !packet[0]) return;
    const [h,t,b] = packet;
    const current = memory.buffer;
    const returned = current === buffer ? view : new Uint32Array(current,Number(ptr),input.length);
    for (let i=0;i<input.length;i++) if (returned[i] !== input[i]) return;
    return {head:h,tail:t,bits:b} as Price;
  });
  return checked ?? (rattleOnly ? undefined :
    legacyCalculation('sturmcontrol.price',() => ({
      head:input[0]+1,tail:input.subarray(1).reduce((a,n)=>a+n+1,0),
      bits:modest ? Math.min(4096,Math.floor(16376/(input[0]-1))) : 0,
    })));
}

type EventDelta = { sign: number; failures: number; at: number; after: number };

// Relations in order =, !=, <, <=, >, >=. Input signs are shifted
// by one. The caller receives the signed point and right increments.
function violated(op: number, sign: number) {
  switch (op) {
    case 0: return Number(sign !== 0);
    case 1: return Number(sign === 0);
    case 2: return Number(sign >= 0);
    case 3: return Number(sign > 0);
    case 4: return Number(sign <= 0);
    default: return Number(sign < 0);
  }
}

export function eventStep(op: number, s: number, n: number, m: number, failures: number): EventDelta | undefined {
  if (!natural(op,5) || !natural(s,2) || !natural(n,257) || !natural(m,256) || !natural(failures,4_000_000)) return;
  const checked = rt.call(({fn}) => {
    const args = [op,s,n,m,failures] as const;
    const p = words(4,fn.event_step(...args),fn.review_event_step(...args));
    if (p) return {sign:p[0]-1,failures:p[1],at:p[2]-1,after:p[3]-1};
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.event',() => {
    const next = (m ? m % 2 === 1 : n % 2 === 0) ? 1-s : s-1;
    const point = violated(op,0);
    const total = m ? failures : failures + violated(op,next);
    const at = m ? point - violated(op,s-1) : 0;
    const after = m ? violated(op,next) - point : 0;
    return {sign:next,failures:total,at,after};
  });
}

// The first four short circuits are charged in comparison order. A
// non-final answer requests the next test, never a second root probe.
export function cutStep(phase: number, x: number, y = 0, z = 0): number | undefined {
  if (!natural(phase,7) || !natural(x,phase < 6 ? 2 : 4_000_000) ||
      !natural(y,phase < 5 ? 2 : phase === 5 ? 256 : 8_000_000) ||
      !natural(z,phase < 6 ? 256 : 4_000_000)) return;
  const checked = rt.call(({fn}) => {
    const args = [phase,x,y,z] as const;
    return word(fn.cut_step(...args),fn.review_cut_step(...args));
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.cut',() => {
    let expected: number;
    switch (phase) {
      case 0: case 3: expected = x >= 1 ? 4 : 5; break;
      case 1: case 2: expected = x <= 1 ? 2 : 5; break;
      case 4: expected = (x-1)*(y-1)+3; break;
      case 5: expected = x !== 1 ? 6 : z < y ? 8 : 7; break;
      case 6: expected = (x ? 0 : 4) | (y ? 0 : 2) | (z ? 0 : 1); break;
      default: expected = Number(!x);
    }
    return expected;
  });
}

// Phases 0 and 1 take endpoint tags (none, rational, algebraic).
// Phase 2 takes signs, with 3 for absent. Phase 3 takes a direction,
// the first bound kind (3 for empty) and the last bound flags.
export function intervalStep(phase: number, x: number, y: number, a = false, b = false): number | undefined {
  const max = phase < 2 ? 2 : 3;
  if (!natural(phase,3) || !natural(x,max) || !natural(y,max) || typeof a !== 'boolean' || typeof b !== 'boolean') return;
  const checked = rt.call(({fn}) => {
    const args = [phase,x,y,+a,+b] as const;
    return word(fn.interval_step(...args),fn.review_interval_step(...args));
  });
  if (checked !== undefined || rattleOnly) return checked;
  return legacyCalculation('sturmcontrol.interval',() => {
    let expected: number;
    switch (phase) {
      case 0: expected = a && x === 1 ? 1 : b && y === 1 ? 2 : 0; break;
      case 1:
        expected = a && x && y ? (b ? 9 : 0) : x === 2 ? 3 : y === 2 ? 4 : x && y ? 5 : 6;
        break;
      case 2: expected = x === 1 || x === 2 ? 6 : y <= 1 ? 7 : 8; break;
      default:
        expected = y === 3 ? 0 : x < 2 ? x+1 : x === 2 ? 3+y : !a ? 6 : b ? 8 : 7;
    }
    return expected;
  });
}

type Dominance = { sign: -1 | 0 | 1; fee: number };

// Check each tail term directly, independently of the kernel's maximum
// of ceilings. Distance k below the lead gives a ratio < 2^(-k).
// Reserving 8 bits covers every Horner sum of at most 97 terms.
function matchesDominance(widths: Uint32Array, nb: number, db: number,
    negative: boolean, left: boolean): Dominance['sign'] {
  const degree = widths.length - 1;
  const margin = 32768 - 8 - nb * degree;
  if (nb < db + 2 || widths[0] > margin) return 0;
  for (let k = 1; k <= degree; k++)
    if (widths[k] > margin || widths[k] > widths[0] - 1 + k * (nb - db - 2)) return 0;
  return negative !== (left && degree % 2 === 1) ? -1 : 1;
}

export function dominanceStep(widths: readonly number[], nb: number, db: number,
    negative: boolean, left: boolean): Dominance | undefined {
  if (!Array.isArray(widths) || !widths.length || widths.length > 97 ||
      !natural(nb,32768) || !natural(db,32768) || !db ||
      typeof negative !== 'boolean' || typeof left !== 'boolean') return;
  const input = new Uint32Array(widths.length);
  for (let i = 0; i < input.length; i++) {
    const w = widths[i];
    if (!natural(w,32768) || !i && !w) return;
    input[i] = w;
  }
  if (!flowKernelEnabled && !rattleOnly)
    return referenceDominance(input, nb, db, negative, left);
  return rt.call<Dominance | undefined>(({fn,workspace,memory}) => {
    if (typeof fn.dominance_step !== 'function') return;
    const {ptr,buffer} = workspace(input.byteLength);
    const view = new Uint32Array(buffer,Number(ptr),input.length);
    view.set(input);
    const args = [ptr,BigInt(input.length),nb,db,+negative,+left] as const;
    const packet = words(2,fn.dominance_step(...args),fn.review_dominance_step(...args));
    if (!packet || !packet[0]) return;
    const [op,fee] = packet;
    const current = memory.buffer;
    const returned = current === buffer ? view : new Uint32Array(current,Number(ptr),input.length);
    if (widths.length !== input.length) return;
    for (let i = 0; i < input.length; i++)
      if (returned[i] !== input[i] || widths[i] !== input[i]) return;
    const sign = op === 1 ? 0 : op === 2 ? 1 : -1;
    return {sign,fee};
  });
}

// Kept as a positive removal control by the reference build only.
export function referenceDominance(input: Uint32Array, nb: number, db: number,
    negative: boolean, left: boolean): Dominance | undefined {
  if (rattleOnly) return;
  return legacyCalculation('sturmcontrol.dominance', () => ({
    sign: matchesDominance(input,nb,db,negative,left), fee: input.length + 1,
  }));
}
