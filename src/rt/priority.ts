import { wasm } from './priority.generated';
import { legacyCalculation, rattleOnly } from './execution';
import { receiptWords } from './replayReceipt';
import { queueTopology } from './queuetrace';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('priority', wasm);

// Native admission and replay operate on a single binary64 snapshot.
// Do not collapse an unordered price into a comparison with <=.
export function objectiveSignal(kind: 'replayPrice' | 'heldInput', value: number): boolean {
  const price = kind === 'replayPrice';
  return rt.call(({fn}) => {
    const bit = fn.objective_signal(+price, value);
    if (typeof bit !== 'number' || (bit !== 1 && !Object.is(bit,0)) || fn.review_objective_signal === fn.objective_signal
        || fn.review_objective_signal(+price, value, bit) !== 1) throw new Error('Invalid objective signal');
    return bit === 1;
  }) ?? legacyCalculation('priority.objectiveSignal', () => price ? !(value > 1e-7) : value > 1e-7);
}

// The adapter supplies graph order and column addresses. All arithmetic,
// including the decision to replay a small priority at source precision,
// belongs to the same WASM module as candidate comparison.
export const posting = {
  sum: 0, take: 1, release: 2, unassigned: 3, throughput: 4, deliver: 5, offset: 6,
} as const;
type Posting = typeof posting[keyof typeof posting];

function reviewedValue(a: unknown, b: unknown): number {
  if (typeof a !== 'number' || !Number.isFinite(a) || !Object.is(a, b))
    throw new Error('Invalid objective coefficient');
  return a;
}

export function postCost(kind: Posting, previous: number, x: number, y = 0): number {
  return rt.call(({ fn }) => {
    if (!Number.isInteger(kind) || kind < 0 || kind > posting.offset)
      throw new Error('Unknown objective term');
    independent(fn.cost_post, fn.review_cost_post);
    return reviewedValue(fn.cost_post(kind, previous, x, y), fn.review_cost_post(kind, previous, x, y));
  }) ?? legacyCalculation('priority.postCost', () => {
    switch (kind) {
      case posting.sum: return previous + x;
      case posting.take: return previous - 1e4 / x;
      case posting.release: return previous + 1e4 / x;
      case posting.unassigned: return previous + (1e4 / x) * y;
      case posting.throughput: return previous + 1e-6 * (x + y);
      case posting.deliver: return 1e4 / x;
      case posting.offset: return -1e4 / x;
    }
  });
}

export function priorityAnchor(members: readonly {pri: number}[], baseline?: number): number {
  // Empty groups have no columns and never reach this call.
  const seed = baseline ?? members[0]?.pri;
  const values = members.map(member => member.pri);
  return rt.call(({fn, workspace}) => {
    if (!values.length || !Number.isFinite(seed)) throw new Error('Empty priority group');
    independent(fn.cost_anchor, fn.review_cost_anchor);
    const { ptr, buffer } = workspace(values.length * 8);
    const slot = new Float64Array(buffer, Number(ptr), values.length);
    slot.set(values);
    const count = BigInt(values.length);
    const first = fn.cost_anchor(ptr, count, seed);
    intact(slot, values);
    const second = fn.review_cost_anchor(ptr, count, seed);
    intact(slot, values);
    return reviewedValue(first, second);
  }) ?? legacyCalculation('priority.anchor', () => Math.max(seed, ...values));
}

type Charge = { code: number; unit: number; main: number; stage: number };
export function priorityCharge(
  top: number, priority: number, weight: number, main: number, stage: number,
): Charge {
  return rt.call(({fn}) => {
    independent(fn.cost_member, fn.review_cost_member);
    const issued = fn.cost_member(top, priority, weight, main, stage);
    if (!Array.isArray(issued) || issued.length !== 4) throw new Error('Missing priority charge');
    const [code, unit, total, price] = issued;
    const review = fn.review_cost_member(top, priority, weight, main, stage);
    if (!Array.isArray(review) || review.length !== 4) throw new Error('Missing priority replay');
    return { code: agreed(code, review[0]), unit: reviewedValue(unit, review[1]),
      main: reviewedValue(total, review[2]), stage: reviewedValue(price, review[3]) };
  }) ?? legacyCalculation('priority.charge', () => {
    const gap = top - priority;
    if (gap <= 0) return { code: 0, unit: 0, main, stage };
    const penalty = gap * 0.02 * weight;
    return { code: penalty > 1e-7 ? 1 : 2, unit: gap / 64, main: main + penalty, stage: stage + gap / 64 * weight };
  });
}

