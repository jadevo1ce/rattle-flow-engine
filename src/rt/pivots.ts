import { wasm } from './pivots.generated';
import { runtime } from './runtime';

const rt = runtime('pivots', wasm);
type Vector = readonly number[];
type Table = readonly Vector[];
const maxBytes = 0x2000_0000; // runtime.workspace ceiling
const u32 = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;
const index = (i: number, n: number) => Number.isInteger(i) && i >= 0 && i < n;

// Both selections use one-based indices with zero denoting no candidate.
function selected(result: unknown, size: number): number | undefined {
  return typeof result === 'number' && u32(result) && result <= size ? result - 1 : undefined;
}

export function rattleLeavingRow(
  T: Table, b: Vector, basis: Vector, enter: number, certified: boolean,
): number | undefined {
  const m = T.length;
  if (!rt.enabled || !u32(enter) || b.length !== m || basis.length !== m || m * 20 > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(m * 20);
    const values = new Float64Array(buffer, Number(ptr), 2 * m);
    const ids = new Uint32Array(buffer, Number(ptr) + 16 * m, m);
    for (let i = 0; i < m; i++) {
      if (!T[i] || enter >= T[i].length || !u32(basis[i])) return;
      values[i] = T[i][enter];
      ids[i] = basis[i];
    }
    values.set(b, m);
    const rows = BigInt(m);
    return selected(api.fn.leaving(
      ptr, rows, ptr + 8n * rows, rows, ptr + 16n * rows, rows, Number(certified),
    ), m);
  });
}

// Stage the augmented tableau, normalized row and basis in disjoint slices.
// Do not mutate the caller's snapshot if the native fallback is needed.
export function rattlePivot(
  T: number[][], b: number[], basis: number[], enter: number, leave: number, certified: boolean,
): true | undefined {
  const m = T.length;
  if (!rt.enabled || !index(leave, m) || b.length !== m || basis.length !== m || b === basis) return;
  const n = T[0]?.length;
  if (!index(enter, n) || !u32(enter)) return;
  const width = n + 1, cells = width * m, bytes = (2 * cells + width) * 8 + m * 4;
  if (bytes > maxBytes || Object.isFrozen(b) || Object.isFrozen(basis)) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const output = ptr + BigInt(cells * 8), scratch = output + BigInt(cells * 8);
    const basisPtr = scratch + BigInt(width * 8);
    const input = new Float64Array(buffer, Number(ptr), cells);
    const ids = new Uint32Array(buffer, Number(basisPtr), m);
    const seen = new Set([b, basis]);
    for (let i = 0; i < m; i++) {
      const row = T[i];
      if (!row || row.length !== n || !u32(basis[i]) || seen.has(row) || Object.isFrozen(row)) return;
      seen.add(row);
      input.set(row, i * width);
      input[i * width + n] = b[i];
      ids[i] = basis[i];
    }
    const count = BigInt(cells), cols = BigInt(width), rows = BigInt(m);
    api.fn.pivot(ptr, count, output, count, scratch, cols, basisPtr, rows,
      rows, cols, BigInt(enter), BigInt(leave), Number(certified));
    const result = new Float64Array(api.memory.buffer, Number(output), cells);
    const nextBasis = new Uint32Array(api.memory.buffer, Number(basisPtr), m);
    for (let i = 0; i < m; i++) {
      if (nextBasis[i] !== (i === leave ? enter : basis[i])) return;
    }
    for (let i = 0; i < m; i++) {
      const row = T[i], start = i * width;
      for (let j = 0; j < n; j++) row[j] = result[start + j];
      b[i] = result[start + n];
    }
    basis[leave] = nextBasis[leave];
    return true as const;
  });
}

export function rattleReducedCost(
  T: Table, basis: Vector, cost: Vector, variable: number,
): { value: number; roundoff: number } | undefined {
  const m = T.length;
  if (!rt.enabled || !index(variable, cost.length) || basis.length !== m || m * 16 > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(m * 16);
    const data = new Float64Array(buffer, Number(ptr), m * 2);
    for (let i = 0; i < m; i++) {
      if (!index(basis[i], cost.length) || !T[i] || variable >= T[i].length) return;
      data[i] = cost[basis[i]];
      data[m + i] = T[i][variable];
    }
    const rows = BigInt(m);
    const result = api.fn.cost_bound(cost[variable], ptr, rows, ptr + 8n * rows, rows);
    if (!Array.isArray(result) || result.length !== 2) return;
    const [value, roundoff] = result;
    if (typeof value === 'number' && typeof roundoff === 'number') return { value, roundoff };
  });
}

// The scan may resume after a rejected exchange. Pack only the remaining
// columns and translate the returned local index back to the original basis.
// Primary scans use a fixed threshold. Refinements use a per-column guard
// and skip basic columns before evaluating any floating-point products.
function scanWindow(
  T: Table, basis: Vector, cost: Vector, start: number, enterMax: number,
  phaseOne?: boolean,
): number | undefined {
  const m = T.length, width = enterMax - start;
  if (!rt.enabled || basis.length !== m || !u32(start) || !u32(enterMax)
    || width < 0 || enterMax > cost.length) return;
  const cells = m * width, weights = cells + width, words = weights + m;
  const bytes = words * 8 + (phaseOne === undefined ? 0 : width);
  if (bytes > maxBytes) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const data = new Float64Array(buffer, Number(ptr), words);
    const basic = phaseOne === undefined ? undefined
      : new Uint8Array(buffer, Number(ptr) + words * 8, width).fill(0);
    for (let j = 0; j < width; j++) data[cells + j] = cost[start + j];
    for (let i = 0; i < m; i++) {
      const row = T[i], variable = basis[i];
      if (!index(variable, cost.length) || !row || enterMax > row.length) return;
      if (basic && variable >= start && variable < enterMax) basic[variable - start] = 1;
      data[weights + i] = cost[variable];
      if (width === row.length) data.set(row, i * width);
      else for (let j = 0; j < width; j++) data[i * width + j] = row[start + j];
    }
    const cols = BigInt(width), rows = BigInt(m);
    const costPtr = ptr + BigInt(cells * 8), weightPtr = ptr + BigInt(weights * 8);
    const code = phaseOne === undefined
      ? api.fn.entering(ptr, BigInt(cells), rows, 0n, cols, costPtr, cols, weightPtr, rows)
      : api.fn.refine_scan(ptr, BigInt(cells), costPtr, cols, weightPtr, rows,
        ptr + BigInt(words * 8), cols, Number(phaseOne));
    const found = selected(code, width);
    if (found === undefined || found < 0) return found;
    return basic?.[found] ? undefined : found + start;
  });
}

export function rattleScan(
  T: Table, basis: Vector, cost: Vector, start: number, enterMax: number,
): number | undefined {
  return scanWindow(T, basis, cost, start, enterMax);
}

export function rattleRefineScan(
  T: Table, basis: Vector, cost: Vector, start: number, enterMax: number, phaseOne: boolean,
): number | undefined {
  return scanWindow(T, basis, cost, start, enterMax, phaseOne);
}
