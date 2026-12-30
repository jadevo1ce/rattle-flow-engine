import { wasm } from './fractionplan.generated';
import { isLegacySolveBlocked } from './execution';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('fractionplan', wasm, 65536, 'fraction_plan', 'fraction_steps', 'fraction_gate',
  'replay_recipe', 'confirm_recipe', 'review_fraction_plan', 'review_fraction_steps', 'review_fraction_gate',
  'fraction_order', 'review_fraction_order', 'fraction_fold', 'review_fraction_fold',
  'quantity_entry', 'review_quantity_entry', 'quantity_read', 'review_quantity_read',
  'quantity_term', 'review_quantity_term', 'quantity_probe', 'review_quantity_probe');
const min = -(1n << 63n), max = -min, limit = 1n << 4096n, floor = -limit;
const signed = (n: bigint) => typeof n === 'bigint' && min <= n && n < max;

export interface Parts { numerator: bigint; denominator: bigint }

const twoWords = 1n << 128n;

// The signed source numerator and its positive denominator each occupy
// at most two unsigned words. Neither of the 256-bit products leaves the
// kernel. A missing receipt leaves both original fractions available to
// the wider independent comparison.
export function fractionOrder(a: bigint, b: bigint, c: bigint, d: bigint): -1 | 0 | 1 | undefined {
  if (typeof a !== 'bigint' || typeof b !== 'bigint' || typeof c !== 'bigint' || typeof d !== 'bigint' ||
      b <= 0n || d <= 0n || b >= twoWords || d >= twoWords) return;
  const signs = +(a < 0n) + 2 * +(c < 0n);
  if (a < 0n) a = -a;
  if (c < 0n) c = -c;
  if (a >= twoWords || c >= twoWords) return;
  const mode = rt.failed ? 'recovery' : 'dedicated';
  const owner = rt.isolated(mode, 'fraction_order'), review = rt.isolated(mode, 'review_fraction_order');
  if (!review?.enabled) return;
  const h = a >> 64n, i = b >> 64n, j = c >> 64n, k = d >> 64n;
  const x = BigInt.asUintN(64, a), y = BigInt.asUintN(64, b);
  const u = BigInt.asUintN(64, c), v = BigInt.asUintN(64, d);
  return owner?.call(({ fn }) => {
    const code = word(fn.fraction_order(x,h,y,i,u,j,v,k,signs), 1, 3);
    const ok = review.call(({ fn }) => word(fn.review_fraction_order(x,h,y,i,u,j,v,k,signs,code), 0, 1));
    if (ok === undefined) return;
    if (ok !== 1) throw new Error('Invalid fraction order');
    return (code - 2) as -1 | 0 | 1;
  });
}

// One short term is (a/b)*(c/d)+e/f. All inputs fit signed words, so
// even uncancelled intermediates lie below both source limits. A refused
// word calculation has consumed no step of the wider ordered reduction.
export function fractionTerm(a: bigint, b: bigint, c: bigint, d: bigint, e: bigint, f: bigint) {
  if (!rt.enabled || !signed(a) || !signed(b) || !signed(c) || !signed(d) || !signed(e) ||
      !signed(f) || b <= 0n || d <= 0n || f <= 0n) return;
  return rt.call(({fn}) => {
    const pair = fn.fraction_term(a, b, c, d, e, f);
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Malformed fraction term');
    const [n, q] = pair;
    if (n === 0n && q === 0n) return;
    // No producer scratch or reported factor enters this second pass.
    // Check primitive form as well as value before accepting a prefix.
    if (typeof n !== 'bigint' || typeof q !== 'bigint' || !signed(n) || !signed(q) || q <= 0n ||
        fn.verify_term(a, b, c, d, e, f, n, q) !== 1) throw new Error('Invalid fraction term');
    return Object.freeze({ numerator: String(n), denominator: String(q) });
  });
}

const wordBase = 1n << 32n, highWord = 1n << 64n;

