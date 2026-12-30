import { wasm } from './scc.generated';
import { runtime } from './runtime';

const rt = runtime('scc',wasm);
type Plan = { discovery: Uint32Array; members: Uint32Array; ends: Uint32Array };
type Receipt = { marks: Uint32Array; out: Uint32Array; components: number };

function arrays(offsets: Uint32Array, edges: Uint32Array) {
  return ArrayBuffer.isView(offsets) && offsets instanceof Uint32Array && offsets.length >= 2 &&
    ArrayBuffer.isView(edges) && edges instanceof Uint32Array;
}

function valid(offsets: Uint32Array, edges: Uint32Array) {
  const n = offsets.length-1;
  if (offsets[0] !== 0 || offsets[n] !== edges.length) return false;
  for (let i = 0; i < n; i++) if (offsets[i] > offsets[i+1]) return false;
  for (let i = 0; i < edges.length; i++) if (edges[i] >= n) return false;
  return true;
}

function invalid(): never {
  throw new Error('Invalid scc receipt');
}

// An explicit DFS frame remembers the next outgoing edge. A discovered
// vertex has a positive low link exactly while it is on the pending stack.
function traverse(offsets: Uint32Array, edges: Uint32Array, receipt?: Receipt): Plan {
  const n = offsets.length-1;
  const discovery = new Uint32Array(n), members = new Uint32Array(n), ends = new Uint32Array(n);
  const scratch = new Uint32Array(4*n);
  const frames = scratch.subarray(0,n), next = scratch.subarray(n,2*n);
  const low = scratch.subarray(2*n,3*n), pending = scratch.subarray(3*n);
  let time = 0, depth = 0, top = 0, size = 0, count = 0;

  function enter(v: number) {
    const index = ++time;
    if (receipt && (receipt.marks[2*v] !== index || receipt.marks[2*v+1] !== 0)) invalid();
    discovery[v] = low[v] = receipt ? receipt.marks[2*v] : index;
    frames[depth] = v;
    next[depth++] = offsets[v];
    pending[top++] = v;
  }

  for (let root = 0; root < n; root++) {
    if (discovery[root]) continue;
    enter(root);
    while (depth) {
      const frame = depth-1, v = frames[frame];
      if (next[frame] < offsets[v+1]) {
        const w = edges[next[frame]++];
        if (!discovery[w]) enter(w);
        else if (low[w]) low[v] = Math.min(low[v],discovery[w]);
        continue;
      }
      depth--;
      if (depth) {
        const parent = frames[depth-1];
        low[parent] = Math.min(low[parent],low[v]);
      }
      if (low[v] !== discovery[v]) continue;
      for (;;) {
        const x = pending[--top];
        const member = receipt ? receipt.out[2*size] : x;
        const last = receipt ? receipt.out[2*size+1] : Number(x === v);
        if (member !== x || last !== Number(x === v)) invalid();
        members[size++] = member;
        low[member] = 0;
        if (last) break;
      }
      ends[count++] = size;
    }
  }
  if (receipt && count !== receipt.components) invalid();
  return { discovery, members, ends:ends.subarray(0,count) };
}

/** CSR offsets include the initial zero. Discovery times are one-based,
 * members are vertex IDs, and ends are cumulative component sizes. */
export function exactSccPlan(offsets: Uint32Array, edges: Uint32Array): Plan | undefined {
  if (arrays(offsets,edges) && valid(offsets,edges)) return traverse(offsets,edges);
}

export function sccPlan(offsets: Uint32Array, edges: Uint32Array): Plan | undefined {
  if (!rt.enabled || !arrays(offsets,edges) || offsets.length > 65537 || edges.length > 262144) return;
  const n = offsets.length-1, m = edges.length;
  const input = new Uint32Array(n+1+m);
  input.set(offsets);
  input.set(edges,n+1);
  const starts = input.subarray(0,n+1), targets = input.subarray(n+1);
  if (!valid(starts,targets)) return;
  return rt.call(({fn,workspace,memory}) => {
    const marks = input.length, calls = marks+2*n, pending = calls+2*n, out = pending+n;
    const size = out+2*n;
    const {ptr,buffer} = workspace(4*size);
    const data = new Uint32Array(buffer,Number(ptr),size);
    data.set(input);
    data.fill(0,marks,calls);
    data.fill(0xffff_ffff,out);
    const address = (i: number) => ptr+BigInt(4*i);
    const length = BigInt(n);
    const components = fn.scc(ptr,length+1n,address(n+1),BigInt(m),address(marks),length,
      address(calls),length,address(pending),length,address(out),length);
    if (typeof components !== 'number' || !Number.isInteger(components) || components < 1 || components > n) invalid();
    const after = new Uint32Array(memory.buffer,Number(ptr),size);
    for (let i = 0; i < marks; i++) if (after[i] !== input[i]) invalid();
    return traverse(starts,targets,{
      marks:after.subarray(marks,calls), out:after.subarray(out), components,
    });
  });
}
