import { wasm } from './faceplan.generated';
import { runtime } from './runtime';
import { fitsLimbs, limbBytes, writeMagnitude } from './limbCodec';

const rt = runtime('faceplan', wasm);
function invalid(): never { throw new Error('Invalid face plan'); }

type Columns = { has(j: number): boolean };
type Rank = 'fixed' | 'line' | 'general';
type Leading = { column: number; flip: boolean } | null;
type Block = { start: number; stop: number };
type Line = { axes: number[]; free: number; kind: 'pair' | 'direct' | 'blocked'; blocks: Block[] };

const size = (n: number) => Number.isInteger(n) && n >= 0 && n <= 0xffff_ffff;

export function faceRank(live: number, rank: number): Rank | undefined {
  if (!size(live) || !size(rank) || rank > live) return;
  return rt.call(({ fn }) => {
    const code = word(fn.face_rank(live, rank));
    if (fn.confirm_rank(live, rank, code) !== 1) invalid();
    return ([undefined, 'fixed', 'line', 'general'] as const)[code];
  });
}

// Decode a prefix within a private snapshot. Native commands independently
// confirm the complete offset and mark before a column can be used.
function prefix(reply: unknown, tags: Uint8Array, start: number) {
  if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== 'bigint'
    || reply[0] < 0n || reply[0] > BigInt(tags.length - start)) invalid();
  return { column: start + Number(reply[0]), offset: reply[0], code: word(reply[1]) };
}

function unchanged(buffer: ArrayBuffer, ptr: bigint, tags: Uint8Array) {
  const after = new Uint8Array(buffer, Number(ptr), tags.length);
  for (let i = 0; i < tags.length; i++) if (tags[i] !== after[i]) invalid();
}

// Only signs cross the ABI. A nonzero in an already eliminated column
// is inconsistent with a reduced row. Null certifies the all-zero row.
export function faceInsert(row: readonly bigint[], pinned: Columns, basis: Columns): Leading | undefined {
  if (!Array.isArray(row) || !size(row.length) || row.length > 0x2000_0000) return;
  return rt.call(({ fn, workspace, memory }) => {
    const tags = new Uint8Array(row.length);
    for (let j = 0; j < row.length; j++) {
      const a = row[j];
      if (typeof a !== 'bigint') return;
      if (a) tags[j] = pinned.has(j) || basis.has(j) ? 3 : a < 0n ? 2 : 1;
    }
    const { ptr, buffer } = workspace(tags.length);
    new Uint8Array(buffer, Number(ptr), tags.length).set(tags);
    const n = BigInt(tags.length);
    const { column, offset, code } = prefix(fn.face_insert(ptr, n), tags, 0);
    unchanged(memory.buffer, ptr, tags);
    if (fn.confirm_prefix(ptr, n, 0, 0, offset, code) !== 1) invalid();
    unchanged(memory.buffer, ptr, tags);
    if (tags.length !== row.length) return;
    for (let j = 0; j < tags.length; j++) {
      const a = row[j];
      if (typeof a !== 'bigint' || (a && (pinned.has(j) || basis.has(j)))
          || tags[j] !== (a < 0n ? 2 : a > 0n ? 1 : 0)) return;
    }
    if (code === 3 && column === tags.length) return null;
    if ((code === 1 || code === 2) && tags[column] === code) return { column, flip: code === 2 };
    return invalid();
  });
}

