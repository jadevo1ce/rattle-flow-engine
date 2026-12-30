import { wasm } from './certcontrol.generated';
import { rattleOnly, refuseLegacy } from './execution';
import { receiptWord, receiptWords } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('certcontrol', wasm, 65536, 'sparse_trial', 'review_sparse_trial');
// The checked forest holds at most 2^26 vertices. The two buffers below
// fit the same 512 MiB limit, even with one isolated vertex per block.
const vertices = 2 ** 26;
const invalid = (): never => { throw new Error('Invalid certificate control receipt'); };

// Number rows, then variables, using a block's first appearance rather
// than the arbitrary representative chosen by either partition backend.
export function blockNumbers(roots: ArrayLike<number>) {
  const size = roots.length;
  const reference = () => {
    const ids = new Map<number, number>();
    return Uint32Array.from(roots, root => {
      if (!ids.has(root)) ids.set(root, ids.size + 1);
      return ids.get(root)!;
    });
  };
  if (!rattleOnly) return reference();
  return rt.call(({ fn, memory, workspace }) => {
    if (size > vertices) return;
    const { ptr, buffer } = workspace(8 * size);
    const len = BigInt(size), base = ptr + 4n * len;
    const keys = new Uint32Array(buffer, Number(ptr), size);
    const slots = new Uint32Array(buffer, Number(base), size).fill(0);
    for (let i = 0; i < size; i++) {
      if (!Number.isInteger(roots[i]) || roots[i] < 0 || roots[i] >= size) return invalid();
    }
    keys.set(roots);
    const args = [ptr, len, base, len, 0] as const;
    const count = fn.assign(...args);
    if (buffer !== memory.buffer) return;
    const first = keys.slice(), owners = slots.slice();
    keys.set(roots);
    slots.fill(0);
    const checked = receiptWord('assign', count, fn.review_assign(...args));
    if (buffer !== memory.buffer || !checked || !first.every((v,i) => v === keys[i])
      || !owners.every((v,i) => v === slots[i])) return invalid();
    return first;
  }) ?? refuseLegacy('lp.certificateBlocks');
}

// Owners are encoded as 2 * (one-based block number). A successful
// gather sets the low bit in each occupied original or artificial column.
export function bindRows(owner: Uint32Array, basis: readonly number[]) {
  const reference = () => {
    const slots = owner.slice(), rows = Uint32Array.from(basis, j => owner[j] / 2);
    for (const j of basis) slots[j] |= 1;
    return { rows, slots };
  };
  if (!rattleOnly) return reference();
  return rt.call(({ fn, memory, workspace }) => {
    const m = basis.length, size = owner.length;
    if (size > vertices || m > size) return;
    const { ptr, buffer } = workspace(4 * (m + size));
    const len = BigInt(m), base = ptr + 4n * len;
    const rows = new Uint32Array(buffer, Number(ptr), m);
    const slots = new Uint32Array(buffer, Number(base), size);
    for (let i = 0; i < m; i++) {
      const j = basis[i];
      if (!Number.isInteger(j) || j < 0 || j >= size || !owner[j]) return;
      rows[i] = j;
    }
    slots.set(owner);
    const args = [ptr, len, base, BigInt(size), 1] as const;
    const code = fn.assign(...args);
    if (buffer !== memory.buffer || code !== 1) return invalid();
    const first = rows.slice(), occupied = slots.slice();
    rows.set(basis);
    slots.set(owner);
    if (fn.review_assign(...args) !== 1 || buffer !== memory.buffer || !first.every((v,i) => v === rows[i])
      || !occupied.every((v,i) => v === slots[i])) return invalid();
    return { rows: first, slots: occupied };
  }) ?? refuseLegacy('lp.certificateBind');
}

