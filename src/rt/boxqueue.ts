import { wasm } from './boxqueue.generated';
import { runtime } from './runtime';

const rt = runtime('boxqueue', wasm);

// Snapshot the three own data words. Holes, getters and an overridden
// iterator must never substitute a different slot after validation.
function command(value: unknown): [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) throw new Error('invalid box queue command');
  const a = Object.getOwnPropertyDescriptor(value, 0)?.value;
  const b = Object.getOwnPropertyDescriptor(value, 1)?.value;
  const c = Object.getOwnPropertyDescriptor(value, 2)?.value;
  if (!word(a) || !word(b) || !word(c)) throw new Error('invalid box queue word');
  return [a,b,c];
}

function word(x: unknown): x is number {
  return typeof x === 'number' && Number.isInteger(x) && x >= 0 && x <= 65537 && !Object.is(x, -0);
}

/**
 * Only slot numbers cross the ABI. Keep each search's exact boxes here, in
 * bottom-to-top order, so even a mid-search trap leaves a complete frontier.
 * Each successful pop may be followed by one push of two children.
 * A caller requiring native receipts can abort before any failed command
 * mutates the frontier or spends an additional node.
 */
export function boxQueue<T>(root: T, limit: number, onUnavailable?: () => never) {
  const stack = [root];
  const supported = Number.isInteger(limit) && limit >= 0 && limit <= 65536;
  let used = 0, canSplit = false;
  let stop: 'depth' | 'budget' | undefined;

  return {
    get nodes() { return used; },
    get frontier(): readonly T[] { return stack; },

    pop(): T | undefined {
      const size = stack.length;
      if (onUnavailable && size > 65537) return onUnavailable();
      const next = supported && rt.enabled ? rt.call(({ fn }) => {
        const step = command(fn.pop_slot(size, used, limit));
        if (fn.accept_pop(size,used,limit,step[0],step[1],step[2]) !== 1)
          throw new Error('invalid box queue pop');
        return step;
      }) : undefined;
      if (!next) {
        if (onUnavailable) return onUnavailable();
        if (size && used < limit) {
          canSplit = true;
          used++;
          return stack.pop();
        }
        canSplit = false;
        stop = size ? 'budget' : 'depth';
        return;
      }
      const [tag, slot, count] = next;
      canSplit = tag === 2;
      if (tag !== 2) {
        stop = tag === 1 ? 'budget' : 'depth';
        return;
      }
      const box = stack[slot];
      stack.length = slot;
      used = count;
      return box;
    },

    push(left: T, right: T, rightFirst: boolean) {
      const size = stack.length;
      // A caller without a live pop receipt has no request to submit.
      // Reject it before leasing the shared runtime. The kernel also
      // checks this token when accepting the returned child slots.
      if (onUnavailable && (!canSplit || size > 65537 || typeof rightFirst !== 'boolean')) return onUnavailable();
      const slots = supported && rt.enabled ? rt.call(({ fn }) => {
        const step = command(fn.child_slots(size, used, limit, +rightFirst));
        if (fn.accept_pair(size,used,limit,+canSplit,+rightFirst,step[0],step[1],step[2]) !== 1)
          throw new Error('invalid child slots');
        return step;
      }) : undefined;
      if (!slots) {
        if (onUnavailable) return onUnavailable();
        canSplit = false;
        if (rightFirst) stack.push(left, right);
        else stack.push(right, left);
        return;
      }
      canSplit = false;
      stack[slots[1]] = left;
      stack[slots[2]] = right;
    },

    // Consult only after the final pop, and only if a bound is unresolved.
    reason(): 'budget' | 'depth' { return stop ?? (stack.length ? 'budget' : 'depth'); },
  };
}
