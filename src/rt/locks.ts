import { receiptWord, receiptWords } from './replayReceipt';
import type { LpResult } from '../lp';
import { wasm } from './locks.generated';
import { runtime, type KernelApi } from './runtime';
import { legacyCalculation } from './execution';

export * as control from './stagecontrol';
const rt = runtime('locks', wasm);
const maxBytes = 0x2000_0000;
const slots = {
  breakpointImport: 0, demandExcess: 1, residualExport: 2, fairSupply: 3,
  totalSupply: 4, sourcePriority: 5, materialEntities: 6, materialActivity: 7,
  reference: 8, sinkPriority: 9, main: 10,
} as const;

// A valid discriminant alone is not evidence for this stage. Any bad
// receipt aborts the call before linsolve appends a single equation.
function receipt(ok: boolean, field: string): asserts ok {
  if (!ok) throw new Error('Invalid locks ' + field);
}

function checkValues(data: Float64Array, offset: number, values: ArrayLike<number>): void {
  for (let j = 0; j < values.length; j++) {
    receipt(Object.is(data[offset + j], values[j]), 'input');
  }
}

function checkColumns(data: Uint32Array | Uint8Array, positive: ArrayLike<number>): void {
  for (let j = 0; j < positive.length; j++) receipt(data[j] === positive[j], 'indices');
}

function checkedUnit(n: number, j: number, flat: Float64Array, offset: number): number[] {
  const row = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const x = flat[offset + i];
    receipt(Object.is(x, i === j ? 1 : 0), 'unit row');
    row[i] = x;
  }
  return row;
}

// Slot 10 guards the final reporting lock only. The main LP always runs.
type Stage =
  | { key: 'breakpointImport' | 'sourcePriority' | 'sinkPriority'; cost: readonly number[] }
  | { key: 'demandExcess' | 'materialActivity'; cost: readonly number[]; held: boolean }
  | { key: 'residualExport' | 'fairSupply'; selected: boolean }
  | { key: 'totalSupply'; selected: boolean; breakpoints: boolean }
  | { key: 'materialEntities'; held: boolean; selected: boolean }
  | { key: 'reference'; cost: readonly number[]; selected: boolean }
  | { key: 'main'; cost: readonly number[]; certify: boolean };

function expectedActive(stage: Stage, cost: boolean): boolean {
  switch (stage.key) {
    case 'breakpointImport': case 'sourcePriority': case 'sinkPriority': return cost;
    case 'demandExcess': case 'materialActivity': return stage.held && cost;
    case 'residualExport': case 'fairSupply': return stage.selected;
    case 'totalSupply': return stage.selected || stage.breakpoints;
    case 'materialEntities': return stage.held && stage.selected;
    case 'reference': return stage.selected && cost;
    case 'main': return !stage.certify && cost;
  }
}

export function stageActive(stage: Stage): boolean | undefined {
  return rt.call(api => {
    let hasCost = false;
    if ('cost' in stage) {
      const n = stage.cost.length;
      if (8 * n > maxBytes) return undefined;
      const { ptr, buffer } = api.workspace(8 * n);
      const data = new Float64Array(buffer, Number(ptr), n);
      for (let j = 0; j < n; j++) {
        const x = stage.cost[j];
        if (typeof x !== 'number') return undefined;
        data[j] = x;
      }
      const present = api.fn.has_cost(ptr, BigInt(n));
      checkValues(new Float64Array(api.memory.buffer, Number(ptr), n), 0, stage.cost);
      receiptWord('has_cost',present,api.fn.review_has_cost(ptr,BigInt(n)));
      checkValues(new Float64Array(api.memory.buffer,Number(ptr),n),0,stage.cost);
      hasCost = present === 1;
    }
    const selected = stage.key === 'main' ? stage.certify : 'selected' in stage && stage.selected;
    const args = [slots[stage.key], Number(hasCost), Number('held' in stage && stage.held),
      Number(selected), Number(stage.key === 'totalSupply' && stage.breakpoints)] as const;
    const code = receiptWord('active',api.fn.active(...args),api.fn.review_active(...args));
    return code === 1;
  });
}

// Keep receipt validation separate from permission to choose a stage.
export function requiredStageActive(stage: Stage): boolean {
  return stageActive(stage) ?? legacyCalculation('locks.active', () =>
    expectedActive(stage, 'cost' in stage && stage.cost.some(value => value !== 0)));
}