// Each read-only reviewer recovers the exact original IDs in order.
// Preserve both staging buffers until the last check, including writes
// made by an interrupted or malformed review.
function locateColumns(variables: readonly number[], keys: readonly number[],
  rows?: readonly number[], n = 0) {
  return rt.call(({ fn, memory, workspace }) => {
    const size = rows?.length ?? 0, width = variables.length, count = keys.length;
    if (!validCounter(n) || size > 192 || width > 100000 || (rows ? count !== size : count > width)
      || (rows ? fn.locate_basis === fn.review_locate_basis : fn.locate_prices === fn.review_locate_prices))
      return invalid();
    const { ptr, buffer } = workspace(4 * (size + width + 2 * count));
    const packet = new Uint32Array(buffer, Number(ptr), size + width + count);
    if (rows) packet.set(rows);
    packet.set(variables, size);
    packet.set(keys, size + width);
    const intact = () => {
      if (buffer !== memory.buffer || (rows && rows.length !== size) || variables.length !== width || keys.length !== count)
        return false;
      if (rows) for (let i = 0; i < size; i++) if (packet[i] !== rows[i]) return false;
      for (let j = 0; j < width; j++) if (packet[size + j] !== variables[j]) return false;
      for (let k = 0; k < count; k++) if (packet[size + width + k] !== keys[k]) return false;
      return true;
    };
    if (!intact()) return invalid(); // Reject truncation before entering the unsigned ABI.
    const output = new Int32Array(buffer, Number(ptr) + packet.byteLength, count).fill(0x7fff_ffff);
    const len = BigInt(count);
    const args = [ptr + BigInt(4 * size), BigInt(width), ptr + BigInt(4 * (size + width)), len,
      ptr + BigInt(packet.byteLength), len] as const;
    const located = rows ? fn.locate_basis(ptr, BigInt(size), ...args, n) : fn.locate_prices(...args);
    if (located !== 1 || !intact()) return invalid();
    const slots = new Array<number>(count);
    for (let i = 0; i < count; i++) {
      const slot = output[i];
      if (slot >= width || slot < -size) return invalid();
      slots[i] = slot;
    }
    const checked = rows ? fn.review_locate_basis(ptr, BigInt(size), ...args, n) : fn.review_locate_prices(...args);
    if (checked !== 1 || !intact()) return invalid();
    for (let i = 0; i < count; i++) if (slots[i] !== output[i]) return invalid();
    return slots;
  }) ?? refuseLegacy(rows ? 'lp.locateBasis' : 'lp.locatePrices');
}

// Original slots are local column numbers. A negative slot encodes the
// complement of the artificial unit's local row, not its tableau slot.
export function locateBasis(rows: readonly number[], variables: readonly number[],
  keys: readonly number[], n: number) {
  return locateColumns(variables, keys, rows, n);
}

export function locatePrices(variables: readonly number[], nonbasic: readonly number[]) {
  return locateColumns(variables, nonbasic);
}

const actions = [
  'invalid', 'end', 'negative', 'zero', 'positive', 'strong', 'singular', 'reuse', 'budget', 'solve',
] as const;

export function nextBlock(index: number, total: number, rows: number, variables: number, basics: number,
  free: number, cached: boolean, exhausted: boolean, rowLimit: number, cells: number) {
  const reference = () => {
    if (index >= total) return index === total ? 1 : 0;
    if (!rows) return free >= 1 && free <= 4 ? 1 + free : 0;
    if (rows !== basics) return 6;
    if (cached) return 7;
    return exhausted || rows > rowLimit || rows * (rows + variables + 1) > cells ? 8 : 9;
  };
  if (!rattleOnly) return actions[reference()];
  const answer = rt.call(({ fn }) => {
    const words = [index, total, rows, variables, basics, free, +cached, +exhausted, rowLimit, cells];
    if (!words.every(v => Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff)) return;
    const code = receiptWord('next_block', fn.next_block(...words), fn.review_next_block(...words));
    if (!code || code >= actions.length) return invalid();
    return actions[code];
  });
  return answer ?? refuseLegacy('lp.certificateNext');
}

