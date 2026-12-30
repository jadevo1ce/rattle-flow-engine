import { faceDifference, facePrimitive } from './faceLimb';
import { faceBits, faceMatch, faceReplay, faceWidth } from './faceplan';

// Work from original host data only, independently of the compressed
// kernel's writable matrix, claimed step count and decoded answer.
// Active columns contain every unpinned nonzero and every reachable
// pivot support. Their complement is identically zero.
type Wide = readonly bigint[];

// Each unnormalized step is a strictly positive integer multiple of
// the original primitive step. Zero tests and the sequence of charged
// pivots therefore agree. Individual products need at most 3327 bits.
export function verify(
  row: Wide, active: readonly number[], compact: Uint16Array,
  basis: ReadonlyMap<number, Wide>, out: Wide, steps: number,
  support: readonly (readonly number[] | undefined)[],
): boolean {
  const start = faceReplay(0, steps, active.length, out.length);
  if (start?.[0] !== 1) return false;
  const z = active.map(j => row[j]);
  // Own the transfer buffers for this replay only. Each grant replaces
  // every used cell, including a shorter tail after a full block.
  const left: bigint[] = [], right: bigint[] = [], slots: number[] = [];
  let remaining = start[1], wide = false;
  for (let i = 0; i < active.length; i++) {
    // A zero never reads the basis. A missing pivot never consumes a
    // step. A short claim must stop before reading the pivot's value.
    const probe = faceReplay(1, remaining, +!!z[i], 0);
    if (probe?.[0] === 1) continue;
    if (probe?.[0] !== 2) return false;
    const j = active[i], p = basis.get(j);
    const step = faceReplay(2, probe[1], +!!p, 0);
    if (step?.[0] === 1) continue;
    if (step?.[0] !== 3 || !p) return false;
    remaining = step[1];
    const a = p[j];
    const route = faceReplay(3, faceBits(a), +(a < 0n), +wide)?.[0];
    if (route !== 4 && route !== 5 && route !== 6 && route !== 7) return false;
    if (route === 6 || route === 7) {
      if (!facePrimitive(z)) return false;
      wide = false;
    }
    const d = z[i];
    const cols = route === 4 || route === 6 ? support[j] : active;
    if (!cols) return false;
    // The original 96-column grant is checked before every product.
    let k = 0;
    for (;;) {
      const block = faceReplay(4, k, cols.length, 0);
      if (block?.[0] === 1) break;
      if (block?.[0] !== 8) return false;
      const count = block[1] - k;
      if (count < 1 || count > 96 || block[1] > cols.length) return false;
      left.length = right.length = count;
      for (let t = 0; t < count; t++) {
        const column = cols[k + t], slot = compact[column];
        // A stale or absent slot must not silently alias column zero.
        if (slot === undefined || active[slot] !== column) return false;
        slots[t] = slot;
        left[t] = z[slot];
        right[t] = p[column];
      }
      const diff = faceDifference(left, right, a, d);
      if (!diff || diff.length !== count) return false;
      const checked = faceWidth(diff, wide);
      if (!checked || !checked[1] || checked[0] !== count) return false;
      wide = checked[1] === 2;
      for (let t = 0; t < count; t++) z[slots[t]] = diff[t];
      k = block[1];
    }
    if (faceReplay(5, remaining, +!!z[i], 0)?.[0] !== 1) return false;
  }
  if (faceReplay(6, remaining, 0, 0)?.[0] !== 9 || !facePrimitive(z)) return false;
  return faceMatch(z, out) === true;
}