// Keep the public objective order. Supply tolerances apply at offsets 3 and 4.
const fields = [
  'breakpointImport', 'demandExcess', 'residualExport', 'fairSupply', 'totalSupply',
  'sourcePriority', 'materialEntities', 'materialActivity', 'reference', 'sinkPriority', 'main',
] as const;
type Objective = Readonly<Record<typeof fields[number], number>>;

// Only a bound can stop on an uncertain first mismatch (3). Treating
// that code as a candidate tie would silently authorize a count tie-break.
function agreed(code: unknown, replay: unknown, bound = false) {
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || code > (bound ? 3 : 2)
      || Object.is(code,-0) || !Object.is(code,replay)) throw new Error('Invalid priority receipt');
  return code;
}
function sign(code: unknown, replay: unknown, bound = false) {
  const value = agreed(code,replay,bound);
  return value === 1 ? -1 : value === 2 ? 1 : 0;
}
function independent(issue: unknown, review: unknown) {
  if (issue === review) throw new Error('Invalid priority receipt');
}
function intactPair(values: Float64Array, serials: BigUint64Array, snapshot: ArrayLike<number>,
  ids: BigUint64Array, left: number, right: number) {
  if (values.length !== snapshot.length || serials.length !== ids.length
      || serials[left] !== ids[left] || serials[right] !== ids[right]) throw new Error('Invalid priority receipt');
  const a = left * fields.length, b = right * fields.length;
  for (let j = 0; j < fields.length; j++) {
    if (!Object.is(values[a+j],snapshot[a+j]) || !Object.is(values[b+j],snapshot[b+j]))
      throw new Error('Invalid priority receipt');
  }
}
function intact(actual: Float64Array, snapshot: ArrayLike<number>, label = 'Invalid priority receipt') {
  if (actual.length !== snapshot.length) throw new Error(label);
  for (let i = 0; i < snapshot.length; i++) if (!Object.is(actual[i],snapshot[i])) throw new Error(label);
}

// Two disjoint binary64 slices. Count tie breakers use the exact comparison
// after the 11 objectives, with no tolerance or accidental supply weighting.
function pack(
  api: KernelApi, left: Objective | undefined, right: Objective | undefined,
  leftCounts?: readonly number[], rightCounts?: readonly number[],
) {
  const count = leftCounts?.length ?? 0;
  if (!Number.isSafeInteger(count) || count < 0) return;
  const length = fields.length + count;
  if (count !== (rightCounts?.length ?? 0) || length * 16 > 0x2000_0000) return undefined;
  const { ptr, buffer } = api.workspace(length * 16);
  const data = new Float64Array(buffer, Number(ptr), length * 2);
  if (left && right) {
    for (let i = 0; i < fields.length; i++) {
      const key = fields[i];
      const a = left[key], b = right[key];
      if (!Number.isFinite(a) || !Number.isFinite(b)) return undefined;
      data[i] = a;
      data[length + i] = b;
    }
  } else {
    // For an unsolved queue entry only readiness and serials are consulted.
    data.fill(0);
  }
  if (leftCounts && rightCounts) {
    for (let i = 0; i < count; i++) {
      const a = leftCounts[i], b = rightCounts[i];
      if (!Number.isInteger(a) || !Number.isInteger(b)) return undefined;
      data[fields.length + i] = a;
      data[length + fields.length + i] = b;
    }
  }
  const n = BigInt(length);
  const snapshot = data.slice();
  return { ptr, n, other: ptr + n * 8n, check: () => intact(data,snapshot) };
}

function comparePair(left: Objective, right: Objective, bound: boolean,
  leftCounts?: readonly number[], rightCounts?: readonly number[]) {
  return rt.call(api => {
    const pair = pack(api, left, right, leftCounts, rightCounts);
    if (!pair) return;
    const { ptr, n, other, check } = pair;
    const args = [ptr,n,other,n,Number(bound)] as const;
    independent(api.fn.order,api.fn.review_order);
    const value = api.fn.order(...args);
    check();
    const replay = api.fn.review_order(...args);
    check();
    return sign(value,replay,bound);
  });
}

export function priorityOrder(left: Objective, right: Objective, bound: boolean): number | undefined {
  if (!left || !right || typeof bound !== 'boolean') return;
  return comparePair(left,right,bound);
}

