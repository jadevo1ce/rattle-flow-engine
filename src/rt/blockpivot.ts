import * as exactInt from './replayInteger';
import { wasm } from './blockpivot.generated';
import { readMagnitude, writeMagnitude } from './limbCodec';
import { runtime, type KernelApi } from './runtime';
import { flowKernelEnabled } from '../flow-kernel';

const rt = runtime('blockpivot', wasm, 65536, 'block_probe');
export const blockPivotEnabled = () => rt.enabled;

type Vector = readonly bigint[];
type Matrix = readonly Vector[];
type Proposal = { basis: number[]; ray?: bigint[]; conflict?: bigint[]; steps: number };
type Primal = (basis: number[], table: bigint[][], denominator: bigint) => void;

const slots = 480, prices = 396, proof = 416, divisor = 436;
// Upper bound of the metadata wire. The stricter row-dependent limits
// live in Rattle. Reject oversized magnitudes before building bit strings.
const magnitudeLimit = 1n << 8192n;

// The disabled comparison engine asks this pure query too, without a
// Wasm instance. This branch is dead in both production entry points.
function referenceWidth(m: number, n: number, sum: number, price: number, peak: number) {
  if (m * peak > 8160) return;
  const gains = (m > 4 || n > 8) && peak <= Math.floor(16288 / (3*m + 1));
  const bound = gains ? 3*sum + price + 96 : Math.max(2*sum, sum + price) + 64;
  return 1 + Math.ceil(bound / 32);
}

// A capacity query must neither spend a solver attempt nor make a failed
// block engine appear unsupported. The probe owns an isolated, read-only
// instance, including after a solver trap.
function probe(m: number, n: number, sum: number, price: number, peak: number) {
  const engine = rt.isolated(rt.failed ? 'recovery' : 'dedicated', 'block_probe');
  return engine?.call(({ fn }) => {
    const code = fn.block_probe(m, n, sum, price, peak);
    if (code === 0) return;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 4 || code > 1027) invalid('probe');
    return code;
  });
}

type Snapshot = { rows: bigint[][]; rhs: bigint[]; costs: bigint[]; sum: number; price: number; peak: number };

// Only measure the serialized magnitudes. One immutable copy feeds the
// producer and a separate exact replay of its proposed integer packet.
function capture(A: Matrix, b: Vector, n: number, c?: Vector): Snapshot | undefined {
  if (!Array.isArray(A) || !Array.isArray(b) || (c !== undefined && !Array.isArray(c))) return;
  const m = A.length;
  if (!m || m > 12 || n < 1 || n > 20 || b.length !== m) return;
  const rows = new Array<bigint[]>(m), rhs = new Array<bigint>(m), costs: bigint[] = [];
  function bits(row: Vector, last: bigint, dst: bigint[]) {
    if (!Array.isArray(row) || row.length !== n || typeof last !== 'bigint'
      || last >= magnitudeLimit || last <= -magnitudeLimit) return;
    let peak = last < 0n ? -last : last;
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (typeof x !== 'bigint' || x <= -magnitudeLimit || x >= magnitudeLimit) return;
      dst[j] = x;
      if (x > peak) peak = x;
      else if (x < -peak) peak = -x;
    }
    return peak.toString(2).length;
  }
  const price = c ? bits(c, 0n, costs) : 0;
  if (price === undefined) return;
  let sum = 0, peak = price;
  for (let i = 0; i < m; i++) {
    const row = rows[i] = new Array<bigint>(n);
    const last = rhs[i] = b[i];
    const width = bits(A[i], last, row);
    if (!width || (c && last < 0n)) return;
    sum += width;
    peak = Math.max(peak, width);
  }
  return { rows, rhs, costs, sum, price, peak };
}

function inputMatches(s: Snapshot, A: Matrix, b: Vector, c?: Vector) {
  if (A.length !== s.rows.length || b.length !== s.rhs.length || c && c.length !== s.costs.length) return false;
  for (let i = 0; i < s.rows.length; i++) {
    const a = A[i], row = s.rows[i];
    if (b[i] !== s.rhs[i] || a?.length !== row.length) return false;
    for (let j = 0; j < row.length; j++) if (row[j] !== a[j]) return false;
  }
  if (c) for (let j = 0; j < s.costs.length; j++) if (c[j] !== s.costs[j]) return false;
  return true;
}

