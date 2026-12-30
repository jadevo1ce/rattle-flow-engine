import { wasm } from './pinports.generated';
import { rattleOnly } from './execution';
import { receiptWord } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('pinports', wasm, 65536, 'review_pin_lift', 'recover_pin_lift');
type Matrix = readonly (readonly bigint[])[];

function valid(A: Matrix, left: number) {
  if (!Array.isArray(A) || !A.length || A.length > 12 || !Array.isArray(A[0]) ||
      !Number.isInteger(left) || left < A.length || left > 16) return false;
  const n = A[0].length;
  if (n < A.length || n > 20) return false;
  for (const row of A) {
    if (!Array.isArray(row) || row.length !== n) return false;
    for (const x of row) if (typeof x !== 'bigint') return false;
  }
  return true;
}

// At most twenty columns. A bit occurring in two row masks cannot
// belong to a private column, regardless of either coefficient's sign.
function classify(A: Matrix) {
  const n = A[0].length, masks: number[] = [];
  let seen = 0, shared = 0;
  for (const row of A) {
    let mask = 0;
    for (let j = 0; j < n; j++) if (row[j]) mask |= 1 << j;
    if (!mask) return;
    shared |= seen & mask;
    seen |= mask;
    masks.push(mask);
  }
  const plan = new Uint8Array(3*A.length);
  let next = n;
  for (let i = 0; i < masks.length; i++) {
    const mask = masks[i], alone = mask & ~shared;
    if (!(mask & (mask-1)) || !alone || (alone & (alone-1))) continue;
    if (next === 20) return;
    const j = 31-Math.clz32(alone);
    plan.set([j+1,A[i][j] > 0n ? 1 : 2,++next],3*i);
  }
  if (next > n) return plan;
}

export function exactPinPortsPlan(A: Matrix, left: number) {
  if (valid(A,left)) return classify(A);
}

function verify(data: Uint8Array, offset: number, expected: ArrayLike<number>) {
  for (let i = 0; i < expected.length; i++) {
    if (data[offset+i] !== expected[i]) throw new Error('Invalid pin ports receipt');
  }
}

export function pinPortsPlan(A: Matrix, left: number) {
  if (!rt.enabled || !valid(A,left)) return;
  return rt.call(({fn,workspace,memory}) => {
    const m = A.length, n = A[0].length, size = m*n;
    const input = new Uint8Array(size);
    let at = 0;
    for (const row of A) for (const x of row) input[at++] = x < 0n ? 2 : x > 0n ? 1 : 0;
    const {ptr} = workspace(size+3*m);
    const args = [ptr,BigInt(size),BigInt(m),BigInt(n),BigInt(left),ptr+BigInt(size),BigInt(3*m)] as const;
    const view = () => new Uint8Array(memory.buffer,Number(ptr),size+3*m);
    function issue(review: boolean) {
      const data = view();
      data.set(input);
      data.fill(0xff,size);
      const count = review ? fn.review_pin_ports(...args) : fn.pin_ports(...args);
      const result = view();
      verify(result,0,input);
      return {count,plan:result.slice(size)};
    }
    const proposal = issue(false);
    if (Object.is(proposal.count,0)) return;
    const replay = issue(true);
    const count = receiptWord('pin_ports',proposal.count,replay.count);
    if (!count || count > m || count+n > 20) throw new Error('Invalid pin_ports count');
    verify(proposal.plan,0,replay.plan);
    return proposal.plan;
  });
}

// Check the full plan and basis, including unmarked rows. A newly
// introduced column may never be returned as an original basic variable.
export function exactPinPortsLift(plan: Uint8Array, n: number, ids: readonly number[]) {
  if (!(plan instanceof Uint8Array) || !Array.isArray(ids) || !Number.isInteger(n) ||
      !ids.length || ids.length > 12 || n < ids.length || n > 20 || plan.length !== 3*ids.length) return;
  for (const j of ids) if (!Number.isInteger(j) || j < 0 || j > 255) return;
  let next = n;
  for (let i = 0; i < ids.length; i++) {
    const j = ids[i], original = plan[3*i], sign = plan[3*i+1], extra = plan[3*i+2];
    if (j >= n || ids.indexOf(j) !== i) return false;
    if (!original) {
      if (sign || extra) return false;
    } else if (original !== j+1 || (sign !== 1 && sign !== 2) || extra !== ++next) return false;
  }
  return next > n && next <= 20;
}

type Lift = 'pin_lift' | 'review_pin_lift' | 'recover_pin_lift';

function liftPacket(api: KernelApi, name: Lift, plan: Uint8Array, n: number, ids: readonly number[]) {
  const p = plan.length, m = ids.length;
  const {ptr,buffer} = api.workspace(p+m);
  const data = new Uint8Array(buffer,Number(ptr),p+m);
  data.set(plan);
  data.set(ids,p);
  const args = [ptr,BigInt(p),BigInt(n),ptr+BigInt(p),BigInt(m)] as const;
  const status = name === 'pin_lift' ? api.fn.pin_lift(...args)
    : name === 'review_pin_lift' ? api.fn.review_pin_lift(...args) : api.fn.recover_pin_lift(...args);
  const result = new Uint8Array(api.memory.buffer,Number(ptr),p+m);
  verify(result,0,plan);
  verify(result,p,ids);
  if (status !== 1 && !Object.is(status,0)) throw new Error('Invalid pin_lift status');
  return status === 1;
}

export function pinPortsLift(plan: Uint8Array, n: number, ids: readonly number[]) {
  if (!rt.enabled || !(plan instanceof Uint8Array) || !Array.isArray(ids) || !Number.isInteger(n) ||
      !ids.length || ids.length > 12 || n < ids.length || n > 20 || plan.length !== 3*ids.length) return;
  for (const j of ids) if (!Number.isInteger(j) || j < 0 || j > 255) return;
  const result = rt.call(api => {
    const answer = liftPacket(api,'pin_lift',plan,n,ids);
    if (answer !== liftPacket(api,'review_pin_lift',plan,n,ids)) throw new Error('Invalid pin_lift status');
    return answer;
  });
  if (result !== undefined || !rattleOnly || !rt.failed) return result;
  // The old plan is frozen. After a primary failure only replay those
  // exact indices, in two fresh instances with independent failure latches.
  // A trap or disagreement here must never select another basis.
  return rt.isolated('recovery','recover_pin_lift')?.call(api => {
    const answer = liftPacket(api,'recover_pin_lift',plan,n,ids);
    const review = rt.isolated('recovery','review_pin_lift')?.call(peer =>
      liftPacket(peer,'review_pin_lift',plan,n,ids));
    if (answer !== review) throw new Error('Invalid pin_lift recovery');
    return answer;
  });
}