export function collect(index: number, total: number, complete: boolean, blocked: boolean,
  failed: boolean, inverse: boolean, repair: boolean, primal: boolean) {
  const receipt = !rattleOnly ? [index + 1, +(complete && !failed), +(failed && !blocked && inverse),
    +(failed && repair), +(failed && primal)] : rt.call(({ fn }) => {
    if (!validCounter(index) || !validCounter(total) || index >= total || total > vertices) return;
    const args = [index, total, +complete, +blocked, +failed, +inverse, +repair, +primal] as const;
    return receiptWords('collect', 5, fn.collect(...args), fn.review_collect(...args));
  }) ?? refuseLegacy('lp.certificateCollect');
  return { next: receipt[0], complete: !!receipt[1], block: !!receipt[2], repair: !!receipt[3], primal: !!receipt[4] };
}

// The component stream can interleave column numbers. Project failed
// variables and reduced-cost repairs back to the original column order.
export function issueOrder(marks: Uint8Array) {
  const size = marks.length;
  const reference = () => {
    const unverified: number[] = [], repairs: number[] = [];
    for (let j = 0; j < size; j++) {
      if (marks[j]) unverified.push(j);
      if (marks[j] === 2) repairs.push(j);
    }
    return { unverified, repairs };
  };
  if (!rattleOnly) return reference();
  return rt.call(({ fn, memory, workspace }) => {
    if (size > vertices) return;
    const { ptr, buffer } = workspace(8 * size);
    const len = BigInt(size), base = ptr + 4n * len;
    const flags = new Uint32Array(buffer, Number(ptr), size);
    const out = new Uint32Array(buffer, Number(base), size).fill(0xffff_ffff);
    flags.set(marks);
    const args = [ptr, len, base, len] as const;
    const code = fn.issue_order(...args);
    if (buffer !== memory.buffer || !flags.every((v,i) => v === marks[i])) return invalid();
    const first = out.slice();
    out.fill(0xffff_ffff);
    const count = receiptWord('issue_order', code, fn.review_issue_order(...args));
    if (!count || count > size + 1 || buffer !== memory.buffer || !flags.every((v,i) => v === marks[i])
      || !first.every((v,i) => v === out[i])) return invalid();
    const unverified: number[] = [], repairs: number[] = [];
    for (let i = 0; i < count - 1; i++) {
      const word = first[i];
      if ((word >>> 1) >= size) return invalid();
      unverified.push(word >>> 1);
      if (word & 1) repairs.push(word >>> 1);
    }
    return { unverified, repairs };
  }) ?? refuseLegacy('lp.certificateOrder');
}

// Dense solves can stop on a singular or over-budget prefix. Only the
// prepared sparse fallback commits the unconditional dense-equivalent fee.
const basisActions = ['invalid', 'dense', 'wide', 'short', 'sparse', 'replay'] as const;

export function basisPlan(n: number, used: number, limit: number, mixed: boolean, receipt: boolean) {
  if (!rattleOnly) {
    const charge = (n - 1) * n * (n + 1) / 3 + (n - 1) * (n + 2) / 2;
    const code = !mixed || n < 12 ? 1 : used + charge > limit ? 3
      : receipt && used <= limit - charge - n * n ? 5 : 4;
    return { action: basisActions[code], charge };
  }
  return rt.call(({ fn }) => {
    if (!Number.isInteger(n) || n < 1 || n > 192 || !Number.isInteger(used) || used < 0 || used > 0xffff_ffff
      || !Number.isInteger(limit) || limit < 0 || limit > 0xffff_ffff) return;
    const args = [n, used, limit, +mixed, +receipt] as const;
    const [code, charge] = receiptWords('basis_plan', 2, fn.basis_plan(...args), fn.review_basis_plan(...args));
    if (!code || code >= basisActions.length) return invalid();
    return { action: basisActions[code], charge };
  }) ?? refuseLegacy('lp.basisPlan');
}

