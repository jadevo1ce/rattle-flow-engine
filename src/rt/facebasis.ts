import * as exactInt from './replayInteger';
import { rationalGcd } from './replayRational';
import { wasm } from './facebasis.generated';
import { runtime } from './runtime';

const rt = runtime('facebasis', wasm);
const word = 1n << 63n;
const minWord = -word;
const limit = 1n << 16384n;
const lower = -limit;
const budget = 5_000_000;
const fits = (x: bigint) => typeof x === 'bigint' && x >= minWord && x < word;
export const faceBasisEnabled = () => rt.enabled;

type Basis = ReadonlyMap<number, readonly bigint[]>;
type Reduction = {
  rows: bigint[][];
  pivots: Map<number, bigint[]>;
  selected: number[];
  work: number;
};

// Preserve the sign of each functional. Only insertion into the basis
// may flip a row, and only when its leading coefficient is negative.
function primitive(row: bigint[]) {
  let divisor = 0n;
  for (const x of row) {
    if (x <= lower || x >= limit) return false;
    if (x && divisor !== 1n) {
      const d = rationalGcd(divisor, x);
      if (!d) return false;
      divisor = d;
    }
  }
  if (divisor > 1n) for (let j = 0; j < row.length; j++) if (row[j]) row[j] = exactInt.quot(row[j], divisor);
  return true;
}

/** Comparison oracle only. Production replay uses the checked face_replay
 * export. Charge each elimination even if a later operation fails. */
export function reduceFaceRow(
  row: bigint[], pinned: ReadonlySet<number>, live: readonly number[], basis: Basis,
  counter: { work: number }, n = row.length,
) {
  for (const j of pinned) row[j] = 0n;
  for (const j of live) {
    const d = row[j];
    if (!d) continue;
    const p = basis.get(j);
    if (!p) continue;
    const common = rationalGcd(p[j], d);
    if (!common || (counter.work += n) > budget) return false;
    const scale = exactInt.quot(p[j], common), shift = exactInt.quot(d, common);
    row[j] = 0n;
    // A free column may precede this pivot. It must also be rescaled.
    for (let k = 0; k < n; k++) {
      if (k === j || (!p[k] && !row[k])) continue;
      const a = exactInt.mul(row[k], scale), b = exactInt.mul(p[k], shift);
      if (a <= lower || a >= limit || b <= lower || b >= limit) return false;
      row[k] = exactInt.sub(a, b);
    }
    if (!primitive(row)) return false;
  }
  return primitive(row);
}

function invalid(part: string): never { throw new Error('Invalid face basis ' + part); }

// Capture each prior coefficient once. A caller can subsequently edit its
// arrays, but a saved query must keep using its original certified basis.
function prepare(n: number, pinned: ReadonlySet<number>, prior?: Basis) {
  if (!(pinned instanceof Set) || (prior !== undefined && !(prior instanceof Map))
      || !Number.isInteger(n) || n < 1 || n > 4096) return;
  const start = prior?.size ?? 0;
  if (start + pinned.size > n || (start + 1) * n > 1_048_576) return;
  const mask = new Uint8Array(n);
  for (const j of pinned) {
    if (!Number.isInteger(j) || j < 0 || j >= n) return;
    mask[j] = 1;
  }
  const pivots = new Map<number, bigint[]>();
  const expected = new Uint32Array(n);
  const snapshot = new BigInt64Array(start * n);
  if (prior) for (const [j, p] of prior) {
    if (!Number.isInteger(j) || j < 0 || j >= n || !Array.isArray(p) || p.length !== n) return;
    const row = new Array<bigint>(n);
    for (let k = 0; k < n; k++) {
      const x = p[k];
      if (!fits(x) || ((k < j || mask[k]) && x) || (k === j && x <= 0n)) return;
      row[k] = x;
    }
    snapshot.set(row, pivots.size * n);
    pivots.set(j, row);
    expected[j] = pivots.size;
  }
  return { n, start, mask, pivots, expected, bits: new Uint32Array(snapshot.buffer) };
}

/** Prefix rows are an already verified basis. New build rows are consumed
 * in order until full rank; query rows share that basis without modifying
 * it. No partial batch, charge or borrowed memory escapes a rejection. */
export function faceBasis(
  rows: readonly (readonly bigint[])[], pinned: ReadonlySet<number>, work = 0,
  prior?: Basis, query = false,
): Reduction | undefined {
  if (!rt.enabled || !Array.isArray(rows) || !Array.isArray(rows[0]) || typeof query !== 'boolean') return;
  const frame = prepare(rows[0].length, pinned, prior);
  if (frame) return run(frame, rows, work, query);
}

// Repeated projections have exactly one row. Reuse only private host
// arrays, never views of Wasm memory or caller-owned arrays.
function queryBuffers(n: number) {
  const source = new BigInt64Array(n);
  const proposal = new Uint32Array(3 * n);
  return { source, proposal, input: new Uint32Array(source.buffer),
    data: new BigInt64Array(proposal.buffer, 0, n), output: new Array<bigint>(n) };
}