// Consume each suffix once in the order certified by face_axis. Only a
// final end marker after exactly one free column licenses a line solve.
export function faceLinePlan(
  n: number, active: ReadonlySet<number>, pivots: ReadonlyMap<number, readonly bigint[]>,
): Line | undefined {
  if (!size(n) || !size(active.size) || !size(pivots.size)) return;
  return rt.call<Line | undefined>(({ fn, workspace, memory }) => {
    // With no line protocol the original two endpoint LPs remain available.
    if (typeof fn.face_axis !== 'function' || typeof fn.face_block !== 'function'
        || typeof fn.face_line !== 'function' || typeof fn.confirm_line !== 'function'
        || typeof fn.confirm_block !== 'function') return;
    const allowed = word(fn.face_line(n, active.size, pivots.size));
    if (fn.confirm_line(n, active.size, pivots.size, allowed) !== 1) invalid();
    if (!allowed) return;
    const tags = new Uint8Array(n);
    for (const i of active) {
      if (!size(i) || i >= n) return;
      tags[i] = pivots.has(i) ? 1 : 2;
    }
    const { ptr, buffer } = workspace(n);
    new Uint8Array(buffer, Number(ptr), n).set(tags);
    const axes: number[] = [];
    let free = -1, start = 0;
    while (true) {
      const args = [ptr + BigInt(start), BigInt(n - start), +(free >= 0)] as const;
      const { column, code, offset } = prefix(fn.face_axis(...args), tags, start);
      unchanged(memory.buffer, ptr, tags);
      if (fn.confirm_prefix(args[0], args[1], 1, args[2], offset, code) !== 1) invalid();
      if (code === 3 && column === n && free >= 0) break;
      if (code === 0 && tags[column] === 2 && free >= 0) return;
      if (code !== tags[column] || (code !== 1 && code !== 2)) invalid();
      if (code === 2) {
        if (free >= 0) invalid();
        free = column;
      }
      axes.push(column);
      start = column + 1;
    }
    if (axes.length !== active.size || pivots.size + 1 !== axes.length) return;
    const blocks: Block[] = [];
    let kind: Line['kind'] | undefined;
    for (let stop = axes.length; stop;) {
      const reply = fn.face_block(axes.length, stop);
      if (!Array.isArray(reply) || reply.length !== 2) invalid();
      const from = word(reply[0]), code = word(reply[1]);
      if (fn.confirm_block(axes.length, stop, from, code) !== 1 || from >= stop) invalid();
      kind = ([undefined, 'pair', 'direct', 'blocked'] as const)[code];
      if (!kind) invalid();
      blocks.push({ start: from, stop });
      stop = from;
    }
    unchanged(memory.buffer, ptr, tags);
    if (!kind || axes.length !== active.size || pivots.size + 1 !== axes.length) return;
    for (const i of axes) if (!active.has(i) || pivots.has(i) !== (i !== free)) return;
    return { axes, free, kind, blocks };
  });
}

// The certificate contains a maximal prefix, not a prediction of how
// many rows will yield pivots. Both inequalities use the physical width.
export function faceBatch(n: number, live: number, rows: number, required: boolean) {
  if (!size(n) || !size(live) || !size(rows) || typeof required !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (typeof fn.face_batch !== 'function') return;
    const r = fn.face_batch(n,live,rows,+required);
    if (typeof r !== 'number' || !size(r) || Object.is(r,-0)) invalid();
    if (fn.confirm_batch(n,live,rows,+required,r) !== 1) invalid();
    return r;
  });
}

type Meter = { action: 1 | 2 | 3; steps: number; quota: number; total: number };

// Check the exact Rattle meter against the original request before
// projecting its count into the application's safe-integer ledger.
export function faceMeter(n: number, before: number, width: number, units: number, required: boolean) {
  if (!size(n) || !n || !Number.isSafeInteger(before) || before < 0 ||
      !size(width) || !width || !size(units) || typeof required !== 'boolean') return;
  return rt.call<Meter | undefined>(({ fn }) => {
    if (typeof fn.face_meter !== 'function') return;
    const start = BigInt(before);
    const out = fn.face_meter(n,start,width,units,+required);
    if (!Array.isArray(out) || out.length !== 4) invalid();
    const [action,encoded,quota,total] = out;
    // Wasm exposes a u32 step count as a signed i32 in JavaScript.
    if (typeof encoded !== 'number' || !Object.is(encoded,encoded|0)) invalid();
    const steps = encoded >>> 0;
    if (typeof action !== 'number' || !size(action) || Object.is(action,-0) || action > 3
        || typeof quota !== 'number' || !size(quota) || Object.is(quota,-0)
        || typeof total !== 'bigint' || total < 0n || total >= 1n << 63n
        || fn.confirm_meter(n,start,width,units,+required,action,steps,quota,total) !== 1) invalid();
    if (!action || total > 9007199254740991n) return;
    return { action: action as Meter['action'], steps, quota, total:Number(total) };
  });
}