// The optional sparse proposal is a different representation of a
// rational certificate. Never use it for callers requiring a raw minor.
export function sparseTrial(n: number, entries: number, used: number, limit: number, audit: boolean) {
  if (![n, entries, used, limit].every(v => Number.isInteger(v) && v >= 0 && v <= 0xffff_ffff)) return;
  // A failure in the optional trial must not retire the original
  // dense schedule and its independent equation checks.
  return rt.isolated('dedicated')?.call(({ fn }) => {
    if (typeof fn.sparse_trial !== 'function') return;
    const args = [n, entries, used, limit, +audit] as const;
    const grant = fn.sparse_trial(...args);
    if (Object.is(grant, 0)) return; // A declined proposal consumes no budget.
    const replay = rt.isolated('dedicated','review_sparse_trial')?.call(api => api.fn.review_sparse_trial(...args));
    return receiptWord('sparse_trial', grant, replay) || undefined;
  });
}

// Read the stopping bit separately. Mark 5 represents an artificial
// zero and must allow the next coordinate to be inspected.
function checkedPrice(name: string, first: unknown, replay: unknown) {
  const [mark, terminal] = receiptWords(name, 2, first, replay);
  if (mark > 5 || terminal > 1) return invalid();
  return { mark, terminal: !!terminal };
}

export function scalarPrice(artificial: boolean, sign: number, relative: number) {
  return rt.call(({ fn }) => {
    if (!Number.isInteger(sign) || Math.abs(sign) > 1
      || !Number.isInteger(relative) || Math.abs(relative) > 1) return invalid();
    const args = [+artificial, +(sign < 0), +(sign > 0), +(relative > 0)] as const;
    return checkedPrice('scalar_price', fn.scalar_price(...args), fn.review_scalar_price(...args));
  }) ?? refuseLegacy('lp.scalarPrice');
}

export function slabPrice(artificial: boolean, code: number) {
  return rt.call(({ fn }) => {
    if (!validCounter(code)) return invalid();
    const args = [+artificial, code] as const;
    return checkedPrice('slab_price', fn.slab_price(...args), fn.review_slab_price(...args));
  }) ?? refuseLegacy('lp.slabPrice');
}

// A paid prefix ends at its first negative or artificial residual.
// Modes 0/1 inspect a full/accept-only primal; 2/3 price a feasible or
// infeasible primal respectively. The kernel returns ordered input slots,
// so even an interleaved component keeps its own original column numbers.
export function projectPrices(mode: 0 | 1 | 2 | 3, marks: ArrayLike<number>, total = marks.length) {
  return rt.call(({ fn, memory, workspace }) => {
    const n = marks.length;
    if (!Number.isInteger(mode) || mode < 0 || mode > 3 || !Number.isInteger(n) || n < 0
      || !validCounter(total) || n > total || total > vertices || typeof fn.project_prices !== 'function'
      || fn.project_prices === fn.review_project_prices) return;
    const { ptr, buffer } = workspace(8 * n);
    const size = BigInt(n), base = ptr + 4n * size;
    const input = new Uint32Array(buffer, Number(ptr), n);
    const output = new Uint32Array(buffer, Number(base), n).fill(0xffff_ffff);
    const original = Uint32Array.from(marks);
    for (let i = 0; i < n; i++) if (original[i] !== marks[i] || original[i] > (mode < 2 ? 5 : 3)) return;
    input.set(original);
    const args = [ptr, size, base, size, mode] as const;
    const reply = fn.project_prices(...args);
    if (memory.buffer !== buffer || marks.length !== n) return invalid();
    const groups = input.slice(), first = output.slice();
    input.set(original);
    output.fill(0xffff_ffff);
    const [action, count] = receiptWords('project_prices', 2, reply, fn.review_project_prices(...args));
    if (memory.buffer !== buffer || !action || action > 5 || (action === 1 ? n !== total : !n) || !count || count > n + 1
      || !groups.every((v,i) => v === input[i] && marks[i] === original[i])
      || !first.every((v,i) => v === output[i])) return invalid();
    const indices: number[] = [], strong: number[] = [];
    for (let i = 0; i < count - 1; i++) {
      const word = first[i];
      if ((word >>> 1) >= n || (i && (word >>> 1) <= indices[i - 1])) return invalid();
      indices.push(word >>> 1);
      if (word & 1) strong.push(word >>> 1);
    }
    return { action, indices, strong };
  }) ?? refuseLegacy('lp.certificateProjection');
}

