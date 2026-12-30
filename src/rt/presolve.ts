import { legacyCalculation } from './execution';
import { wasm } from './presolve.generated';
import { runtime } from './runtime';

const rt = runtime('presolve', wasm);

// Private to the non-reentrant endpoint. Copy each live prefix anew and
// keep the signed source, compiled tape, offsets and marks disjoint.
const scratchWords = new Uint32Array(1024);
const scratchTape = new Uint32Array(1024);
const scratchOffsets = new Uint32Array(256);
const scratchMarks = new Uint8Array(256);

// Batch comparisons, never skip a receipt. Object.is also checks zero signs.
// Keep typed-array and JS row reads in separate loops to avoid mixed element access.
function sameDoubles(a: Float64Array, b: Float64Array, length: number) {
  let k = 0;
  for (; k + 7 < length; k += 8) {
    if (!Object.is(a[k], b[k]) || !Object.is(a[k + 1], b[k + 1])
        || !Object.is(a[k + 2], b[k + 2]) || !Object.is(a[k + 3], b[k + 3])
        || !Object.is(a[k + 4], b[k + 4]) || !Object.is(a[k + 5], b[k + 5])
        || !Object.is(a[k + 6], b[k + 6]) || !Object.is(a[k + 7], b[k + 7])) return false;
  }
  for (; k < length; k++) if (!Object.is(a[k], b[k])) return false;
  return true;
}

// Check every word, including the final partial group on clause tapes.
function sameWords(a: Uint32Array, b: Uint32Array, length: number) {
  let i = 0;
  for (; i + 3 < length; i += 4) {
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) return false;
  }
  for (; i < length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Presolved {
  variables: number[];
  rows: number[];
  forcedZeroIndices: number[];
}

/** Only exact zero RHS rows imply zeros. The simplex tolerances do not apply here. */
export function tryPresolveForcedZeros(A: number[][], b: number[], n: number): Presolved | undefined {
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || n > 0xffff_ffff || b.length !== A.length) {
    return undefined;
  }
  return rt.call((api) => {
    // Each nonempty side is a conclusion once. If both signs occur, each
    // side also appears once as a premise. Columns are separated by n.
    let words = 0;
    for (let i = 0; i < A.length; i++) {
      const row = A[i];
      if (!row || row.length !== n || !Number.isFinite(b[i])) return undefined;
      let positive = 0, negative = 0;
      for (let j = 0; j < n; j++) {
        const value = row[j];
        if (value === 0) continue;
        if (!Number.isFinite(value)) return undefined;
        if (value > 0) positive++;
        else negative++;
      }
      if (b[i] === 0) {
        const directions = Number(positive > 0) + Number(negative > 0);
        words += directions * (positive + negative + 2);
      }
    }
    const bytes = 4 * words + n;
    if (!Number.isSafeInteger(bytes) || bytes > 0x2000_0000) return undefined;
    const mem = api.workspace(bytes);
    const tape = new Uint32Array(mem.buffer, Number(mem.ptr), words);
    const markPtr = mem.ptr + BigInt(4 * words);
    new Uint8Array(mem.buffer, Number(markPtr), n).fill(0);

    let cursor = 0;
    const positive: number[] = [], negative: number[] = [];
    for (let i = 0; i < A.length; i++) {
      if (b[i] !== 0) continue;
      const row = A[i];
      let p = 0, q = 0;
      for (let j = 0; j < n; j++) {
        if (row[j] > 0) positive[p++] = j;
        if (row[j] < 0) negative[q++] = j;
      }
      if (q) {
        for (let j = 0; j < p; j++) tape[cursor++] = positive[j];
        tape[cursor++] = n;
        for (let j = 0; j < q; j++) tape[cursor++] = negative[j];
        tape[cursor++] = n;
      }
      if (p) {
        for (let j = 0; j < q; j++) tape[cursor++] = negative[j];
        tape[cursor++] = n;
        for (let j = 0; j < p; j++) tape[cursor++] = positive[j];
        tape[cursor++] = n;
      }
    }
    if (cursor !== words) return undefined;
    api.fn.forced_zeros(markPtr, BigInt(n), mem.ptr, BigInt(words));

    const marks = new Uint8Array(api.memory.buffer, Number(markPtr), n);
    const variables: number[] = [], rows: number[] = [], forcedZeroIndices: number[] = [];
    for (let j = 0; j < n; j++) {
      if (marks[j] === 0) variables.push(j);
      else if (marks[j] === 1) forcedZeroIndices.push(j);
      else return undefined;
    }
    for (let i = 0; i < A.length; i++) {
      if (b[i] !== 0) { rows.push(i); continue; }
      for (let k = 0; k < variables.length; k++) {
        if (A[i][variables[k]] !== 0) { rows.push(i); break; }
      }
    }
    return { variables, rows, forcedZeroIndices };
  });
}

