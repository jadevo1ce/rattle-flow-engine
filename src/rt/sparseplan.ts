import { wasm } from './sparseplan.generated';
import { runtime } from './runtime';
import { tapeLengthFits, validTape } from './sparseTape';
import { rattleOnly } from './execution';

const rt = runtime('sparseplan', wasm);

// Physical rows include the RHS in column n. A frame names the pivot in
// the old order, then the affected rows in the new order. Each record is
// a row index followed by the union of the two pre-elimination supports.
export interface SparsePlan {
  words: number;
  widths: Uint32Array;
  masks: Uint32Array;
  steps: Uint32Array;
  next(j: number): number;
  program?(frame: number): Uint32Array | undefined;
}

function hostPlan(n: number, words: number): SparsePlan {
  const widths = new Uint32Array(n), masks = new Uint32Array(n * words);
  const steps = new Uint32Array(2 + n * (words + 1));
  // Preserve the workspace lease on rejection, but never select a host
  // pivot in strict mode. The consumer refuses a missing tape separately.
  if (rattleOnly) return { words, widths, masks, steps, next: invalid };
  return { words, widths, masks, steps, next(j) {
    const at = j >>> 5, bit = 1 << (j & 31);
    let pivot = -1;
    for (let i = j; i < n; i++) {
      if ((masks[i * words + at] & bit) && (pivot < 0 || widths[i] < widths[pivot])) pivot = i;
    }
    if (pivot < 0) return -1;
    let count = 0, offset = 2;
    for (let i = j + 1; i < n; i++) {
      const src = (i === pivot ? j : i) * words;
      if (!(masks[src + at] & bit)) continue;
      steps[offset++] = i;
      for (let w = 0; w < words; w++) steps[offset++] = masks[src + w] | masks[pivot * words + w];
      count++;
    }
    steps[0] = pivot;
    steps[1] = count;
    return pivot;
  } };
}

function invalid(): never {
  throw new Error('Invalid sparse pivot plan');
}

// Lease a single workspace for the whole solve. Keep the exact supports
// outside the module so a malformed frame cannot validate its own inputs.
// A rejected frame discards the entire partial elimination.
export function withSparsePlan<T>(n: number, solve: (plan: SparsePlan) => T): T {
  const words = (n >>> 5) + 1;
  if (n > 0 && n <= 512 && rt.enabled) {
    const result = rt.call(({ fn, workspace, memory }) => {
      const size = n * (words + 1);
      // A dense triangular replay has 5n row instructions, n(n-1)
      // paired reads and products, n final reads and the stop word.
      const capacity = n * (n + 6) + 2;
      const { ptr, buffer } = workspace(4 * (2 * size + 2 + capacity));
      const masksPtr = ptr + BigInt(4 * n), outPtr = ptr + BigInt(4 * size);
      const len = BigInt(n), length = BigInt(n * words), planLength = BigInt(size + 2);
      const input = new Uint32Array(buffer, Number(ptr), size);
      const steps = new Uint32Array(buffer, Number(outPtr), size + 2);
      const support = new Uint32Array(size);
      const widths = support.subarray(0, n), masks = support.subarray(n);
      const checkPlan = (j: number, status: unknown) => {
        if (memory.buffer !== buffer) invalid();
        const at = j >>> 5, bit = 1 << (j & 31);
        if (status === 1) {
          for (let i = j; i < n; i++) if (masks[i * words + at] & bit) invalid();
          return -1;
        }
        const pivot = steps[0], count = steps[1];
        if (pivot < j || pivot >= n || count >= n - j || status !== 2 + count
          || !(masks[pivot * words + at] & bit)) invalid();
        // Check the witness in the original order for ties, and in the
        // swapped order for the exact list of updates (including zero RHS).
        const width = widths[pivot];
        let offset = 2;
        for (let i = j + 1; i < n; i++) {
          const r = i === pivot ? j : i, src = r * words;
          if (!(masks[src + at] & bit)) continue;
          if (widths[r] < width || (widths[r] === width && r < pivot) || steps[offset++] !== i) invalid();
          for (let w = 0; w < words; w++) {
            if (steps[offset++] !== ((masks[src + w] | masks[pivot * words + w]) >>> 0)) invalid();
          }
        }
        if (offset !== 2 + count * (1 + words)) invalid();
        return pivot;
      };
      const next = (j: number) => {
        input.set(support);
        steps[0] = steps[1] = n;
        return checkPlan(j, fn.sparse_plan(j, ptr, len, masksPtr, length, outPtr, planLength));
      };
      const codePtr = outPtr + 4n * (BigInt(size) + 2n);
      const code = new Uint32Array(buffer, Number(codePtr), capacity);
      const tape = new Uint32Array(capacity);
      const tapeLength = BigInt(capacity);
      function program(frame: number) {
        input.set(support);
        code[0] = 0;
        let used: unknown, pivot = 0, count = 0;
        if (frame < n) {
          // One call issues both witnesses. Check the pivot and every
          // union against the original support before reading any opcode.
          steps[0] = steps[1] = n;
          const issued = fn.sparse_frame(frame, ptr, len, masksPtr, length, outPtr, planLength, codePtr, tapeLength);
          if (!Array.isArray(issued) || issued.length !== 2 ||
              !Object.hasOwn(issued, 0) || !Object.hasOwn(issued, 1)) invalid();
          used = issued[1];
          pivot = checkPlan(frame, issued[0]);
          if (pivot < 0) {
            if (!Object.is(used, 0)) invalid();
            return;
          }
          count = steps[1];
        } else {
          used = fn.sparse_tape(n, frame, masksPtr, length, codePtr, tapeLength);
        }
        if (memory.buffer !== buffer || !tapeLengthFits(n, frame, count, used) || used > capacity) invalid();
        // No later Wasm call, including a nested arithmetic helper, may
        // modify the transcript between validation and interpretation.
        tape.set(code.subarray(0, used));
        if (!validTape(tape, frame, widths, masks, pivot, count, used)) invalid();
        return tape;
      }
      return { value: solve({ words, widths, masks, steps, next, program }) };
    });
    if (result) return result.value;
  }
  return solve(hostPlan(n, words));
}
