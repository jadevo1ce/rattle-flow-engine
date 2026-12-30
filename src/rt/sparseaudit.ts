import { originalResidue } from './rowplan';
import type { BasisEntries } from './exactbasis';
import { runtime, type KernelApi } from './runtime';
import { wasm } from './sparseaudit.generated';

const rt = runtime('sparseaudit', wasm);
const P = 32749, BOUND = 1n << 1280n;

// Build the modular image from the original coefficients. Only the
// low word applies the sign and tags a nonzero multiple of P as P.
function fold(fn: KernelApi['fn'], x: bigint, last: boolean, neg: boolean): number {
  const high = x < 0x1_0000_0000n ? 0 : fold(fn, x >> 32n, false, false);
  const value = fn.rank_word(high, Number(BigInt.asUintN(32, x)), +last, +neg);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < (last ? 1 : 0) || value > (last ? P : P - 1))
    throw new Error('Invalid sparse rank word');
  return value;
}

function matrix({ end, index, values }: BasisEntries, fn: KernelApi['fn']) {
  const n = end.length, table = new Uint32Array(n * n);
  for (let i = 0, k = 0; i < n; i++) {
    const stop = end[i];
    if (!Number.isInteger(stop) || stop < k || stop > values.length) return;
    let next = 0;
    for (; k < stop; k++) {
      const j = index[k], a = values[k];
      if (!Number.isInteger(j) || j < next || j >= n || typeof a !== 'bigint' || !a
          || a <= -BOUND || a >= BOUND) return;
      next = j + 1;
      const r = fold(fn, a < 0n ? -a : a, true, a < 0n);
      const direct = originalResidue(a,P);
      if (direct === undefined) return;
      if (r !== (direct || P)) throw new Error('Incorrect sparse residue');
      table[i * n + j] = r;
    }
  }
  return table;
}

/** For validated CSR only. Neither the pivot order nor any data from
 * sparse_solve is passed to this separate instance. */
export function sparseRank(entries: BasisEntries): boolean {
  const n = entries.end.length;
  if (!n || n > 96 || entries.index.length !== entries.values.length
      || entries.end[n - 1] !== entries.values.length || entries.values.length > n * n) return false;
  return rt.call(({ fn, memory, workspace }) => {
    if (typeof fn.sparse_rank !== 'function' || typeof fn.rank_word !== 'function') return;
    const input = matrix(entries, fn);
    if (!input) return;
    const cells = input.length;
    const { ptr, buffer } = workspace(4 * (cells + n));
    const table = new Uint32Array(buffer, Number(ptr), cells);
    const trace = new Uint32Array(buffer, Number(ptr) + 4 * cells, n);
    table.set(input);
    trace.fill(0);
    const status = fn.sparse_rank(ptr, BigInt(cells), ptr + BigInt(4 * cells), BigInt(n));
    if (status === 0) return;
    if (status !== 1 || memory.buffer !== buffer || table.some(v => v !== 0))
      throw new Error('Invalid sparse rank receipt');
    // Restore the private input. A separate export checks the actual
    // pivot sequence without choosing another pivot or amending the tape.
    const ticket = trace.slice();
    table.set(input);
    const verified = fn.confirm_rank(ptr, BigInt(cells), ptr + BigInt(4 * cells), BigInt(n));
    if (verified !== 1 || memory.buffer !== buffer || table.some(v => v !== 0)
        || trace.some((v,i) => v !== ticket[i])) throw new Error('Invalid sparse rank receipt');
    return true;
  }) === true;
}