type Ledger = { operations: number; exhausted?: boolean };
type AuditStep = 0 | 1 | 2 | 3;

function validCounter(x: number) {
  return Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff;
}

// Cursor 0 opens verification. Cursors 1..3 report an uncommitted
// accelerator miss. Only this module can authorize the scalar prefix.
export function auditPlan(n: number, used: number, limit: number, stage: AuditStep, exhausted: boolean,
  cached: boolean, batch: boolean, radix: boolean) {
  return rt.call(({ fn }) => {
    if (!validCounter(n) || n > 192 || !validCounter(used) || !validCounter(limit)
      || !validCounter(stage) || stage > 3) return invalid();
    const args = [n, used, limit, stage, +exhausted, +cached, +batch, +radix] as const;
    const [action, quota] = receiptWords('audit_plan', 2, fn.audit_plan(...args), fn.review_audit_plan(...args));
    if (!action || action > 5) return invalid();
    return { action, quota };
  }) ?? refuseLegacy('lp.auditPlan');
}

// Event 0 reports a fully checked prefix. Events 1 and 2 stop at the
// first false equation or over-wide accumulator, respectively.
export function auditFinish(n: number, budget: Ledger, limit: number, count: number, event: 0 | 1 | 2) {
  const used = budget.operations;
  const receipt = rt.call(api => {
    const { fn } = api;
    if (!validCounter(n) || n > 192 || !validCounter(used) || !validCounter(limit)
      || !validCounter(count) || !validCounter(event) || event > 2) return invalid();
    const args = [n, used, limit, count, event] as const;
    const [code, debit] = receiptWords('audit_finish', 2, fn.audit_finish(...args), fn.review_audit_finish(...args));
    if (!code || code > 3) return invalid();
    const quote = charge(api, used, limit, debit, 1);
    if (!quote) return invalid();
    return { code, total: quote.total };
  }) ?? refuseLegacy('lp.auditFinish');
  budget.operations = receipt.total;
  if (receipt.code === 3) budget.exhausted = true;
  return receipt.code === 1;
}

function charge({ fn }: KernelApi, used: number, limit: number, rows: number, jobs: number) {
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 0
    || !validCounter(rows) || !validCounter(jobs)) return invalid();
  const args = [BigInt(used), BigInt(limit), rows, jobs] as const;
  const raw = fn.meter(...args);
  if (!Array.isArray(raw) || raw.length !== 2) return invalid();
  const [code, total] = raw;
  if (code === 0 && total === 0n) return; // The sum exceeds the exact host domain.
  if ((code !== 1 && code !== 2) || typeof total !== 'bigint' || total < 0n || total > 9007199254740991n
    || fn.meter_ok(...args, code, total) !== 1) return invalid();
  return { funded: code === 1, total: Number(total) };
}

// A quote has no side effects. Only a caller holding a complete receipt
// may commit its total, so rejected accelerators leave no partial debit.
export function quoteCharge(used: number, limit: number, rows: number, jobs = 1) {
  if (!rattleOnly) {
    const total = used + rows * jobs;
    return { funded: total <= limit, total };
  }
  return rt.call(api => charge(api, used, limit, rows, jobs));
}

export function chargePlan(used: number, limit: number, rows: number, jobs = 1) {
  return quoteCharge(used, limit, rows, jobs) ?? refuseLegacy('lp.certificateCharge');
}

export function fundedTotal(budget: Ledger, rows: number, jobs: number, limit: number) {
  if (!budget || budget.exhausted || !Number.isSafeInteger(limit) || limit < 0
    || !Number.isSafeInteger(budget.operations) || budget.operations < 0) return;
  const plan = quoteCharge(budget.operations, limit, rows, jobs);
  if (plan?.funded) return plan.total;
}

