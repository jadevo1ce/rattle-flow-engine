import { read24, write24 } from './digits24';
import { wasm } from './freepair.generated';
import { runtime } from './runtime';

const rt = runtime('freepair', wasm);
const limit = 1n << (24n*171n);
type Vector = readonly bigint[];
type Matrix = readonly Vector[];
type Pair = { row: number; u: number; v: number };
type Plan = Pair & { cost: bigint[] };

function width(A: Matrix, c: Vector) {
  if (!Array.isArray(A) || !Array.isArray(c)) return;
  const m = A.length, n = c.length;
  if (m < 2 || m > 12 || n < 3 || n > 20 || (m <= 4 && n <= 8)) return;
  let low = 0n, high = 0n;
  for (let i = 0; i <= m; i++) {
    const row = i === m ? c : A[i];
    if (!Array.isArray(row) || row.length !== n) return;
    for (const x of row) {
      if (typeof x !== 'bigint') return;
      if (x > high) high = x;
      else if (x < low) low = x;
    }
  }
  const peak = high > -low ? high : -low;
  if (peak >= limit) return;
  return Math.ceil(peak.toString(16).length/6);
}

// Comparison profile only. Singleton columns must resolve ties in
// column order, even when the first matching row has a higher index.
export function firstPair(A: Matrix, c: Vector): Pair | null {
  const owner = c.map((_,j) => {
    let row = -1;
    for (let i = 0; i < A.length; i++) if (A[i][j]) {
      if (row !== -1) return -1;
      row = i;
    }
    return row;
  });
  for (let u = 0; u < c.length; u++) {
    const row = owner[u];
    if (row < 0 || A[row][u] <= 0n) continue;
    const v = owner.findIndex((i,j) => i === row && A[row][j] === -A[row][u] && c[j] === -c[u]);
    if (v >= 0) return { row, u, v };
  }
  return null;
}

function identical(source: Uint32Array, data: Uint32Array, start: number) {
  for (let i = 0, n = source.length; i < n; i++) if (source[i] !== data[start+i]) return false;
  return true;
}

/** Null certifies no pair. Undefined declines without selecting a child.
 * The scaled objective retains both zeroed slots until column removal. */
export function freePairPlan(A: Matrix, c: Vector): Plan | null | undefined {
  if (!rt.enabled) return;
  const w = width(A,c);
  if (!w) return;
  const m = A.length, n = c.length;
  return rt.call(({fn,workspace,memory}) => {
    const size = (m+1)*n*w, stride = 2*w+1, count = n*stride;
    const {ptr,buffer} = workspace(8*(size+count+stride));
    const address = Number(ptr), offset = address+8*size;
    const input = new Uint32Array(2*size);
    const data = new DataView(input.buffer);
    let at = 0;
    for (let i = 0; i <= m; i++) {
      const row = i === m ? c : A[i];
      if (w === 1) {
        for (let j = 0; j < n; j++) data.setBigInt64(8*at++,row[j],true);
      } else {
        for (let j = 0; j < n; j++) {
          if (row[j]) write24(data,at,row[j]);
          at += w;
        }
      }
    }
    // Both reads use the original immutable packet. grow(0) may replace
    // the ArrayBuffer, so refresh the view before inspecting the result.
    let bytes = new Uint32Array(buffer,address,2*(size+count+stride));
    bytes.set(input);
    bytes.fill(0x5555_5555,input.length);
    function inspect(out: unknown, poison: number) {
      if (bytes.buffer !== memory.buffer) {
        bytes = new Uint32Array(memory.buffer,address,2*(size+count+stride));
      }
      if (!identical(input,bytes,0)) throw new Error('Invalid free_pair input');
      if (!Array.isArray(out) || out.length !== 4) throw new Error('Invalid free_pair result');
      for (let i = 0; i < 4; i++) {
        if (!Number.isInteger(out[i]) || out[i] < 0 || Object.is(out[i],-0)) throw new Error('Invalid free_pair result');
      }
      const [code,row,u,v] = out as number[];
      if (code > 2 || row >= m || u >= n || v >= n ||
          (code === 2 ? u === v : row !== 0 || u !== 0 || v !== 0)) throw new Error('Invalid free_pair selection');
      if (code === 1) {
        for (let i = input.length, end = bytes.length; i < end; i++) {
          if (bytes[i] !== poison) throw new Error('Invalid free_pair empty output');
        }
      }
      return out as number[];
    }
    const len = BigInt(size), rows = BigInt(m), cols = BigInt(n), width = BigInt(w);
    const dest = BigInt(offset), total = BigInt(count), temp = BigInt(offset+8*count), scratch = BigInt(stride);
    const [code,row,u,v] = inspect(fn.free_pair(ptr,len,rows,cols,width,dest,total,temp,scratch),0x5555_5555);
    if (code === 0) return;
    const receipt = code === 2 ? bytes.slice(input.length,input.length+2*count) : undefined;
    const poison = receipt ? 0xaaaa_aaaa : 0x5555_5555;
    if (receipt) bytes.fill(poison,input.length);
    const replay = inspect(fn.review_free_pair(ptr,len,rows,cols,width,dest,total,temp,scratch),poison);
    if (code !== replay[0] || row !== replay[1] || u !== replay[2] || v !== replay[3]) {
      throw new Error('Invalid free_pair selection');
    }
    if (!receipt) return null;
    if (!identical(receipt,bytes,input.length)) throw new Error('Invalid free_pair cost');
    const prices = new DataView(receipt.buffer);
    const cost = new Array<bigint>(n);
    for (let j = 0; j < n; j++) cost[j] = read24(prices,j*stride,stride,'free_pair');
    return { row, u, v, cost };
  });
}