/** Record each zero-RHS row once in column order. Compile the signed
 * support in the space already reserved for its directed clauses. */
export function tryVerifiedZeros(A: number[][], b: number[], n: number): Presolved | undefined {
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || 5 * n > 0x2000_0000
    || !Array.isArray(A) || !Array.isArray(b) || b.length !== A.length) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.compile_support !== 'function' || typeof fn.forced_proof !== 'function') return;
    const maxWords = Math.floor((0x2000_0000 - 5 * n) / 4);
    // Reserve from the actual support size. Many large sparse matrices fit the first tape.
    const growthHint = Math.min(16 * A.length, 65536);
    // This scratch never leaves the non-reentrant call. Clear it before
    // packing, including the unused second half of mixed-sign clauses.
    let source = scratchWords.fill(0);
    let used = 0;
    const ends: number[] = [], firstRule: number[] = [], line: number[] = [];
    const keep = -1, empty = -2;
    for (let i = 0; i < A.length; i++) {
      const row = A[i], rhs = b[i];
      if (!Array.isArray(row) || row.length !== n || !Number.isFinite(rhs)) return;
      if (rhs !== 0) {
        for (let j = 0; j < n; j++) if (!Number.isFinite(row[j])) return;
        firstRule.push(keep);
        continue;
      }
      let width = 0, p = 0;
      for (let j = 0; j < n; j++) {
        const x = row[j];
        if (x === 0) continue;
        if (!Number.isFinite(x)) return;
        if (x > 0) {
          line[width++] = 2 * j;
          p++;
        } else line[width++] = 2 * j + 1;
      }
      if (!width) { firstRule.push(empty); continue; }
      const q = width - p, span = width + 2;
      const words = used + (p && q ? 2 * span : span);
      if (words > maxWords) return;
      if (words > source.length) {
        const grown = new Uint32Array(Math.min(maxWords, Math.max(growthHint, words, 2 * source.length)));
        grown.set(source);
        source = grown;
      }
      source[used] = width;
      for (let k = 0; k < width; k++) source[used + 1 + k] = line[k];
      source[used + span - 1] = p;
      firstRule.push(ends.length);
      // Separator offsets in the compiled clauses, including empty premises.
      if (q) ends.push(used + p, used + span - 1);
      if (p) ends.push(words - span + q, words - 1);
      used = words;
    }

    // Reuse the same 4*used + 5*n bytes for both verification passes.
    const { ptr, buffer } = workspace(4*used + 5*n);
    const proofPtr = ptr + BigInt(4*used), markPtr = proofPtr + BigInt(4*n);
    const signed = source.subarray(0,used), words = BigInt(used), size = BigInt(n);
    new Uint32Array(buffer, Number(ptr), used).set(signed);
    if (fn.compile_support(ptr,words,size) !== 1) return;
    const original = new Uint32Array(memory.buffer,Number(ptr),used);
    const tape = used <= scratchTape.length ? scratchTape : new Uint32Array(used);
    tape.set(original);
    original.set(signed);
    if (fn.review_compile_support(ptr,words,size) !== 1) return;
    const compiled = memory.buffer;
    const clauses = new Uint32Array(compiled,Number(ptr),used);
    if (!sameWords(clauses, tape, used)) return;
    new Uint32Array(compiled, Number(proofPtr), n).fill(0xffff_ffff);
    new Uint8Array(compiled, Number(markPtr), n).fill(0);
    const count = fn.forced_proof(markPtr, size, ptr, words, proofPtr, size);
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > n) return;
    // The proof call may grow memory or overwrite the staged clauses.
    const result = memory.buffer;
    const returned = new Uint32Array(result, Number(ptr), used);
    if (!sameWords(returned, tape, used)) return;
    const proof = new Uint32Array(result,Number(proofPtr),count);
    const offsets = count <= scratchOffsets.length ? scratchOffsets : new Uint32Array(count);
    offsets.set(proof);
    const scratch = new Uint8Array(result,Number(markPtr),n);
    const announced = n <= scratchMarks.length ? scratchMarks : new Uint8Array(n);
    announced.set(scratch);
    // Tag the closing separators in the packed copy only, so a proof
    // cannot cite a premise as if it were a conclusion.
    for (let i = 1; i < ends.length; i += 2) returned[ends[i]] = n+1;
    scratch.fill(0);
    if (fn.check_reasons(ptr,words,proofPtr,BigInt(count),markPtr,size) !== 1 || memory.buffer !== result) return;
    for (let j = 0; j < n; j++) if (scratch[j] !== announced[j]) return;
    for (let j = 0; j < count; j++) if (proof[j] !== offsets[j]) return;
    for (let i = 1; i < ends.length; i += 2) {
      if (returned[ends[i]] !== n+1) return;
      returned[ends[i]] = n;
    }
    if (!sameWords(returned, tape, used)) return;
    scratch.fill(0);
    if (fn.verify_zeros(ptr,words,markPtr,size) !== 1 || memory.buffer !== result) return;
    const variables: number[] = [], rows: number[] = [], forcedZeroIndices: number[] = [];
    for (let j = 0; j < n; j++) {
      if (scratch[j] !== announced[j]) return;
      (announced[j] ? forcedZeroIndices : variables).push(j);
    }
    for (let i = 0; i < firstRule.length; i++) {
      const rule = firstRule[i];
      if (rule === keep) rows.push(i);
      else if (rule !== empty) {
        const start = BigInt(rule ? ends[rule - 1] + 1 : 0);
        const left = BigInt(ends[rule]), right = BigInt(ends[rule + 1]);
        const tag = fn.row_flags(ptr, words, markPtr, size, start, left, right);
        if ((tag !== 1 && tag !== 2)
            || fn.review_row_flags(ptr, words, markPtr, size, start, left, right) !== tag) return;
        if (tag === 2) rows.push(i);
      }
    }
    if (memory.buffer !== result) return;
    for (let j = 0; j < n; j++) if (scratch[j] !== announced[j]) return;
    if (!sameWords(returned, tape, used)) return;
    return { variables, rows, forcedZeroIndices };
  });
}