export function blockPivotWidth(A: Matrix, b: Vector, c: Vector): number | undefined {
  if (!Array.isArray(c)) return;
  const snapshot = capture(A, b, c.length, c);
  if (!snapshot) return;
  const { rows, costs, sum, price, peak } = snapshot;
  if (!flowKernelEnabled) return referenceWidth(rows.length, costs.length, sum, price, peak);
  const code = probe(rows.length, costs.length, sum, price, peak);
  return code && code >>> 1;
}

function invalid(reason: string): never {
  throw new Error('Invalid block pivot ' + reason);
}

// A primary runtime call owns its scratch exclusively, even under
// reentry. Only unsigned metadata can outlive it. The header is reset
// and each live line is copied afresh before reading any of its fields.
let wire: Uint32Array | undefined;

// Header and line boundaries are multiples of four words.
function unchanged(a: Uint32Array, b: Uint32Array, end: number) {
  for (let i = 0; i < end; i += 4) {
    if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2] || a[i+3] !== b[i+3]) return false;
  }
  return true;
}

// The integer operand file is private. Positions 0..436 mirror the
// producer. Constants and the untouched [A b] have different addresses
// from all mutable table entries. Pin rows reuse their own input layout.
class Replay {
  readonly values = new Array<bigint>(691);
  private readonly packet = wire ??= new Uint32Array(8192);
  readonly meta = this.packet.subarray(0, 512).fill(0);

  constructor() {
    this.values[437] = 1n;
    this.values[438] = 0n;
  }

  bind(slot: number, value: bigint) {
    this.values[slot] = value;
    this.meta[slot] = value < 0n ? 2 : value ? 1 : 0;
    return value;
  }

  // Transport only signed products and their output signs. The Rattle
  // program determines every address, relation, dimension and decision.
  // A last negative product admits the existing exact cross comparison.
  private sign(page: Uint32Array, base: number) {
    const count = page[base];
    if (!count || count > 22) invalid('line');
    let acc = 0n;
    for (let t = 0; t < count; t++) {
      const op = page[base + 2 + t], left = op >>> 12, right = (op >>> 1) & 2047;
      const x = this.values[left], y = this.values[right];
      if (typeof x !== 'bigint' || typeof y !== 'bigint') invalid('operand');
      if (!x || !y) continue;
      if (t + 1 === count && (op & 1)) {
        const order = exactInt.cross(acc, 1n, x, y);
        return order < 0 ? 2 : order ? 1 : 0;
      }
      acc = exactInt.fuse(acc, 1n, x, op & 1 ? -y : y);
    }
    return acc < 0n ? 2 : acc ? 1 : 0;
  }

  run({ fn, memory, workspace }: KernelApi, m: number, n: number, code: number, limit: number) {
    // Reuse the dead producer workspace. The 512-word header and 320
    // lines of 24 words fit inside the runtime's first 64 KiB allocation.
    const { ptr } = workspace(8192 * 4);
    const args = [ptr, 512n, ptr + 2048n, 7680n, BigInt(m), BigInt(n), BigInt(code), BigInt(limit)] as const;
    const view = () => new Uint32Array(memory.buffer, Number(ptr), 8192);
    const stage = view();
    stage.set(this.meta);
    stage.fill(0xffff_ffff, 512);
    const stamp = fn.block_program(...args);
    if (typeof stamp !== 'number' || !Number.isInteger(stamp) || stamp < 5 || stamp > 1282
      || ((stamp & 3) !== 1 && (stamp & 3) !== 2)) invalid('program');
    const lines = stamp >>> 2, end = 512 + 24 * lines;
    const ready = view(), packet = this.packet;
    if (!unchanged(packet, ready, 512)) invalid('header');
    packet.set(ready.subarray(512, end), 512);
    for (let r = 512; r < end; r += 24) packet[r + 1] = this.sign(packet, r);
    // Check the very instructions that ran, including after a memory
    // grow. No status is delivered without a matching, immutable reply.
    view().set(packet.subarray(0, end));
    if (fn.block_check(...args) !== stamp) invalid('certificate');
    if (!unchanged(packet, view(), end)) invalid('changed program');
    return stamp & 3;
  }
}