export function faceQuery(n: number, pinned: ReadonlySet<number>, basis: Basis) {
  if (!rt.enabled) return;
  const frame = prepare(n, pinned, basis);
  if (!frame) return;
  const cache = queryBuffers(n);
  let busy = false;
  return (row: bigint[], counter: { work: number }) => {
    // Reading the input can itself reenter a query before the runtime
    // acquires its slot. Never reuse a partially filled private snapshot.
    if (busy) return false;
    busy = true;
    try {
      const before = counter.work;
      const answer = run(frame, [row], before, true, cache);
      // A nested projection can consume work via the wide fallback.
      if (!answer || counter.work !== before) return false;
      counter.work = answer.work;
      for (let j = 0; j < n; j++) row[j] = answer.rows[0][j];
      return true;
    } finally {
      busy = false;
    }
  };
}

// Raw byte equality is sufficient here. The two native paths must agree
// exactly, including the orientation of query rows and the untouched tail.
function same(a: Uint32Array, b: Uint32Array, part: string) {
  if (a.length !== b.length) invalid(part);
  let i = 0;
  for (; i + 3 < a.length; i += 4) {
    if ((a[i] ^ b[i]) | (a[i + 1] ^ b[i + 1]) | (a[i + 2] ^ b[i + 2]) | (a[i + 3] ^ b[i + 3])) invalid(part);
  }
  for (; i < a.length; i++) if (a[i] !== b[i]) invalid(part);
}

function run(
  frame: NonNullable<ReturnType<typeof prepare>>, rows: readonly (readonly bigint[])[],
  work: number, query: boolean, cache?: ReturnType<typeof queryBuffers>,
): Reduction | undefined {
  const { n, start, mask, pivots, expected, bits } = frame;
  const count = rows.length, m = count + start;
  if (!rt.enabled || m > 4096 || m * n > 1_048_576
      || !Number.isInteger(work) || work < 0 || work > budget) return;
  const source = cache?.source ?? new BigInt64Array(count * n);
  for (let i = 0; i < count; i++) {
    const row = rows[i];
    if (!Array.isArray(row) || row.length !== n) return;
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (!fits(x)) return;
      source[i * n + j] = x;
    }
  }

  return rt.call(({ fn, memory, workspace }) => {
    const cells = n * m;
    const { ptr, buffer } = workspace(8 * cells + 5 * n);
    const ids = ptr + BigInt(cells * 8), pins = ids + BigInt(n * 4);
    const width = BigInt(n), first = BigInt(start), mode = Number(query);
    const size = BigInt(cells), debit = BigInt(work);
    const input = cache?.input ?? new Uint32Array(source.buffer);
    // No active view can span a growth. The second pass owns the same
    // workspace but starts from private host copies, never a proposed row.
    const bind = (store: ArrayBuffer) => ({
      store,
      prefix: new Uint32Array(store, Number(ptr), bits.length),
      payload: new Uint32Array(store, Number(ptr) + bits.byteLength, input.length + n),
      flags: new Uint8Array(store, Number(pins), n),
    });
    let packet = bind(buffer);
    function load() {
      packet.prefix.set(bits);
      packet.payload.set(input);
      packet.payload.set(expected, input.length);
      packet.flags.set(mask);
    }
    function read() {
      if (packet.store !== memory.buffer) packet = bind(memory.buffer);
      same(packet.prefix, bits, 'snapshot');
      for (let j = 0; j < n; j++) if (packet.flags[j] !== mask[j]) invalid('mask');
      return packet.payload;
    }
    load();
    const code = fn.face_basis(ptr, size, ids, width, pins, width, first, mode, debit);
    if (code === 0) return;
    if (typeof code !== 'number' || !Number.isInteger(code) || code <= work || code > budget + 1)
      return invalid('status');
    // Freeze proposal bytes outside Wasm before reinitializing scratch.
    const proposal = cache?.proposal ?? new Uint32Array(input.length + n);
    proposal.set(read());
    load();
    const replay = fn.face_replay(ptr, size, ids, width, pins, width, first, mode, debit);
    if (!Array.isArray(replay) || replay.length !== 2 || replay[0] !== code) invalid('replay');
    const seen = replay[1];
    if (typeof seen !== 'number' || !Number.isInteger(seen) || seen < 0 || seen > count
        || Object.is(seen, -0)) invalid('length');
    if (fn.confirm_extent(ids, width, pins, width, first, mode, BigInt(m), BigInt(seen)) !== 1)
      invalid('extent');
    same(read(), proposal, 'receipt');
    const tail = seen * n * 2;
    if (seen !== count) same(proposal.subarray(tail, input.length), input.subarray(tail), 'tail');

    // New pivot ids name the original rows, including gaps for dependent
    // equations. Invert this one-based wire map without searching any row.
    const tags = query ? undefined : new Uint32Array(seen);
    for (let j = 0; j < n; j++) {
      const id = proposal[input.length + j];
      if (id === expected[j]) continue;
      const index = id - start - 1;
      if (!tags || expected[j] || mask[j] || index < 0 || index >= seen || tags[index]) invalid('map');
      tags[index] = j + 1;
    }
    const data = cache?.data ?? new BigInt64Array(proposal.buffer, proposal.byteOffset, seen * n);
    const reduced = new Array<bigint[]>(seen), selected: number[] = [];
    for (let i = 0; i < seen; i++) {
      const out = cache?.output ?? new Array<bigint>(n);
      for (let k = 0; k < n; k++) out[k] = data[i * n + k];
      reduced[i] = out;
      if (tags?.[i]) {
        pivots.set(tags[i] - 1, out);
        selected.push(i);
      }
    }
    return { rows: reduced, pivots, selected, work: code - 1 };
  });
}