// These commands operate only on the status words and private snapshots.
// A bad status or a failed confirmation is never an infinite endpoint.
function word(value: unknown): number {
  if (typeof value !== 'number' || !size(value) || Object.is(value, -0)) invalid();
  return value;
}

export function faceReply(
  stage: 'minimum' | 'ray' | 'seed' | 'coverage',
  reply: { status: string; optimalFaceCertificateComplete?: boolean;
    unboundedCertificateComplete?: boolean; exactValues?: readonly unknown[];
    unverifiedVariableIndices?: readonly number[] },
) {
  const evidence = stage === 'coverage' ? reply.unverifiedVariableIndices?.length : reply.unboundedCertificateComplete;
  const args = [stage === 'minimum' ? 0 : stage === 'ray' ? 1 : stage === 'seed' ? 2 : 3,
    reply.status === 'optimal' ? 1 : reply.status === 'unbounded' ? 2 : 0,
    Number(!!reply.optimalFaceCertificateComplete), Number(!!evidence),
    Number(!!reply.exactValues)] as const;
  return rt.call(({ fn }) => {
    const code = word(fn.face_reply(...args));
    if (fn.confirm_reply(...args, code) !== 1) invalid();
    return (['reject', 'point', 'unbounded', 'ray', 'partial'] as const)[code];
  });
}

export function faceReport(order: number | null | undefined, unordered: boolean) {
  // Null denotes a certified open end, undefined a missing comparison.
  const tag = order === null ? 4 : order === -1 ? 1 : order === 0 ? 2 : order === 1 ? 3 : 0;
  return rt.call(({ fn }) => {
    const code = word(fn.face_report(tag, +unordered));
    if (fn.confirm_report(tag, +unordered, code) !== 1) invalid();
    return (['reject', 'forward', 'fixed', 'reverse'] as const)[code];
  });
}

export function faceReduction(stage: 0 | 1 | 2, initial: boolean, charged: boolean) {
  return rt.call(({ fn }) => {
    const code = word(fn.face_reduction(stage, +initial, +charged));
    if (fn.confirm_reduction(stage, +initial, +charged, code) !== 1) invalid();
    return (['stop', 'limb', 'wide'] as const)[code];
  });
}

const maxWord = 0xffff_ffff_ffff_ffffn;

export function faceObjective(residue: readonly bigint[], wide: boolean) {
  if (!Array.isArray(residue) || residue.length > 0x2000_0000 / 8) return;
  return rt.call(({ fn, memory, workspace }) => {
    // Saturate at the wire width. Rattle decides whether every coefficient
    // is eligible for lossless transport in the smaller objective.
    const packed = new BigUint64Array(wide ? residue.length : 0);
    for (let i = 0; i < packed.length; i++) {
      const x = residue[i];
      if (typeof x !== 'bigint') return;
      const magnitude = x < 0n ? -x : x;
      packed[i] = magnitude > maxWord ? maxWord : magnitude;
    }
    const { ptr, buffer } = workspace(packed.byteLength);
    new BigUint64Array(buffer, Number(ptr), packed.length).set(packed);
    const snapshot = new Uint8Array(packed.buffer);
    const n = BigInt(packed.length);
    const code = word(fn.face_objective(ptr, n, +wide));
    unchanged(memory.buffer, ptr, snapshot);
    if (fn.confirm_objective(ptr, n, +wide, code) !== 1) invalid();
    unchanged(memory.buffer, ptr, snapshot);
    return ([undefined, 'direct', 'residue', 'lift'] as const)[code];
  });
}

export function faceCoordinate(velocity: bigint, travel: bigint, direction: bigint) {
  const args = [Number(velocity === 0n), Number(travel === 0n), Number(direction < 0n)] as const;
  return rt.call(({ fn }) => {
    const code = word(fn.face_coordinate(...args));
    if (fn.confirm_coordinate(...args, code) !== 1) invalid();
    return ([undefined, 'still', 'minus', 'plus'] as const)[code];
  });
}

