import { wasm } from './coordinates.generated';
import { legacyCalculation, rattleOnly, refuseLegacy } from './execution';
import { propertyPacket } from './property';
import { runtime } from './runtime';

const rt = runtime('coordinates', wasm);
type Mask = { fixed: boolean[]; allFree: boolean };
type Scale = { to: 'producer' | 'consumer' | 'none'; value: number };

// The comparison profile preserves the old inclusive threshold. The
// solver owns the strict zero test; a graph cannot request a tolerance.
function comparisonMask(point: readonly number[], basis: readonly (readonly number[])[]): Mask {
  const fixed = point.map((_, i) => basis.every(d => Math.abs(d[i]) <= 1e-6));
  return { fixed, allFree: !fixed.some(Boolean) };
}

/** Project each coordinate onto every free direction. The group verdict
 * controls whether exact replay of a skipped inlet can be bypassed. */
export function coordinateMask(point: readonly number[], basis: readonly (readonly number[])[]): Mask {
  const width = point.length, height = basis.length;
  if (basis.some(v => v.length !== width)) return refuseLegacy('coordinates.shape');
  const mask = rt.call(({ fn, workspace, memory }) => {
    // Pack one column at a time, independent of the size of the dense matrix.
    const { ptr, buffer } = workspace(8 * height + 4 * width);
    const data = new Float64Array(buffer, Number(ptr), height);
    const count = BigInt(height);
    const tags = new Uint32Array(buffer, Number(ptr) + 8 * height, width);
    const codes: number[] = [];
    const intact = (i: number) => {
      if (memory.buffer !== buffer) return false;
      for (let j = 0; j < height; j++)
        if (!Object.is(data[j], basis[j][i])) return false;
      return true;
    };
    for (let i = 0; i < width; i++) {
      for (let j = 0; j < height; j++) data[j] = basis[j][i];
      const args = [ptr, count, point[i], +rattleOnly] as const;
      const code = fn.coordinate_axis(...args);
      if ((code !== 1 && code !== 2) || !intact(i)
        || fn.review_coordinate_axis(...args) !== code || !intact(i)) return;
      codes.push(code);
    }
    tags.set(codes);
    const same = () => memory.buffer === buffer && codes.every((c, i) => tags[i] === c);
    const args = [BigInt(tags.byteOffset), BigInt(width)] as const;
    const group = fn.coordinate_group(...args);
    if ((group !== 1 && group !== 2) || !same()
      || fn.review_coordinate_group(...args) !== group || !same()) return;
    return { fixed: codes.map(c => c === 1), allFree: group === 1 };
  });
  return mask ?? legacyCalculation('coordinates.mask', () => comparisonMask(point, basis));
}

function comparisonScale(source: number | undefined, sink: number | undefined,
  produced: number, consumed: number, eps: number): Scale {
  if (produced > eps && consumed > eps) {
    if (source != null && sink == null)
      return { to: 'consumer', value: (source * produced) / consumed };
    if (sink != null && source == null)
      return { to: 'producer', value: (sink * consumed) / produced };
  }
  return { to: 'none', value: 0 };
}

/** Infer one missing process scale on a one-producer, one-consumer edge.
 * An invalid projection cannot be used as an initial scale downstream. */
export function propagateScale(source: number | undefined, sink: number | undefined,
  produced: number, consumed: number, eps: number): Scale {
  const args = [+(source != null), +(sink != null), source ?? 0, sink ?? 0, produced, consumed, eps] as const;
  const answer = rt.call<Scale | undefined>(({ fn }) => {
    const raw = fn.propagate_scale(...args);
    if (!Array.isArray(raw) || raw.length !== 2) return;
    const [code, value] = raw;
    const checked = fn.review_propagate_scale(...args);
    if (!Array.isArray(checked) || checked.length !== 2 || checked[0] !== code ||
        !Object.is(checked[1], value) || typeof value !== 'number' || !Number.isFinite(value)) return;
    if (code === 1 && Object.is(value, 0)) return { to: 'none', value };
    if (code === 2 || code === 3) return { to: code === 2 ? 'consumer' : 'producer', value };
  });
  return answer ?? legacyCalculation('coordinates.scale',
    () => comparisonScale(source, sink, produced, consumed, eps));
}

/** Every inlet is known. The generic property fold multiplies factor by
 * coordinate, so use the temperature as factor to preserve v * fraction. */
export function floorInput(values: number[], fractions: number[], minimum: number) {
  const row = propertyPacket({ offset: 0, width: 0, columns: [], weights: [],
    known: fractions, factors: values });
  if (!row) return;
  const value = row.rhs;
  const above = rt.call(({ fn }) => {
    const code = fn.floor_above(value, minimum);
    if ((code !== 1 && code !== 2) || fn.review_floor_above(value, minimum) !== code) return;
    return code === 1;
  });
  return { value, above: above ?? legacyCalculation('coordinates.floorAbove', () => value > minimum) };
}
