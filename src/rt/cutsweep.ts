import { wasm } from './cutsweep.generated';
import { runtime } from './runtime';

const rt = runtime('cutsweep', wasm);
type Event = { degree: number; at: number; after: number; end: boolean };
type Cut = { index: number; action: number };
const delta = (n: number) => n === -1 || n === 0 || n === 1;

/** A sorted stream with end-of-root markers. Output includes invisible
 * cuts for interval separation. Action bits 4, 2, 1 indicate feasibility
 * to the left, at the point, and to the right, respectively. */
export function cutSweep(events: readonly Event[], failures: number): Cut[] | undefined {
  const n = events.length;
  if (!rt.enabled || !n || n > 65536 || !events[n - 1]?.end ||
      !Number.isInteger(failures) || failures < 0 || failures > 4_000_000) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(32 * n);
    let words = new Uint32Array(buffer, Number(ptr), 8 * n);
    let count = 0;
    for (let i = 0; i < n; i++) {
      const e = events[i];
      if (!e || !Number.isInteger(e.degree) || e.degree < 0 || e.degree > 256 ||
          !delta(e.at) || !delta(e.after) || typeof e.end !== 'boolean') return;
      words[4*i] = e.degree;
      words[4*i + 1] = e.at + 1;
      words[4*i + 2] = e.after + 1;
      words[4*i + 3] = +e.end;
      if (e.end) count++;
    }
    const length = BigInt(n);
    // Both outputs start outside the valid index/action ranges. Check
    // the input against the source before and after the independent pass.
    const intact = () => {
      if (words.buffer !== memory.buffer) words = new Uint32Array(memory.buffer,Number(ptr),8*n);
      if (events.length !== n) return false;
      for (let i=0;i<n;i++) {
        const e = events[i];
        if (!e || words[4*i] !== e.degree || words[4*i+1] !== e.at+1 ||
            words[4*i+2] !== e.after+1 || words[4*i+3] !== +e.end) return false;
      }
      return true;
    };
    words.fill(0xffff_ffff,4*n,6*n);
    const written = fn.sweep(ptr,length,ptr+16n*length,length,failures);
    if (written !== BigInt(count) || !intact()) return;
    words.fill(0xffff_fffe,6*n);
    const reviewed = fn.review_sweep(ptr,length,ptr+24n*length,length,failures);
    if (reviewed !== written || !intact()) return;
    const cuts: Cut[] = [];
    for (let i=0;i<count;i++) {
      const a = 4*n+2*i, b = 6*n+2*i;
      const index = words[a], action = words[a+1];
      if (index >= n || action > 7 || words[b] !== index || words[b+1] !== action) return;
      cuts.push({index,action});
    }
    return cuts;
  });
}