type StageResult = Pick<LpResult, 'status' | 'x' | 'optimalFaceCertificateComplete'>;

const actions = ['failed', 'pins', 'objective', 'utilization'] as const;
export function stageAction(result: StageResult, fair: boolean) {
  return rt.call(api => {
    const optimal = result.status === 'optimal', primal = !!result.x;
    const complete = result.optimalFaceCertificateComplete === true;
    const args = [Number(optimal), Number(primal), Number(complete), Number(fair)] as const;
    const code = receiptWord('action',api.fn.action(...args),api.fn.review_action(...args));
    return actions[code];
  });
}

export function serialAccepted(trial: StageResult, certify: boolean) {
  return rt.call(api => {
    const optimal = trial.status === 'optimal', complete = trial.optimalFaceCertificateComplete === true;
    const args = [Number(optimal), Number(certify), Number(complete)] as const;
    const code = receiptWord('serial',api.fn.serial(...args),api.fn.review_serial(...args));
    return code === 1;
  });
}

const routes = ['success', 'retry', 'unverified', 'conflict', 'iis'] as const;
export function solveRoute(result: StageResult, state: {
  exact: boolean; disabled: boolean; failed: boolean; unsupported: boolean; fast: boolean;
}) {
  return rt.call(api => {
    const optimal = result.status === 'optimal', primal = !!result.x;
    const args = [Number(state.exact), Number(state.disabled), Number(state.failed),
      Number(optimal), Number(primal), Number(state.unsupported), Number(state.fast)] as const;
    const code = receiptWord('route',api.fn.route(...args),api.fn.review_route(...args));
    return routes[code];
  });
}

type FinalState = {
  exact: boolean; fast: boolean; failed: boolean; ok: boolean; verify: boolean;
  incomplete: boolean; unsupported: boolean; breakpoint: boolean; direct: boolean; balance: boolean;
};

const finalActions = [
  'success', 'retry-numeric', 'retry-fast', 'verification-incomplete',
  'source-balance-unverified', 'source-boundary-unverified', 'conflict', 'iis',
] as const;
type FinalCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
type FinalReply = readonly [ask: 0 | 1 | 2, miss: FinalCode, hit: FinalCode];

function decided(code: FinalCode): FinalReply {
  return [0, code, code];
}

// Only the reference profile needs this decision tree. A failed fast
// or numeric solve already replays with conditioning off, so the old
// additional conditioning-only retry cannot fire.
function expectedFinal(s: FinalState): FinalReply {
  if ((s.failed || !s.ok) && (s.fast || !s.exact)) return decided(s.fast ? 2 : 1);
  if (!s.failed && s.ok && !(s.verify && s.incomplete)) return decided(0);
  const failedLock = s.failed && s.ok;
  if (s.verify) {
    if (s.unsupported || s.breakpoint) return decided(3);
    // Even a missing lock must not suppress the original feasibility check.
    return [s.direct ? 1 : 2, 3, failedLock ? 3 : 6];
  }
  if (failedLock) return decided(3);
  if (s.unsupported) return decided(s.balance ? 4 : 5);
  return decided(7);
}

export function finalPlan(s: FinalState, checkOriginal: () => boolean) {
  const [ask, miss, hit] = rt.call<FinalReply | undefined>(({ fn }) => {
    if (typeof fn.final_plan !== 'function') return;
    const args = [+s.exact,+s.fast,+s.failed,+s.ok,+s.verify,+s.incomplete,+s.unsupported,
      +s.breakpoint,+s.direct,+s.balance] as const;
    const [query, negative, positive] = receiptWords('final_plan',3,fn.final_plan(...args),fn.review_final_plan(...args));
    receipt(query <= 2 && negative < finalActions.length && positive < finalActions.length,'final actions');
    return [query, negative, positive] as FinalReply;
  }) ?? legacyCalculation('locks.finalPlan', () => expectedFinal(s));
  // Run the LP only after leaving the kernel transaction. No fallback
  // may catch a callback failure and spend its budget a second time.
  const proven = ask === 1 || (ask === 2 && checkOriginal() === true);
  return finalActions[proven ? hit : miss];
}

