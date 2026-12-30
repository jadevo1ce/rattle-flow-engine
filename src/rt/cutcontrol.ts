// Snapshot each list before entering Wasm. No recipe, solver or recipient
// callback may run under the allocation lease, even during review.
import { legacyCalculation } from './execution';
import { runtime, type KernelApi } from './runtime';
import { wasm } from './cutcontrol.generated';

const rt = runtime('cutcontrol', wasm);

function check(ok: boolean): asserts ok {
  if (!ok) throw new Error('Invalid cut control receipt');
}

const word = (x: unknown, max: number): x is number =>
  typeof x === 'number' && Object.is(x, x | 0) && x >= 0 && x <= max;

type Saved = readonly number[] | Uint8Array;

// The small graph path needs only an ordinary array copy. For long
// transcripts keep a byte snapshot and compare whole machine words.
function snapshot(rows: readonly number[], output = false): Saved {
  if (rows.length > (output ? 0x1000_0000 : 0x2000_0000)) return rows;
  if (rows.length < 256) return rows.slice();
  const saved = new Uint8Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const value = rows[i];
    saved[i] = value;
    if (saved[i] !== value) return rows.slice();
  }
  return saved;
}

function same(a: Saved, b: Uint8Array) {
  check(a.length === b.length);
  let i = 0;
  if (a.length >= 256 && a instanceof Uint8Array && !((a.byteOffset | b.byteOffset) & 3)) {
    const n = a.length >>> 2;
    const left = new Uint32Array(a.buffer,a.byteOffset,n), right = new Uint32Array(b.buffer,b.byteOffset,n);
    for (let j = 0; j < n; j++) check(left[j] === right[j]);
    i = n * 4;
  }
  for (; i < a.length; i++) check(a[i] === b[i]);
}

// The output can follow an odd number of one-byte flags. Align the
// large review slice as well so both byte comparisons keep the fast path.
const outputOffset = (n: number) => n < 256 ? n : Math.ceil(n / 4) * 4;

function batch<T>(rows: Saved, output: boolean,
  run: (api: KernelApi, ptr: bigint, n: bigint, intact: () => void) => T) {
  const bytes = output ? rows.length + outputOffset(rows.length) : rows.length;
  if (bytes > 0x2000_0000) return undefined;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const input = new Uint8Array(buffer, Number(ptr), rows.length);
    input.set(rows);
    function intact() {
      check(buffer === api.memory.buffer);
      same(rows,input);
    }
    const result = run(api, ptr, BigInt(rows.length), intact);
    intact();
    return result;
  });
}

// One row per distinct region of the same material, in caller order.
// Bit 0 is production, bit 1 variable consumption. The issuing pass may
// write only the mask. The second pass may write neither slice.
export function fanout(rows: readonly number[]): Uint8Array {
  const saved = snapshot(rows, true);
  return batch(saved, true, ({ fn, memory }, ptr, n, intact) => {
    check(fn.fanout !== fn.review_fanout);
    for (const role of saved) check(word(role, 3));
    const outPtr = ptr + BigInt(outputOffset(saved.length));
    const out = new Uint8Array(memory.buffer, Number(outPtr), saved.length);
    out.fill(255);
    check(fn.fanout(ptr, n, outPtr, n) === 1);
    intact();
    const mask = out.slice();
    check(fn.review_fanout(ptr, n, outPtr, n) === 1);
    same(mask, out);
    return mask;
  }) ?? legacyCalculation('breakpoint.variableConsumption', () => referenceFanout(saved));
}

// Region facts: free, pinned by user, pinned by solver, explicit boundary.
// Incoming facts: fixed (0) or variable (1). 1 in the receipt means the
// root is active without any variable input, 2 means independent input.
export function activation(rows: readonly number[], root: boolean) {
  const saved = snapshot(rows);
  return batch(saved, false, ({ fn }, ptr, n, intact) => {
    check(fn.activate !== fn.review_activate);
    const result = fn.activate(ptr, n, +root);
    intact();
    check(word(result,2) && Object.is(result,fn.review_activate(ptr,n,+root)));
    return result;
  }) ?? legacyCalculation('cutcontrol.activate', () => referenceActivation(saved,root));
}