// Even a panel of one-word denominators can have a two-word LCM.
// After a row_fold miss, replay every original value on both instances.
export function fractionFold(values: readonly bigint[], mode: 1 | 2): bigint | undefined {
  if (mode !== 1 && mode !== 2) return;
  const saved: bigint[] = [];
  try {
    if (!Array.isArray(values)) return;
    const n = values.length;
    if (!Number.isSafeInteger(n) || n < 1 || n > 513) return;
    for (let i = 0; i < n; i++) {
      if (!Object.hasOwn(values, i)) return;
      const x = values[i];
      if (typeof x !== 'bigint' || (mode === 1 && x <= 0n)) return;
      if (x >= twoWords || x <= -twoWords) return;
      saved[i] = x;
    }
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return;
  }
  const path = rt.failed ? 'recovery' : 'dedicated';
  const owner = rt.isolated(path, 'fraction_fold'), review = rt.isolated(path, 'review_fraction_fold');
  if (!review?.enabled) return;
  const n = saved.length, count = BigInt(n);
  // Encode the private input once. Each endpoint gets its own copy,
  // then both the original signed cells and every staged word are read
  // back. The review never imports a byte of the producer's memory.
  const wire: bigint[] = [];
  function panel({fn, workspace, memory}: KernelApi, lo?: bigint, hi?: bigint) {
    const { ptr, buffer } = workspace(n * 16 + 8);
    const base = Math.ceil(Number(ptr) / 16) * 16;
    const view = new DataView(buffer, base, n * 16);
    if (!wire.length) {
      for (let i = 0; i < n; i++) {
        const v = saved[i] < 0n ? -saved[i] : saved[i];
        wire[2*i] = BigInt.asUintN(64, v);
        wire[2*i+1] = v >> 64n;
      }
    }
    for (let i = 0; i < wire.length; i++) view.setBigUint64(i * 8, wire[i], true);
    const result = lo === undefined || hi === undefined
      ? fn.fraction_fold(BigInt(base), count, mode)
      : fn.review_fraction_fold(BigInt(base), count, mode, lo, hi);
    if (memory.buffer !== buffer || values.length !== n) throw new Error('Invalid fraction panel');
    for (let i = 0; i < n; i++) {
      if (values[i] !== saved[i] || view.getBigUint64(i * 16, true) !== wire[2*i] ||
          view.getBigUint64(i * 16 + 8, true) !== wire[2*i+1]) throw new Error('Changed fraction panel');
    }
    return result;
  }
  return owner?.call(api => {
    const reply = panel(api);
    if (!Array.isArray(reply) || reply.length !== 3) throw new Error('Malformed fraction fold');
    const [lo, hi, ok] = reply;
    if (Object.is(ok, 0) && lo === 0n && hi === 0n) return;
    if (ok !== 1 || typeof lo !== 'bigint' || typeof hi !== 'bigint' || !signed(lo) || !signed(hi))
      throw new Error('Malformed fraction result');
    const checked = review.call(reader => word(panel(reader, lo, hi), 0, 1));
    if (checked === undefined) return;
    if (checked !== 1 || reply.length !== 3 || reply[0] !== lo || reply[1] !== hi || reply[2] !== ok)
      throw new Error('Invalid fraction fold');
    return BigInt.asUintN(64, lo) | (BigInt.asUintN(64, hi) << 64n);
  });
}

// Encode a magnitude as its exact bit length. Keep only the highest
// 32-bit word, including at the edge of each 256-bit block. No
// conversion of the whole operand to a number or string is needed.
let blocks: bigint[] | undefined, words: bigint[] | undefined;
function bucket(x: bigint, keys: bigint[]) {
  let lo = 0, hi = keys.length;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (x < keys[mid]) hi = mid;
    else lo = mid;
  }
  return lo;
}

function unsignedBits(n: bigint) {
  if (n < wordBase) return 32 - Math.clz32(Number(n));
  if (n < highWord) return 64 - Math.clz32(Number(n >> 32n));
  const block = 256 * bucket(n, blocks ??= Array.from({length:16},(_,i) => 1n << BigInt(256*i)));
  const head = n >> BigInt(block);
  const offset = 32 * bucket(head, words ??= Array.from({length:8},(_,i) => 1n << BigInt(32*i)));
  return block + offset + 32 - Math.clz32(Number(head >> BigInt(offset)));
}

function width(x: Parts) {
  const a = x?.numerator, b = x?.denominator;
  if (typeof a !== 'bigint' || typeof b !== 'bigint' || a <= floor || a >= limit || b <= 0n || b >= limit) return 0;
  const n = a < 0n ? -a : a;
  return unsignedBits(n > b ? n : b);
}

function word(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Object.is(value,value >>> 0) || value < min || value > max)
    throw new Error('Malformed fraction command');
  return value;
}

