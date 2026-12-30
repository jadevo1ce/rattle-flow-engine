import { wasm } from './cutcover.generated';
import { runtime } from './runtime';

const rt = runtime('cutcover',wasm);
const maxColumns = 12, slots = 3;

function snapshot(masks: Uint8Array, target: number) {
  if (!ArrayBuffer.isView(masks) || !(masks instanceof Uint8Array) ||
      (target !== 1 && target !== 3 && target !== 7 && target !== 15)) return;
  const n = masks.length;
  if (!Number.isInteger(n) || n < 1 || n > maxColumns) return;
  const input = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    const mask = masks[k];
    if (!mask || mask > target) return;
    input[k] = mask;
  }
  return input;
}

// Isolated comparison and test oracle. No production call reaches solve.
// For each required group set r, retain the first three minimum covers
// using the columns seen so far. Adding column k sets the new high bit,
// so ties always append after covers that skip k.
function solve(masks: Uint8Array, target: number) {
  const width = new Uint8Array(target+1).fill(maxColumns+1,1);
  const count = new Uint8Array(target+1);
  const picks = new Uint16Array(slots*(target+1));
  count[0] = 1; // The empty set has exactly one minimum cover, bitmap 0.
  for (let k = 0; k < masks.length; k++) {
    for (let r = target; r > 0; r--) {
      const need = r & ~masks[k];
      // A strict subset is smaller and still describes the prior prefix.
      if (need === r || !count[need]) continue;
      const cost = width[need]+1;
      if (cost > width[r]) continue;
      let size = cost === width[r] ? count[r] : 0;
      for (let i = 0; i < count[need] && size < slots; i++) {
        picks[slots*r+size++] = picks[slots*need+i] | (1 << k);
      }
      width[r] = cost;
      count[r] = size;
    }
  }
  return picks.slice(slots*target,slots*target+count[target]);
}

export function exactCutCover(masks: Uint8Array, target: number): Uint16Array | undefined {
  const input = snapshot(masks,target);
  return input && solve(input,target);
}

function invalid(): never {
  throw new Error('Invalid cut cover receipt');
}

/** Low bit = first eligible supply. A valid uncovered family returns an
 * empty array. A missing or rejected receipt yields no proposal. */
export function cutCoverPlan(masks: Uint8Array, target: number): Uint16Array | undefined {
  if (!rt.enabled) return;
  const input = snapshot(masks,target);
  if (!input) return;
  return rt.call(({fn,workspace,memory}) => {
    const {ptr,buffer} = workspace(2*slots+input.length);
    const start = Number(ptr), base = start+2*slots;
    new Uint16Array(buffer,start,slots).fill(0xffff);
    new Uint8Array(buffer,base,input.length).set(input);
    const source = BigInt(base), size = BigInt(input.length), capacity = BigInt(slots);
    const checkInput = () => {
      const bytes = new Uint8Array(memory.buffer,base,input.length);
      for (let i = 0; i < input.length; i++) if (bytes[i] !== input[i]) invalid();
    };
    const code = fn.cut_cover(source,size,target,ptr,capacity);
    // Reject aliases before Wasm can coerce to u32. Memory may grow
    // in either call, so obtain fresh views at each return boundary.
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > slots+1) invalid();
    checkInput();
    const proposed = new Uint16Array(memory.buffer,start,slots).slice();
    if (typeof fn.review_cut_cover !== 'function' ||
        fn.review_cut_cover(source,size,target,code,ptr,capacity) !== 1) invalid();
    checkInput();
    const confirmed = new Uint16Array(memory.buffer,start,slots);
    for (let i = 0; i < slots; i++) if (confirmed[i] !== proposed[i]) invalid();
    return proposed.slice(0,code-1);
  });
}
