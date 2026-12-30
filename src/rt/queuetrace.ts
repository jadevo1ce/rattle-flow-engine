import { wasm } from './queuetrace.generated';
import { runtime } from './runtime';

const rt = runtime('queuetrace', wasm);
function invalid(): never { throw new Error('Invalid queue topology receipt'); }

type Selection = { head: number; order: Uint32Array };

// Decode only a linear extension forced by the original comparisons.
// null preserves the verified engine path. A malformed positive receipt
// is rejected before touching the frontier.
export function queueTopology(trace: readonly number[], order: readonly number[]): Selection | null | undefined {
  const n = order.length, m = trace.length / 3;
  if (n < 4 || n > 16384 || !Number.isInteger(m) || m < n - 1 || m > 262144) return null;
  return rt.call<Selection | null>(({ fn, workspace, memory }) => {
    if (typeof fn.queue_topology !== 'function') return null;
    const space = 2 * n + m;
    const { ptr, buffer } = workspace(4 * (trace.length + n + space));
    const count = BigInt(n), words = BigInt(trace.length);
    const out = ptr + 4n * words, scratch = out + 4n * count;
    const log = new Uint32Array(buffer, Number(ptr), trace.length);
    const schedule = new Uint32Array(buffer, Number(out), n);
    log.set(trace);
    schedule.fill(n);
    const head = fn.queue_topology(ptr, words, out, count, scratch, BigInt(space));
    if (memory.buffer !== buffer) invalid();
    for (let i = 0; i < trace.length; i++) if (log[i] !== trace[i]) invalid();
    if (Object.is(head, 0)) return null;
    if (typeof head !== 'number' || !Object.is(head, schedule[0] + 1)) invalid();
    const selected = schedule.slice();
    const validation = fn.queue_validate(ptr,words,out,count,scratch,BigInt(space));
    if (memory.buffer !== buffer || !Object.is(head,validation)) invalid();
    for (let i = 0; i < trace.length; i++) if (log[i] !== trace[i]) invalid();
    let same = true;
    for (let i = 0; i < n; i++) {
      if (selected[i] !== schedule[i]) invalid();
      if (selected[i] !== order[i]) same = false;
    }
    return same ? { head, order: selected } : null;
  });
}
