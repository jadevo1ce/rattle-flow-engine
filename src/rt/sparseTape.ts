// Integer register instructions. The low ten bits carry a logical row
// or column, including the augmented RHS at index 512.
export const op = {
  swap: 1024, ratio: 2048, cross: 3072, seed: 4096, sync: 5120, sub: 6144,
  reduce: 7168, denominator: 8192, peak: 9216, store: 10240, next: 11264, done: 12288,
} as const;

// Bounds proved in SparseFrameFusion. A forward frame always has SWAP,
// one RATIO per affected row and NEXT. A backward frame has five fixed
// words per row, a final SYNC per column and DONE. Check the envelope
// before copying any proposed program out of the shared workspace.
export function tapeLengthFits(n: number, frame: number, count: number, used: unknown): used is number {
  if (typeof used !== 'number' || !Number.isInteger(used)) return false;
  if (frame < n) return used >= count + 2 && used <= 2 + count * (n - frame + 1);
  return frame === n && used >= 6 * n + 1 && used <= n * (n + 5) + 1;
}

function popcount(x: number) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return Math.imul((x + (x >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

// Validate a private copy before executing a single arithmetic operation.
// Cardinality, membership and strict order establish full coverage without
// reconstructing a second tape. All supports predate the Wasm call.
export function validTape(
  tape: Uint32Array, frame: number, widths: Uint32Array, masks: Uint32Array,
  pivot: number, count: number, length = tape.length,
) {
  const n = widths.length, words = (n >>> 5) + 1;
  let pc = 0;
  if (frame < n) {
    if (tape[pc++] !== op.swap + pivot) return false;
    const head = pivot * words;
    let last = frame;
    for (let h = 0; h < count; h++) {
      const row = tape[pc++] - op.ratio;
      if (!(row > last && row < n)) return false;
      const base = (row === pivot ? frame : row) * words;
      if (!(masks[base + (frame >>> 5)] & (1 << (frame & 31)))) return false;
      last = row;
      let remaining = -1; // The pivot itself is cleared by ratio.
      for (let w = 0; w < words; w++) remaining += popcount(masks[base + w] | masks[head + w]);
      let previous = frame;
      while (remaining-- > 0) {
        const k = tape[pc++] - op.cross;
        if (!(k > previous && k <= n)) return false;
        const w = k >>> 5;
        if (!((masks[base + w] | masks[head + w]) & (1 << (k & 31)))) return false;
        previous = k;
      }
    }
    return pc + 1 === length && tape[pc] === op.next + frame + 1;
  }
  if (frame !== n) return false;
  for (let i = n - 1; i >= 0; i--) {
    if (tape[pc++] !== op.seed + i) return false;
    const base = i * words, rhs = (masks[base + (n >>> 5)] >>> (n & 31)) & 1;
    let previous = i;
    for (let left = widths[i] - 1 - rhs; left > 0; left--) {
      const k = tape[pc++] - op.sync;
      if (!(k > previous && k < n) || !(masks[base + (k >>> 5)] & (1 << (k & 31)))
        || tape[pc++] !== op.sub + k) return false;
      previous = k;
    }
    if (tape[pc++] !== op.reduce + i || tape[pc++] !== op.denominator
        || tape[pc++] !== op.peak || tape[pc++] !== op.store + i) return false;
  }
  for (let j = 0; j < n; j++) if (tape[pc++] !== op.sync + j) return false;
  return pc + 1 === length && tape[pc] === op.done;
}
