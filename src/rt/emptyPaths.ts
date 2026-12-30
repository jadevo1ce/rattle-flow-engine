import * as exactInt from './replayInteger';
import { mixedRightSides, type MixedRhs } from './mixedLocks';
import type { KernelApi } from './runtime';

export type Cut = { group: number; low: bigint; high: bigint; upper: boolean };
export type EmptyPaths = {
  A: number[][]; b: number[]; groups: number[][]; locks: MixedRhs;
  proofs: Cut[][]; size: number;
};

function sameNumbers(a: number[], b: number[], padding = 0) {
  if (a.length + padding !== b.length) return false;
  for (let j = 0; j < a.length; j++) {
    if (!Object.hasOwn(b, j) || !Number.isFinite(b[j]) || !Object.is(a[j], b[j])) return false;
  }
  for (let j = a.length; j < b.length; j++) if (!Object.hasOwn(b, j) || !Object.is(0, b[j])) return false;
  return true;
}

// The objective can change. Every earlier equation must still be present,
// in its original units, with the same source lock or lack of one.
export function extendsDomain(base: EmptyPaths, A: number[][], b: number[], groups: number[][],
  locks: MixedRhs, padding = 0) {
  if (A.length < base.A.length || groups.length !== base.groups.length) return false;
  for (let i = 0; i < groups.length; i++) {
    if (!Object.hasOwn(groups, i) || !sameNumbers(base.groups[i], groups[i])) return false;
  }
  for (let i = 0; i < base.A.length; i++) {
    if (!Object.hasOwn(b, i) || !Object.hasOwn(A, i) || !Number.isFinite(b[i])
      || !Object.is(base.b[i], b[i]) || !sameNumbers(base.A[i], A[i], padding)) return false;
    const old = base.locks.get(i), next = locks.get(i);
    if (!old && !next) continue;
    if (!old || !next || old.numerator !== next.numerator || old.denominator !== next.denominator) return false;
    if (!old.wide && !next.wide) continue;
    if (!old.wide || !next.wide || old.wide.length + padding !== next.wide.length) return false;
    for (let j = 0; j < next.wide.length; j++) {
      if (typeof next.wide[j] !== 'bigint' || next.wide[j] !== (j < old.wide.length ? old.wide[j] : 0n)) return false;
    }
  }
  return true;
}

// Do not delegate the snapshot to a caller's slice, map or iterator.
// These copies must outlive later in-place edits of the same inputs.
function copy<T>(values: T[]) {
  const result = new Array<T>(values.length);
  for (let i = 0; i < result.length; i++) result[i] = values[i];
  return result;
}

function snapshotLocks(locks: MixedRhs): MixedRhs {
  const result = new Map(locks);
  for (const [i, entry] of result) {
    if (entry.wide) result.set(i, { ...entry, wide: copy(entry.wide) });
  }
  return result;
}

// Each stage writes a private extension. The owning frame commits it
// only after the search finishes, never on a timeout or a failed trial.
export function startPaths(old: EmptyPaths | undefined, A: number[][], b: number[], groups: number[][],
  locks: MixedRhs) {
  const paths: EmptyPaths = {
    A: copy(A).map(copy), b: copy(b), groups: copy(groups).map(copy), locks: snapshotLocks(locks),
    proofs: [], size: 0,
  };
  if (!extendsDomain(paths, A, b, groups, locks)) return;
  if (old && extendsDomain(old, paths.A, paths.b, paths.groups, paths.locks)) {
    paths.proofs = old.proofs.slice();
    paths.size = old.size;
  }
  return paths;
}

// All branch slacks are zero in the original equations. Check the
// equations supplied to the LP and their exact metadata independently.
export function matchesDomain(paths: EmptyPaths, rows: number[][], rhs: number[], groups: number[][], depth: number) {
  if (depth < 1 || paths.A.length + depth !== rows.length || rhs.length !== rows.length) return false;
  const locks = mixedRightSides(rows, rhs);
  return locks.size === paths.locks.size && extendsDomain(paths, rows, rhs, groups, locks, depth);
}

export function recordPath(paths: EmptyPaths, cuts: Cut[]) {
  if (!cuts.length || paths.proofs.length >= 128 || paths.size + cuts.length > 1024) return;
  paths.proofs.push(cuts.map(cut => ({ ...cut })));
  paths.size += cuts.length;
}

export function historyBytes(paths?: EmptyPaths) {
  return paths ? paths.size * 32 + paths.proofs.length * 4 : 0;
}