export function credit(used: number, limit: number, cap = Number.MAX_SAFE_INTEGER) {
  if (!rattleOnly) return Math.min(cap,Math.max(0,limit - used));
  return rt.call(({ fn }) => {
    if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit < 0
        || !Number.isSafeInteger(cap) || cap < 0) return invalid();
    const args = [BigInt(used),BigInt(limit),BigInt(cap)] as const;
    const left = fn.credit(...args);
    if (typeof left !== 'bigint' || left < 0n || left > 9007199254740991n
        || fn.credit_ok(...args,left) !== 1) return invalid();
    return Number(left);
  }) ?? refuseLegacy('lp.certificateCredit');
}

export function priceVisit(n: number, room: number, k: number, live: boolean) {
  if (!rattleOnly) return k === n ? {action:5,next:k}
    : {action:k >= room ? 4 : k === 0 ? 1 : live ? 2 : 3,next:k+1};
  return rt.call(({ fn }) => {
    if (!validCounter(n) || !Number.isSafeInteger(room) || room < 0 || !validCounter(k)) return invalid();
    const args = [n,BigInt(room),k,+live] as const;
    const [action,next] = receiptWords('price_visit',2,fn.price_visit(...args),fn.review_price_visit(...args));
    if (!action || action > 5) return invalid();
    return { action,next };
  }) ?? refuseLegacy('lp.priceVisit');
}

// Include nonzero right-hand sides and dense replacement locks. The
// packed row pointers describe ordinary entries only.
export function indexPrices(rows: number, cols: number, entries: number, wide: number): boolean {
  if (!rattleOnly) return rows >= 24 && 4 * (entries + wide * cols) < rows * cols;
  return rt.call(({ fn }) => {
    if (!validCounter(rows) || !validCounter(cols) || !validCounter(entries)
        || !validCounter(wide) || wide > rows) return invalid();
    const tag = fn.index_prices(rows,cols,entries,wide);
    if (typeof tag !== 'number' || (!Object.is(tag,0) && tag !== 1) || fn.check_index(rows,cols,entries,wide,tag) !== 1)
      return invalid();
    return tag === 1;
  }) ?? refuseLegacy('lp.priceLayout');
}

// The allocation contract and the choice of an index are independent.
// Callers may build a small sealed matrix even when no index is issued.
export function priceStorage(rows: number, cols: number): 0 | 1 | 2 {
  if (!validCounter(rows) || !validCounter(cols)) return 0;
  if (!rattleOnly) return rows < 1 || rows >= 192 || rows * (rows + cols + 1) > 100_000 ? 0 : rows < 24 ? 1 : 2;
  return rt.call(({ fn }) => {
    const code = fn.price_storage(rows,cols);
    if (typeof code !== 'number' || (!Object.is(code,0) && code !== 1 && code !== 2) || fn.check_storage(rows,cols,code) !== 1)
      return invalid();
    return code as 0 | 1 | 2;
  }) ?? refuseLegacy('lp.priceStorage');
}

const probeModes = { equality:0, locked:1, phase:2, component:3 } as const;

// A failed size check skips a proof attempt. It says nothing about
// feasibility. Keep the three matrix layouts distinct at the boundary.
export function probeScope(mode: keyof typeof probeModes, m: number, n: number,
    limits: { rows: number; cells: number }, exhausted = false): boolean {
  // The standalone equality check uses only the operation ledger.
  // Unused dimensions have canonical zero slots on the wire.
  const rows = mode === 'equality' ? 0 : limits.rows;
  const cells = mode === 'equality' ? 0 : limits.cells;
  if (!rattleOnly) {
    if (exhausted || !m) return false;
    if (mode === 'equality') return m <= 64 && n <= 64;
    if (m > rows) return false;
    if (mode === 'locked') return n <= rows && m * (n + 2) <= cells;
    return m * (m + n + (mode === 'phase' ? 2 : 1)) <= cells;
  }
  return rt.call(({ fn }) => {
    if (!Object.hasOwn(probeModes,mode) || !validCounter(m) || !validCounter(n) ||
        !validCounter(rows) || !validCounter(cells) || typeof exhausted !== 'boolean') return invalid();
    const args = [probeModes[mode],m,n,rows,cells,+exhausted] as const;
    const tag = fn.probe_scope(...args);
    if (typeof tag !== 'number' || (!Object.is(tag,0) && tag !== 1) || fn.accept_scope(...args,tag) !== 1)
      return invalid();
    return tag === 1;
  }) ?? refuseLegacy('lp.probeScope');
}

