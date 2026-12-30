import { scaleFactors, sourceFactorsEnabled } from './limbdiv';
import { multiplySourceRows, sourceProductsEnabled } from './limbmul';
import { sourceWidth } from './scaleplan';

type Term = { numerator: bigint; denominator: bigint };
const max = 1n << 4096n;
let active = false;

/** The caller still checks the original 4096-bit bound on the unreduced
 * results. Neither a large common factor nor a zero numerator can bypass
 * the per-denominator check. */
export function scaleWideSourceRow(
  values: readonly Term[], common: bigint, requireWide = false,
): bigint[] | undefined {
  if (active || !sourceFactorsEnabled() || !sourceProductsEnabled()
      || typeof common !== 'bigint' || common <= 0n || common >= max) return;
  active = true;
  try {
    if (!Array.isArray(values)) return;
    const n = values.length;
    if (!Number.isInteger(n) || n < 1 || n > 513) return;
    const nums = new Array<bigint>(n), ds = new Array<bigint>(n);
    let peak = common;
    for (let i = 0; i < n; i++) {
      const term = values[i];
      if (!term) return;
      const x = term.numerator, d = term.denominator;
      if (typeof x !== 'bigint' || typeof d !== 'bigint' || d <= 0n || d > common) return;
      const magnitude = x < 0n ? -x : x;
      if (magnitude >= max) return;
      if (magnitude > peak) peak = magnitude;
      nums[i] = x;
      ds[i] = d;
    }
    if (requireWide && sourceWidth(nums, ds, common) !== true) return;
    const width = Math.ceil(peak.toString(16).length / 8);
    const factors = scaleFactors(common, ds, width);
    if (!factors) return;
    const result = multiplySourceRows(nums, ds, common, factors, width);
    if (!result || values.length !== n) return;
    for (let i = 0; i < n; i++) {
      const term = values[i];
      if (!term || term.numerator !== nums[i] || term.denominator !== ds[i]) return;
    }
    return result;
  } catch {
    return;
  } finally {
    active = false;
  }
}