// The dedicated reader sees only the original widths. Resolve it
// before the primary call, including on the recovery route after a
// short-term trap. No disagreement can generate an executable choice.
export function fractionPlan(op: 1 | 2 | 3, a: Parts, b: Parts, p?: Parts) {
  if ((op !== 1 && op !== 2 && op !== 3) || (op === 3) !== (p !== undefined)) return;
  const x = width(a), y = width(b), z = p ? width(p) : 0;
  if (!x || !y || (op === 3 && !z)) return;
  const failed = rt.failed;
  const plan = failed ? rt.isolated() : rt;
  const review = rt.isolated(failed ? 'recovery' : 'dedicated','review_fraction_plan');
  if (!review?.enabled) return;
  return plan?.call(({fn}) => {
    const code = word(fn.fraction_plan(op,x,y,z),1,6);
    const replay = review.call(({fn}) => word(fn.review_fraction_plan(op,x,y,z),1,6));
    if (replay === undefined) return;
    if (code !== replay) throw new Error('Invalid fraction plan');
    return code;
  });
}

export function fractionSteps(op: 1 | 2 | 3, a: Parts, b: Parts, p?: Parts) {
  const route = fractionPlan(op,a,b,p);
  if (!route) return;
  const mode = rt.failed ? 'recovery' : 'dedicated';
  const owner = rt.isolated(mode,'fraction_steps');
  const review = rt.isolated(mode,'review_fraction_steps');
  if (!review?.enabled) return;
  return owner?.call(({fn}) => {
    const row = fn.fraction_steps(op,route);
    if (!Array.isArray(row) || row.length !== 3) throw new Error('Malformed fraction sequence');
    const cross = word(row[0],0,1), product = word(row[1],0,2), sum = word(row[2],0,3);
    if (!cross && !product && !sum) throw new Error('Missing fraction sequence');
    const confirmed = review.call(({fn}) => {
      const witness = fn.review_fraction_steps(op,route);
      return Array.isArray(witness) && witness.length === 3 &&
        Object.is(cross,witness[0]) && Object.is(product,witness[1]) && Object.is(sum,witness[2]);
    });
    if (confirmed === undefined) return;
    if (!confirmed) throw new Error('Invalid fraction sequence');
    return { cross: cross === 1, product, sum };
  });
}

// 4097 encodes every magnitude outside the source format. In
// particular it never aliases a zero denominator or a zero numerator.
export function fractionBits(n: bigint) {
  if (n <= floor || n >= limit) return 4097;
  return unsignedBits(n < 0n ? -n : n);
}

export function fractionGate(n: bigint, d: bigint) {
  if (typeof n !== 'bigint' || typeof d !== 'bigint') return;
  const mode = rt.failed ? 'recovery' : 'dedicated';
  const owner = rt.isolated(mode,'fraction_gate');
  const review = rt.isolated(mode,'review_fraction_gate');
  if (!review?.enabled) return;
  return owner?.call(({fn}) => {
    const x = fractionBits(n), y = fractionBits(d), negative = +(d < 0n);
    const code = word(fn.fraction_gate(x,y,negative),0,3);
    const replay = review.call(({fn}) => word(fn.review_fraction_gate(x,y,negative),0,3));
    if (replay === undefined) return;
    if (code !== replay) throw new Error('Invalid fraction admission');
    return code;
  });
}

// Decode into a private, fully checked register sequence. Do not
// dispatch even the first GCD until all three pages have been sealed.
export function replayRecipe(times: boolean): readonly number[] | undefined {
  const mode = rt.failed ? 'recovery' : 'dedicated';
  if (typeof times !== 'boolean') return;
  const producer = rt.isolated(mode, 'replay_recipe');
  const verifier = rt.isolated(mode, 'confirm_recipe');
  const program = producer?.call(({fn}) => {
    const words: number[] = [];
    for (let page = 0; page < 3; page++) {
      const row = fn.replay_recipe(+times, page);
      if (!Array.isArray(row) || row.length !== 3) throw new Error('Invalid fraction recipe page');
      for (let j = 0; j < 3; j++) {
        words.push(word(row[j],0,1535));
      }
    }
    return words;
  });
  if (!program) return;
  return verifier?.call(({fn}) => {
    const code = fn.confirm_recipe(+times, ...program);
    if (code === 0) return;
    if (code !== 1) throw new Error('Invalid fraction recipe check');
    return Object.freeze(program);
  });
}