export function denseFee(n: number) {
  if (!n) return 0;
  if (!rattleOnly) return basisPlan(n, 0, 0xffff_ffff, false, false).charge;
  return rt.call(({ fn }) => {
    if (!validCounter(n) || n > 192) return invalid();
    return receiptWord('dense_fee', fn.dense_fee(n), fn.review_dense_fee(n));
  }) ?? refuseLegacy('lp.basisFee');
}

export type AuditSignal = 0 | 1 | 2 | 3;

// The callback supplies only the requested product or comparison. Rattle
// determines row order, when to compare, and which prefix is chargeable.
export function auditVisit(n: number, quota: number, count: number, signal: AuditSignal) {
  return rt.call(({ fn }) => {
    if (![n, quota, count, signal].every(validCounter)) return invalid();
    const args = [n, quota, count, signal] as const;
    const [action, next, row, column] = receiptWords('audit_visit', 4,
      fn.audit_visit(...args), fn.review_audit_visit(...args));
    if (!action || action > 5 || next > quota || (action < 3 && (row >= n || column >= n))) return invalid();
    return { action, next, row, column };
  }) ?? refuseLegacy('lp.auditVisit');
}

// The original coefficient, including signed zero, travels as its
// unsigned IEEE word. Widths encode magnitudes without truncating a
// product to the limit whose admission is being decided.
const wideBits = new DataView(new ArrayBuffer(8));
function binaryWord(x: number) {
  if (typeof x !== 'number') return invalid();
  wideBits.setFloat64(0, x);
  return wideBits.getBigUint64(0);
}

function magnitudeWidth(x: bigint) {
  if (typeof x !== 'bigint') return invalid();
  return x === 0n ? 0 : (x < 0n ? -x : x).toString(2).length;
}

function referenceWideTerm(used: number, cost: number, numerator: bigint) {
  if (!Number.isFinite(cost) || used > 4096) return [1, used];
  if (cost === 0 || numerator === 0n) return [2, used];
  return used === 4096 ? [1, used] : [3, used + 1];
}

export function wideTerm(used: number, cost: number, numerator: bigint) {
  if (!rattleOnly) return referenceWideTerm(used, cost, numerator);
  return rt.call(({ fn }) => {
    if (!validCounter(used) || fn.wide_term === fn.review_wide_term) return invalid();
    const args = [used, binaryWord(cost), magnitudeWidth(numerator)] as const;
    const packet = receiptWords('wide_term', 2, fn.wide_term(...args), fn.review_wide_term(...args));
    const [op, next] = packet;
    if (!op || op > 3 || (op === 3 ? next !== used + 1 || next > 4096 : next !== used)) return invalid();
    return packet;
  }) ?? refuseLegacy('lp.control.wide_term');
}

function referenceWideStep(stage: number, a: bigint, b: bigint, c: bigint, unit: boolean) {
  const limit = 1n << 16384n;
  const fits = (x: bigint) => x > -limit && x < limit;
  if (!fits(a)) return 1;
  if (stage === 0) return !b || !fits(b) ? 1 : unit || b === 1n ? 3 : 2;
  if (stage === 1) return !fits(b) || !c || !fits(c) ? 1 : 4;
  return a ? 5 : 6;
}

