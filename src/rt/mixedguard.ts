import { wasm } from './mixedguard.generated';
import { runtime } from './runtime';

// The integer DFS keeps its branch path live while checking a candidate.
// Never allocate these projection records in its search arena.
const rt = /* @__PURE__ */ runtime('mixedguard', wasm);
const decision = (v: unknown) => Object.is(v, 0) || v === 1;

// Send the ordered recipe occurrences, including duplicates, and the
// independently certified u64 count. Number(count) would round a wide
// input before the kernel could check the safe-integer boundary.
export function matchesGroupProjection(
  point: readonly number[], group: readonly number[], count: bigint,
): boolean | undefined {
  if (!rt.enabled || typeof count !== 'bigint' || BigInt.asUintN(64,count) !== count
    || group.length > 0x4000000) return;
  return rt.call(({fn,workspace,memory}) => {
    const length = group.length;
    const {ptr,buffer} = workspace(8 * length);
    const row = new Float64Array(buffer,Number(ptr),length);
    for (let i = 0; i < length; i++) {
      const value = point[group[i]];
      if (typeof value !== 'number') return;
      row[i] = value;
    }
    const saved = new Uint32Array(buffer,Number(ptr),2 * length).slice();
    const intact = () => {
      const live = new Uint32Array(memory.buffer,Number(ptr),saved.length);
      for (let i = 0; i < saved.length; i++) if (saved[i] !== live[i]) return false;
      return true;
    };
    const args = [ptr,BigInt(length),count] as const;
    const first = fn.project_group(...args);
    if (!Array.isArray(first) || first.length !== 3 || !intact()) throw new Error('Invalid mixed group receipt');
    const [total,rounded,ok] = first;
    if (typeof total !== 'number' || typeof rounded !== 'number' || !decision(ok))
      throw new Error('Invalid mixed group projection');
    const replay = fn.review_project_group(...args);
    if (!Array.isArray(replay) || replay.length !== 3 || !intact()
      || !Object.is(total,replay[0]) || !Object.is(rounded,replay[1]) || !Object.is(ok,replay[2]))
      throw new Error('Inconsistent mixed group projection');
    return ok === 1;
  });
}

export function matchesRhsProjection(hint: number, rhs: number): boolean | undefined {
  if (typeof hint !== 'number' || typeof rhs !== 'number') return;
  return rt.call(({fn}) => {
    const ok = fn.source_guard(hint,rhs);
    if (!decision(ok) || !Object.is(ok,fn.review_source_guard(hint,rhs)))
      throw new Error('Invalid mixed RHS receipt');
    return ok === 1;
  });
}
