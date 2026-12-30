import { faceMeter } from './faceplan';
import { readMagnitude } from './limbCodec';
import type { runtime } from './runtime';
import { wideReach } from './wide';
import { verify } from './wideFaceCheck';

type Basis = ReadonlyMap<number, readonly bigint[]>;
type Pivot = { source: readonly bigint[]; columns: number[]; wide: boolean };
type Write = (view: DataView, position: number, x: bigint) => boolean;
type Header = (view: DataView, position: number) => number | undefined;
const limit = 1n << 1280n, narrow = 1n << 63n;
const lower = -limit, negativeNarrow = -narrow;
const words = 41, cell = words * 4;

/** One private certifiedFace echelon. The caller grows it by inserting
 * owned rows and never edits an inserted pivot. No cached data can cross
 * that lifetime. All counters and returned cells use physical coordinates. */
export function prepareWideFace(
  rt: ReturnType<typeof runtime>, put: Write, header: Header,
  n: number, live: readonly number[], basis: Basis, required = false,
) {
  // Keep small physical rows on the scalar path. Their scans are
  // cheap relative to staging and independently checking a sparse batch.
  if (!rt.enabled || !Number.isInteger(n) || n < 1 || (!required && (n < 64 || n > 4096)) || !(basis instanceof Map)
      || !Array.isArray(live) || !live.length || live.length > n) return;
  const visible = new Uint8Array(n), seed = new Uint8Array(n), compact = new Uint16Array(n);
  let last = -1;
  for (const j of live) {
    if (!Number.isInteger(j) || j <= last || j >= n) return;
    visible[j] = 1;
    last = j;
  }
  const cache = new Array<Pivot | undefined>(n);
  const support = new Array<number[] | undefined>(n);
  const absent: readonly number[] = [];

  function inspect(j: number, p: readonly bigint[]): Pivot | undefined {
    if (!Array.isArray(p) || p.length !== n || p[j] <= 0n) return;
    const columns: number[] = [];
    let wide = false;
    for (let k = 0; k < n; k++) {
      const x = p[k];
      if (x === 0n) continue;
      if (k < j || !visible[k] || typeof x !== 'bigint' || x <= lower || x >= limit) return;
      if (x <= negativeNarrow || x >= narrow) wide = true;
      columns.push(k);
    }
    return { source: p, columns, wide };
  }

  function reduce(row: bigint[], counter: { work: number }) {
    const before = counter.work;
    if (!rt.enabled || (!required && !basis.size) || !Array.isArray(row) || row.length !== n
        || !Number.isSafeInteger(before) || before < 0) return false;
    let possible = 0, nnz = 0, wide = false;
    for (const j of live) {
      const x = row[j];
      if (typeof x !== 'bigint' || x <= lower || x >= limit) return false;
      seed[j] = Number(x !== 0n);
      if (x <= negativeNarrow || x >= narrow) wide = true;
    }
    // Rattle takes the forward closure, including pivots that a later
    // cancellation might suppress. Only requested pivots are inspected.
    const active = wideReach(seed, j => {
      if (!visible[j]) return;
      const p = basis.get(j);
      if (!p) { support[j] = undefined; return absent; }
      let entry = cache[j];
      if (!entry || entry.source !== p) {
        entry = inspect(j, p);
        if (!entry) return;
        cache[j] = entry;
      }
      if (entry.wide) wide = true;
      support[j] = entry.columns;
      if ((nnz += entry.columns.length) > 65536) return;
      possible++;
      return entry.columns;
    });
    if (!active || counter.work !== before) return false;
    // A single narrow update seldom saves the cost of staging both rows.
    if (!required && (!possible || (!wide && possible === 1))) return false;
    // With no live support the entire row is pinned or already zero.
    // Otherwise even a zero-step row must pass Rattle's primitive check.
    if (!active.length) {
      row.fill(0n);
      return true;
    }
    const m = active.length;
    for (let i = 0; i < m; i++) compact[active[i]] = i;
    // The first reachable pivot must have a nonzero initial coefficient:
    // only a preceding pivot can add a new column. Its two 1280-bit
    // operands fit the gcd step bound. Charge just that refused step.
    const first = possible ? faceMeter(n,before,m,m,required) : undefined;
    if (possible && (!first || counter.work !== before)) return false;
    if (first && first.action !== 1) {
      if (first.action === 2) counter.work = first.total;
      return false;
    }
    const out = rt.call(({ fn, workspace, memory }) => {
      if (typeof fn.face_reduce !== 'function') return;
      const end = (m + nnz) * cell, bytes = end + (m + nnz) * 4;
      const { ptr, buffer } = workspace(bytes);
      const view = new DataView(buffer, Number(ptr), bytes);
      const tags = new Uint32Array(buffer, Number(ptr) + end, m + nnz);
      let used = 0;
      for (let i = 0; i < m; i++) {
        const j = active[i], columns = support[j];
        if (!put(view, i * cell, row[j])) return;
        if (columns) {
          const p = cache[j]!.source;
          for (const k of columns) {
            if (!put(view, (m + used) * cell, p[k])) return;
            tags[m + used++] = compact[k];
          }
        }
        tags[i] = used;
      }
      const q = BigInt(m), t = BigInt(nnz), ends = ptr + BigInt(end);
      // The compressed work is only a step count. Recheck the original
      // width and full spend before publishing any result or charge.
      const code = fn.face_reduce(
        ptr, BigInt(m * words), ptr + BigInt(m * cell), BigInt(nnz * words),
        ends, q, ends + q * 4n, t, 0n,
      );
      if (code === 0n || memory.buffer !== buffer) return;
      if (typeof code !== 'bigint' || code < 1n || code > 5000001n) throw new Error('Invalid face status');
      const units = Number(code) - 1;
      if (units % m || units < (possible ? m : 0) || units > m*possible) throw new Error('Invalid face work');
      // Reuse the grant when the exact compressed bill is one step.
      const bill = first && units === m ? first : faceMeter(n,before,m,units,required);
      if (!bill || bill.action === 3 || counter.work !== before) return;
      const answer = new Array<bigint>(m).fill(0n);
      for (let i = 0; i < m; i++) {
        const offset = i * cell, tag = header(view, offset);
        if (tag === undefined) throw new Error('Invalid face word');
        if (!tag) continue;
        const z = readMagnitude(view, offset, tag & 63);
        answer[i] = tag > 64 ? -z : z;
      }
      // Replay on the active restriction of the original host data.
      // Its complement is pinned or identically zero throughout.
      if (!verify(row, active, compact, basis, answer, bill.steps, support)) return;
      return { answer, bill };
    });
    if (!out || counter.work !== before) return false;
    // An over-budget result still needs the independent replay above.
    // Commit only the first refused step and never scatter its row.
    if (out.bill.action === 2) {
      counter.work = out.bill.total;
      return false;
    }
    for (let i = 0, j = 0; i < n; i++) row[i] = i === active[j] ? out.answer[j++] : 0n;
    counter.work = out.bill.total;
    return true;
  }

  // Verification calls other kernels while the compact map is live.
  // Do not let a nested reduction replace that map before scatter.
  let running = false;
  return (row: bigint[], counter: { work: number }) => {
    if (running) return false;
    running = true;
    try { return reduce(row, counter); }
    finally { running = false; }
  };
}
