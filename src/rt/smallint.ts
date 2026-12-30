import { runtime } from './runtime';
import { wasm } from './smallint.generated';

const rt = runtime('smallint', wasm, 65536, 'small_sub', 'audit_sub');
// All successful arithmetic values are strictly above i64::MIN. The
// reserved code and a genuine MIN result both request multiword replay.
const reject = -9223372036854775808n;
const signed = (x: unknown): x is bigint => typeof x === 'bigint' && BigInt.asIntN(64, x) === x;
const abs = (x: bigint) => x < 0n ? -x : x;
// Reject invalid i32 values before the call can truncate them.
const order = (x: unknown): x is -1 | 0 | 1 =>
  x === -1 || x === 1 || (x === 0 && !Object.is(x,-0));

function mismatch(): never { throw new Error('Invalid short integer receipt'); }

export function smallAdd(a: bigint, b: bigint): bigint | undefined {
  if (!signed(a) || !signed(b)) return;
  return rt.call(({fn}) => {
    const x = fn.small_add(a, b);
    if (x === reject) return;
    if (!signed(x) || fn.audit_add(a,b,x) !== 1) mismatch();
    return x;
  });
}
export function smallSub(a: bigint, b: bigint): bigint | undefined {
  if (!signed(a) || !signed(b)) return;
  return rt.call(({fn}) => {
    const x = fn.small_sub(a, b);
    if (x === reject) return;
    if (!signed(x) || fn.audit_sub(a,b,x) !== 1) mismatch();
    return x;
  });
}
// Optional certificates must not disable standard integer operations or
// start a multiword retry on a failed subtraction.
export function isolatedSmallSub(a: bigint, b: bigint): bigint | undefined {
  if (!signed(a) || !signed(b)) return;
  const x = rt.isolated('dedicated', 'small_sub')?.call(({fn}) => fn.small_sub(a, b));
  if (!signed(x) || x === reject) return;
  if (rt.isolated('dedicated', 'audit_sub')?.call(({fn}) => fn.audit_sub(a, b, x)) === 1) return x;
}

export function smallMul(a: bigint, b: bigint): bigint | undefined {
  if (!signed(a) || !signed(b)) return;
  return rt.call(({fn}) => {
    const x = fn.small_mul(a, b);
    if (x === reject) return;
    if (!signed(x) || fn.audit_mul(a,b,x) !== 1) mismatch();
    return x;
  });
}
export function smallFuse(a: bigint, b: bigint, c: bigint, d: bigint): bigint | undefined {
  if (!signed(a) || !signed(b) || !signed(c) || !signed(d)) return;
  return rt.call(({fn}) => {
    const x = fn.small_fuse(a,b,c,d);
    if (x === reject) return;
    if (!signed(x) || fn.audit_fuse(a,b,c,d,x) !== 1) mismatch();
    return x;
  });
}
export function smallCompare(a: bigint, b: bigint): -1 | 0 | 1 | undefined {
  if (!signed(a) || !signed(b)) return;
  return rt.call(({fn}) => {
    const x = fn.small_compare(a,b);
    if (!order(x) || fn.audit_order(a,b,x) !== 1) mismatch();
    return x;
  });
}
export function smallCross(a: bigint, b: bigint, c: bigint, d: bigint): -1 | 0 | 1 | undefined {
  if (!signed(a) || !signed(b) || !signed(c) || !signed(d)) return;
  return rt.call(({fn}) => {
    const x = fn.small_cross(a,b,c,d);
    if (!order(x) || fn.audit_cross(a,b,c,d,x) !== 1) mismatch();
    return x;
  });
}

export function smallDivRem(a: bigint, b: bigint): { quotient: bigint; remainder: bigint } | undefined {
  if (!signed(a) || !signed(b) || !b) return;
  return rt.call(({fn}) => {
    const r = fn.small_div(a,b);
    if (!Array.isArray(r) || r.length !== 2) mismatch();
    const q = r[0], t = r[1];
    if (q === reject && t === 0n) return;
    if (!signed(q) || !signed(t) || fn.audit_div(a,b,q,t) !== 1) mismatch();
    return { quotient:q, remainder:t };
  });
}

// Wasm i64 encodes both unsigned inputs and an unsigned GCD result.
function magnitude(bits: unknown) {
  if (!signed(bits)) mismatch();
  return BigInt.asUintN(64,bits);
}
const maxMagnitude = 18446744073709551615n;
export function smallGcd(a: bigint, b: bigint): bigint | undefined {
  if (typeof a !== 'bigint' || typeof b !== 'bigint') return;
  const x = abs(a), y = abs(b);
  if (x > maxMagnitude || y > maxMagnitude) return;
  return rt.call(({fn}) => {
    const g = magnitude(fn.gcd(x,y));
    if (fn.audit_gcd(x,y,g) !== 1) mismatch();
    return g;
  });
}

// The second export proves both equality by cross multiplication and
// coprimality. For example, 6/8 for 9/12 would change later admission
// budgets. Restore the sign only after that independent receipt.
export function smallReduce(n: bigint, d: bigint): readonly [bigint, bigint] | undefined {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || d <= 0n || d > maxMagnitude) return;
  const a = abs(n);
  if (a > maxMagnitude) return;
  return rt.call(({fn}) => {
    if (typeof fn.small_reduce !== 'function') return;
    const pair = fn.small_reduce(a, d);
    if (!Array.isArray(pair) || pair.length !== 2) mismatch();
    const p = magnitude(pair[0]), q = magnitude(pair[1]);
    if (fn.audit_reduced(a,d,p,q) !== 1) mismatch();
    // Separate descent catches even a forged audit response. This holds
    // for every denominator, including non-powers of two.
    if (fn.confirm_fraction(a,d,p,q) !== 1) mismatch();
    return [n < 0n ? -p : p, q] as const;
  });
}

// Each operand spans two u64 words. This optional path owns its failure
// latch separately from the one-word producer and from multiword replay.
const paired = runtime('smallint.double', wasm);
const bound = 1n << 128n;
export function doubleReduce(n: bigint, d: bigint): readonly [bigint, bigint] | undefined {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || d <= 0n || d >= bound) return;
  const m = abs(n);
  if (m >= bound || (m <= maxMagnitude && d <= maxMagnitude)) return;
  return paired.call(({fn}) => {
    if (typeof fn.double_reduce !== 'function') return;
    const a = BigInt.asUintN(64,m), b = m >> 64n;
    const c = BigInt.asUintN(64,d), e = d >> 64n;
    const reply = fn.double_reduce(a,b,c,e);
    if (!Array.isArray(reply) || reply.length !== 6) return mismatch();
    const p = magnitude(reply[0]), u = magnitude(reply[1]);
    const q = magnitude(reply[2]), v = magnitude(reply[3]);
    const g = magnitude(reply[4]), w = magnitude(reply[5]);
    if (fn.audit_double(a,b,c,e,p,u,q,v,g,w) !== 1 ||
        fn.confirm_double(a,b,c,e,p,u,q,v,g,w) !== 1) return mismatch();
    const num = (u << 64n) | p;
    return [n < 0n ? -num : num, (v << 64n) | q] as const;
  });
}
