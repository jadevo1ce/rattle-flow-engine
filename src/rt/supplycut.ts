import { legacyCalculation, rattleOnly } from './execution';
import { wasm } from './supplycut.generated';
import { runtime } from './runtime';

const rt = runtime('supplycut', wasm);
// Keep the two search exports on their own lazy channel. A failed group
// receipt must not poison the search, or a damaged search the group ABI.
let searchChannel: ReturnType<typeof runtime> | undefined;
function search() {
  if (rt.enabled || rt.failed) return searchChannel ??= runtime('supplycut.supply_search',wasm);
}
type Rates = readonly (readonly [bigint,bigint])[];
type Plan = { indices: Uint32Array; branches: Uint32Array };
const signed = 1n << 63n, unsigned = 1n << 64n;

function valid(values: Rates, ends: Uint32Array, modes: Uint32Array, narrow: boolean) {
  if (!Array.isArray(values) || !(ends instanceof Uint32Array) || !(modes instanceof Uint32Array) ||
      !ends.length || ends.length > 65536 || ends.length !== modes.length || values.length > 262144) return false;
  let start = 0;
  for (let i = 0; i < ends.length; i++) {
    if (ends[i] <= start || modes[i] > 2) return false;
    start = ends[i];
  }
  if (start !== values.length) return false;
  for (const value of values) {
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'bigint' ||
        typeof value[1] !== 'bigint' || value[1] <= 0n) return false;
    if (narrow && (value[0] < -signed || value[0] >= signed || value[1] >= unsigned)) return false;
  }
  return true;
}

// Each process selects the first recipe maximizing its signed weighted
// rate. Modes are free, capped and fixed. Only a free positive rate
// makes the proposed bound unusable.
function choose(values: Rates, ends: Uint32Array, modes: Uint32Array): Plan {
  const indices = new Uint32Array(ends.length), branches = new Uint32Array(ends.length);
  let start = 0;
  for (let i = 0; i < ends.length; i++) {
    let best = start;
    for (let j = start+1; j < ends[i]; j++) {
      if (values[j][0]*values[best][1] > values[best][0]*values[j][1]) best = j;
    }
    const numerator = values[best][0];
    indices[i] = best;
    branches[i] = modes[i] === 2 && numerator ? 1 : numerator <= 0n ? 0 : modes[i] === 1 ? 2 : 3;
    start = ends[i];
  }
  return {indices,branches};
}

export function exactSupplyCut(values: Rates, ends: Uint32Array, modes: Uint32Array): Plan | undefined {
  if (valid(values,ends,modes,false)) return choose(values,ends,modes);
}

export function supplyCutPlan(values: Rates, ends: Uint32Array, modes: Uint32Array): Plan | undefined {
  if (!rt.enabled || !valid(values,ends,modes,true)) return;
  return rt.call(({fn,workspace,memory}) => {
    const rows = values.length*16, out = rows+ends.length*8, total = out+ends.length*8;
    const {ptr,buffer} = workspace(total);
    const bytes = new DataView(buffer,Number(ptr),total);
    for (let j = 0; j < values.length; j++) {
      bytes.setBigInt64(j*16,values[j][0],true);
      bytes.setBigUint64(j*16+8,values[j][1],true);
    }
    for (let i = 0; i < ends.length; i++) {
      bytes.setUint32(rows+8*i,ends[i],true);
      bytes.setUint32(rows+8*i+4,modes[i],true);
    }
    new Uint8Array(buffer,Number(ptr)+out,total-out).fill(0xff);
    const count = BigInt(ends.length);
    const args = [ptr,BigInt(values.length),ptr+BigInt(rows),count,ptr+BigInt(out),count] as const;
    function snapshot() {
      // Recreate the view on each read. Wasm memory growth can detach it.
      const view = new DataView(memory.buffer,Number(ptr),total);
      if (values.length*16 !== rows || ends.length*8 !== out-rows || modes.length !== ends.length)
        throw new Error('Changed supply_cut input length');
      for (let j = 0; j < values.length; j++) {
        if (view.getBigInt64(j*16,true) !== values[j][0] || view.getBigUint64(j*16+8,true) !== values[j][1])
          throw new Error('Changed supply_cut rate');
      }
      for (let i = 0; i < ends.length; i++) {
        if (view.getUint32(rows+8*i,true) !== ends[i] || view.getUint32(rows+8*i+4,true) !== modes[i])
          throw new Error('Changed supply_cut group');
      }
      return view;
    }
    const status = fn.supply_cut(...args);
    const before = snapshot();
    if (status === 0) return;
    if (status !== 1) throw new Error('Invalid supply_cut status');

    // The reviewer sees every original coefficient and the claimed index
    // and branch for each group. Publish only the unchanged, reviewed copy.
    const indices = new Uint32Array(ends.length), branches = new Uint32Array(ends.length);
    for (let i = 0; i < ends.length; i++) {
      indices[i] = before.getUint32(out+8*i,true);
      branches[i] = before.getUint32(out+8*i+4,true);
    }
    if (fn.review_supply_cut(...args) !== 1) throw new Error('Invalid supply_cut plan');
    const after = snapshot();
    for (let i = 0; i < ends.length; i++) {
      if (after.getUint32(out+8*i,true) !== indices[i] || after.getUint32(out+8*i+4,true) !== branches[i])
        throw new Error('Changed supply_cut review');
    }
    return {indices,branches};
  });
}