export function projection(rows: readonly number[]) {
  const saved = snapshot(rows);
  return batch(saved, false, ({ fn }, ptr, n, intact) => {
    check(fn.projection !== fn.review_projection);
    const result = fn.projection(ptr, n);
    intact();
    check(Array.isArray(result) && result.length === 2);
    const missing = result[0], numeric = result[1];
    check(typeof missing === 'bigint' && missing >= 0n && missing <= n && word(numeric,1));
    const review = fn.review_projection(ptr,n);
    check(Array.isArray(review) && review.length === 2 && review[0] === missing && Object.is(review[1],numeric));
    check(result.length === 2 && result[0] === missing && Object.is(result[1],numeric));
    return { missing: Number(missing), numeric: numeric === 1 };
  }) ?? legacyCalculation('cutcontrol.projection', () => referenceProjection(saved));
}

const dispositions = ['empty', 'evidence', 'publish', 'failed'] as const;
type Outcome = 'empty' | 'cap' | 'failed';
export function commit(outcome: Outcome, variable: boolean) {
  const code = rt.call(({ fn }) => {
    check(fn.commit !== fn.review_commit);
    const input = outcome === 'empty' ? 0 : outcome === 'cap' ? 1 : 2;
    check(input !== 2 || outcome === 'failed');
    const result = fn.commit(input,+variable);
    check(word(result,3) && Object.is(result,fn.review_commit(input,+variable)));
    return result;
  }) ?? legacyCalculation('cutcontrol.commit', () => referenceCommit(outcome,variable));
  return dispositions[code];
}

// Input flags: live, failed, pending, numeric. A pending cap stays in
// the joint allocation but cannot certify a determined answer.
export function settle(rows: readonly number[]) {
  const saved = snapshot(rows,true);
  return batch(saved, true, (api, ptr, n, intact) => {
    check(api.fn.settle !== api.fn.review_settle);
    const outPtr = ptr + BigInt(outputOffset(saved.length));
    const out = new Uint8Array(api.memory.buffer, Number(outPtr), saved.length);
    out.fill(255);
    const code = api.fn.settle(ptr, n, outPtr, n);
    intact();
    check(code === 1 || code === 2);
    const masks = out.slice();
    check(api.fn.review_settle(ptr,n,outPtr,n,code) === 1);
    same(masks,out);
    return { masks, complete: code === 1 };
  }) ?? legacyCalculation('cutcontrol.settle', () => referenceSettle(saved));
}

function referenceFanout(rows: Saved) {
  const first = rows.findIndex(role => (role & 2) !== 0);
  const multiple = rows.some((role, i) => i !== first && (role & 2) !== 0);
  return Uint8Array.from(rows, (role, i) => first >= 0 && (multiple || first !== i) ? role & 1 : 0);
}
function referenceActivation(rows: Saved, root: boolean) {
  return rows.some(row => row === 1 || row === 3) ? 2 : root ? 1 : 0;
}
function referenceProjection(rows: Saved) {
  let missing = 0;
  for (const row of rows) if (row !== 0) missing++;
  return { missing, numeric: rows.includes(2) };
}
function referenceCommit(outcome: Outcome, variable: boolean) {
  return outcome === 'failed' ? 3 : outcome === 'empty' ? 0 : variable ? 2 : 1;
}
function referenceSettle(rows: Saved) {
  const mask = (row: number) => (row & 1) | ((row & 6) ? 2 : 0) | ((row & 8) >>> 1);
  return { masks: Uint8Array.from(rows, mask), complete: !rows.some(row => row & 6) };
}
