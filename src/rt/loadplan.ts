import { wasm } from './loadplan.generated';
import { runtime, type KernelApi } from './runtime';
import { rattleOnly } from './execution';
import { limbSub } from './limbadd';
import { gcdInteger, multiplyInteger, quotientInteger } from './extendedInteger';
import type { Term, Variable } from '../globalTypes';

const rt = runtime('loadplan', wasm);
const stride = 18; // positive weight, weighted capacity, sixteen signed priorities
const limit = 1n << 63n;
const fits = (x: bigint) => typeof x === 'bigint' && x >= -limit && x < limit;

/** Sort costs per unit of weighted load and fill exactly total. Both caps
 * and used are weighted amounts, indexed by original axis. A refusal,
 * including insufficient capacity, leaves the decision to the caller. */
export function loadPlan(weights: readonly bigint[], caps: readonly bigint[],
                         costs: readonly (readonly bigint[])[], total: bigint):
    { order: number[]; used: bigint[] } | undefined {
  if (!rt.enabled || !Array.isArray(weights) || !Array.isArray(caps) || !Array.isArray(costs)
    || !fits(total) || total < 0n) return;
  const n = weights.length, levels = costs.length;
  if (n > 64 || caps.length !== n || levels > 16) return;
  for (const row of costs) if (!Array.isArray(row) || row.length !== n) return;
  for (let i = 0; i < n; i++) {
    if (!fits(weights[i]) || weights[i] <= 0n || !fits(caps[i]) || caps[i] < 0n) return;
  }
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(8 * (stride + 2) * n);
    const data = new BigInt64Array(buffer, Number(ptr), stride * n);
    for (let i = 0; i < n; i++) {
      const base = stride * i;
      data[base] = weights[i];
      data[base + 1] = caps[i];
      for (let level = 0; level < levels; level++) {
        const cost = costs[level][i];
        if (!fits(cost)) return;
        data[base + 2 + level] = cost;
      }
    }
    const count = BigInt(n), out = ptr + BigInt(8 * stride) * count;
    if (fn.allocate(ptr, count, BigInt(levels), total, out, count) !== 1) return;
    const values = new BigInt64Array(memory.buffer, Number(out), 2 * n);
    const order = new Array<number>(n).fill(-1), used: bigint[] = [];
    for (let i = 0; i < n; i++) {
      const rank = Number(values[2*i]), amount = values[2*i+1];
      if (rank < 0 || rank >= n || order[rank] !== -1 || amount < 0n || amount > caps[i]) return;
      order[rank] = i;
      used.push(amount);
    }
    return { order, used };
  });
}

// Five columns for the producer. Start every review from the original
// magnitudes in a fresh packet, never the producer's mutable view.
type HeatPair = [bigint, bigint];
const heatLimit = 1n << 12288n;
function invalid(): never { throw new Error('Invalid withdrawal receipt'); }

function packet(api: KernelApi, columns: bigint[], stride: number, width: number) {
  const data = new Uint32Array(stride * width);
  for (const [j, value] of columns.entries()) {
    let x = value;
    for (let i = j; i < data.length; i += stride) {
      data[i] = Number(x & 0xffff_ffffn);
      x >>= 32n;
    }
    if (x !== 0n) invalid();
  }
  const { ptr, buffer } = api.workspace(data.byteLength);
  new Uint32Array(buffer, Number(ptr), data.length).set(data);
  return { ptr, intact() {
    const read = new Uint32Array(api.memory.buffer, Number(ptr), data.length);
    if (!data.every((x,i) => x === read[i])) invalid();
  }};
}

// Two positive thermal intensities, a required heat and two available
// heats, all in common exact units. A fixed bit makes the corresponding
// capacity an equality. null has a checked infeasibility witness.
function checkedWithdrawal<T>(a: bigint, b: bigint, q: bigint, ca: bigint, cb: bigint, fixed: number,
    finish: (api: KernelApi, used: HeatPair) => T): T | null | undefined {
  if (!rt.enabled || !Number.isInteger(fixed) || fixed < 0 || fixed > 3) return;
  const columns = [a, b, q, ca, cb];
  if (!columns.every(x => typeof x === 'bigint' && x >= 0n && x < heatLimit) || !a || !b || !q) return;
  const width = Math.ceil((a | b | q | ca | cb).toString(16).length / 8);
  return rt.call<T | null | undefined>(api => {
    const input = packet(api, columns, 5, width);
    const code = api.fn.withdrawal(input.ptr, BigInt(width), fixed);
    input.intact();
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 5) invalid();
    let pair: HeatPair;
    if (code === 2 || code === 3) {
      const used = code === 2 ? ca : cb;
      const rest = rattleOnly ? limbSub(q,used) : q - used;
      if (rest === undefined) return;
      pair = code === 2 ? [used, rest] : [rest, used];
    } else if (code === 4) pair = [q,0n];
    else if (code === 5) pair = [0n,q];
    else pair = [0n,0n];
    const proof = packet(api, [...columns,...pair], 17, width);
    const checked = api.fn.review_withdrawal(proof.ptr, BigInt(width), fixed, code);
    proof.intact();
    if (checked === 6 && (code === 2 || code === 3)) return;
    if (checked !== code) invalid();
    return code === 1 ? null : finish(api,pair);
  });
}

export function withdrawalPlan(a: bigint, b: bigint, q: bigint, ca: bigint, cb: bigint, fixed: number) {
  return checkedWithdrawal(a,b,q,ca,cb,fixed,(_api,used) => used);
}

type WithdrawalModel = {
  variables: readonly Variable[];
  supplies: readonly (HeatPair | undefined)[];
  heat: readonly Term[];
};

// Keep both reviews in the same runtime scope. Do not expose a reduced
// coordinate until its original physical equation also has a receipt.
export function withdrawalPoint(a: bigint, b: bigint, q: bigint, ca: bigint, cb: bigint, fixed: number,
    { variables, supplies, heat }: WithdrawalModel) {
  return checkedWithdrawal(a,b,q,ca,cb,fixed,(api,used) => {
    const mul = rattleOnly ? multiplyInteger : (x: bigint,y: bigint) => x*y;
    const quotient = rattleOnly ? quotientInteger : (x: bigint,y: bigint) => x/y;
    const point = used.map((n, i) => {
      const d = i === 0 ? a : b;
      const g = gcdInteger(n,d);
      return { numerator: quotient(n,g), denominator: quotient(d,g) };
    });
    const [x,y] = point;
    // The physical row may need up to 4096 + 2*12288 bits after
    // clearing the returned denominators. Keep the uncancelled products.
    const columns = point.flatMap(({numerator:n, denominator:d},i) => {
      const hi = mul(variables[i].hi,d);
      const s = supplies[i];
      return [n, d, hi, mul(n,i === 0 ? a : b), mul(used[i],d),
        s ? mul(n,s[1]) : n, s ? mul(s[0],d) : hi];
    });
    columns.push(mul(mul(heat[0][0],x.numerator),y.denominator),
      mul(mul(heat[1][0],y.numerator),x.denominator),
      mul(mul(-heat[2][0],x.denominator),y.denominator));
    const width = Math.ceil(Math.max(...columns.map(x => x.toString(16).length)) / 8);
    if (width > 896) invalid();
    const proof = packet(api,columns,17,width);
    const checked = api.fn.review_coordinates(proof.ptr, BigInt(width), fixed);
    proof.intact();
    if (checked !== 1) invalid();
    return point;
  });
}
