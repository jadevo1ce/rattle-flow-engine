/// <reference types="vite/client" />
import { bridgeWasm } from './bridge.generated';
import { boundsWasm } from './bounds.generated';
import { wasmBytes } from './wasm-bytes';
import { rattleOnly } from './rt/execution';

// Vite replaces the flag in both the browser and the module Worker. tsx
// runs the same code directly in Node, outside Vite.
const flag = import.meta.env?.VITE_RATTLE_KERNEL
  ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITE_RATTLE_KERNEL;
const enabled = rattleOnly || flag === '1';
export const flowKernelEnabled = enabled;
const counters = { choices: 0, bounds: 0, branches: 0, settlements: 0, domains: 0, loops: 0, failures: 0 };
export const flowKernelStats = () => ({ enabled, ...counters });

type Scalar = (...args: number[]) => number;
type Bridge = Record<
  'decide' | 'delivered' | 'excess' | 'admit_lower' | 'admit_upper' | 'confirm_branch' | 'confirm_settlement',
  Scalar
>;
const max = 0xffff_ffff;
const u32 = (n: number) => Number.isInteger(n) && n >= 0 && n <= max;
function trap(): never { throw new Error('Rattle runtime trap'); }

function instantiate<T>(base64: string): T {
  const module = new WebAssembly.Module(wasmBytes(base64));
  return new WebAssembly.Instance(module, { rattle: { abort: trap, trap, remainder: trap } }).exports as T;
}

// Quarantine a failed bridge. The caller needs an independent checked
// answer before it may use the affected operation in a strict result.
let bridge: Bridge | null | undefined;
function call<T>(run: (api: Bridge) => T): T | undefined {
  if (!enabled || bridge === null) return undefined;
  try {
    bridge ??= instantiate<Bridge>(bridgeWasm);
    return run(bridge);
  } catch {
    bridge = null;
    counters.failures++;
    return undefined;
  }
}

// Keep the public floating-point contract in the adapter. On an uncertain
// relaxation, a *nonzero* difference within tolerance stops the comparison.
export function flowOrder<K extends string>(
  left: Record<K, number>, right: Record<K, number>, keys: readonly K[],
  tolerance: (key: K, a: number, b: number, supply: number) => number, bound: boolean,
): number | undefined {
  if (!enabled || keys.length !== 11) return undefined;
  return call(api => {
    const codes = keys.map(key => {
      const a = left[key], b = right[key];
      if (a === b) return 0;
      const t = bound ? Math.max(1e-7, tolerance(key, a, b, 1e-7)) : tolerance(key, a, b, 1e-9);
      return a < b - t ? 1 : a > b + t ? 2 : bound ? 3 : 0;
    });
    const code = api.decide(...codes);
    if (code < 0 || code > 3) trap();
    if (bound) counters.bounds++;
    else counters.choices++;
    return code === 1 ? -1 : code === 2 ? 1 : 0;
  });
}

type Interval = Readonly<{ min?: number; max?: number }>;
export function flowBranch(old: Interval, direction: 'lower' | 'upper', value: number): boolean | undefined {
  if (!enabled || !u32(value)) return undefined;
  const min = old.min, limit = old.max;
  const lo = min ?? 0, hi = limit ?? max;
  if (!u32(lo) || !u32(hi) || lo > hi) return undefined;
  return call(api => {
    const lower = direction === 'lower';
    const present = lower ? min != null : limit != null;
    const code = lower
      ? api.admit_lower(lo, hi, +present, value)
      : api.admit_upper(lo, hi, +present, value);
    // A false negative drops a whole child. A bad receipt must leave
    // this bound to the general Rattle intersection, not claim a repeat.
    if ((!Object.is(code, 0) && code !== 1) || api.confirm_branch(+lower, lo, hi, +present, value, code) !== 1) trap();
    counters.branches++;
    return code === 1;
  });
}

export function flowSettlement(output: number, delivery: number) {
  if (!enabled || !u32(output) || !u32(delivery)) return undefined;
  return call(api => {
    const sent = api.delivered(output, delivery);
    const leftover = api.excess(output, delivery);
    // Reject malformed ABI values before WebAssembly can silently wrap them.
    if (!Object.is(sent | 0, sent) || !Object.is(leftover | 0, leftover)) trap();
    const actualExport = sent >>> 0, surplus = leftover >>> 0;
    if (api.confirm_settlement(output, delivery, actualExport, surplus) !== 1) trap();
    counters.settlements++;
    return { actualExport, surplus };
  });
}

type Counts = Record<'min_count' | 'max_count' | 'preferred_count' | 'capacity_count', Scalar>;
let counts: Counts | null | undefined;
function countCall<T>(run: (api: Counts) => T): T | undefined {
  if (!enabled || counts === null) return undefined;
  try {
    counts ??= instantiate<Counts>(boundsWasm);
    return run(counts);
  } catch {
    counts = null;
    counters.failures++;
    return undefined;
  }
}

const i32 = (n: number) => Number.isInteger(n) && n >= -0x8000_0000 && n <= 0x7fff_ffff;
export type FlowRow = Readonly<{
  produced: number; consumed: number; base: number; low: number; high: number;
}>;

// low <= base + count * (produced - consumed) <= high. Only one
// free integer count, arbitrary rows. Never round fractional input.
// undefined means unsupported, null means the exact intersection is empty.
export function flowDomain(rows: readonly FlowRow[], min: number, max: number) {
  if (!enabled || !u32(min) || !u32(max) || !rows.every(r =>
    u32(r.produced) && u32(r.consumed) && i32(r.base) && i32(r.low) && i32(r.high))) return undefined;
  return countCall(api => {
    counters.domains++;
    let lo = min, hi = max;
    for (const { produced, consumed, base, low, high } of rows) {
      if (lo > hi) break;
      const a = api.min_count(produced, consumed, base, low, high, lo, hi) >>> 0;
      const b = api.max_count(produced, consumed, base, low, high, lo, hi) >>> 0;
      if (a > b ? a !== 1 || b !== 0 : a < lo || b > hi) trap();
      lo = a;
      hi = b;
    }
    return lo > hi ? null : { min: lo, max: hi };
  });
}

// One return loop without additional imports. Does not change the public
// graph's objective order or convert "all" into a soft target.
export function flowLoop(feed: number, take: number, back: number, capacity: number) {
  if (![feed, take, back, capacity].every(u32)) return undefined;
  return countCall(api => {
    const preferred = api.preferred_count(feed, take, back, capacity) >>> 0;
    const maximum = api.capacity_count(feed, take, back, capacity) >>> 0;
    if (preferred > maximum || maximum > capacity) trap();
    counters.loops++;
    return { preferred, maximum };
  });
}