export function faceSupport(
  row: readonly (number | bigint)[], selected: Columns, forced?: Columns, authored?: Columns,
) {
  if (!Array.isArray(row) || row.length > 0x2000_0000) return;
  return rt.call(({ fn, workspace, memory }) => {
    const tags = new Uint8Array(row.length);
    for (let j = 0; j < row.length; j++) {
      const value = row[j];
      if (typeof value !== 'bigint' && !Number.isFinite(value)) return;
      // An authored exact coefficient still references the column when
      // the numeric proposal rounds to zero.
      if (value || authored?.has(j)) tags[j] = selected.has(j) ? 2 : forced?.has(j) ? 0 : 1;
    }
    const { ptr, buffer } = workspace(tags.length);
    new Uint8Array(buffer, Number(ptr), tags.length).set(tags);
    const n = BigInt(tags.length);
    const code = word(fn.face_support(ptr, n));
    unchanged(memory.buffer, ptr, tags);
    if (fn.confirm_support(ptr, n, code) !== 1) invalid();
    unchanged(memory.buffer, ptr, tags);
    return (['empty', 'ordinary', 'selected', 'both'] as const)[code];
  });
}

// Rattle selects the exact side and the first zero stop. Return only the
// coordinates that need a ratio, in their original multiplication order.
export function faceTravel(
  live: readonly number[], point: readonly { numerator: bigint }[], velocity: readonly bigint[], positive: boolean,
) {
  if (live.length > 0x2000_0000 || point.length !== velocity.length) return;
  return rt.call(({ fn, workspace, memory }) => {
    const tags = new Uint8Array(live.length);
    for (let position = 0; position < live.length; position++) {
      const j = live[position], v = velocity[j], x = point[j]?.numerator;
      if (!size(j) || typeof v !== 'bigint' || typeof x !== 'bigint' || x < 0n) return;
      tags[position] = (v < 0n ? 2 : v > 0n ? 1 : 0) | (x === 0n ? 4 : 0);
    }
    const { ptr, buffer } = workspace(tags.length);
    new Uint8Array(buffer, Number(ptr), tags.length).set(tags);
    const indices: number[] = [];
    let start = 0;
    for (;;) {
      const args = [ptr + BigInt(start), BigInt(tags.length - start), +positive] as const;
      const reply = fn.face_travel(...args);
      const { column, code, offset } = prefix(reply, tags, start);
      unchanged(memory.buffer, ptr, tags);
      if (fn.confirm_travel(...args, offset, code) !== 1) invalid();
      if (code === 1 || code === 3) {
        unchanged(memory.buffer, ptr, tags);
        return { indices, zero: code === 3 };
      }
      if (code !== 2 || column >= tags.length) invalid();
      indices.push(live[column]);
      start = column + 1;
    }
  });
}

// These commands are for the independent wide-row replay only. They
// never read the compressed matrix or grant additional metered work.
type Replay = readonly [action: number, next: number];
type Width = readonly [offset: number, action: number];

export function faceReplay(stage: number, a: number, b: number, c: number): Replay | undefined {
  if (!size(stage) || !size(a) || !size(b) || !size(c)) return;
  return rt.call<Replay>(({ fn }) => {
    if (fn.face_replay === fn.confirm_replay) invalid();
    const raw = fn.face_replay(stage, a, b, c);
    if (!Array.isArray(raw) || raw.length !== 2) invalid();
    const action = word(raw[0]), encoded = raw[1];
    // Only the second field can use all 32 bits on the wire.
    if (action > 9 || typeof encoded !== 'number' || !Object.is(encoded, encoded | 0)) invalid();
    const next = encoded >>> 0;
    if (fn.confirm_replay(stage, a, b, c, action, next) !== 1) invalid();
    return [action, next];
  });
}

// Binary digit count of the original magnitude, with a separate zero
// code. Never project the signed coefficient into a JS number.
export function faceBits(value: bigint): number {
  if (typeof value !== 'bigint') return NaN;
  if (!value) return 0;
  return (value < 0n ? -value : value).toString(2).length;
}