// finalPlan's 'iis' is a request, never a conflict certificate. Each
// returned group is one trial, in insertion order within that group.
export function conflictPlan(
  state: { eligible: boolean; original: boolean; certified: boolean },
  counts: readonly number[], checkOriginal: () => boolean,
): readonly number[] | undefined {
  if (!state || !Array.isArray(counts) || counts.length !== 5 || typeof checkOriginal !== 'function') return;
  const { eligible, original, certified } = state;
  if (typeof eligible !== 'boolean' || typeof original !== 'boolean' || typeof certified !== 'boolean') return;
  const sizes: number[] = [];
  let total = 0;
  for (let group = 0; group < 5; group++) {
    if (!Object.hasOwn(counts, group)) return;
    const count = counts[group];
    if (!Number.isSafeInteger(count) || count < 0 || count > 0xffff_ffff - total) return;
    sizes.push(count);
    total += count;
  }

  const reply = total <= 1_048_576 ? rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.conflict_plan !== 'function') return;
    const { ptr, buffer } = workspace(20 + 4 * total);
    new Uint32Array(buffer, Number(ptr), 5).set(sizes);
    new Uint32Array(buffer, Number(ptr) + 20, total).fill(0xffff_ffff);
    const args = [+eligible,+original,+certified,ptr,5n,ptr+20n,BigInt(total)] as const;
    const code = fn.conflict_plan(...args);
    checkColumns(new Uint32Array(memory.buffer, Number(ptr), 5), sizes);
    const cells = new Uint32Array(memory.buffer, Number(ptr)+20,total);
    const order = Array.from(cells);
    cells.fill(0xffff_ffff);
    receiptWord('conflict_plan',code,fn.review_conflict_plan(...args));
    checkColumns(new Uint32Array(memory.buffer,Number(ptr),5),sizes);
    checkColumns(new Uint32Array(memory.buffer,Number(ptr)+20,total),order);
    receipt(typeof code === 'number' && code <= 2,'conflict plan');
    return { code, order };
  }) : undefined;

  // Recheck the original LP outside the transaction, at most once.
  const authorized = (code: number) => code === 1 || (code === 2 && checkOriginal() === true);
  if (reply) return authorized(reply.code) ? reply.order : undefined;
  return legacyCalculation('locks.conflictPlan', () => {
    if (!authorized(!eligible ? 0 : original && certified ? 1 : 2)) return;
    const order = new Array<number>(total);
    let start = 0;
    for (let group = 0; group < 5; group++) {
      order.fill(group, start, start + sizes[group]);
      start += sizes[group];
    }
    return order;
  });
}

function validColumn(n: number, j: number) {
  return Number.isInteger(j) && j >= 0 && j < n;
}

function unit(api: KernelApi, ptr: bigint, n: number, j: number): number[] {
  new Float64Array(api.memory.buffer, Number(ptr), n).fill(NaN);
  receipt(api.fn.unit_row(ptr, BigInt(n), BigInt(j)) === undefined, 'unit reply');
  return checkedUnit(n, j, new Float64Array(api.memory.buffer, Number(ptr), n), 0);
}

export function unitRow(n: number, j: number) {
  if (!Number.isInteger(n) || n * 8 > maxBytes || !validColumn(n, j)) return undefined;
  return rt.call(api => unit(api, api.workspace(n * 8).ptr, n, j));
}