// Continuous LP scores already include their signs and scales. Check the
// complete pair even when only the three pre-supply stages may decide.
export function supplyFaceOrder(
  left: Objective, right: Objective, prefix = false,
): -1 | 0 | 1 | undefined {
  if (!left || !right || typeof prefix !== 'boolean') return;
  const width = fields.length;
  const snapshot = new Float64Array(2 * width);
  for (let i = 0; i < width; i++) {
    const key = fields[i], a = left[key], b = right[key];
    if (!Number.isFinite(a) || !Number.isFinite(b)) return;
    snapshot[i] = a;
    snapshot[width + i] = b;
  }
  const order = rt.call(({ fn, workspace }) => {
    const { ptr, buffer } = workspace(snapshot.byteLength);
    const values = new Float64Array(buffer, Number(ptr), snapshot.length);
    values.set(snapshot);
    const n = BigInt(width);
    const args = [ptr, n, ptr + 8n * n, n, +prefix] as const;
    independent(fn.supply_face_order, fn.review_supply_face_order);
    const value = fn.supply_face_order(...args);
    intact(values, snapshot);
    const replay = fn.review_supply_face_order(...args);
    intact(values, snapshot);
    return sign(value, replay);
  });
  if (order !== undefined || rattleOnly) return order;
  return legacyCalculation('priority.supplyFaceOrder', () => {
    for (let i = 0; i < (prefix ? 3 : width); i++) {
      if (snapshot[i] < snapshot[width + i]) return -1;
      if (snapshot[i] > snapshot[width + i]) return 1;
    }
    return 0;
  });
}

export function priorityCandidate(
  left: Objective, right: Objective, leftCounts: readonly number[], rightCounts: readonly number[],
): number | undefined {
  if (!left || !right || !leftCounts || !rightCounts) return;
  return comparePair(left,right,false,leftCounts,rightCounts);
}

export function priorityQueue(
  left: Objective | undefined, right: Objective | undefined, leftSerial: number, rightSerial: number,
): number | undefined {
  if ((left !== undefined && !left) || (right !== undefined && !right)
    || !Number.isSafeInteger(leftSerial) || !Number.isSafeInteger(rightSerial)
    || leftSerial < 0 || rightSerial < 0) return undefined;
  return rt.call(api => {
    const pair = pack(api, left, right);
    if (!pair) return;
    const { ptr, n, other, check } = pair;
    const args = [ptr,n,other,n,Number(left !== undefined),Number(right !== undefined),
      BigInt(leftSerial),BigInt(rightSerial)] as const;
    independent(api.fn.queue,api.fn.review_queue);
    const value = api.fn.queue(...args);
    check();
    const replay = api.fn.review_queue(...args);
    check();
    return sign(value,replay);
  });
}

// Comparison-mode oracle for the historical platform sort. Strict
// search enters popPriorityQueue below and never calls this function.
export function sortPriorityQueue<R>(
  nodes: { serial: number; result?: R }[], objectiveOf: (result: R) => Objective,
): true | undefined {
  const n = nodes.length;
  const width = fields.length;
  const bytes = n * (width + 1) * 8;
  if (n < 4 || !rt.enabled || bytes > 0x2000_0000) return undefined;
  return rt.call<true | undefined>(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const serialPtr = ptr + BigInt(n * width * 8);
    let values = new Float64Array(buffer, Number(ptr), n * width);
    let serials = new BigUint64Array(buffer, Number(serialPtr), n);
    const snapshot = new Array<number>(n * width);
    const rows = new Array<{ node: typeof nodes[number]; index: number; serial: number }>(n);
    for (let i = 0; i < n; i++) {
      const node = nodes[i], { serial, result } = node;
      if (result === undefined || !Number.isSafeInteger(serial) || serial < 0) return undefined;
      rows[i] = { node, index: i, serial };
      serials[i] = BigInt(serial);
      const objective = objectiveOf(result);
      for (let j = 0; j < width; j++) {
        const value = objective[fields[j]];
        if (!Number.isFinite(value)) return undefined;
        snapshot[i * width + j] = value;
        values[i * width + j] = value;
      }
    }

    // Tolerance ties need not be transitive. Invoke the same JS Array.sort
    // on the same sequence and only replace the pairwise comparison.
    const count = BigInt(n), length = BigInt(values.length);
    const ids = serials.slice();
    function refresh() {
      const current = api.memory.buffer;
      if (current === values.buffer) return;
      values = new Float64Array(current,Number(ptr),n*width);
      serials = new BigUint64Array(current,Number(serialPtr),n);
    }
    independent(api.fn.queue_at,api.fn.review_queue_at);
    rows.sort((left, right) => {
      const args = [ptr,length,serialPtr,count,left.index,right.index] as const;
      const value = api.fn.queue_at(...args);
      refresh();
      intactPair(values,serials,snapshot,ids,left.index,right.index);
      const replay = api.fn.review_queue_at(...args);
      refresh();
      intactPair(values,serials,snapshot,ids,left.index,right.index);
      return sign(value,replay);
    });
    refresh();
    intact(values,snapshot);
    for (let i = 0; i < n; i++) if (serials[i] !== ids[i]) throw new Error('Invalid priority receipt');
    for (let i = 0; i < n; i++) nodes[i] = rows[i].node;
    return true;
  });
}