export const Search = {
  start: 0, vector: 1, pair: 2, zero: 3, crossing: 4, retain: 5, beginPairs: 6,
  weight: 7, merge: 8, prefix: 9, contribution: 10,
} as const;
type Decision = readonly [number,number,number,number];

// Reference policy used only by the isolated comparison build.
function expected(phase: number, x: number, y: number, z: number, t: number): Decision {
  switch (phase) {
    case Search.start: return [1,32768,1024,4096];
    case Search.vector: return x >= y ? [1,x-y,0,0] : [0,0,0,0];
    case Search.pair: return x ? [y ? 1 : 2,x-1,0,0] : [0,0,0,0];
    case Search.zero: return y < x ? [1,y+1,0,t] : [0,0,0,t];
    case Search.crossing:
      if (y >= x || z >= y || !t) return [0,0,0,t];
      return z === y-1 ? [1,y+1,0,t-1] : [1,y,z+1,t-1];
    case Search.retain: {
      if (y > 65536 || z > 1) return [0,0,0,0];
      const size = 1+z+y;
      const keep = x && (x < size || (x === size && t !== 2));
      const best = keep ? x : size;
      return [keep ? 2 : 1,best,+(best === 1+z),0];
    }
    case Search.beginPairs: return [+(x === 0 || x > 2),0,0,0];
    case Search.weight: return [+(x === 2 && y === 0),0,0,0];
    case Search.merge: return [!x ? (y ? 2 : 0) : y && z > 1 ? 2 : 1,0,0,0];
    case Search.prefix: return [y === 0 ? 1 : x ? 2 : 0,0,0,0];
    case Search.contribution: return [!x ? 1 : y === 1 ? 2 : 0,0,0,0];
    default: return [0,0,0,0];
  }
}

// Preserve the existing nonnegative i32 receipt contract. Include
// unused zeroes and reject holes, signed wraparound and negative zero.
function fields(packet: unknown): Decision {
  if (!Array.isArray(packet) || packet.length !== 4) throw new Error('Invalid supply search result');
  const words: [number,number,number,number] = [0,0,0,0];
  for (let i = 0; i < 4; i++) {
    if (!Object.hasOwn(packet,i)) throw new Error('Incomplete supply search receipt');
    const word = packet[i];
    if (typeof word !== 'number' || word < 0 || !Object.is(word,word|0))
      throw new Error('Invalid supply search transition');
    words[i] = word;
  }
  return words;
}

export function supplySearch(phase: number, x = 0, y = 0, z = 0, t = 0): Decision | undefined {
  for (const value of [phase,x,y,z,t]) if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) return;
  return search()?.call(({ fn }): Decision => {
    const saved = fields(fn.supply_search(phase,x,y,z,t));
    const checked = fields(fn.review_supply_search(phase,x,y,z,t));
    for (let i = 0; i < 4; i++) {
      if (saved[i] !== checked[i]) throw new Error('Invalid supply search transition');
    }
    return saved;
  }) ?? (rattleOnly ? undefined : legacyCalculation('diagnostics.supplySearch', () => expected(phase,x,y,z,t)));
}
