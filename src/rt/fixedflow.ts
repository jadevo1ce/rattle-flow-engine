import { wasm } from './fixedflow.generated';
import { runtime } from './runtime';

const rt = runtime('fixedflow', wasm);
type Plan = { ports: Uint32Array; totals: Uint8Array };

function valid(groups: Uint32Array, drivers: Uint32Array, tags: Uint32Array) {
  if (!(groups instanceof Uint32Array) || !(drivers instanceof Uint32Array) ||
      !(tags instanceof Uint32Array) || groups.length > 65536 || (drivers.length & 1) ||
      drivers.length > 2 * 262144 || tags.length > 1048576) return false;
  let end = 0;
  for (let g = 0; g < groups.length; g++) {
    const next = groups[g];
    if (next < end) return false;
    end = next;
  }
  if (2 * end !== drivers.length) return false;
  end = 0;
  for (let i = 0; i < drivers.length; i += 2) {
    if (drivers[i] < end || drivers[i + 1] > 3) return false;
    end = drivers[i];
  }
  return end === tags.length;
}

// Recipe tags are local to one driver. 0 is untrusted, 1 is exact zero,
// higher tags identify equal nonzero rates, including their sign.
// This reference is isolated to differential tests and compatibility.
export function exactFixedFlow(groups: Uint32Array, drivers: Uint32Array, tags: Uint32Array): Plan | undefined {
  if (!valid(groups, drivers, tags)) return;
  const ports = new Uint32Array(drivers.length / 2), totals = new Uint8Array(groups.length);
  let d = 0, i = 0;
  for (let g = 0; g < groups.length; g++) {
    let complete = d < groups[g];
    for (; d < groups[g]; d++) {
      const end = drivers[2 * d], status = drivers[2 * d + 1];
      const first = i < end ? tags[i] : 0;
      let trusted = !!first, same = true;
      for (; i < end; i++) {
        if (!tags[i]) trusted = false;
        if (tags[i] !== first) same = false;
      }
      // A free driver only fixes a zero vector. A zero total fixes all
      // its nonnegative shares to zero even when their rates differ.
      const value = !trusted || status === 3 ? 0 : status === 1 ? 1 :
        same && (status === 2 || first === 1) ? first : 0;
      if (!value) complete = false;
      ports[d] = value;
    }
    totals[g] = Number(complete);
  }
  return { ports, totals };
}

function invalid(): never {
  throw new Error('Invalid fixed flow receipt');
}

/** Cumulative port ends by material, then (recipe end, count status)
 * by driver. The planner classifies contributions without rounding. */
export function fixedFlow(groups: Uint32Array, drivers: Uint32Array, tags: Uint32Array): Plan | undefined {
  if (!rt.enabled || !valid(groups, drivers, tags)) return;
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.fixed_flow !== 'function' || typeof fn.review_fixed_flow !== 'function'
      || fn.fixed_flow === fn.review_fixed_flow) invalid();
    const m = groups.length, n = drivers.length / 2, k = tags.length;
    const rates = m + 2 * n, out = rates + k, last = out + n;
    const source = new Uint32Array(out);
    source.set(groups);
    source.set(drivers, m);
    source.set(tags, rates);
    const { ptr } = workspace(4 * last + m || 1);
    const at = (index: number) => ptr + BigInt(4 * index);
    const args = [ptr, BigInt(m), at(m), BigInt(n), at(rates), BigInt(k),
      at(out), BigInt(n), at(last), BigInt(m)] as const;
    const words = () => new Uint32Array(memory.buffer, Number(ptr), last);
    const flags = () => new Uint8Array(memory.buffer, Number(ptr) + 4 * last, m);

    // Every u32 can be a valid label somewhere. Each slot gets a poison
    // distinct from zero, one and its own first recipe tag. The reviewer
    // starts with fresh poisons independent of the writer's response.
    function stage(poison: 2 | 4) {
      const data = words();
      data.set(source);
      for (let d = 0; d < n; d++) {
        const start = d ? source[m + 2 * d - 2] : 0;
        data[out + d] = source[rates + start] === poison ? poison + 1 : poison;
      }
      flags().fill(255);
    }
    function intact() {
      const data = words();
      for (let i = 0; i < out; i++) if (data[i] !== source[i]) invalid();
      return data;
    }

    stage(2);
    if (fn.fixed_flow(...args) !== 1) invalid();
    const ports = intact().slice(out);
    const totals = flags().slice();

    stage(4);
    if (fn.review_fixed_flow(...args) !== 1) invalid();
    const reviewed = intact(), covered = flags();
    for (let i = 0; i < n; i++) if (ports[i] !== reviewed[out + i]) invalid();
    for (let i = 0; i < m; i++) if (totals[i] !== covered[i]) invalid();
    return { ports, totals };
  });
}
