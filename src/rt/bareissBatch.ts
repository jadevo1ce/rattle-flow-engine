import { batchExactDivide, batchExactEnabled, divideColumn, divideTriples } from './limbdiv';
import { batchTriples, batchTriplesEnabled } from './limbfuse';

const limbLimit = 1n << 16384n;
const word = 1n << 32n;
const negativeWord = -word;
const widePivot = 1n << 256n;
const batchWords = 262144;
let proposing = false;

interface Triples {
  source: bigint[][];
  cells: bigint[];
  slots: Uint16Array;
  size: number;
}

// A column uses one pivot p. Only identical signed (x,f,y) triples may
// share the numerator p*x - f*y. Keep a slot for every original cell.
function group(
  augmented: bigint[][], column: number, n: number, pivot: bigint, count: number,
  valid: (x: bigint) => boolean,
): Triples | undefined {
  const first = column + 1, rows = n - first;
  const source = new Array<bigint[]>(rows + 1);
  const head = augmented[column];
  source[0] = head;
  const ids = new Map<bigint, number>();
  const id = (x: bigint) => {
    let label = ids.get(x);
    if (label === undefined) {
      label = ids.size;
      ids.set(x, label);
    }
    return label;
  };
  const ys = new Uint8Array(rows + 1), fs = new Uint8Array(rows);
  for (let j = first; j <= n; j++) ys[j - first] = id(head[j]);
  const across = ids.size;
  ids.clear();
  for (let i = first; i < n; i++) {
    const row = augmented[i];
    source[i - column] = row;
    fs[i - first] = id(row[column]);
  }
  // Every pair (f,y) occurs. Skip low repetition before reading the
  // interior. These two cost hints only select the proposal strategy.
  if (5 * across * ids.size > count) return;
  ids.clear();
  const index = new Map<number, number>();
  const slots = new Uint16Array(count), cells = [pivot];
  let at = 0;
  for (let i = first; i < n; i++) {
    const row = source[i - column], f = fs[i - first];
    for (let j = first; j <= n; j++) {
      const x = row[j];
      if (!valid(x)) return;
      // With rows <= 90, f and y each need seven bits and x has at
      // most 8192 labels. The entire key is an exact small integer.
      const key = (id(x) * 128 + f) * 128 + ys[j - first];
      let slot = index.get(key);
      if (slot === undefined) {
        slot = index.size;
        if (4 * (slot + 1) > count) return;
        index.set(key, slot);
        cells.push(x, row[column], head[j]);
      }
      slots[at++] = slot;
    }
  }
  return { source, cells, slots, size: index.size };
}

// Verify the expansion independently of the grouping keys. No row or
// budget is changed until every slot, including the last RHS, matches.
function matches(
  augmented: bigint[][], column: number, n: number, head: bigint[], batch: Triples,
): boolean {
  const { source, cells, slots, size } = batch;
  if (augmented.length !== n || augmented[column] !== head || head.length !== n + 1
      || source[0] !== head || head[column] !== cells[0]) return false;
  let at = 0;
  for (let i = column + 1; i < n; i++) {
    const row = augmented[i];
    if (row !== source[i - column] || row.length !== n + 1) return false;
    for (let j = column + 1; j <= n; j++) {
      const slot = slots[at++], k = 3 * slot;
      if (slot >= size || row[j] !== cells[k + 1]
          || row[column] !== cells[k + 2] || head[j] !== cells[k + 3]) return false;
    }
  }
  return at === slots.length;
}

/**
 * Try one pivot column on the private, disjoint rows of the augmented
 * tableau. Until all quotients are verified the scalar path can restart
 * here without undoing any writes or charges.
 */