// Never use the UI threshold subset. The scratch marks cover both previously
// emitted columns and duplicates encountered within this new certificate.
export function certifiedPins(
  n: number, seen: ReadonlySet<number>, result: Pick<LpResult, 'allPositiveReducedCostIndices'>,
): { variable: number; row: number[] }[] | undefined {
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || n * 9 > maxBytes) return undefined;
  const positive = result.allPositiveReducedCostIndices;
  if (!positive?.length) return [];
  return rt.call(api => {
    if (!n || !api.fn.visit || !api.fn.pin_rows) return undefined;
    // Keep queue order across duplicate indices and previous certificates.
    // Reuse a bounded row batch rather than reserving a quadratic matrix.
    const capacity = Math.min(n, positive.length);
    const batch = Math.max(1, Math.min(capacity, Math.floor(262144 / (n * 8))));
    const rowBytes = batch * n * 8;
    const bytes = rowBytes + (positive.length + capacity) * 4 + n;
    if (bytes > maxBytes) return undefined;
    const { ptr, buffer } = api.workspace(bytes);
    const input = ptr + BigInt(rowBytes);
    const fifo = input + BigInt(positive.length * 4);
    const marks = fifo + BigInt(capacity * 4);
    const prior = new Uint8Array(buffer, Number(marks), n);
    prior.fill(0);
    for (const j of seen) {
      if (!validColumn(n, j)) return undefined;
      prior[j] = 1;
    }
    const columns = new Uint32Array(buffer, Number(input), positive.length);
    for (let i = 0; i < positive.length; i++) {
      if (!validColumn(n, positive[i])) return undefined;
      columns[i] = positive[i];
    }
    const size = BigInt(n);
    new Uint32Array(buffer, Number(fifo), capacity).fill(n);
    const args = [input,BigInt(positive.length),marks,size,fifo,BigInt(capacity),0n] as const;
    const initial = prior.slice();
    const length = api.fn.visit(...args);
    receipt(typeof length === 'bigint' && length >= 0n && length <= BigInt(capacity), 'pin count');
    const count = Number(length);
    const readInput = () => new Uint32Array(api.memory.buffer, Number(input), positive.length);
    const readMarks = () => new Uint8Array(api.memory.buffer, Number(marks), n);
    const readFifo = () => new Uint32Array(api.memory.buffer, Number(fifo), count);
    checkColumns(readInput(), positive);
    const fresh = readFifo().slice();
    const tagged = readMarks().slice();
    readMarks().set(initial);
    new Uint32Array(api.memory.buffer,Number(fifo),capacity).fill(n);
    receipt(api.fn.review_visit(...args) === length,'review pin count');
    checkColumns(readInput(),positive);
    checkColumns(readFifo(),fresh);
    checkColumns(readMarks(),tagged);
    const pins = [];
    for (let i = 0; i < count; i += batch) {
      const k = Math.min(batch, count - i);
      new Float64Array(api.memory.buffer, Number(ptr), k * n).fill(0);
      const reply = api.fn.pin_rows(fifo + BigInt(i * 4), BigInt(k), size, ptr, BigInt(k * n));
      receipt(reply === undefined, 'pin reply');
      const scratch = new Float64Array(api.memory.buffer, Number(ptr), k * n);
      for (let j = 0; j < k; j++) {
        const variable = fresh[i + j];
        pins.push({ variable, row: checkedUnit(n, variable, scratch, j * n) });
      }
    }
    // pin_rows takes the FIFO by reference. Do not let a later batch
    // rewrite a previously verified index or change the accepted order.
    if (count) {
      checkColumns(readInput(), positive);
      checkColumns(readFifo(), fresh);
      checkColumns(readMarks(),tagged);
    }
    return pins;
  });
}

// Null means no usable lock. Undefined requests the existing host fallback.
export function objectiveLock(
  costs: readonly number[], values: readonly number[], target: number,
): { row: number[]; rhs: number } | null | undefined {
  const n = costs.length;
  const bytes = (3 * n + 1) * 8;
  if (!rt.enabled || n !== values.length || bytes > maxBytes || !Number.isFinite(target) || target <= 0) {
    return undefined;
  }
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const data = new Float64Array(buffer, Number(ptr), 2 * n);
    for (let j = 0; j < n; j++) {
      const cost = costs[j], value = values[j];
      if (typeof cost !== 'number' || typeof value !== 'number') return undefined;
      data[j] = cost;
      data[n + j] = value;
    }
    const size = BigInt(n), stride = 8n * size;
    const rowPtr = ptr + 2n * stride, rhsPtr = rowPtr + stride;
    new Float64Array(buffer, Number(rowPtr), n + 1).fill(NaN);
    const args = [ptr,size,ptr+stride,size,rowPtr,size,rhsPtr,1n,target] as const;
    const read = () => {
      const view = new Float64Array(api.memory.buffer,Number(ptr),3*n+1);
      checkValues(view,0,costs);
      checkValues(view,n,values);
      return view.subarray(2*n);
    };
    const mode = api.fn.build_lock(...args);
    const first = read().slice();
    read().fill(NaN);
    receiptWord('build_lock',mode,api.fn.review_build_lock(...args));
    checkValues(read(),0,first);
    if (mode === 0) return null;
    receipt((mode === 1 || mode === 2) && Number.isFinite(first[n]),'lock mode');
    return { row: mode === 1 ? Array.from(first.subarray(0,n)) : Array.from(costs), rhs: first[n] };
  });
}