// The selection kernels are independent of the optional short-term
// producer. A failed fraction_term may still use the wide arithmetic
// path. A missing selection receipt must never execute a command.
function quantityCommand(
  key: string, replayKey: string, max: number,
  issue: (api: KernelApi) => unknown, replay: (api: KernelApi) => unknown,
) {
  const mode = rt.failed ? 'recovery' : 'dedicated';
  const owner = rt.isolated(mode, key), review = rt.isolated(mode, replayKey);
  if (!review?.enabled) return;
  return owner?.call(api => {
    const command = word(issue(api), 1, max);
    const second = review.call(reader => word(replay(reader), 1, max));
    if (second === undefined) return;
    if (second !== command) throw new Error('Invalid quantity command');
    return command;
  });
}

const priceView = new DataView(new ArrayBuffer(8));
function priceWord(price: number) {
  priceView.setFloat64(0, price);
  return priceView.getBigUint64(0);
}

export function quantityEntry(internal: boolean, source: boolean, wide: boolean) {
  if (typeof internal !== 'boolean' || typeof source !== 'boolean' || typeof wide !== 'boolean') return;
  const args = [+internal, +source, +wide] as const;
  return quantityCommand('quantity_entry', 'review_quantity_entry', 4,
    ({ fn }) => fn.quantity_entry(...args), ({ fn }) => fn.review_quantity_entry(...args));
}

export function quantityRead(price: number) {
  if (typeof price !== 'number') return;
  const bits = priceWord(price);
  return quantityCommand('quantity_read', 'review_quantity_read', 3,
    ({ fn }) => fn.quantity_read(bits), ({ fn }) => fn.review_quantity_read(bits));
}

function quantityTag(n: number) {
  return Number.isInteger(n) && Object.is(n, n >>> 0) && n <= 2;
}

export function quantityProbe(mode: number, point: number, authored: number) {
  if (!Number.isInteger(mode) || mode < 1 || mode > 4 ||
      !quantityTag(point) || !quantityTag(authored)) return;
  const args = [mode, point, authored] as const;
  return quantityCommand('quantity_probe', 'review_quantity_probe', 3,
    ({ fn }) => fn.quantity_probe(...args), ({ fn }) => fn.review_quantity_probe(...args));
}

export function quantityTerm(mode: number, point: number, authored: boolean, prefix: number, price: number) {
  if (typeof authored !== 'boolean' || typeof price !== 'number' ||
      !Number.isInteger(mode) || mode < 1 || mode > 4 ||
      !quantityTag(point) || !quantityTag(prefix)) return;
  const args = [mode, point, +authored, prefix, priceWord(price)] as const;
  return quantityCommand('quantity_term', 'review_quantity_term', 11,
    ({ fn }) => fn.quantity_term(...args), ({ fn }) => fn.review_quantity_term(...args));
}

// Lease only scalar receipts for this single fold. Do not prefetch a
// future getter, even on long zero runs. Two recent price words cover
// sparse 0/1 rows and keep the two signed zeros distinct. No coordinate,
// coefficient or arithmetic result is cached. NaNs are never reused.
export function quantityCommands(mode: number) {
  const probes = new Uint8Array(9);
  function probe(point: number, authored: number) {
    if (!quantityTag(point) || !quantityTag(authored)) return;
    const slot = point * 3 + authored;
    const old = probes[slot];
    if (old) return old;
    const tag = quantityProbe(mode, point, authored);
    if (tag) probes[slot] = tag;
    return tag;
  }
  let a: number, b: number, first: number | undefined, second: number | undefined;
  let x: number, source: boolean, prior: number, unit: number, last: number | undefined;
  function read(price: number) {
    if (first && price === a && Object.is(price, a)) return first;
    if (second && price === b && Object.is(price, b)) return second;
    const tag = quantityRead(price);
    if (!tag) return;
    b = a;
    second = first;
    a = price;
    first = tag;
    return tag;
  }
  function term(point: number, authored: boolean, prefix: number, price: number) {
    if (last && Object.is(point, x) && authored === source && Object.is(prefix, prior) &&
        price === unit && Object.is(price, unit)) return last;
    const command = quantityTerm(mode, point, authored, prefix, price);
    if (!command) return;
    x = point;
    source = authored;
    prior = prefix;
    unit = price;
    last = command;
    return command;
  }
  return { read, probe, term };
}
