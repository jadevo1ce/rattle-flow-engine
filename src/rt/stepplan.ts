import { wasm } from './stepplan.generated';
import { runtime } from './runtime';

// Register statistics only in bundles that include this solver.
const rt = /* @__PURE__ */ runtime('stepplan', wasm);
const decisions = ['invalid', 'fractional', 'integral', 'competing'] as const;
const maxWord = (1n << 64n) - 1n;

type Incumbent = { value: number; counts: readonly bigint[] };

// One pair per exact group total, using mixed's cut-preserving representation
// for very large fractions. Only a canvas incumbent activates the price test.
// This module has its own scratch arena and cannot overwrite the DFS path.
export function reviewStep(ratios: BigUint64Array, incumbent?: Incumbent, price?: number) {
  if (!rt.enabled || !(ratios instanceof BigUint64Array) || ratios.length % 2 !== 0) return;
  const rows = ratios.length / 2;
  if (rows * 24 > 0x2000_0000) return;
  const previous = incumbent ? incumbent.value : 0;
  if (incumbent && (incumbent.counts.length !== rows || !Number.isFinite(previous)
    || !Number.isFinite(price))) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(rows * 24);
    const data = new BigUint64Array(buffer, Number(ptr), 3 * rows);
    // Both paths consume the same triples. A late zero denominator or
    // fractional count may supersede an earlier incumbent mismatch.
    for (let i = 0; i < rows; i++) {
      const prior = incumbent ? incumbent.counts[i] : 0n;
      if (typeof prior !== 'bigint' || prior < 0n || prior > maxWord) return;
      data[3 * i] = ratios[2 * i];
      data[3 * i + 1] = ratios[2 * i + 1];
      data[3 * i + 2] = prior;
    }
    const saved = new Uint32Array(buffer, Number(ptr), 6 * rows).slice();
    const intact = () => {
      const words = new Uint32Array(memory.buffer, Number(ptr), saved.length);
      for (let i = 0; i < saved.length; i++) if (saved[i] !== words[i]) return false;
      return true;
    };
    const args = [ptr, BigInt(rows), Number(!!incumbent), price ?? 0, previous] as const;
    const code = fn.review(...args);
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code >= decisions.length
      || !intact() || !Object.is(code, fn.confirm(...args)) || !intact())
      throw new Error('Invalid step review receipt');
    return decisions[code];
  });
}
