// Each instance belongs to the current JS realm (main thread or solver Worker).
// The only mutable shared data between calls is the raw staging allocation.
// A caller owns that memory for one synchronous call, never across callbacks.
import { flowKernelEnabled } from '../flow-kernel';
import { wasmBytes } from '../wasm-bytes';
import { isLegacySolveBlocked, scopeToken, withSolverScope } from './execution';

type Word = number | bigint;
export interface KernelApi {
  readonly fn: Readonly<Record<string, (...args: Word[]) => Word | void | Word[]>>;
  readonly memory: WebAssembly.Memory;
  workspace(bytes: number): { ptr: bigint; buffer: ArrayBuffer };
}
type Counter = { calls: number; completed: number; failures: number; peakBytes: number; reason?: string };
const metrics = new Map<string, Counter>();
let failures = 0;
export function kernelFailureEpoch() { return failures; }
export const runtimeStats = (): Record<string, Counter> =>
  Object.fromEntries(Array.from(metrics, ([name, counter]) => [name, { ...counter }]));

function trap(): never { throw new Error('Rattle runtime trap'); }
const byteLimit = 0x2000_0000;
// Several dedicated Workers can share a renderer's finite address space.
// A late peer may be unable to allocate even its first instance if a warm
// sibling holds every reservation. Bound retention before that point.
// These limits affect idle workspaces only, never nested calls or budgets.
type Slot = { api?: KernelApi; active: boolean; lastUse: number };
const residents = 'WorkerGlobalScope' in globalThis ? new Set<Slot>() : undefined;
const soloLimit = 84, sharedLimit = 28;
let stamp = 0;
let constrained = false;
let maxIdle = sharedLimit;

// The common warm path writes only a timestamp. A cold load scans at
// most the retained slots plus currently active calls. A retired endpoint
// keeps its compiled code, counters and failure latch.
function retireOldest() {
  if (!residents) return;
  let oldest: Slot | undefined;
  for (const slot of residents) {
    if (!slot.active && (!oldest || slot.lastUse < oldest.lastUse)) oldest = slot;
  }
  if (oldest) {
    residents.delete(oldest);
    oldest.api = undefined;
  }
}

// An application may announce other Workers sharing the renderer. Retire
// idle instances only. Active calls are pinned until their finally blocks.
export function shareWorkerCache() {
  if (!residents) return;
  maxIdle = Math.min(maxIdle, sharedLimit);
  constrained = true;
  for (const slot of residents) {
    if (slot.active) residents.delete(slot);
    else if (residents.size > maxIdle) {
      residents.delete(slot);
      slot.api = undefined;
    }
  }
}

function instantiate(module: WebAssembly.Module) {
  const imports = { rattle: { abort: trap, trap, remainder: trap } };
  try {
    return new WebAssembly.Instance(module, imports);
  } catch (error) {
    // V8 reports a reservation failure before any kernel code runs. The
    // embedded modules have no start section. Never retry another error,
    // an allocation inside workspace(), or an operation already entered.
    if (!residents || !(error instanceof RangeError)
        || !error.message.includes('Cannot allocate Wasm memory')) throw error;
    // A cold load may already have retired one idle slot.
    maxIdle = !constrained && residents.size >= soloLimit - 1 ? 64 : 16;
    constrained = true;
    for (const slot of residents) if (!slot.active) slot.api = undefined;
    residents.clear();
    return new WebAssembly.Instance(module, imports);
  }
}

function release(slot: Slot) {
  // When constrained, active slots are removed on entry. The Set contains
  // only idle instances in order of most recent completion.
  if (!residents || !slot.api) return;
  residents.add(slot);
  if (residents.size > maxIdle) {
    const oldest = residents.values().next().value!;
    residents.delete(oldest);
    oldest.api = undefined;
  }
}

function load(module: WebAssembly.Module, stats: Counter, firstCapacity: number, only?: string): KernelApi {
  if (!Number.isSafeInteger(firstCapacity) || firstCapacity < 65536
    || firstCapacity > byteLimit || firstCapacity % 8) trap();
  const { exports } = instantiate(module);
  const memory = exports.memory;
  const map = exports.rattle_map;
  if (!(memory instanceof WebAssembly.Memory) || typeof map !== 'function') trap();
  let ptr = 0n, capacity = 0;
  const fn = Object.fromEntries(Object.entries(exports).filter(([key, f]) =>
    (!only || key === only) && typeof f === 'function')) as KernelApi['fn'];
  return {
    memory, fn,
    workspace(bytes) {
      if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > byteLimit) trap();
      if (!ptr || capacity < bytes) {
        // Grow by whole blocks. A padded row may cross a power of two in
        // bytes without needing twice as many rows.
        capacity ||= firstCapacity;
        while (capacity < bytes) capacity = Math.min(byteLimit, 2 * capacity);
        ptr = map(BigInt(capacity));
        if (typeof ptr !== 'bigint' || ptr <= 0n || ptr % 8n
          || ptr + BigInt(capacity) > BigInt(memory.buffer.byteLength)) trap();
        stats.peakBytes = Math.max(capacity, stats.peakBytes);
      }
      return { ptr, buffer: memory.buffer };
    },
  };
}