// Only an explicit failure taints variables. A present, empty list is
// distinct from a missing one, for which the hard domain is all suspect.
export function verificationPlan(
  result: Pick<LpResult, 'optimalFaceCertificateComplete' | 'unverifiedVariableIndices' | 'certificateIssues'>,
) {
  return rt.call(api => {
    const failed = result.optimalFaceCertificateComplete === false;
    const listed = result.unverifiedVariableIndices != null, issues = !!result.certificateIssues?.length;
    const args = [Number(failed), Number(listed), Number(issues)] as const;
    const code = receiptWord('verification_plan',api.fn.verification_plan(...args),api.fn.review_verification_plan(...args));
    return { skip: code === 0, all: code >= 3, generic: code === 2 || code === 4 };
  });
}

type Dependencies = (seeds: readonly number[]) => number[] | undefined;

// Each variable is a vertex 0..n-1. Hard row r is vertex n+r. Arc order
// goes by original row index at variables and by original column at rows.
// Filtering row vertices out of the traversal gives the solver's discovery
// order, including any forced zeros explicitly named in the seeds.
export function dependencyGraph(
  hardA: readonly (readonly number[])[], n: number, zeros: ReadonlySet<number>,
): Dependencies | undefined {
  const vertices = n + hardA.length;
  // Each node needs a [start,end) range, FIFO slot, and one seen byte.
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || vertices * 13 > maxBytes) return undefined;
  const graph = rt.call(api => {
    const size = BigInt(n);
    const { ptr, buffer } = api.workspace(n * 10);
    const zeroPtr = ptr + size * 8n, maskPtr = zeroPtr + size;
    let coefficients = new Float64Array(buffer, Number(ptr), n);
    let forced = new Uint8Array(buffer, Number(zeroPtr), n);
    let mask = new Uint8Array(buffer, Number(maskPtr), n);
    forced.fill(0);
    for (const v of zeros) {
      if (!validColumn(n, v)) return undefined;
      forced[v] = 1;
    }
    // Build a compact adjacency table once per hard domain. Reuse it across
    // failed stages and across the individual issues within each certificate.
    const adjacent = Array.from({ length: vertices }, () => [] as number[]);
    let arcCount = 0;
    for (let r = 0; r < hardA.length; r++) {
      const row = hardA[r];
      if (row.length !== n) return undefined;
      for (let v = 0; v < n; v++) {
        const x = row[v];
        if (typeof x !== 'number') return undefined;
        coefficients[v] = x;
      }
      mask.fill(2);
      const args = [ptr,size,zeroPtr,size,maskPtr,size] as const;
      const reply = api.fn.incidence(...args);
      receipt(reply === undefined, 'incidence reply');
      if (coefficients.buffer !== api.memory.buffer) {
        coefficients = new Float64Array(api.memory.buffer, Number(ptr), n);
        forced = new Uint8Array(api.memory.buffer, Number(zeroPtr), n);
        mask = new Uint8Array(api.memory.buffer, Number(maskPtr), n);
      }
      checkValues(coefficients, 0, row);
      for (let v = 0; v < n; v++) receipt(forced[v] === Number(zeros.has(v)), 'forced zero');
      const expected = mask.slice();
      mask.fill(2);
      receipt(api.fn.review_incidence(...args) === undefined && coefficients.buffer === api.memory.buffer,
        'incidence review');
      checkValues(coefficients, 0, row);
      for (let v = 0; v < n; v++) {
        receipt(forced[v] === Number(zeros.has(v)), 'forced zero');
        receipt(mask[v] <= 1 && mask[v] === expected[v], 'incidence mask');
        if (!mask[v]) continue;
        arcCount += 2;
        if (vertices * 13 + arcCount * 4 > maxBytes) return undefined;
        adjacent[v].push(n + r);
        adjacent[n + r].push(v);
      }
    }
    const packed = new Uint32Array(2 * vertices + arcCount);
    let offset = 0;
    for (let v = 0; v < vertices; v++) {
      packed[2 * v] = offset;
      packed.set(adjacent[v], 2 * vertices + offset);
      offset += adjacent[v].length;
      packed[2 * v + 1] = offset;
    }
    return packed;
  });
  if (!graph) return undefined;
  return seeds => {
    const bytes = graph.byteLength + seeds.length * 4 + vertices * 5;
    if (bytes > maxBytes) return undefined;
    return rt.call(api => {
      const { ptr, buffer } = api.workspace(bytes);
      const count = BigInt(vertices);
      const edges = ptr + count * 8n;
      const input = ptr + BigInt(graph.byteLength);
      const fifo = input + BigInt(seeds.length) * 4n;
      const seen = fifo + count * 4n;
      new Uint32Array(buffer, Number(ptr), graph.length).set(graph);
      const source = new Uint32Array(buffer, Number(input), seeds.length);
      for (let i = 0; i < seeds.length; i++) {
        if (!validColumn(n, seeds[i])) return undefined;
        source[i] = seeds[i];
      }
      new Uint8Array(buffer, Number(seen), vertices).fill(0);
      new Uint32Array(buffer, Number(fifo), vertices).fill(vertices);
      const args = [ptr,count,edges,BigInt(graph.length-2*vertices),
        input,BigInt(seeds.length),seen,count,fifo,count] as const;
      const verify = () => {
        checkColumns(new Uint32Array(api.memory.buffer,Number(ptr),graph.length),graph);
        checkColumns(new Uint32Array(api.memory.buffer,Number(input),seeds.length),seeds);
      };
      const end = api.fn.closure(...args);
      receipt(typeof end === 'bigint' && end >= 0n && end <= count, 'closure size');
      verify();
      const queue = new Uint32Array(api.memory.buffer,Number(fifo),Number(end)).slice();
      const marks = new Uint8Array(api.memory.buffer,Number(seen),vertices).slice();
      new Uint8Array(api.memory.buffer,Number(seen),vertices).fill(0);
      new Uint32Array(api.memory.buffer,Number(fifo),vertices).fill(vertices);
      receipt(api.fn.review_closure(...args) === end, 'closure size');
      verify();
      checkColumns(new Uint8Array(api.memory.buffer,Number(seen),vertices),marks);
      checkColumns(new Uint32Array(api.memory.buffer,Number(fifo),Number(end)),queue);
      const affected: number[] = [];
      for (const vertex of queue) if (vertex < n) affected.push(vertex);
      return affected;
    });
  };
}

