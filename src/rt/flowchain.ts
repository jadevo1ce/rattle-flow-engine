import { wasm } from './flowchain.generated';
import { runtime } from './runtime';

const rt = runtime('flowchain', wasm);
const empty = 0xffff_ffff;

function valid(ends: Uint32Array, flat: Uint32Array, n: number) {
  if (!(ends instanceof Uint32Array) || !(flat instanceof Uint32Array) ||
      ends.length > 1024 || flat.length > 16384 || !Number.isInteger(n) || n < 0 || n > 512) return false;
  let at = 0;
  for (let r = 0; r < ends.length; r++) {
    if (ends[r] < at || ends[r] > flat.length) return false;
    let prev = -1;
    for (; at < ends[r]; at++) {
      if (flat[at] >= n || flat[at] <= prev) return false;
      prev = flat[at];
    }
  }
  return at === flat.length;
}

function invalid(): never {
  throw new Error('Invalid flow chain receipt');
}

// Explicit reference for differential tests and the compatibility profile.
// Neither native pass calls this implementation.
export function exactFlowChainPlan(ends: Uint32Array, flat: Uint32Array, n: number): Uint32Array | undefined {
  if (!valid(ends, flat, n)) return;
  const known = new Uint32Array(n), pairs = new Uint32Array(2 * n);
  let count = 0;
  for (let pass = 0; pass < n && count < n; pass++) {
    const first = count;
    for (let r = 0; r < ends.length; r++) {
      let last = -1;
      for (let j = r ? ends[r - 1] : 0; j < ends[r]; j++) {
        const x = flat[j];
        if (known[x]) continue;
        if (last !== -1) { last = -1; break; }
        last = x;
      }
      if (last === -1) continue;
      pairs[2 * count] = r;
      pairs[2 * count + 1] = last;
      known[last] = ++count;
    }
    if (count === first) break;
  }
  return pairs.slice(0, 2 * count);
}

/** Cumulative row ends and strictly increasing driver indices within
 * each row. The returned pairs are (row index, newly determined driver). */
export function flowChainPlan(ends: Uint32Array, flat: Uint32Array, n: number): Uint32Array | undefined {
  if (!rt.enabled || !valid(ends, flat, n)) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.flow_chain !== 'function' || typeof fn.review_flow_chain !== 'function'
      || fn.flow_chain === fn.review_flow_chain) invalid();
    const m = ends.length, width = m + flat.length, out = width + n;
    const source = new Uint32Array(width);
    source.set(ends);
    source.set(flat, m);
    const size = out + 2 * n;
    const { ptr } = workspace(4 * size || 1);
    const offset = (i: number) => ptr + BigInt(4 * i);
    const args = [ptr, BigInt(m), offset(m), BigInt(width - m),
      offset(width), BigInt(n), offset(out), BigInt(n)] as const;

    // Reacquire every view after a call. A successful kernel invocation
    // may grow memory, invalidating all earlier views of its scratch space.
    const view = () => new Uint32Array(memory.buffer, Number(ptr), size);
    function stage() {
      const data = view();
      data.set(source);
      data.fill(0, width, out);
      data.fill(empty, out);
    }
    function intact() {
      const data = view();
      for (let i = 0; i < width; i++) if (data[i] !== source[i]) invalid();
      return data;
    }

    stage();
    const code = fn.flow_chain(...args);
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > n + 1) invalid();
    const receipt = intact().slice(width);
    const end = n + 2 * (code - 1);
    for (let i = end; i < receipt.length; i++) if (receipt[i] !== empty) invalid();

    // Preserve the first receipt outside Wasm. The reviewer gets the
    // same original rows, empty ranks and untouched trace sentinels.
    stage();
    if (fn.review_flow_chain(...args) !== code) invalid();
    const reviewed = intact();
    for (let i = 0; i < receipt.length; i++) if (reviewed[width + i] !== receipt[i]) invalid();
    return receipt.slice(n, end);
  });
}

// The sparse planner and its numeric interpreter fail independently.
const control = runtime('flowchain.control', wasm);
export const FlowOp = {
  Begin: 3, Column: 4, Divisor: 5, Subtract: 6, Divide: 7, Check: 8,
  Known: 9, Assign: 10, Scan: 11, Open: 12, Locate: 13, Write: 14,
  Reduce: 15, Append: 16, Linear: 17, Load: 18, CheckLinear: 19,
  Replay: 20, Add: 21, Equal: 22,
} as const;

export type FlowReply = { x: number; y: number; z: number; p: number; q: number; r: number };
type Dispatch = (op: number, i: number, j: number, out: FlowReply) => void;

function word(v: unknown, limit: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= limit && !Object.is(v,-0);
}

/** Execute a reviewed numeric plan. A checked refusal is false, an
 * unavailable channel is undefined. No proposal may touch row state
 * until its opcode and both indices have passed independent replay. */
export function flowChainReplay(m: number, n: number, k: number, dispatch: Dispatch): boolean | undefined {
  if (!control.enabled || !word(m,1024) || !word(n,512) || !word(k,512)) return;
  return control.call(({ fn }) => {
    const out: FlowReply = { x:0, y:0, z:0, p:0, q:0, r:0 };
    let op=0, a=0, b=0;
    // Six visits per sparse term cover substitution, compression and
    // replay. The remaining commands are per row, driver or solve.
    for (let fuel=110000; fuel; fuel--) {
      const {x,y,z,p,q,r} = out;
      if (!word(x,1024) || !word(y,512) || !word(z,64) || !word(p,1) || !word(q,3) || !word(r,4)) invalid();
      const t = fn.flow_command(m,n,k,op,a,b,x,y,z,p,q,r);
      if (!Array.isArray(t) || t.length !== 3 || !Object.hasOwn(t,0)
          || !Object.hasOwn(t,1) || !Object.hasOwn(t,2)) invalid();
      const [code,i,j] = t;
      if (!word(code,22) || !code || !word(i,1023) || !word(j,511)
          || fn.review_flow_command(m,n,k,op,a,b,x,y,z,p,q,r,code,i,j) !== 1) invalid();
      if (code <= 2) return code === 2;
      op=code; a=i; b=j;
      out.x = out.y = out.z = out.p = out.q = out.r = 0;
      dispatch(op,a,b,out);
    }
    return invalid();
  });
}