// Compare exactly the staged cells. Re-read memory after both calls so
// growth or an in-place mutation cannot substitute one packet for another.
function stagedWords(buffer: ArrayBuffer, ptr: bigint, snapshot: Uint32Array) {
  const current = new Uint32Array(buffer, Number(ptr), snapshot.length);
  for (let i = 0; i < snapshot.length; i++) if (current[i] !== snapshot[i]) invalid();
}

export function faceWidth(values: readonly bigint[], wide: boolean): Width | undefined {
  if (!Array.isArray(values) || typeof wide !== 'boolean') return;
  return rt.call<Width | undefined>(({ fn, workspace, memory }) => {
    if (fn.face_width === fn.confirm_width) invalid();
    const bits = new Uint32Array(values.length);
    for (let i = 0; i < bits.length; i++) {
      const count = faceBits(values[i]);
      if (!size(count)) return;
      bits[i] = count;
    }
    const { ptr, buffer } = workspace(bits.byteLength);
    new Uint32Array(buffer, Number(ptr), bits.length).set(bits);
    const n = BigInt(bits.length);
    const raw = fn.face_width(ptr, n, +wide);
    if (!Array.isArray(raw) || raw.length !== 2) invalid();
    const offset = raw[0], action = word(raw[1]);
    if (typeof offset !== 'bigint' || offset < 0n || offset > n || action > 2) invalid();
    stagedWords(memory.buffer, ptr, bits);
    if (fn.confirm_width(ptr, n, +wide, offset, action) !== 1) invalid();
    stagedWords(memory.buffer, ptr, bits);
    return [Number(offset), action];
  });
}

// Canonical wire format of each cell: sign, word count and every
// little-endian magnitude word. Zero has one zero word. Both operands
// are encoded independently; neither row supplies a scale for the other.
function signedWords(left: readonly bigint[], right: readonly bigint[]) {
  // Most records take three words. Reserve room for one maximal cell
  // before each write, including any padding of the last limb pair.
  const reserve = 2 + limbBytes / 4;
  let words = new Uint32Array(3 * (left.length + right.length) + reserve);
  let view = new DataView(words.buffer), used = 0, split = 0;
  for (const [i, row] of [left, right].entries()) {
    for (const x of row) {
      if (!fitsLimbs(x)) return;
      if (used + reserve > words.length) {
        const next = new Uint32Array(2 * words.length);
        next.set(words);
        words = next;
        view = new DataView(words.buffer);
      }
      const count = writeMagnitude(view, (used + 2) * 4, x < 0n ? -x : x);
      words[used] = x < 0n ? 2 : x > 0n ? 1 : 0;
      words[used + 1] = count;
      used += count + 2;
    }
    if (i === 0) split = used;
  }
  return { cells: words.subarray(0, used), split };
}

export function faceMatch(left: readonly bigint[], right: readonly bigint[]): boolean | undefined {
  if (!Array.isArray(left) || !Array.isArray(right)) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (fn.face_match === fn.confirm_match) invalid();
    const packed = signedWords(left, right);
    if (!packed) return;
    const { cells, split } = packed;
    const { ptr, buffer } = workspace(cells.byteLength);
    new Uint32Array(buffer, Number(ptr), cells.length).set(cells);
    const args = [ptr, BigInt(split), ptr + BigInt(split * 4), BigInt(cells.length - split)] as const;
    const code = word(fn.face_match(...args));
    stagedWords(memory.buffer, ptr, cells);
    if (code > 1 || fn.confirm_match(...args, code) !== 1) invalid();
    stagedWords(memory.buffer, ptr, cells);
    return code === 1;
  });
}

type FaceFraction = Readonly<{ numerator: bigint; denominator: bigint }>;
const maxDenominator = (1n << 128n) - 1n;

function unsigned64(x: unknown) {
  if (typeof x !== 'bigint' || BigInt.asIntN(64,x) !== x) invalid();
  return BigInt.asUintN(64,x);
}

