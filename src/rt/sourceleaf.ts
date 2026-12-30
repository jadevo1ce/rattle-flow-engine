import type { DriverNode, ScaleResult, SourceRational } from '../contract';
import { flowKernelEnabled } from '../flow-kernel';
import { legacyCalculation } from './execution';
import { limbCompare } from './limbadd';
import { limbCross } from './limbcross';
import { limbMul } from './limbmul';
import { runtime } from './runtime';
import { smallCompare, smallMul } from './smallint';
import { rationalParts } from './sourceArithmetic';
import { wasm } from './sourceleaf.generated';

const rt = /* @__PURE__ */ runtime('sourceleaf', wasm);
const number = (x: unknown) => typeof x === 'number' ? x : NaN;

// Only a byte-for-byte round trip may attest an exact integer or the
// canonical 0/1. A rounded integer outside the safe range is never used.
function coordinate(v: SourceRational | undefined, key: keyof SourceRational) {
  if (!v || !Object.hasOwn(v, key)) return NaN;
  const text = v[key];
  if (typeof text !== 'string' || text.length > 17) return NaN;
  const n = Number(text);
  return String(n) === text ? n : NaN;
}

export function issueSourceReceipt(
  drivers: readonly DriverNode[], columns: ReadonlyMap<string, number>, scales: readonly ScaleResult[],
  prices: readonly number[], values: readonly (SourceRational | undefined)[],
  complete: boolean, display: number | undefined,
): number {
  const at = (i: number | undefined) => i !== undefined && Object.hasOwn(values, i) ? values[i] : undefined;
  if (!flowKernelEnabled) return legacyCalculation('integer.sourceLeaf', () => {
    const exact = (i: number | undefined, n: number) => {
      const v = at(i);
      return !!v && Object.hasOwn(v, 'numerator') && Object.hasOwn(v, 'denominator')
        && v.numerator === String(n) && v.denominator === '1';
    };
    if (!drivers.every(d => d.fixedCountOrigin !== 'solver'
      || (d.recipes.length === 1 && Number.isSafeInteger(d.fixedCount)
        && exact(columns.get(d.id + '#0'), d.fixedCount!)
        && scales.find(s => s.driver === d.id)?.value === d.fixedCount))) return 0;
    const free = prices.every((p, i) => p === 0 || (p > 0 && Number.isFinite(p) && exact(i, 0)));
    const paid = complete && display !== undefined && display > 0 && display < 4096
      && prices.every((p, i) => p === 0 || (p > 0 && Number.isFinite(p) && !!at(i)
        && (rationalParts(at(i)!)?.numerator ?? -1n) >= 0n));
    return +free + 2 * +paid;
  });
  if (!rt.enabled) return 0;
  const xs = drivers.filter(d => d.fixedCountOrigin === 'solver');
  const words = xs.length * 5 + prices.length * 4;
  if (words > 0x4000000) return 0;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(words * 8);
    const rows = new Float64Array(buffer, Number(ptr), words);
    let p = 0;
    if (xs.length) {
      const shown = new Map<string, number>();
      for (const s of scales) if (!shown.has(s.driver)) shown.set(s.driver, s.value);
      for (const d of xs) {
        const v = at(columns.get(d.id + '#0'));
        rows[p++] = d.recipes.length;
        rows[p++] = number(d.fixedCount);
        rows[p++] = number(shown.get(d.id));
        rows[p++] = coordinate(v, 'numerator');
        rows[p++] = coordinate(v, 'denominator');
      }
    }
    const fees = ptr + BigInt(p * 8);
    for (let i = 0; i < prices.length; i++) {
      const price = number(prices[i]);
      const v = price === 0 ? undefined : at(i);
      const parts = v && rationalParts(v);
      rows[p++] = price;
      rows[p++] = coordinate(v, 'numerator');
      rows[p++] = coordinate(v, 'denominator');
      // This field carries only the sign of an integer. Even 4096-bit
      // magnitudes keep their sign at infinity. Never divide by d here.
      rows[p++] = parts ? Number(parts.numerator) : NaN;
    }
    const saved = new Uint32Array(buffer, Number(ptr), words * 2).slice();
    const intact = () => {
      const current = new Uint32Array(memory.buffer, Number(ptr), saved.length);
      for (let i = 0; i < saved.length; i++) if (saved[i] !== current[i]) return false;
      return true;
    };
    const args = [ptr, BigInt(xs.length), fees, BigInt(prices.length), +complete, number(display)] as const;
    const code = fn.issue(...args);
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > 3 || Object.is(code, -0)
      || !intact() || !Object.is(code, fn.inspect(...args)) || !intact())
      throw new Error('Invalid source leaf receipt');
    return code;
  }) ?? 0;
}

// The two original cross products remain mandatory. Independently
// materialize the three exact signed products and compare them, including
// the equality case on either side. Missing arithmetic forfeits the cut.
const multiply = (a: bigint, b: bigint) => smallMul(a, b) ?? limbMul(a, b);
const compare = (a: bigint, b: bigint) => smallCompare(a, b) ?? limbCompare(a, b);

export function sourceEnclosed(n: bigint, d: bigint, x: number, cap?: number): boolean {
  if (typeof n !== 'bigint' || typeof d !== 'bigint' || d <= 0n || !Number.isFinite(x)
    || (cap === undefined ? Math.abs(x) > 1024 : !Number.isSafeInteger(cap) || !(x > 0 && x < 4096))) return false;
  if (!flowKernelEnabled) return legacyCalculation('integer.sourceEnclosed', () => {
    const lo = cap === undefined ? Math.floor(x * 16384) - 1 : cap - 3;
    const hi = cap === undefined ? Math.ceil(x * 16384) + 1 : cap;
    return BigInt(lo) * d <= (n << 14n) && (n << 14n) <= BigInt(hi) * d;
  });
  return rt.call(({ fn }) => {
    const total = Number(cap !== undefined);
    const band = fn.band(x, total);
    if (!Array.isArray(band) || band.length !== 2) throw new Error('Invalid source band');
    const [lo, hi] = band;
    if (typeof lo !== 'number' || typeof hi !== 'number' || !Number.isSafeInteger(lo)
      || !Number.isSafeInteger(hi) || (cap !== undefined && hi !== cap))
      throw new Error('Invalid source band endpoints');
    const a = BigInt(lo), b = BigInt(hi);
    const l = limbCross(a, d, n, 16384n), h = limbCross(n, 16384n, b, d);
    if (l === undefined || h === undefined) return false;
    const low = multiply(a, d), mid = multiply(n, 16384n), high = multiply(b, d);
    if (low === undefined || mid === undefined || high === undefined) return false;
    const left = compare(low, mid), right = compare(mid, high);
    if (left !== l || right !== h) return false;
    const ok = fn.admit(x, total, lo, hi, l + 1, h + 1);
    if ((ok !== 1 && !Object.is(ok, 0))
      || !Object.is(ok, fn.inspect_band(x, total, lo, hi, left + 1, right + 1)))
      throw new Error('Invalid source inclusion receipt');
    return ok === 1;
  }) ?? false;
}
