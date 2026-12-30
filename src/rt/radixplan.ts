import { wasm } from './radixplan.generated';
import { runtime } from './runtime';

const rt = runtime('radixplan', wasm);
const AXES = 64;
const LIMIT = 65536;
const CAP = BigInt(LIMIT);
const BYTES = AXES * Uint32Array.BYTES_PER_ELEMENT;
const UNWRITTEN = 0xffff_ffff;

// Owned by this synchronous runtime. A nested call is declined while
// the workspace is active. Neither snapshot aliases Wasm memory.
const staged = new Uint32Array(AXES);
const receipt = new Uint32Array(AXES);
function invalid(): never { throw new Error('Invalid radix receipt'); }

/**
 * Inclusive offsets hi-lo, axis 0 fastest. At the budget probe only
 * a checked exhaustion status certifies a complete enumeration.
 * Undefined carries no evidence about which branches remain.
 */
export function radixOffsets(limits: readonly bigint[], index: number): bigint[] | 'done' | undefined {
  if (!rt.enabled || !Array.isArray(limits)
    || !Number.isSafeInteger(index) || index < 0 || index > LIMIT) return;
  return rt.call<bigint[] | 'done' | undefined>(api => {
    const n = limits.length;
    if (!Number.isSafeInteger(n) || n < 0 || n > AXES) return;
    for (let i = 0; i < n; i++) {
      // Inherited entries and accessors cannot supply a missing axis.
      const hi = Object.getOwnPropertyDescriptor(limits,i)?.value;
      if (typeof hi !== 'bigint' || hi < 0n) return;
      // A larger axis can never wrap at any supported index.
      staged[i] = hi > CAP ? LIMIT : Number(hi);
    }
    const { ptr, buffer } = api.workspace(BYTES * 2);
    const out = ptr + BigInt(BYTES), count = BigInt(n);
    const input = new Uint32Array(buffer, Number(ptr), 2 * AXES);
    for (let i = 0; i < n; i++) input[i] = staged[i];
    input.fill(UNWRITTEN, AXES, AXES + n);
    const status = api.fn.plan(ptr, count, index, out);
    if (status !== 1 && status !== 2) return invalid();
    const words = api.memory.buffer === buffer ? input : new Uint32Array(api.memory.buffer, Number(ptr), 2 * AXES);
    for (let i = 0; i < n; i++) {
      if (words[i] !== staged[i] || words[AXES+i] === UNWRITTEN) return invalid();
      receipt[i] = words[AXES+i];
    }
    // Native inverse check reconstructs rank and capacity from the
    // proposed digits, including all words of an exhaustion receipt.
    if (api.fn.accept_plan(ptr, count, index, status, out) !== 1) return invalid();
    const checked = api.memory.buffer === words.buffer ? words : new Uint32Array(api.memory.buffer, Number(ptr), 2 * AXES);
    for (let i = 0; i < n; i++) {
      if (checked[i] !== staged[i] || checked[AXES+i] !== receipt[i]) return invalid();
    }
    if (status === 2) return 'done';
    const result = new Array<bigint>(n);
    for (let i = 0; i < n; i++) result[i] = BigInt(receipt[i]);
    return result;
  });
}
