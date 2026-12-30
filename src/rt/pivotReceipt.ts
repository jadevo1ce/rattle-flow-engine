import type { KernelApi } from './runtime';

type Packet = [bigint,bigint,bigint,bigint,bigint,bigint];
type Status = ReturnType<KernelApi['fn'][string]>;
type RecordStep = {
  row: number;
  x: number;
  column: bigint[];
  source: number;
  cols: readonly number[];
  at: (i: number, j: number) => bigint;
  trace: DataView;
};
type Wire<Step> = {
  readonly width: 16 | 32;
  pivot(m: number,n: number,limit: number,...args: Packet): Status;
  review(m: number,n: number,index: number,count: number,...args: Packet): Status;
  check(m: number,n: number,index: number,count: number,total: number,...args: [...Packet,bigint,bigint]): Status;
  invalid(): never;
  restore(record: RecordStep): Step;
};

const marker = -(1n << 63n), max = ~marker;

// Compare all slots (including deleted ones), unused trace bytes and RHS
// flags. No arithmetic or pivot choice is reconstructed by this adapter.
function equal(a: Uint32Array, b: Uint32Array) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The producer returns a final matrix and a physical-ID trace. The
 * checked replay also supplies the intermediate matrices needed for
 * inverse substitution. Each call starts from an owned snapshot, so
 * refusal, partial writes and Wasm memory growth cannot alter an input. */
export function checkedPivots<Step>({workspace,memory}: KernelApi, A: bigint[][],
    b: bigint[], price: bigint[], limit: number, wire: Wire<Step>) {
  const {width,pivot,review,check,invalid,restore} = wire;
  const m = A.length, n = price.length, size = (m+1)*n;
  const traceAt = 8*size, tape = 16*width, rhsAt = traceAt+tape;
  const words = rhsAt/4+m, proposalAt = rhsAt+4*m+4*(m%2);
  const {ptr,buffer} = workspace(proposalAt+tape);
  const base = Number(ptr), args: Packet = [ptr,BigInt(size),ptr+BigInt(rhsAt),BigInt(m),ptr+BigInt(traceAt),16n];
  const packet = () => new Uint32Array(memory.buffer,base,words);
  const proposal = () => new Uint32Array(memory.buffer,base+proposalAt,tape/4);
  const cells = new BigInt64Array(buffer,base,size);
  let index = 0;
  for (let i = 0; i <= m; i++) for (const z of i === m ? price : A[i]) {
    cells[index++] = z > marker && z <= max ? z : marker;
  }
  new Uint32Array(buffer,base+traceAt,tape/4).fill(0);
  const flags = new Uint32Array(buffer,base+rhsAt,m);
  for (let i = 0; i < m; i++) flags[i] = b[i] ? 1 : 0;

  let before = packet().slice();
  const code = pivot(m,n,limit,...args);
  if (code === 0) return;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > limit+1) return invalid();
  const total = code-1, result = packet().slice(), actions = result.subarray(traceAt/4,rhsAt/4);
  const rows = b.map((_,i) => i), cols = price.map((_,j) => j), steps: Step[] = [];
  function read(state: Uint32Array) {
    const matrix = new BigInt64Array(state.buffer,0,size);
    return (i: number,j: number) => {
      const z = matrix[i*n+j];
      // A successful transition cannot write the sentinel. A retained
      // marker always denotes the untouched coefficient, in original IDs.
      return z === marker ? (i === m ? price : A[i])[j] : z;
    };
  }

  for (let i = 0; i < limit; i++) {
    packet().set(before);
    const reviewed = review(m,n,i,steps.length,...args);
    const after = packet().slice();
    packet().set(before);
    proposal().set(actions);
    const checked = check(m,n,i,steps.length,total,...args,ptr+BigInt(proposalAt),16n);
    if (reviewed !== checked || checked !== (i < total ? i+2 : i+1) ||
        !equal(after,packet()) || !equal(actions,proposal())) invalid();
    // A checked, unchanged count certifies the first non-pivot. All
    // remaining transitions are the identity, even with budget left.
    if (i === total) {
      if (!equal(after,before)) invalid();
      break;
    }
    const trace = new DataView(result.buffer,traceAt+i*width,width);
    const source = trace.getUint32(0,true), removed = trace.getUint32(4,true);
    const row = rows.indexOf(source), x = cols.indexOf(removed);
    if (row < 0 || x < 0) invalid();
    const at = read(before), column = rows.map(h => at(h,removed));
    steps.push(restore({row,x,column,source,cols,at,trace}));
    rows.splice(row,1);
    cols.splice(x,1);
    before = after;
  }
  if (steps.length !== total || !equal(before,result)) invalid();
  if (!total) return null;
  const at = read(result), compact = (i: number) => cols.map(j => at(i,j));
  return {A:rows.map(compact), b:rows.map(i => b[i]), c:compact(m), steps};
}