// Keep the original rows private until either a full strict order or a
// replay of the engine's actual comparison trace has been accepted. Only
// solved children enter this path. The pending root uses the short queue.
export function popPriorityQueue<T extends { serial: number; result?: unknown }>(
  nodes: T[], objectiveOf: (result: NonNullable<T['result']>) => Objective,
): T | undefined {
  const n = nodes.length, width = fields.length;
  const bytes = n * (width + 1) * 8;
  if (n < 4 || !rt.enabled || bytes + n * 8 > 0x2000_0000) return;
  const source = nodes.slice();
  const snapshot = new Float64Array(n * width);
  const ids = new BigUint64Array(n);
  for (let i = 0; i < n; i++) {
    const { result, serial } = source[i];
    if (result == null || !Number.isSafeInteger(serial) || serial < 0) return;
    ids[i] = BigInt(serial);
    const row = objectiveOf(result);
    for (let j = 0; j < width; j++) {
      const value = row[fields[j]];
      if (!Number.isFinite(value)) return;
      snapshot[width * i + j] = value;
    }
  }
  function invalid(): never { throw new Error('Invalid priority queue receipt'); }
  function commit(order: ArrayLike<number>, head: unknown) {
    if (typeof head !== 'number' || !Object.is(head, order[0] + 1) || nodes.length !== n) invalid();
    const used = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const j = order[i];
      if (j >= n || used[j] || nodes[i] !== source[i]) invalid();
      used[j] = 1;
    }
    for (let i = 1; i < n; i++) nodes[i - 1] = source[order[i]];
    nodes.pop();
    return source[head - 1];
  }
  return rt.call<T | undefined>(api => {
    const count = BigInt(n), length = BigInt(snapshot.length);
    function pack(extra: number) {
      const { ptr, buffer } = api.workspace(bytes + extra);
      const serialPtr = ptr + length * 8n;
      const values = new Float64Array(buffer, Number(ptr), snapshot.length);
      const serials = new BigUint64Array(buffer, Number(serialPtr), n);
      values.set(snapshot);
      serials.set(ids);
      function check() {
        if (api.memory.buffer !== buffer) invalid();
        for (let i = 0; i < snapshot.length; i++) if (!Object.is(values[i], snapshot[i])) invalid();
        for (let i = 0; i < n; i++) if (serials[i] !== ids[i]) invalid();
      }
      return { ptr, serialPtr, out: ptr + BigInt(bytes), buffer, check, values, serials };
    }
    const a = pack(n * 4);
    if (n <= 63 && typeof api.fn.queue_rank === 'function') {
      const order = new Uint32Array(a.buffer, Number(a.out), n);
      order.fill(n);
      const head = api.fn.queue_rank(a.ptr, length, a.serialPtr, count, a.out, count);
      a.check();
      if (!Object.is(head, 0)) {
        // A matching head does not protect the suffix if a verifier
        // modifies the shared array after inspecting it.
        const sealed = order.slice();
        independent(api.fn.queue_rank,api.fn.queue_confirm);
        const reviewed = api.fn.queue_confirm(a.ptr,length,a.serialPtr,count,a.out,count);
        a.check();
        if (!Object.is(reviewed,head)) invalid();
        for (let i=0; i<n; i++) if (sealed[i] !== order[i]) invalid();
        return commit(sealed,head);
      }
    }

    // An unresolved pair can make comparisons non-transitive. The
    // entire order and comparison tape now come from one native plan.
    if (typeof api.fn.queue_accept !== 'function') return;
    const capacity = 1 + n * 192;
    const extra = 4 * (capacity + 2 * n);
    if (bytes + extra > 0x2000_0000) return;
    const b = pack(extra);
    const orderPtr = b.out, inversePtr = orderPtr + 4n * count, logPtr = inversePtr + 4n * count;
    const proposal = new Uint32Array(b.buffer, Number(orderPtr), n);
    const inverse = new Uint32Array(b.buffer, Number(inversePtr), n);
    const log = new Uint32Array(b.buffer, Number(logPtr), capacity);
    const args = [b.ptr,length,b.serialPtr,count,orderPtr,count,inversePtr,count,logPtr,BigInt(capacity)] as const;
    proposal.fill(n);
    inverse.fill(n);
    independent(api.fn.queue_issue,api.fn.queue_reissue);
    independent(api.fn.queue_at,api.fn.review_queue_at);
    independent(api.fn.queue_accept,api.fn.review_queue_accept);
    const first = api.fn.queue_issue(...args);
    b.check();
    if (!Array.isArray(first) || first.length !== 2 || typeof first[1] !== 'number'
        || !Number.isInteger(first[1]) || first[1] <= 0 || first[1] >= capacity || first[1] % 3) invalid();
    const order = Array.from(proposal);
    const trace = Array.from(log.subarray(0,first[1]));
    for (let i = 0; i < n; i++) if (order[i] >= n || inverse[order[i]] !== i) invalid();
    proposal.fill(n);
    inverse.fill(n);
    log.fill(0xffff_ffff,0,trace.length);
    const [head,used] = receiptWords('priority queue plan',2,first,api.fn.queue_reissue(...args));
    if (!head || head !== order[0]+1 || used !== trace.length) invalid();
    function intactPlan() {
      b.check();
      for (let i = 0; i < n; i++) if (proposal[i] !== order[i] || inverse[order[i]] !== i) invalid();
      for (let i = 0; i < trace.length; i++) if (log[i] !== trace[i]) invalid();
    }
    intactPlan();
    for (let j = 0; j < used; j += 3) {
      const l = trace[j], r = trace[j+1];
      if (l >= n || r >= n) invalid();
      const pair = [b.ptr,length,b.serialPtr,count,l,r] as const;
      const value = api.fn.queue_at(...pair);
      intactPair(b.values,b.serials,snapshot,ids,l,r);
      if (agreed(value,api.fn.review_queue_at(...pair)) !== trace[j+2]) invalid();
      intactPair(b.values,b.serials,snapshot,ids,l,r);
    }
    intactPlan();
    const check = [b.ptr,length,b.serialPtr,count,logPtr,BigInt(used),orderPtr,count,inversePtr,count] as const;
    if (api.fn.queue_accept(...check) !== head) invalid();
    intactPlan();
    if (api.fn.review_queue_accept(...check) !== head) invalid();
    intactPlan();
    // A unique topological order is an additional witness. Cycles keep
    // the complete native schedule already checked above.
    const derived = queueTopology(trace, order);
    if (derived === undefined) invalid();
    return derived ? commit(derived.order, derived.head) : commit(order, head);
  });
}