/**
 * Representatives for the bipartite graph of A. Row nodes are 0..m-1,
 * variable nodes m..m+n-1. The host still groups rows, variables and
 * basis rows in the original insertion order.
 */
export function tryCertificateRoots(A: number[][], n: number): Uint32Array | undefined {
  return tryCertificateForest(A, n, false)?.roots;
}

// Record support only within the certification limits. The final row of
// the unit decoder is reserved for the objective. Failed or mismatched
// forests never expose a partially collected set of indices.
export function tryCertificateForest(A: number[][], n: number, collect = true) {
  const m = A.length;
  const size = m + n;
  const cells = m * n;
  const bytes = 8 * (cells + size);
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || size > 0xffff_ffff
    || !Number.isSafeInteger(bytes) || bytes > 0x2000_0000) return undefined;
  return rt.call((api) => {
    const mem = api.workspace(bytes);
    let words = new Float64Array(mem.buffer, Number(mem.ptr), cells);
    // A valid-looking label can still split a real balance or merge
    // independent blocks with different certification budgets. Replay
    // each nonzero edge from the original row before handing off the copy.
    const support: number[][] | undefined = collect && m > 0 && m < 192 && m * (size + 1) <= 100_000
      ? new Array<number[]>(m) : undefined;
    for (let i = 0; i < m; i++) {
      const row = A[i], live: number[] | undefined = support ? (support[i] = []) : undefined;
      if (!row || row.length !== n) return undefined;
      for (let j = 0; j < n; j++) {
        const value = row[j];
        if (!Number.isFinite(value)) return undefined;
        words[i * n + j] = value;
        if (value !== 0 && live) live.push(j);
      }
    }
    const parentPtr = mem.ptr + BigInt(8 * cells);
    const outPtr = parentPtr + BigInt(4 * size);
    let parent = new Uint32Array(mem.buffer, Number(parentPtr), size);
    for (let node = 0; node < size; node++) parent[node] = node;
    const count = BigInt(size);
    const snapshot = words.slice();
    const intact = () => {
      if (api.memory.buffer !== words.buffer) {
        words = new Float64Array(api.memory.buffer,Number(mem.ptr),cells);
        parent = new Uint32Array(api.memory.buffer,Number(parentPtr),size);
        roots = new Uint32Array(api.memory.buffer,Number(outPtr),size);
      }
      return sameDoubles(words, snapshot, cells);
    };
    const join = [parentPtr,count,mem.ptr,BigInt(cells),m,n] as const;
    const read = [parentPtr,count,outPtr,count] as const;
    let roots = new Uint32Array(mem.buffer, Number(outPtr), size);
    roots.fill(size);
    if (api.fn.join_matrix(...join) !== undefined || !intact()) return;
    if (api.fn.representatives(...read) !== 1 || !intact()) return;
    const result = roots.slice();
    roots.fill(0xffff_ffff);
    for (let node = 0; node < size; node++) parent[node] = node;
    if (api.fn.review_join_matrix(...join) !== undefined || !intact()) return;
    if (api.fn.review_representatives(...read) !== 1 || !intact()) return;
    for (let node = 0; node < size; node++) if (roots[node] !== result[node] || roots[node] >= size) return;
    return { roots: result, support };
  });
}

