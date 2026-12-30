import { wasm } from './phaseplan.generated';
import { receiptWord } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';
import { legacyCalculation } from './execution';

const rt = runtime('phaseplan', wasm, 65536, 'cleanup', 'review_cleanup');

/** Finish the numeric Phase I cleanup in one pass. Both independent
 * instances receive the same uncommitted tableau. Only after comparing
 * every output, including the RHS and signed zeros, publish the exchanges.
 * A decline leaves the scalar Rattle path its original input. */
export function cleanupPhaseOne(T: number[][], b: number[], basis: number[], n: number): true | undefined {
  const m = T.length, total = m + n, width = total + 1;
  const cells = m * width, bytes = cells * 8 + total * 4;
  if (!rt.enabled || !Number.isInteger(n) || n < 0 || b.length !== m || basis.length !== m
      || 2 * bytes > 0x2000_0000 || b === basis || Object.isFrozen(b) || Object.isFrozen(basis)) return;
  const rows = new Set([b, basis]);
  for (let i = 0; i < m; i++) {
    const id = basis[i], row = T[i];
    if (!Number.isInteger(id) || id < 0 || id >= total || typeof b[i] !== 'number'
        || !Array.isArray(row) || row.length !== total || Object.isFrozen(row) || rows.has(row)) return;
    for (let j = 0; j < total; j++) if (typeof row[j] !== 'number') return;
    rows.add(row);
  }
  const main = rt.isolated('dedicated', 'cleanup');
  const review = rt.isolated('dedicated', 'review_cleanup');
  if (!main?.enabled || !review?.enabled) return;
  function stage(api: KernelApi, replay: boolean) {
    const { ptr, buffer } = api.workspace(bytes);
    const indices = ptr + BigInt(cells * 8);
    const data = new Float64Array(buffer, Number(ptr), cells);
    const ids = new Uint32Array(buffer, Number(indices), total);
    for (let i = 0; i < m; i++) {
      data.set(T[i], i * width);
      data[i * width + total] = b[i];
    }
    ids.set(basis);
    // A missed scratch write must not match the other instance by chance.
    ids.fill(replay ? 0xffff_fffe : 0xffff_ffff, m);
    const args = [ptr, BigInt(cells), indices, BigInt(m), indices + BigInt(m * 4),
      BigInt(n), BigInt(width)] as const;
    const status = replay ? api.fn.review_cleanup(...args) : api.fn.cleanup(...args);
    if (status !== 1 || api.memory.buffer !== buffer) throw new Error('Invalid Phase I cleanup status');
    return { data, ids };
  }
  return main.call(api => {
    const result = stage(api, false);
    return review.call(check => {
      const replay = stage(check, true);
      if (api.memory === check.memory || api.memory.buffer !== result.data.buffer) return;
      for (let j = 0; j < total; j++) {
        if (result.ids[j] !== replay.ids[j] || (j < m ? result.ids[j] >= total : result.ids[j] > 1)) {
          throw new Error('Invalid Phase I cleanup basis');
        }
      }
      for (let k = 0; k < cells; k++) {
        if (!Object.is(result.data[k], replay.data[k])) throw new Error('Invalid Phase I cleanup tableau');
      }
      for (let i = 0; i < m; i++) {
        const offset = i * width;
        for (let j = 0; j < total; j++) T[i][j] = result.data[offset + j];
        b[i] = result.data[offset + total];
        basis[i] = result.ids[i];
      }
      return true as const;
    });
  });
}

// Bit positions coincide with locks.stageActive. The final reporting lock
// has no bit here because the main solve itself is unconditional.
const stages = [
  'breakpointImport', 'demandExcess', 'residualExport', 'fairSupply', 'totalSupply',
  'sourcePriority', 'materialEntities', 'materialActivity', 'reference', 'sinkPriority',
] as const;
type Stage = typeof stages[number];
type Costs = Record<Stage, number[] | undefined>;
const serial = 10, main = 11, failedFlag = 16;

function dispatch(
  mask: number, cursor: number, failed: boolean, passed: boolean, settled: boolean, verified: boolean,
): number {
  // Only compatibility mode can resume a rejected command. Never repeat
  // earlier callbacks, which have already committed their charges.
  return rt.call(({ fn }) => {
    const args = [mask,cursor,Number(failed),Number(passed),Number(settled),Number(verified)] as const;
    const code = receiptWord('phase command',fn.dispatch(...args),fn.review_dispatch(...args));
    if (code >= 2 * failedFlag || code % failedFlag > main || code % failedFlag < cursor)
      throw new Error('Invalid phase command');
    return code;
  }) ?? legacyCalculation('phaseplan.dispatch', () => {
    const flag = failed || (cursor > 0 && cursor <= serial && !passed) ? failedFlag : 0;
    let slot = cursor;
    while (slot < serial && !(mask & (1 << slot))) slot++;
    if (slot === serial && !(settled && verified)) slot = main;
    return flag + slot;
  });
}

/** Solve the enabled lexicographic objectives in order. Callbacks own the
 * mutable LP and run outside the Wasm runtime. Each successful stage installs
 * its locks before the next command sees the resulting verification state.
 */
