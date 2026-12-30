import { wordCheck } from './wordcheck';
// Callback boundaries for wide arithmetic. No limb call runs inside
// this module's Wasm frame. Read back every field before doing any work.
// The host tests defining relations, never supplies a replacement plan.
import { runtime } from './runtime';
import { wasm } from './extcontrol.generated';

const rt = runtime('extcontrol', wasm);
function bad(): never { throw new Error('Invalid extended integer receipt'); }

function tuple(raw: unknown, length: number): number[] {
  if (!Array.isArray(raw) || raw.length !== length) bad();
  const out = [];
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(raw, i)) bad();
    const value = raw[i];
    if (!Number.isInteger(value) || value < 0 || Object.is(value, -0) || value > 0x7fffffff) bad();
    out.push(value);
  }
  return out;
}

// The two endpoints must make the interval maximal. All points inside
// then obey 0 <= i < a and 0 <= k-i < b, with no omitted endpoints.
function span(a: number, b: number, k: number, lo: number, end: number) {
  if (!a || !b || k + 1 >= a + b) return lo === 0 && end === 0;
  return lo < end && lo + b > k && (!lo || lo + b === k + 1) &&
    end <= a && end <= k + 1 && (end === a || end === k + 1);
}

export function diagonal(a: number, b: number, c: number, d: number, k: number) {
  return rt.call(({ fn }) => {
    const plan = tuple(fn.diagonal(a,b,c,d,k),5);
    const [next,i,j,u,v] = plan;
    if (!span(a,b,k,i,j) || !span(c,d,k,u,v) || next !== (j || v ? k+1 : 0)) bad();
    return plan;
  });
}

// The selected source offset and the number of already read digits
// must bracket the leading quotient bit. No division in this verifier.
export function divisionWindow(a: number, d: number, smaller: boolean, step: number) {
  return rt.call(({ fn }) => {
    const plan = tuple(fn.division_window(a,d,+smaller,step),3);
    const [mode,shift,offset] = plan;
    if (mode === 0) {
      if (shift || offset || (!smaller && d + step*8191 <= a)) bad();
    } else {
      const edge = d + step*8191 + offset;
      if (smaller || offset % 8191 || a < edge || a >= edge + 8191) bad();
      if (mode === 1 ? shift || d > 8192 : mode !== 2 || !shift || shift + 8192 !== d) bad();
    }
    return plan;
  });
}

export function quotientFix(negative: boolean, borrowed: boolean, fits: boolean) {
  return rt.call(({ fn }) => {
    const action = fn.quotient_fix(+negative,+borrowed,+fits);
    if (!Object.is(action,negative ? borrowed ? 0 : 2 : fits ? 1 : 0)) bad();
    return action as number;
  });
}

// left = 262145 means no prefix step has yet been charged. A native
// GCD is always tried before opening or extending a long prefix.
export function gcdWindow(bits: number, left: number, b: bigint) {
  const low = b > 1n ? 2 : Number(b);
  return rt.call(({ fn }) => {
    const plan = tuple(fn.gcd_window(bits,left,low),3);
    const [mode,credit,shift] = plan;
    if (low < 2) {
      if (mode !== low+1 || credit !== left || shift) bad();
    } else if (left === 0) {
      if (mode || credit || shift) bad();
    } else if (mode !== 3 || credit+1 !== (left === 262145 ? 2*bits : left) ||
      (shift ? shift+60 !== bits : bits > 60)) bad();
    return plan;
  });
}

export function usePrefix(x: bigint | undefined, y: bigint | undefined, b: bigint) {
  const pair = x !== undefined && y !== undefined;
  return rt.call(({ fn }) => {
    const command = fn.gcd_advance(+pair,+(pair && y >= 0n),+(pair && y < x),+(pair && x <= b));
    if (!Object.is(command,+(pair && 0n <= y && y < x && x <= b))) bad();
    return command === 1;
  });
}

export function alignRatio(n: number, d: number) {
  return rt.call(({ fn }) => {
    const result = tuple(fn.align_ratio(n,d),2);
    const [left,right] = result;
    if ((left && right) || n+left !== d+right) bad();
    return result;
  });
}