// Recheck the rounded candidate against the value of its exact certificate.
// null is a verified rejection. An absent receipt cannot authorize a candidate.
export function priorityGoal(
  costs: readonly number[], values: readonly number[], goal: number,
): number | null | undefined {
  if (!rt.enabled) return undefined;
  const n = costs.length;
  if (!Number.isSafeInteger(n) || n < 0) return undefined;
  if (values.length !== n || !Number.isFinite(goal)) return null;
  if (n * 16 > 0x2000_0000) return undefined;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(16 * n);
    const input = new Float64Array(buffer, Number(ptr), n * 2);
    for (let i = 0; i < n; i++) {
      const c = costs[i], x = values[i];
      if (!Number.isFinite(c) || !Number.isFinite(x)) return null;
      input[i] = c;
      input[n + i] = x;
    }
    const length = BigInt(n);
    const copy = input.slice();
    const args = [ptr,length,ptr + 8n * length,length,goal] as const;
    independent(api.fn.check_goal,api.fn.review_check_goal);
    const value = api.fn.check_goal(...args);
    intact(input,copy,'Invalid priority goal receipt');
    const replay = api.fn.review_check_goal(...args);
    intact(input,copy,'Invalid priority goal receipt');
    if (typeof value !== 'number' || !(Number.isFinite(value) || value === Infinity) || !Object.is(value,replay))
      throw new Error('Invalid priority goal receipt');
    return value === Infinity ? null : value;
  });
}