// A finite side contains at most 316 live columns under face_line. The
// three u64 fields form one record. Signed Wasm slots encode the original
// numerator and both words of the exact, unreduced denominator.
export function faceSpan(
  indices: readonly number[], point: readonly FaceFraction[], velocity: readonly bigint[],
): FaceFraction | 'wide' | undefined {
  if (!Array.isArray(indices) || !Array.isArray(point) || !Array.isArray(velocity)
      || !indices.length || indices.length > 316 || point.length !== velocity.length) return;
  const packed = new BigUint64Array(3 * indices.length);
  for (let i = 0; i < indices.length; i++) {
    const j = indices[i], x = point[j], v = velocity[j];
    if (!size(j) || !x || typeof v !== 'bigint' || !v) return;
    const { numerator: p, denominator: q } = x;
    if (typeof p !== 'bigint' || typeof q !== 'bigint' || p < 0n || q <= 0n) return;
    const speed = v < 0n ? -v : v;
    if (p > maxWord || q > maxWord || speed > maxWord) return 'wide';
    packed[3*i] = p;
    packed[3*i+1] = q;
    packed[3*i+2] = speed;
  }
  return rt.call(({ fn, workspace, memory }) => {
    // Absent optional exports leave the general certified LPs available.
    if (typeof fn.face_span !== 'function' || typeof fn.confirm_span !== 'function') return;
    if (fn.face_span === fn.confirm_span) invalid();
    const { ptr, buffer } = workspace(packed.byteLength);
    new BigUint64Array(buffer, Number(ptr), packed.length).set(packed);
    const length = BigInt(packed.length / 3), snapshot = new Uint8Array(packed.buffer);
    const raw = fn.face_span(ptr, length);
    if (!Array.isArray(raw) || raw.length !== 3) invalid();
    const n = unsigned64(raw[0]), lo = unsigned64(raw[1]), hi = unsigned64(raw[2]);
    unchanged(memory.buffer, ptr, snapshot);
    if ((!hi && !lo) || fn.confirm_span(ptr, length, n, lo, hi) !== 1) invalid();
    unchanged(memory.buffer, ptr, snapshot);
    return { numerator: n, denominator: (hi << 64n) | lo };
  });
}

// Exceeding the compact wire width requests the multiword Rattle path.
// A bad receipt cannot do so. A sum of two 192-bit terms may require
// a fourth word. The inverse check also binds the unreduced denominator.
export function faceAdvance(
  x: FaceFraction, velocity: bigint, distance: FaceFraction, back: boolean,
): FaceFraction | 'wide' | undefined {
  if (!x || !distance) return;
  const { numerator: p, denominator: q } = x;
  const { numerator: n, denominator: d } = distance;
  if (typeof velocity !== 'bigint' || typeof back !== 'boolean'
      || typeof p !== 'bigint' || typeof q !== 'bigint' || p < 0n || q <= 0n
      || typeof n !== 'bigint' || typeof d !== 'bigint' || n < 0n || d <= 0n) return;
  const speed = velocity < 0n ? -velocity : velocity;
  if (p > maxWord || q > maxWord || speed > maxWord || n > maxWord || d > maxDenominator) return 'wide';
  const args = [p,q,speed,n,BigInt.asUintN(64,d),d >> 64n,+back,+(velocity < 0n)] as const;
  return rt.call(({ fn }) => {
    if (typeof fn.face_advance !== 'function' || typeof fn.confirm_advance !== 'function') return;
    if (fn.face_advance === fn.confirm_advance) invalid();
    const raw = fn.face_advance(...args);
    if (!Array.isArray(raw) || raw.length !== 7) invalid();
    const a0 = unsigned64(raw[0]), a1 = unsigned64(raw[1]);
    const a2 = unsigned64(raw[2]), a3 = unsigned64(raw[3]);
    const b0 = unsigned64(raw[4]), b1 = unsigned64(raw[5]), b2 = unsigned64(raw[6]);
    if (a3 > 1n || (!b0 && !b1 && !b2)
        || fn.confirm_advance(...args,a0,a1,a2,a3,b0,b1,b2) !== 1) invalid();
    return {
      numerator: (a3 << 192n) | (a2 << 128n) | (a1 << 64n) | a0,
      denominator: (b2 << 128n) | (b1 << 64n) | b0,
    };
  });
}
