import * as exactInt from './replayInteger';
import { legacyCalculation, rattleOnly } from './execution';
import { wasm } from './colfold.generated';
import { write24 } from './digits24';
import { runtime } from './runtime';

const rt = runtime('colfold', wasm);
type Vector = readonly bigint[];
type Matrix = readonly Vector[];
const cap = 1n << 8192n, low = -cap;

function layout(A: Matrix, c: Vector) {
  if (!Array.isArray(A) || !Array.isArray(c)) return;
  const m = A.length, n = c.length;
  if (!m || m > 24 || !n || n > 32) return;
  const head = Array<number>(n).fill(-1);
  let peak = 0n;
  for (let i = 0; i <= m; i++) {
    const row = i < m ? A[i] : c;
    if (!Array.isArray(row) || row.length !== n) return;
    for (let j = 0; j < n; j++) {
      const x = row[j];
      if (typeof x !== 'bigint' || x <= low || x >= cap) return;
      if (x && head[j] < 0 && i < m) head[j] = i;
      if (x > peak) peak = x;
      else if (x < -peak) peak = -x;
    }
  }
  return {head,w:Math.ceil(peak.toString(16).length/6)};
}

// Zero columns each remain in their own class, even at equal prices.
function same(A: Matrix, head: number[], j: number, k: number) {
  const h = head[j];
  if (h < 0 || head[k] !== h) return false;
  const a = A[h][j], b = A[h][k];
  if ((a < 0n) !== (b < 0n)) return false;
  for (let i = h+1; i < A.length; i++) if (exactInt.mul(A[i][j], b) !== exactInt.mul(A[i][k], a)) return false;
  return true;
}

// Compare price per absolute unit at the first nonzero row.
function better(row: Vector, c: Vector, j: number, k: number) {
  const a = row[j], b = row[k];
  const left = exactInt.mul(c[j], b < 0n ? -b : b), right = exactInt.mul(c[k], a < 0n ? -a : a);
  return left < right || (left === right && j < k);
}

function verify(A: Matrix, c: Vector, head: number[], rep: number[]) {
  for (let j = 0; j < rep.length; j++) {
    const k = rep[j];
    if (k >= rep.length || rep[k] !== k) return false;
    if (k !== j) {
      if (!same(A,head,j,k) || !better(A[head[j]],c,k,j)) return false;
    } else {
      // A missed pair of representatives would silently change pivot order.
      for (let i = 0; i < j; i++) if (rep[i] === i && same(A,head,i,j)) return false;
    }
  }
  return true;
}

/** Original zero-based representative for every column. Only a compatibility
 * build may request a host scan when the module is disabled or declines. */
export function colFoldPlan(A: Matrix, c: Vector, fallback = false): number[] | undefined {
  if (!rt.enabled && !fallback) return;
  const shape = layout(A,c);
  if (!shape) return;
  const {head,w} = shape;
  const m = A.length, n = c.length;
  const plan = rt.call(({fn,workspace,memory}) => {
    const size = (m+1)*n*w, scratch = 2*w+1;
    const {ptr,buffer} = workspace(8*(size+scratch)+4*n);
    const temp = Number(ptr)+8*size, out = temp+8*scratch;
    const data = new DataView(buffer,Number(ptr),8*size);
    new Uint8Array(buffer,Number(ptr),8*size).fill(0);
    let at = 0;
    for (let i = 0; i <= m; i++) for (const x of i < m ? A[i] : c) {
      if (x) write24(data,at,x);
      at += w;
    }
    new Uint8Array(buffer,out,4*n).fill(0xff);
    const code = fn.col_fold(ptr,BigInt(size),BigInt(m),BigInt(n),BigInt(w),
      BigInt(out),BigInt(n),BigInt(temp),BigInt(scratch));
    if (code === 0) return;
    if (code !== 1) throw new Error('Invalid col_fold status');
    const view = new DataView(memory.buffer,out,4*n);
    const rep = Array.from({length:n},(_,j) => view.getUint32(4*j,true));
    if (!verify(A,c,head,rep)) throw new Error('Invalid col_fold representative');
    return rep;
  });
  if (plan || !fallback || rattleOnly) return plan;
  return legacyCalculation('exactPivot.colFold', () => head.map((h,j) => {
    if (h < 0) return j;
    let best = j;
    for (let k = 0; k < n; k++) {
      if (k !== j && same(A,head,j,k) && better(A[h],c,k,best)) best = k;
    }
    return best;
  }));
}