export function runPhasePlan<T>(costs: Costs, operations: {
  required: (cost: number[], stage: Stage) => boolean;
  settled: boolean;
  verified: () => boolean;
  serial: () => void;
  main: () => T;
  // Optional original-domain certificate, usable only after a failed
  // required stage. A numerical failure alone never ends the sequence.
  excluded?: () => T | undefined;
}): { result: T; failed: boolean } {
  let mask = 0;
  for (let i = 0; i < stages.length; i++) if (costs[stages[i]]) mask |= 1 << i;
  let cursor = 0, failed = false, passed = true;
  for (;;) {
    const code = dispatch(mask, cursor, failed, passed, operations.settled, operations.verified());
    const slot = code % failedFlag;
    failed = code >= failedFlag;
    if (slot === main) return { result: operations.main(), failed };
    if (slot === serial) {
      operations.serial();
      passed = true;
    } else {
      const stage = stages[slot];
      passed = operations.required(costs[stage]!, stage);
      if (!passed && operations.excluded) {
        const proof = operations.excluded();
        if (proof !== undefined) return {result:proof, failed:true};
      }
    }
    cursor = slot + 1;
  }
}

export function serialPlanEnabled() { return rt.enabled; }

/** Each gross pair shares one tag. Keep the original binary64 words,
 * including signed zero, until both classification and review are done.
 */
export function serialPorts(raw: readonly number[], tags: readonly number[]): Uint32Array | undefined {
  if (!rt.enabled || !Array.isArray(raw) || !Array.isArray(tags)) return;
  const n = tags.length;
  if (raw.length !== 2 * n) return;
  if (!n) return new Uint32Array(0);
  const input = new Uint32Array(5 * n);
  const pairs = new Float64Array(input.buffer, 0, 2 * n);
  for (let i = 0; i < 2 * n; i++) {
    const x = raw[i];
    if (!Number.isFinite(x) || x < 0) return;
    pairs[i] = x;
  }
  for (let i = 0; i < n; i++) {
    const tag = tags[i];
    if (!Number.isInteger(tag) || tag < 0 || tag > 255) return;
    input[4 * n + i] = tag;
  }
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(24 * n);
    const packet = new Uint32Array(buffer, Number(ptr), 6 * n);
    packet.set(input);
    packet.fill(0xffff_ffff, input.length);
    const count = BigInt(n);
    const args = [ptr, count, ptr + BigInt(16 * n), count, ptr + BigInt(20 * n), count] as const;
    const response = () => {
      const data = new Uint32Array(memory.buffer, Number(ptr), 6 * n);
      for (let i = 0; i < input.length; i++) if (data[i] !== input[i]) throw new Error('Invalid serial port input');
      return data.subarray(input.length);
    };
    if (fn.serial_ports(...args) !== 1) throw new Error('Invalid serial port status');
    const masks = response().slice();
    if (fn.review_serial_ports(...args) !== 1) throw new Error('Invalid serial port review');
    const checked = response();
    for (let i = 0; i < n; i++) {
      if (masks[i] > 15 || masks[i] !== checked[i]) throw new Error('Invalid serial port receipt');
    }
    return masks;
  });
}

/** Edges are flat (driver, material, flags) triples. The two output
 * words per driver index the original edges, plus one, or are both zero.
 */
export function serialPlan(
  eligible: readonly number[], prices: readonly number[], edges: readonly number[],
): Uint32Array | undefined {
  if (!rt.enabled || !Array.isArray(eligible) || !Array.isArray(prices) || !Array.isArray(edges)) return;
  const d = eligible.length, m = prices.length, n = edges.length;
  if (d > 192 || m > 512 || n > 3 * 8192 || n % 3) return;
  const input = new Uint32Array(d + m + n);
  let cursor = 0;
  function put(source: readonly number[], i: number, limit: number) {
    if (!Object.hasOwn(source, i)) return false;
    const value = source[i];
    if (!Number.isInteger(value) || value < 0 || value >= limit) return false;
    input[cursor++] = value;
    return true;
  }
  for (let i = 0; i < d; i++) if (!put(eligible, i, 2)) return;
  for (let i = 0; i < m; i++) if (!put(prices, i, 0x1_0000_0000)) return;
  for (let i = 0; i < n; i += 3) {
    if (!put(edges, i, d) || !put(edges, i + 1, m) || !put(edges, i + 2, 8)) return;
  }
  return rt.call(({ fn, workspace, memory }) => {
    if (typeof fn.serial_spill !== 'function') return;
    const size = input.length + 2 * d;
    const { ptr, buffer } = workspace(4 * size);
    const data = new Uint32Array(buffer, Number(ptr), size);
    data.set(input);
    data.fill(0xffff_ffff, input.length);
    const at = (i: number) => ptr + BigInt(4 * i);
    const args = [ptr,BigInt(d),at(d),BigInt(m),at(d+m),BigInt(n/3),at(input.length),BigInt(d)] as const;
    const response = () => {
      const packet = new Uint32Array(memory.buffer,Number(ptr),size);
      for (let i = 0; i < input.length; i++) if (packet[i] !== input[i]) throw new Error('Invalid serial input');
      return packet.subarray(input.length);
    };
    const code = fn.serial_spill(...args);
    const output = response();
    if (Object.is(code,0)) return;
    if (code !== 1) throw new Error('Invalid serial status');
    const order = output.slice();
    output.fill(0xffff_ffff);
    if (fn.review_serial_spill(...args) !== 1) throw new Error('Invalid serial replay');
    const replay = response();
    for (let i=0;i<order.length;i++)
      if (order[i] > n/3 || order[i] !== replay[i]) throw new Error('Invalid serial candidates');
    return order;
  });
}