export function roundScale(n: number, d: number, below: boolean) {
  return rt.call(({ fn }) => {
    const result = tuple(fn.round_scale(n,d,+below),4);
    const [mode,left,right,trim] = result;
    const exponent = n-d-(+below);
    if (mode === 2) {
      if (exponent <= 1023 || left || right || trim) bad();
    } else if (mode !== 1 || exponent > 1023 || (left && right) || left > 1074 ||
      (left === 1074 ? exponent > -1022 : exponent + left - right !== 52) ||
      (trim ? n+left !== trim+16384 : n+left > 16384)) bad();
    return result;
  });
}

const carry = 1n << 53n;
const bits = new DataView(new ArrayBuffer(8));
export function roundEven(q: bigint, midpoint: number, index: number, negative: boolean) {
  if (q < 0n || q > carry || !Number.isInteger(index) || index < 0 || index > 2045) return;
  return rt.call(({ fn }) => {
    const pair = fn.round_even(q,midpoint+1,index);
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(pair,0) || !Object.hasOwn(pair,1)) bad();
    const z = pair[0], word = pair[1];
    if (typeof z !== 'bigint' || z > carry || z < q || (z !== q && wordCheck(q,1n,1n,1n,z) !== true) ||
        (midpoint === 0 ? (z & 1n) !== 0n : (z === q) !== (midpoint < 0))) bad();
    if (typeof word !== 'bigint' || wordCheck(BigInt(index),1n << 52n,z,1n,word) !== true) bad();
    bits.setBigUint64(0,negative ? word | (1n << 63n) : word);
    return bits.getFloat64(0);
  });
}

// Ordered source GCD shares no state with the unmetered GCD algorithm.
// Reject a bad receipt here so it can never stand for budget exhaustion.
const shortSource = 1n << 2047n;
export function orderedStart(a: bigint,b: bigint) {
  if (a < 0n || b < 0n) return;
  const smallA = a < shortSource, smallB = b < shortSource, reversed = a < b;
  return rt.call(({ fn }) => {
    const plan = tuple(fn.ordered_start(+smallA,+smallB,+reversed),3);
    const [action,left,half] = plan;
    if (smallA || smallB) {
      if (action !== 1 || left || half) bad();
    } else if (action !== (reversed ? 3 : 2) || left + +reversed !== 4095 || half !== 2047) bad();
    return plan;
  });
}

function credit(left: number) {
  return Number.isInteger(left) && left >= 0 && left <= 4095;
}

export function orderedWindow(a: bigint,b: bigint,g: bigint,left: number,half: number) {
  if (a <= 0n || b < 0n || b > a || g <= 0n || !credit(left) || half !== (left >> 1)) return;
  const bits = a.toString(2).length;
  if (bits > 131072 && b && b !== g) return;
  const short = (b >> BigInt(half)) < g;
  return rt.call(({ fn }) => {
    const plan = tuple(fn.ordered_window(bits,left,+(b===0n),+(b===g),+short),2);
    const [action,shift] = plan;
    if (action === 0) {
      if (!b || left || shift) bad();
    } else if (action === 1) {
      if (shift || (b && (!left || (b !== g && !short)))) bad();
    } else if (!b || !left || b === g || short || action !== (bits <= 16384 ? 2 : 3)
        || (shift ? shift+60 !== bits : bits > 60)) bad();
    return plan;
  });
}

export function orderedAdvance(left: number,steps: number,b: bigint,x?: bigint,y?: bigint) {
  if (!credit(left) || !left || !Number.isInteger(steps) || steps < 0 || steps > 40) return;
  const positive = y !== undefined && y > 0n;
  const ordered = x !== undefined && y !== undefined && y < x;
  const bounded = x !== undefined && x <= b;
  return rt.call(({ fn }) => {
    const plan = tuple(fn.ordered_advance(left,steps,+positive,+ordered,+bounded),3);
    const [use,next,half] = plan;
    if (use !== +(steps > 0 && positive && ordered && bounded)) bad();
    const cost = use ? steps : 1;
    if ((next ? next + cost !== left : cost < left) || half !== (next >> 1)) bad();
    return plan;
  });
}