// Optional exports can have private lazy instances. Each owns its memory
// and its failure latch even if its idle workspace has to be retired.
export function runtime(name: string, wasm: string, firstCapacity = 65536, ...isolatedExports: string[]) {
  const primary = endpoint(name, wasm, firstCapacity);
  let isolated: Map<string, typeof primary> | undefined;
  // Dedicated exports are available immediately. Recovery requires a primary failure.
  // Each auxiliary instance exposes exactly one declared export. Two
  // independent hints must never share a workspace or latch one another.
  return Object.assign(primary, { isolated(mode: 'recovery' | 'dedicated' = 'recovery', key = isolatedExports[0]) {
    if (!key || !isolatedExports.includes(key) || (mode === 'dedicated' ? !primary.enabled : !primary.failed)) return;
    const current = isolated?.get(key);
    if (current) return current;
    const opened = endpoint(name + '.' + key, wasm, firstCapacity, key);
    (isolated ??= new Map()).set(key, opened);
    return opened;
  } });
}

// Optional proofs share immutable modules with the main solve, never
// scratch memory or failure latches. A nested independent solve has its
// own token. Returning from that solve restores the caller's domain.
type Auxiliary = 'repair' | 'thermal' | 'order';
let auxiliary: { token: symbol; kind: Auxiliary } | undefined;

function withAuxiliaryKernels<T>(kind: Auxiliary, work: () => T): T {
  return withSolverScope(() => {
    const token = scopeToken();
    if (!token) return work();
    const prior = auxiliary;
    auxiliary = { token, kind };
    try { return work(); } finally { auxiliary = prior; }
  });
}

export function withRepairKernels<T>(work: () => T): T {
  return withAuxiliaryKernels('repair', work);
}

export function withThermalKernels<T>(work: () => T): T {
  return withAuxiliaryKernels('thermal', work);
}

// Optional projection arithmetic must not latch failures in the main
// solve, an independent diagnosis or a thermal reconstruction.
export function withOrderKernels<T>(work: () => T): T {
  return withAuxiliaryKernels('order', work);
}

export function kernelDomain(): Auxiliary | undefined {
  return auxiliary && auxiliary.token === scopeToken() ? auxiliary.kind : undefined;
}

// Hold the host snapshot for as long as its owning Wasm instance can be
// active. Select the scratch once, inside the matching call. Different
// scopes can interleave synchronously, so they cannot share a buffer.
export function kernelScratch<T extends object>(make: () => T): () => T {
  let main: T | undefined, repair: T | undefined, thermal: T | undefined, order: T | undefined;
  return () => {
    switch (kernelDomain()) {
      case 'repair': return repair ??= make();
      case 'thermal': return thermal ??= make();
      case 'order': return order ??= make();
      default: return main ??= make();
    }
  };
}

type Endpoint = {
  readonly enabled: boolean;
  readonly failed: boolean;
  call<T>(operation: (api: KernelApi) => T): T | undefined;
};

function endpoint(name: string, wasm: string, firstCapacity: number, only?: string,
    privateTrial = false, compiled: {module?: WebAssembly.Module} = {}): Endpoint {
  let trials: Partial<Record<Auxiliary, Endpoint>> | undefined;
  const activeTrial = () => {
    const kind = trials && kernelDomain();
    return kind && trials?.[kind];
  };
  const slot: Slot = { active: false, lastUse: 0 };
  const stats: Counter = { calls: 0, completed: 0, failures: 0, peakBytes: 0 };
  metrics.set(name, stats);
  const available = () => flowKernelEnabled && !stats.failures && !slot.active;
  return {
    get enabled() { return available() && activeTrial()?.enabled !== false; },
    get failed() { return !slot.active && (stats.failures !== 0 || activeTrial()?.failed === true); },
    call<T>(operation: (api: KernelApi) => T): T | undefined {
      if (!available()) return undefined;
      const kind = privateTrial ? undefined : kernelDomain();
      if (kind) {
        const trial = (trials ??= {})[kind] ??= endpoint(name + '.' + kind, wasm, firstCapacity, only, true, compiled);
        return trial.call(operation);
      }
      slot.active = true;
      if (constrained) residents?.delete(slot);
      else if (residents) slot.lastUse = ++stamp;
      stats.calls++;
      try {
        if (!slot.api) {
          // Eviction discards all allocator and buffer state together.
          // The immutable module is still usable without recompilation.
          compiled.module ??= new WebAssembly.Module(wasmBytes(wasm));
          if (residents && !constrained && residents.size >= soloLimit) retireOldest();
          slot.api = load(compiled.module, stats, firstCapacity, only);
          if (!constrained) residents?.add(slot);
        }
        const result = operation(slot.api);
        if (result !== undefined) stats.completed++;
        return result;
      } catch (err) {
        // A nested solve blocked by the execution mode is not a failure of this module.
        if (isLegacySolveBlocked(err)) throw err;
        stats.failures++;
        failures++;
        stats.reason = err instanceof Error ? err.message : 'runtime failure';
        slot.api = undefined;
        if (!privateTrial) compiled.module = undefined;
        residents?.delete(slot);
        return undefined;
      } finally {
        slot.active = false;
        if (constrained) release(slot);
        // At depth > soloLimit the earlier scan may have found only
        // active ancestors. Trim again as those pinned calls unwind.
        else if (residents && residents.size > soloLimit) retireOldest();
      }
    },
  };
}
