import { wasm } from './quadratic.generated';
import { runtime, type KernelApi } from './runtime';
import { limbSqrt } from './limbsqrt';

const rt = runtime('quadratic', wasm);
const limit = 1n << 63n;
const min = -limit;
const fits = (x: bigint) => typeof x === 'bigint' && x >= min && x < limit;

// No valid discriminant or sign can equal i64::MIN: b² is nonnegative
// and 4ac must fit. Mark unwritten successes and require clean rejection.
function receipt(api: KernelApi, key: 'discriminant' | 'root_sign', a: bigint, b: bigint, c: bigint) {
  const { ptr, buffer } = api.workspace(8);
  const view = new DataView(buffer, Number(ptr), 8);
  view.setBigInt64(0, min, true);
  const ok = key === 'discriminant'
    ? api.fn.discriminant(a, b, c, ptr, 1n)
    : api.fn.root_sign(a, b, c, ptr, 1n);
  const out = api.memory.buffer === buffer ? view : new DataView(api.memory.buffer, Number(ptr), 8);
  const value = out.getBigInt64(0, true);
  if (ok !== 1 && !(Object.is(ok, 0) && value === min)) throw new Error('Invalid quadratic status or write');
  if (api.fn.audit_scalar(key === 'discriminant' ? 0 : 1, a, b, c, ok === 1 ? 1 : 0, value) !== 1) {
    throw new Error('Invalid quadratic scalar');
  }
  if (ok === 1) return value;
}

export function quadraticDiscriminant(a: bigint, b: bigint, c: bigint): bigint | undefined {
  if (!rt.enabled || !fits(a) || !fits(b) || !fits(c)) return;
  return rt.call(api => receipt(api, 'discriminant', a, b, c));
}

/** Exact sign of u + v sqrt(d), including cancellation at a repeated root. */
export function quadraticRootSign(u: bigint, v: bigint, d: bigint): -1 | 0 | 1 | undefined {
  if (!rt.enabled || !fits(u) || !fits(v) || !fits(d) || d < 0n) return;
  return rt.call(api => {
    const sign = receipt(api, 'root_sign', u, v, d);
    if (sign !== undefined) return Number(sign) as -1 | 0 | 1;
  });
}

/** Resolve square discriminants and bracket nonsquares without rounding. */
export function quadraticSqrtFloor(n: bigint): bigint | undefined {
  if (!rt.enabled || typeof n !== 'bigint' || n < 0n || n >= limit) return;
  return rt.call(({ fn }) => {
    const q = fn.sqrt_floor(n);
    if (typeof q === 'bigint' && fits(q) && fn.audit_scalar(2, n, 0n, 0n, 1, q) === 1) return q;
    throw new Error('Invalid quadratic square root');
  });
}

// Both paths certify q² + r = n with 0 ≤ r ≤ 2q.
export function integerSqrtFloor(n: bigint): bigint | undefined {
  if (typeof n !== 'bigint') return;
  return n < limit ? quadraticSqrtFloor(n) : limbSqrt(n);
}