type SourceGroup = { indices: readonly number[]; value: number };
type HardQuery = (q: readonly number[]) => { value?: number; unverified: boolean } | undefined;

// Each query runs on a complete partition of the original LP columns.
// Contiguous recipe runs follow the order used to assemble the scales.
// Unpinned gaps have no count entry. A reordered or overlapping driver
// layout uses the general host path, never an inferred group total.
export function hardQueries(
  n: number, groups: readonly SourceGroup[], zeros: ReadonlySet<number>, unverified: ReadonlySet<number>,
): HardQuery | undefined {
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || n * 9 + groups.length * 8 + 8 > maxBytes) {
    return undefined;
  }
  const spans: number[] = [];
  const counts = new Float64Array(groups.length);
  let cursor = 0;
  for (let id = 0; id < groups.length; id++) {
    const { indices, value } = groups[id];
    if (!indices.length) continue;
    const start = indices[0], end = start + indices.length;
    if (!Number.isInteger(start) || start < cursor || end > n || !Number.isFinite(value) || value < 0) {
      return undefined;
    }
    for (let j = 0; j < indices.length; j++) {
      if (indices[j] !== start + j) return undefined;
    }
    if (cursor < start) spans.push(cursor, start, groups.length);
    spans.push(start, end, id);
    counts[id] = value;
    cursor = end;
  }
  if (cursor < n) spans.push(cursor, n, groups.length);
  const bytes = 8 + n * 9 + counts.byteLength + spans.length * 4;
  if (bytes > maxBytes) return undefined;
  const ranges = Uint32Array.from(spans);
  const flags = new Uint8Array(n);
  for (const index of zeros) {
    if (!validColumn(n, index)) return undefined;
    flags[index] = 1;
  }
  for (const index of unverified) {
    if (!validColumn(n, index)) return undefined;
    flags[index] |= 2;
  }
  return q => {
    if (q.length !== n) return undefined;
    return rt.call(api => {
      if (!api.fn.quantity) return undefined;
      const { ptr, buffer } = api.workspace(bytes);
      const length = BigInt(n);
      const source = ptr + 8n, totals = source + length * 8n;
      const table = totals + BigInt(counts.byteLength), marks = table + BigInt(ranges.byteLength);
      const query = new Float64Array(buffer, Number(source), n);
      for (let i = 0; i < n; i++) {
        if (typeof q[i] !== 'number') return undefined;
        query[i] = q[i];
      }
      // Use two distinct poisons so an unwritten total cannot pass.
      new Float64Array(buffer, Number(ptr), 1)[0] = NaN;
      new Float64Array(buffer, Number(totals), counts.length).set(counts);
      new Uint32Array(buffer, Number(table), ranges.length).set(ranges);
      new Uint8Array(buffer, Number(marks), n).set(flags);
      const args = [source,length,marks,length,totals,BigInt(counts.length),
        table,BigInt(ranges.length/3),ptr,1n] as const;
      const read = () => {
        const memory = api.memory.buffer;
        const data = new Float64Array(memory,Number(ptr),1+n+counts.length);
        checkValues(data,1,q);
        checkValues(data,1+n,counts);
        checkColumns(new Uint32Array(memory,Number(table),ranges.length),ranges);
        checkColumns(new Uint8Array(memory,Number(marks),n),flags);
        return data;
      };
      const mode = api.fn.quantity(...args);
      const data = read(), value = data[0];
      data[0] = 0;
      receiptWord('quantity',mode,api.fn.review_quantity(...args));
      receipt(Object.is(read()[0],value), 'quantity total');
      return mode === 1 ? { value, unverified: false } : { unverified: mode === 2 };
    });
  };
}