// A normal refusal consumes the attempt. A trap or an invalid reply
// quarantines the module, allowing the caller's exact compatibility path.
export function blockPivot(A: Matrix, b: Vector, c: Vector, limit: number, primal?: Primal): Proposal | undefined {
  if (!rt.enabled || !Number.isInteger(limit) || limit < 0 || limit > 16 ||
      (primal !== undefined && typeof primal !== 'function')) return;
  if (!Array.isArray(c)) return;
  const size = capture(A, b, c.length, c);
  if (!size) return;
  const m = size.rows.length, n = size.costs.length, stride = n + m + 1;
  const expected = probe(m, n, size.sum, size.price, size.peak);
  if (!expected) return;
  const answer = rt.call(api => {
    const { fn, workspace, memory } = api;
    // Measure the original rows independently before accepting the
    // kernel's width and pivot policy. No tableau is packed on a miss.
    const plan = fn.block_layout(m,n,size.sum,size.price,size.peak);
    if (plan !== expected) invalid('layout');
    const w = plan >>> 1, gains = plan & 1;
    const words = slots*w;
    const {ptr,buffer} = workspace(4*(words + m));
    const start = Number(ptr), ids = start + 4*words;
    const data = new DataView(buffer,start,4*words);
    const bytes = new Uint8Array(buffer,start,4*(words + m));
    bytes.fill(0,0,4*m*stride*w);
    bytes.fill(0,4*prices*w,4*(prices+n)*w);
    bytes.fill(0xff,4*proof*w,4*(divisor+1)*w);
    bytes.fill(0xff,4*words);
    function write(slot: number, x: bigint) {
      if (!x) return;
      const offset = 4*w*slot;
      data.setUint32(offset,x < 0n ? 2 : 1,true);
      writeMagnitude(data,offset+4,x < 0n ? -x : x);
    }
    for (let i = 0; i < m; i++) {
      const at = i*stride;
      for (let j = 0; j < n; j++) write(at+j,size.rows[i][j]);
      write(at+n+i,1n);
      write(at+stride-1,size.rhs[i]);
    }
    for (let j = 0; j < n; j++) write(prices+j,size.costs[j]);
    const code = fn.block_pivot(ptr,BigInt(words),BigInt(ids),BigInt(m),BigInt(n),BigInt(w),BigInt(limit),gains);
    if (code === 0) return;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 51) invalid('status');
    const steps = (code-1)%17, kind = Math.floor((code-1)/17);
    const replay = new Replay();
    const out = new DataView(memory.buffer,start,4*(words+m));
    const read = (slot: number) => {
      const offset = 4*w*slot;
      const sign = out.getUint32(offset,true);
      const x = readMagnitude(out,offset+4,w-1);
      if (sign > 2 || (sign === 0) !== (x === 0n)) invalid('word');
      return replay.bind(slot, sign === 2 ? -x : x);
    };
    const basis = Array.from({length:m},(_,i)=>out.getUint32(4*(words+i),true));
    const proposal: Proposal = {basis,steps};
    if (kind === 1) proposal.ray = Array.from({length:n},(_,j)=>read(proof+j));
    if (kind === 2) proposal.conflict = Array.from({length:m},(_,j)=>read(proof+j));
    const table = basis.map((_,i)=>Array.from({length:stride},(_,j)=>read(i*stride+j)));
    const d = read(divisor);
    for (let i = 0; i < m; i++) {
      replay.meta[440 + i] = basis[i];
      const at = 439 + i * (n + 1);
      for (let j = 0; j < n; j++) replay.values[at + j] = size.rows[i][j];
      replay.values[at + n] = size.rhs[i];
    }
    for (let j = 0; j < n; j++) if (read(prices + j) !== size.costs[j]) invalid('cost');
    if (replay.run(api, m, n, code, limit) !== 1) invalid('verdict');
    if (!inputMatches(size, A, b, c)) invalid('input');
    return {proposal,table,d};
  });
  if (!answer) return;
  const {proposal,table,d} = answer;
  if (primal && !proposal.conflict) primal(proposal.basis.slice(),table,d);
  return proposal;
}

/** Solve the verified fixed/core partition produced by pin_plan. The
 * caller checks the port costs separately. Null is a mathematical miss,
 * undefined means that no usable arithmetic packet was returned. */