// An independent binary64 receipt: ceil(log2(x)) can round down to an
// integer even when x is the immediate successor of an exact power of two.
function checkedCountPower(
  rates: readonly number[], row: readonly number[], rhs: number, fixed: number, disabled: boolean,
) {
  if (disabled) return 1;
  let peak = 1;
  for (const rate of rates) peak = Math.max(peak, Math.abs(rate));
  if (peak === 1 || !Number.isFinite(peak)) return 1;
  const bits = new DataView(new ArrayBuffer(8));
  bits.setFloat64(0, peak);
  const high = bits.getUint32(0);
  const shift = (high >>> 20) - 1023 + Number((high & 0xfffff) !== 0 || bits.getUint32(4) !== 0);
  const scale = 2 ** shift;
  if (!Number.isFinite(scale) || !Number.isFinite(fixed * scale) || !Number.isFinite(rhs * scale)) return 1;
  for (const coefficient of row) if (!Number.isFinite(coefficient * scale)) return 1;
  return scale;
}

// A count can have an exact source row whose integer coefficients are
// larger than the original number. Guard the entire augmented equation.
export function conditionFixedCount(
  rates: readonly number[], row: readonly number[], rhs: number, fixed: number, disabled: boolean,
): { row: number[]; rhs: number; scale: number } {
  const result = rt.call(({ fn, workspace, memory }) => {
    const n = row.length + 1, bytes = 8 * (rates.length + n);
    if (bytes > 0x2000_0000) return;
    const { ptr, buffer } = workspace(bytes);
    const start = ptr + 8n * BigInt(rates.length);
    const magnitudes = new Float64Array(buffer, Number(ptr), rates.length);
    const augmented = new Float64Array(buffer, Number(start), n);
    magnitudes.set(rates);
    augmented.set(row);
    augmented[row.length] = rhs;
    const args = [ptr,BigInt(rates.length),start,BigInt(n),fixed,+disabled] as const;
    const scale = fn.condition_count(...args);
    if (memory.buffer !== buffer || typeof scale !== 'number' || !Number.isFinite(scale) || scale <= 0)
      throw new Error('Invalid count scale');
    for (let j = 0; j < rates.length; j++) {
      if (!Object.is(magnitudes[j], rates[j])) throw new Error('Modified count input');
    }
    const next = new Array<number>(n - 1);
    for (let j = 0; j < n - 1; j++) next[j] = augmented[j];
    const nextRhs = augmented[n - 1];
    augmented.set(row);
    augmented[row.length] = rhs;
    if (scale !== fn.review_condition_count(...args) || memory.buffer !== buffer)
      throw new Error('Invalid count scale');
    for (let j = 0; j < rates.length; j++) {
      if (!Object.is(magnitudes[j], rates[j])) throw new Error('Modified count input');
    }
    for (let j = 0; j < n - 1; j++) {
      if (!Object.is(augmented[j], next[j])) throw new Error('Invalid conditioned equation');
    }
    if (!Object.is(augmented[n - 1], nextRhs)) throw new Error('Invalid conditioned equation');
    return { row: next, rhs: nextRhs, scale };
  });
  return result ?? legacyCalculation('integer.fixedCondition', () => {
    const scale = checkedCountPower(rates, row, rhs, fixed, disabled);
    return { row: row.map(v => v * scale), rhs: rhs * scale, scale };
  });
}

/**
 * Candidate search only. Keep the original equations for certification.
 * The factor is selected from coefficient magnitudes, with the RHS included
 * only in the overflow check. Pack each augmented row in private scratch.
 */
export function recoverRows(A: number[][], b: number[]): { A: number[][]; b: number[] } | undefined {
  return proposeScaledRows(A, b, 'recover') ?? undefined;
}

/**
 * Retry a failed basis search with the largest coefficient in [16, 32)
 * where possible. The RHS never sets the scale, but it must round-trip too.
 * Return fresh rows for a retry and keep the originals for certification.
 */
export function equilibrateRows(A: number[][], b: number[]): { A: number[][]; b: number[] } | undefined {
  return proposeScaledRows(A, b, 'balance') ?? undefined;
}