// Preserve concrete certificate issues when range verification also failed.
export function verificationReport(allFixed: boolean, hasIssues: boolean, pendingRange: boolean) {
  return rt.call(api => {
    if (!api.fn.report) return undefined;
    const args = [Number(allFixed), Number(hasIssues), Number(pendingRange)] as const;
    const code = receiptWord('report',api.fn.report(...args),api.fn.review_report(...args));
    return { determined: code === 0, complete: code < 2, rangeIssue: code === 3 };
  });
}

type StageCommit = {
  pins: { variable: number; row: number[] }[];
  mixed: boolean;
  lock?: { row: number[]; rhs: number };
};

function stageVector(values: readonly number[], n: number) {
  if (!Array.isArray(values) || values.length !== n) return false;
  for (let j = 0; j < n; j++) {
    if (!Object.hasOwn(values, j) || typeof values[j] !== 'number') return false;
  }
  return true;
}

// A failed required LP returns null. A declined batch returns undefined so
// the caller can finish this same result, without repeating the solve.
// No row, pin or mark is published until the whole receipt has been checked.
export function stageCommit(
  objective: number[], result: LpResult, seen: ReadonlySet<number>,
  utilization: number | undefined, mixed: boolean, target: number,
): StageCommit | null | undefined {
  if (!rt.enabled || !Array.isArray(objective) || !result || result.partialDomainInfeasible
    || typeof mixed !== 'boolean' || !Number.isFinite(target) || target <= 0) return;
  const { x, allPositiveReducedCostIndices: positive = [], optimalFaceCertificateComplete: complete } = result;
  if (complete !== undefined && complete !== true) return;
  const n = objective.length;
  if (n < 1 || n > 192 || !Array.isArray(positive) || positive.length > 192
    || !seen || !Number.isInteger(seen.size) || seen.size < 0 || seen.size > n
    || typeof seen[Symbol.iterator] !== 'function'
    || (utilization !== undefined && !validColumn(n, utilization))) return;
  const p = positive.length, capacity = Math.min(n, p), cells = capacity * n;
  if (cells > 32768 || !stageVector(objective, n) || (x !== undefined && !stageVector(x, n))) return;
  const optimal = result.status === 'optimal';
  if (!optimal && result.status !== 'infeasible' && result.status !== 'unbounded') return;
  if (optimal && x && !mixed && !complete && utilization !== undefined && !Number.isFinite(x[utilization])) return;
  const flags = Number(optimal) + 2 * Number(!!x) + 4 * Number(complete === true) + 8 * Number(mixed);
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.stage_commit !== 'function') return;
    // Scalar slices first to keep every address aligned, then column IDs
    // and the output queue, then one seen byte per coordinate.
    const scalars = cells + 3 * n + 1, words = p + capacity;
    const { ptr, buffer } = workspace(8 * scalars + 4 * words + n);
    const costPtr = ptr + BigInt(8 * cells), width = BigInt(n), stride = 8n * width;
    const idsPtr = ptr + BigInt(8 * scalars), marksPtr = idsPtr + BigInt(4 * words);
    let data = new Float64Array(buffer, Number(ptr), scalars);
    let ids = new Uint32Array(buffer, Number(idsPtr), words);
    let marks = new Uint8Array(buffer, Number(marksPtr), n);
    marks.fill(0);
    for (const j of seen) {
      if (!validColumn(n, j)) return;
      marks[j] = 1;
    }
    for (let i = 0; i < p; i++) {
      if (!Object.hasOwn(positive, i)) return;
      const j = positive[i];
      if (!validColumn(n, j)) return;
      ids[i] = j;
    }
    ids.fill(0xffff_ffff, p);
    data.fill(0, 0, cells);
    data.set(objective, cells);
    if (x) data.set(x, cells + n);
    else data.fill(0, cells + n, cells + 2 * n);
    data.fill(NaN, cells + 2 * n);
    const args = [flags, BigInt(utilization ?? n), idsPtr, BigInt(p), marksPtr, width,
      idsPtr + BigInt(4 * p), BigInt(capacity), ptr, BigInt(cells), costPtr, width,
      costPtr + stride, width, costPtr + 2n * stride, width, costPtr + 3n * stride, 1n, target] as const;
    const prior = marks.slice();
    const out = fn.stage_commit(...args);
    receipt(Array.isArray(out) && out.length === 2 && Object.hasOwn(out, 0) && Object.hasOwn(out, 1), 'stage tuple');
    const tail = out[0], length = out[1];
    receipt(typeof tail === 'number' && Number.isInteger(tail) && tail >= 1 && tail <= 7, 'stage action');
    receipt(typeof length === 'bigint' && length >= 0n && length <= BigInt(capacity), 'stage count');
    if (memory.buffer !== buffer) {
      data = new Float64Array(memory.buffer, Number(ptr), scalars);
      ids = new Uint32Array(memory.buffer, Number(idsPtr), words);
      marks = new Uint8Array(memory.buffer, Number(marksPtr), n);
    }
    checkValues(data, cells, objective);
    if (x) checkValues(data, cells + n, x);
    else for (let j = 0; j < n; j++) receipt(Object.is(data[cells + n + j], 0), 'stage padding');
    checkColumns(ids.subarray(0, p), positive);
    const count = Number(length), fifo = ids.subarray(p);
    // Pin order, untouched tails and numeric locks are all part of the
    // command. Replay from the pre-commit marks, including repeated IDs.
    const snapshot = data.slice(), indices = ids.slice(), tagged = marks.slice();
    marks.set(prior);
    ids.fill(0xffff_ffff,p);
    data.fill(0,0,cells);
    data.fill(NaN,cells+2*n);
    const check = fn.review_stage_commit(...args);
    receipt(Array.isArray(check) && check.length === 2 && check[0] === tail && check[1] === length
      && memory.buffer === data.buffer,'stage replay');
    checkColumns(ids,indices);
    checkColumns(marks,tagged);
    checkValues(data,0,snapshot);
    if (tail === 1) return null;
    receipt(!!x,'stage point');
    const pins = [];
    for (let i = 0; i < count; i++) {
      const variable = fifo[i];
      pins.push({ variable, row: checkedUnit(n,variable,data,i*n) });
    }
    if (tail === 2 || tail === 3 || tail === 7) return { pins, mixed: tail === 3 };
    const row = data.subarray(cells+2*n,scalars-1), rhs = data[scalars-1];
    receipt(Number.isFinite(rhs),'stage RHS');
    if (tail === 4) {
      receipt(utilization !== undefined && Object.is(rhs,x[utilization]),'stage utilization');
      return { pins, mixed, lock: { row: checkedUnit(n,utilization,row,0), rhs } };
    }
    return { pins, mixed, lock: { row: tail === 5 ? Array.from(row) : Array.from(objective), rhs } };
  });
}

export * as ranges from './rangecontrol';