// Pack only older, completed stages. Keep byte offsets, not views, across
// LP requests. A new certificate in this stage cannot cover its siblings.
export function stageHistory(buffer: ArrayBuffer, known: bigint, paths: EmptyPaths) {
  const count = paths.size, entries = paths.proofs.length;
  const ends = known + BigInt(count * 32);
  const frames = new BigUint64Array(buffer, Number(known), count * 4);
  const offsets = new Uint32Array(buffer, Number(ends), entries);
  let k = 0;
  for (let i = 0; i < entries; i++) {
    for (const cut of paths.proofs[i]) {
      frames[k++] = BigInt(cut.group);
      frames[k++] = cut.low;
      frames[k++] = cut.high;
      frames[k++] = cut.upper ? 1n : 0n;
    }
    offsets[i] = k / 4;
  }
  return { ends, entries, known, count, proofs: paths.proofs };
}

function samePath(frames: BigUint64Array, start: number, cuts: Cut[]) {
  let i = 4 * start;
  for (const cut of cuts) {
    if (frames[i++] !== BigInt(cut.group) || frames[i++] !== cut.low
      || cut.high !== exactInt.add(cut.low, 1n) || frames[i++] !== cut.high || frames[i++] !== (cut.upper ? 1n : 0n)) return false;
  }
  return true;
}

function snapshots(api: KernelApi, history: ReturnType<typeof stageHistory>, path: bigint, cuts: Cut[]) {
  const { ends, entries, known, count, proofs } = history;
  const buffer = api.memory.buffer;
  const active = new BigUint64Array(buffer, Number(path), 4 * cuts.length);
  const frames = new BigUint64Array(buffer, Number(known), count * 4);
  const offsets = new Uint32Array(buffer, Number(ends), entries);
  function unchanged() {
    if (api.memory.buffer !== buffer || !samePath(active, 0, cuts)) return false;
    let start = 0;
    for (let i = 0; i < entries; i++) {
      if (!samePath(frames, start, proofs[i])) return false;
      start += proofs[i].length;
      if (offsets[i] !== start) return false;
    }
    return start === count;
  }
  return unchanged;
}

// Offer completed paths of the required size in insertion order. The Wasm
// guard chooses a branch only for an identical prefix. The host checks the
// entire write and the read-only inputs, including a rejected proposal.
// This is an ordering hint, never an infeasibility receipt.
export function repeatCut(api: KernelApi, history: ReturnType<typeof stageHistory>, path: bigint,
  capacity: number, cuts: Cut[], groups: number, remaining: number) {
  const { proofs, entries, known } = history;
  const depth = cuts.length;
  const unchanged = snapshots(api, history, path, cuts);
  if (!unchanged()) throw new Error('Invalid mixed branch history');
  let offset = 0;
  for (let i = 0; i < entries; i++) {
    const proof = proofs[i], start = known + BigInt(32 * offset);
    offset += proof.length;
    if (proof.length !== depth + 1) continue;
    const end = proof[depth];
    const matches = cuts.every((c, j) => c.group === proof[j].group && c.upper === proof[j].upper
      && c.low === proof[j].low && c.high === proof[j].high);
    const next = api.fn.repeat_cut(path, BigInt(capacity), BigInt(depth), start,
      BigInt(proof.length), BigInt(groups), remaining);
    if (!unchanged()) throw new Error('Modified mixed branch history');
    if (!matches || depth >= capacity || remaining < 3 || end.group >= groups
      || end.high > BigInt(Number.MAX_SAFE_INTEGER)) {
      if (next !== 0n) throw new Error('Invalid repeated branch');
      continue;
    }
    const frame = new BigUint64Array(api.memory.buffer, Number(path) + 32 * depth, 4);
    if (next !== BigInt(depth + 2) || frame[0] !== BigInt(end.group) || frame[1] !== end.low
      || frame[2] !== end.high || frame[2] !== exactInt.add(frame[1], 1n) || frame[3] !== 0n) {
      throw new Error('Invalid repeated branch receipt');
    }
    cuts.push({ group: end.group, low: end.low, high: end.high, upper: false });
    return Number(next);
  }
}

export function covered(api: KernelApi, history: ReturnType<typeof stageHistory>, path: bigint, cuts: Cut[]) {
  const { ends, entries, known, count, proofs } = history;
  const unchanged = snapshots(api, history, path, cuts);
  if (!unchanged()) throw new Error('Invalid mixed branch history');
  const result = api.fn.covered(ends, BigInt(entries), known, BigInt(count), path, BigInt(cuts.length));
  if (!unchanged()) throw new Error('Modified mixed branch history');
  if (typeof result !== 'number' || !Number.isInteger(result) || result <= 0 || result > entries) return false;
  // A smaller upper bound or a larger lower bound entails the old cut.
  // Order and depth need not agree. Recheck the returned proof in full.
  return proofs[result - 1].every(p => cuts.some(c =>
    c.group === p.group && c.upper === p.upper && (p.upper ? c.low >= p.low : c.low <= p.low)));
}