// The answer selects an operation, never a replacement arithmetic value.
export function wideStep(stage: 0 | 1 | 2, a: bigint, b = 0n, c = 0n, unit = false) {
  if (!rattleOnly) return referenceWideStep(stage, a, b, c, unit);
  return rt.call(({ fn }) => {
    if (!validCounter(stage) || stage > 2 || typeof unit !== 'boolean'
        || fn.wide_step === fn.review_wide_step) return invalid();
    const args = [stage, magnitudeWidth(a), magnitudeWidth(b), magnitudeWidth(c), +unit] as const;
    const op = receiptWord('wide_step', fn.wide_step(...args), fn.review_wide_step(...args));
    if (op !== 1 && (stage === 0 ? op !== 2 && op !== 3 : stage === 1 ? op !== 4 : op !== 5 && op !== 6))
      return invalid();
    return op;
  }) ?? refuseLegacy('lp.control.wide_step');
}

function referenceWidePublish(after: number, scaled: boolean, complete: boolean, exact: boolean,
  wide: boolean, price: number) {
  if (scaled || !complete || !exact) return 1;
  return !after && wide ? 2 : Number.isFinite(price) ? 1 : 3;
}

export function widePublish(after: 0 | 1, scaled: boolean, complete: boolean, exact: boolean,
  wide: boolean, price: number) {
  if (!rattleOnly) return referenceWidePublish(after, scaled, complete, exact, wide, price);
  return rt.call(({ fn }) => {
    if ((after !== 0 && after !== 1) || ![scaled, complete, exact, wide].every(x => typeof x === 'boolean')
        || fn.wide_publish === fn.review_wide_publish) return invalid();
    const args = [after, +scaled, +complete, +exact, +wide, binaryWord(price)] as const;
    const op = receiptWord('wide_publish', fn.wide_publish(...args), fn.review_wide_publish(...args));
    if (!op || op > 3 || (op !== 1 && !exact) || (op === 2 && (after !== 0 || !wide))) return invalid();
    return op;
  }) ?? refuseLegacy('lp.control.wide_publish');
}

export function wideCoordinate(value: number | undefined): value is number {
  if (!rattleOnly) return value !== undefined && value >= 0;
  return rt.call(({ fn }) => {
    if (fn.wide_coordinate === fn.review_wide_coordinate) return invalid();
    const args = [+(value !== undefined), binaryWord(value === undefined ? 0 : value)] as const;
    const ok = receiptWord('wide_coordinate', fn.wide_coordinate(...args), fn.review_wide_coordinate(...args));
    if (ok > 1 || (ok && value === undefined)) return invalid();
    return ok === 1;
  }) ?? refuseLegacy('lp.control.wide_coordinate');
}

export function wideCoverage(used: number, missing: number, ready: boolean) {
  if (!rattleOnly) return ready && missing > 0 && used === missing;
  return rt.call(({ fn }) => {
    if (!validCounter(used) || !validCounter(missing) || typeof ready !== 'boolean'
        || fn.wide_coverage === fn.review_wide_coverage) return invalid();
    const args = [used, missing, +ready] as const;
    const ok = receiptWord('wide_coverage', fn.wide_coverage(...args), fn.review_wide_coverage(...args));
    if (ok > 1 || (ok && !ready)) return invalid();
    return ok === 1;
  }) ?? refuseLegacy('lp.control.wide_coverage');
}

export function wideRetry(after: 0 | 1 | 2 | 3, source: boolean, optimal: boolean, complete: boolean,
  same: boolean, present: boolean) {
  return rt.call(({ fn }) => {
    if (!validCounter(after) || after > 3 || ![source, optimal, complete, same, present].every(x => typeof x === 'boolean')
        || fn.wide_retry === fn.review_wide_retry) return invalid();
    const args = [after, +source, +optimal, +complete, +same, +present] as const;
    const op = receiptWord('wide_retry', fn.wide_retry(...args), fn.review_wide_retry(...args));
    if ((op === 3 || op === 6) && !present) return invalid();
    if (op !== 1 && (after === 0 ? op !== 2 : after === 1 ? op < 3 || op > 5
      : after === 2 ? op !== 5 && op !== 6 : op !== 6)) return invalid();
    return op;
  }) ?? refuseLegacy('lp.control.wide_retry');
}
