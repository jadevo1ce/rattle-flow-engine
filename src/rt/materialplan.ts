import { wasm } from './materialplan.generated';
import { runtime } from './runtime';

const rt = runtime('materialplan', wasm);
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
export const materialPlanEnabled = () => littleEndian && rt.enabled;

function invalid(): never {
  throw new Error('Invalid material schedule');
}

/** Group material occurrences by row while preserving recipe column order.
 * Both returned arrays belong to the caller. The unused slot tail stays in Wasm. */
export function materialPlan(
  keys: readonly number[], columns: readonly number[], rows: number,
): { end: Uint32Array; slots: Uint32Array } | undefined {
  if (!materialPlanEnabled() || !Number.isInteger(rows) || rows < 1 || rows > 65536) return;

  // Keep the original occurrences outside the workspace. Replaying a mutated
  // input would allow a bad schedule to justify a missing material or recipe.
  let n: number, input: Uint32Array;
  try {
    if (!Array.isArray(keys) || !Array.isArray(columns)) return;
    n = keys.length;
    if (!Number.isInteger(n) || n < 0 || n > 262144 || columns.length !== n) return;
    input = new Uint32Array(2 * n);
    let previous = 0;
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(keys, i) || !Object.hasOwn(columns, i)) return;
      const key = keys[i], col = columns[i];
      if (!Number.isInteger(key) || key < 0 || key >= rows
        || !Number.isInteger(col) || col < previous || col >= 65536) return;
      input[i] = key;
      input[n + i] = previous = col;
    }
  } catch {
    return;
  }

  return rt.call(({ fn, workspace, memory }) => {
    const size = 3 * n + rows, edges = 2 * n, first = edges + rows;
    const { ptr, buffer } = workspace(4 * size);
    const sent = new Uint32Array(buffer, Number(ptr), size);
    sent.set(input);
    sent.fill(0xffff_ffff, edges);
    const count = BigInt(n);
    const ok = fn.schedule(ptr, count, ptr + 4n * count, count,
      ptr + BigInt(4 * edges), BigInt(rows), ptr + BigInt(4 * first), count);
    if (ok !== 1) invalid();
    const words = memory.buffer === buffer ? sent : new Uint32Array(memory.buffer, Number(ptr), size);
    const end = words.slice(edges, first);
    const cursor = new Uint32Array(rows), last = new Uint32Array(rows);
    let start = 0;
    for (let k = 0; k < rows; k++) {
      if (end[k] < start || end[k] > n) invalid();
      cursor[k] = start;
      start = end[k];
    }
    const slots = words.slice(first, first + start);
    // Equal columns can be interleaved across keys. Track the previous
    // column plus one per key so that column zero remains distinguishable.
    for (let i = 0; i < n; i++) {
      const k = input[i], col = input[n + i];
      if (words[i] !== k || words[n + i] !== col) invalid();
      if (last[k] === col + 1) continue;
      const at = cursor[k];
      if (at >= end[k] || slots[at] !== col) invalid();
      cursor[k] = at + 1;
      last[k] = col + 1;
    }
    for (let k = 0; k < rows; k++) if (cursor[k] !== end[k]) invalid();
    return { end, slots };
  });
}