// Rattle proposes the power and verifies its effect on the complete
// augmented row. A balancing proposal is optional when scaling loses data.
export function proposeScaledRows(A: number[][], b: number[], mode: 'recover' | 'balance') {
  if (b.length !== A.length) return;
  if (!A.length) return null;
  if (!A[0]?.length) return A.every(row => row?.length === 0) && b.every(Number.isFinite) ? null : undefined;
  if (!rt.enabled) return;
  const n = A[0].length, bytes = 8 * (n + 1);
  if (bytes > 0x2000_0000) return;
  let unchanged = false;
  const result = rt.call(({ fn, workspace, memory }) => {
    const balance = mode === 'balance';
    if (!(balance ? fn.equilibrate_factor : fn.row_factor) || !fn.apply_factor) return;
    const { ptr, buffer } = workspace(bytes);
    let scratch = new Float64Array(buffer, Number(ptr), n + 1);
    const width = BigInt(n), augmented = width + 1n;
    let scaled: number[][] | undefined;
    let rhs: number[] | undefined;
    // Each changed row overwrites this private product before its independent replay.
    let product: Float64Array | undefined;
    function original(row: number[], i: number) {
      if (scratch.buffer !== memory.buffer) scratch = new Float64Array(memory.buffer, Number(ptr), n + 1);
      let j = 0;
      for (; j + 7 < n; j += 8) {
        if (!Object.is(scratch[j], row[j]) || !Object.is(scratch[j + 1], row[j + 1])
            || !Object.is(scratch[j + 2], row[j + 2]) || !Object.is(scratch[j + 3], row[j + 3])
            || !Object.is(scratch[j + 4], row[j + 4]) || !Object.is(scratch[j + 5], row[j + 5])
            || !Object.is(scratch[j + 6], row[j + 6]) || !Object.is(scratch[j + 7], row[j + 7])) {
          throw new Error('Changed presolve input');
        }
      }
      for (; j < n; j++) {
        if (!Object.is(scratch[j], row[j])) throw new Error('Changed presolve input');
      }
      if (!Object.is(scratch[n], b[i])) throw new Error('Changed presolve input');
    }
    for (let i = 0; i < A.length; i++) {
      const row = A[i];
      if (!row || row.length !== n || !Number.isFinite(b[i])) return;
      for (let j = 0; j < n; j++) {
        const x = row[j];
        if (!Number.isFinite(x)) return;
        scratch[j] = x;
      }
      scratch[n] = b[i];
      const factor = balance
        ? fn.equilibrate_factor(ptr, width, 1023)
        : fn.row_factor(ptr, width, b[i], 1023);
      original(row, i);
      const replay = balance ? fn.review_equilibrate_factor(ptr,width,1023)
        : fn.review_row_factor(ptr,width,b[i],1023);
      original(row, i);
      if (typeof factor !== 'number' || factor <= 0 || !Number.isFinite(factor) || factor !== replay)
        throw new Error('Invalid presolve factor');
      if (factor === 1) continue;
      const reversible = fn.reversible(ptr,augmented,factor);
      original(row, i);
      if ((!Object.is(reversible,0) && reversible !== 1)
          || !Object.is(reversible,fn.review_reversible(ptr,augmented,factor))) throw new Error('Invalid scale audit');
      original(row, i);
      if (fn.apply_factor(ptr, augmented, factor) !== undefined) throw new Error('Invalid presolve scaling');
      if (scratch.buffer !== memory.buffer) scratch = new Float64Array(memory.buffer,Number(ptr),n+1);
      product ??= new Float64Array(n + 1);
      product.set(scratch);
      scratch.set(row);
      scratch[n] = b[i];
      if (fn.review_apply_factor(ptr,augmented,factor) !== undefined) throw new Error('Invalid presolve scaling');
      if (scratch.buffer !== memory.buffer) scratch = new Float64Array(memory.buffer,Number(ptr),n+1);
      if (!sameDoubles(scratch, product, n + 1)) throw new Error('Invalid scaled equation');
      if (!reversible) {
        if (balance) continue;
        throw new Error('Irreversible presolve recovery');
      }
      scaled ??= new Array<number[]>(A.length);
      rhs ??= b.slice();
      // Reading an array with accessors can detach the view during the copy.
      if (scratch.length !== n + 1) throw new Error('Detached presolve scratch');
      const next = new Array<number>(n);
      for (let k = 0; k < n; k++) next[k] = scratch[k];
      scaled[i] = next;
      rhs[i] = scratch[n];
    }
    if (!scaled || !rhs) {
      unchanged = true;
      return;
    }
    for (let i = 0; i < A.length; i++) scaled[i] ??= A[i].slice();
    return { A: scaled, b: rhs };
  });
  // Preserve the historical count of completed (changed) proposals.
  return unchanged ? null : result;
}