export function pinSolve(A: Matrix, b: Vector, plan: Uint8Array): Uint8Array | null | undefined {
  if (!rt.enabled) return;
  const m = b.length, n = plan.length - 3*m;
  if (!m || m > 12 || n < m || n > 20 || A.length !== m) return;
  const snapshot = capture(A, b, n);
  if (!snapshot) return;
  const saved = new Uint8Array(plan);
  const ids = new Uint32Array(m+5);
  let rows = 0, cols = 0;
  for (let j = 0; j < n; j++) if (!saved[3*m+j]) {
    if (cols === 2) return;
    ids[m+3+cols++] = j;
  }
  const stride = n+1;
  for (let i = 0; i < m; i++) {
    const tag = saved[3*i];
    if (tag === 1) ids[i] = saved[3*i+1];
    else if (!tag) {
      if (rows === 2) return;
      ids[m+1+rows++] = i;
    }
  }
  if (rows !== cols) return;
  ids[m] = rows;
  const expected = probe(m, n, 0, 0, snapshot.peak);
  if (!expected) return;
  return rt.call(api => {
    const { fn, workspace, memory } = api;
    if (typeof fn.pin_solve !== 'function') return;
    const codeWidth = fn.block_layout(m,n,0,0,snapshot.peak);
    if (codeWidth !== expected) invalid('pin width');
    const w = codeWidth >>> 1;
    const size = 300*w;
    const {ptr,buffer} = workspace(4*(size+ids.length));
    const start = Number(ptr);
    const byteSize = 4*(size+ids.length);
    const data = new DataView(buffer,start,byteSize);
    const bytes = new Uint8Array(buffer,start,data.byteLength);
    bytes.fill(0,0,4*w*m*stride);
    bytes.fill(0xff,4*w*260,4*w*294);
    for (let i = 0; i < m; i++) for (let j = 0; j <= n; j++) {
      const v = j < n ? snapshot.rows[i][j] : snapshot.rhs[i];
      if (!v) continue;
      const offset = 4*w*(i*stride+j);
      data.setUint32(offset,v < 0n ? 2 : 1,true);
      writeMagnitude(data,offset+4,v < 0n ? -v : v);
    }
    for (let i = 0; i < ids.length; i++) data.setUint32(4*(size+i),ids[i],true);
    const code = fn.pin_solve(ptr,BigInt(size),ptr+BigInt(4*size),BigInt(ids.length),BigInt(m),BigInt(n),BigInt(w));
    if (code === 0) return;
    if (code !== 1) invalid('pin status');
    const out = new DataView(memory.buffer,start,byteSize);
    const replay = new Replay();
    function read(slot: number) {
      const offset = 4*w*slot, sign = out.getUint32(offset,true);
      const v = readMagnitude(out,offset+4,w-1);
      if (sign > 2 || (sign === 0) !== (v === 0n)) invalid('pin word');
      return replay.bind(slot, sign === 2 ? -v : v);
    }
    for (let t = 0; t < ids.length; t++) {
      if (out.getUint32(4*(size+t),true) !== ids[t]) invalid('pin layout');
    }
    for (let t = 0; t < m; t++) for (let j = 0; j <= n; j++) {
      if (read(t*stride+j) !== (j < n ? snapshot.rows[t][j] : snapshot.rhs[t])) invalid('pin input');
    }
    replay.meta.set(ids.subarray(m), 440);
    for (let i = 0; i < m; i++) replay.meta[450 + i] = saved[3*i];
    replay.meta.set(saved.subarray(3*m), 462);

    // A singular core carries only its determinant. Even this short
    // variant must pass its independent cross product before a miss.
    const signs = new Uint8Array(m);
    if (read(293) !== 0n) {
      read(280);
      for (let j = 0; j < n; j++) read(260 + j);
      for (let i = 0; i < m; i++) {
        read(281 + i);
        signs[i] = replay.meta[281 + i];
      }
    }
    const status = replay.run(api, m, n, 52, 0);
    if (!inputMatches(snapshot, A, b) || plan.length !== saved.length || saved.some((x, i) => x !== plan[i])) {
      invalid('pin snapshot');
    }
    return status === 2 ? null : signs;
  });
}