export function batchEliminate(
  augmented: bigint[][], column: number, previous: bigint,
  budget: { operations: number; exhausted?: boolean }, maxOperations: number, maxMagnitude: bigint,
): boolean {
  if (proposing || !batchExactEnabled() || typeof previous !== 'bigint'
      || (previous >= -1n && previous <= 1n)
      || !Number.isInteger(column) || column < 0 || !Array.isArray(augmented)) return false;
  const n = augmented.length, first = column + 1, rows = n - first;
  const count = rows * (rows + 1); // The final column is the RHS.
  if (rows < 1 || count > 8192 || budget.exhausted
      || !Number.isSafeInteger(budget.operations) || budget.operations < 0
      || !Number.isSafeInteger(maxOperations) || count > maxOperations - budget.operations
      || typeof maxMagnitude !== 'bigint' || maxMagnitude < 2n || maxMagnitude > limbLimit) return false;

  const lower = -maxMagnitude;
  const valid = (x: bigint) => typeof x === 'bigint' && x > lower && x < maxMagnitude;
  const head = augmented[column];
  if (!valid(previous) || !Array.isArray(head) || head.length !== n + 1) return false;
  const pivot = head[column];
  // Once the pivot needs two words, products of similarly sized entries
  // typically cross the scalar division threshold. This is only a cost hint.
  if (!valid(pivot) || (pivot > negativeWord && pivot < word)) return false;
  // Sparse columns benefit from reusing pivot/previous on single products.
  let horizontal = 0, vertical = 0;
  for (let j = first; j <= n; j++) {
    if (!valid(head[j])) return false;
    if (head[j]) horizontal++;
  }
  if (2 * horizontal < rows + 1) return false;
  for (let i = first; i < n; i++) {
    const row = augmented[i];
    if (!Array.isArray(row) || row.length !== n + 1 || !valid(row[column])) return false;
    if (row[column]) vertical++;
  }
  if (2 * vertical < rows) return false;

  let quotients: bigint[] | undefined, slots: Uint16Array | undefined;
  let retry: { batch: Triples; start: number } | undefined;
  // Large tables amortize grouping. Small ones need a sufficiently
  // wide pivot to pay for a second kernel call.
  if (n <= 192 && rows >= 6 && (rows >= 20 || pivot >= widePivot || pivot <= -widePivot)
      && batchTriplesEnabled()) {
    proposing = true;
    try {
      const start = budget.operations;
      const batch = group(augmented, column, n, pivot, count, valid);
      if (batch) {
        const packed = batchTriples(batch.cells, batch.size);
        // Preserve the old division cap for the entire uncompressed
        // column. Each original numerator fits in packed.width words.
        if (packed && packed.width * count <= batchWords) {
          quotients = divideTriples(packed, previous, batch.cells, batch.size, maxMagnitude);
        }
        if (!batchExactEnabled() || budget.operations !== start || budget.exhausted
            || !matches(augmented, column, n, head, batch)) return false;
        if (quotients) {
          if (quotients.length !== batch.size) return false;
          slots = batch.slots;
        } else {
          retry = { batch, start };
        }
      }
    } finally {
      proposing = false;
    }
  }

  if (!quotients) {
    const values = new Array<bigint>(count);
    let at = 0;
    for (let i = first; i < n; i++) {
      const row = augmented[i], factor = row[column];
      for (let j = first; j <= n; j++) {
        const x = row[j];
        if (!valid(x)) return false;
        const numerator = x * pivot - factor * head[j];
        // Apply the original bound to the difference before division.
        if (numerator <= lower || numerator >= maxMagnitude) return false;
        values[at++] = numerator;
      }
    }
    quotients = retry ? batchExactDivide(values, previous) : divideColumn(values, previous);
    if (!quotients || quotients.length !== count) return false;
    // A declined proposal can invoke the division runtime a second time.
    if (retry && (budget.operations !== retry.start || budget.exhausted
        || !matches(augmented, column, n, head, retry.batch))) return false;
  }
  let at = 0;
  for (let i = first; i < n; i++) {
    const row = augmented[i];
    for (let j = first; j <= n; j++, at++) row[j] = quotients[slots ? slots[at] : at];
    row[column] = 0n;
  }
  budget.operations += count;
  return true;
}
