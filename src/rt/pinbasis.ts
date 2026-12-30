import { wasm } from './pinbasis.generated';
import { rattleOnly } from './execution';
import { compareProducts } from './extendedInteger';
import { receiptWord, receiptWords } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';

const rt = runtime('pinbasis', wasm);
const policy = runtime('pinbasis.policy', wasm);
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

// Each row has [role, first+1, second+1], with 0 for absent columns.
// The last n bytes give the column roles. 0 core, 1 fixed, 2 port.
function classify(A: Matrix) {
  const m = A.length, n = A[0].length;
  const plan = new Uint8Array(3*m+n), roles = plan.subarray(3*m);
  const support = new Uint8Array(n);
  for (const row of A) for (let j = 0; j < n; j++) if (row[j]) support[j]++;
  let core = 0;
  for (let i = 0; i < m; i++) {
    let first = -1, count = 0, pos = 0, neg = 0, f = -1, g = -1;
    for (let j = 0; j < n; j++) {
      const x = A[i][j];
      if (!x) continue;
      first = j;
      count++;
      if (support[j] !== 1) continue;
      if (x > 0n) { f = j; pos++; }
      else { g = j; neg++; }
    }
    if (!count) return;
    if (count === 1) {
      if (roles[first]) return;
      roles[first] = 1;
      plan.set([1,first+1,0],3*i);
    } else if (pos && neg) {
      if (pos !== 1 || neg !== 1) return;
      roles[f] = roles[g] = 2;
      plan.set([2,f+1,g+1],3*i);
    } else if (++core > 2) return;
  }
  if (core === roles.filter(x => !x).length) return plan;
}

export function exactPinPlan(A: Matrix, left: number) {
  if (valid(A,left)) return classify(A);
}

function verify(bytes: Uint8Array, start: number, expected: Uint8Array) {
  for (let i = 0; i < expected.length; i++) {
    if (bytes[start+i] !== expected[i]) throw new Error('Invalid pin basis receipt');
  }
}

// A shape probe and an entry-size check have separate failure latches.
// false rejects an input before touching either structural solver. A missing
// size receipt permits a sign-only probe but can never issue an exact solve.
export function pinAdmitted(A: Matrix, b: readonly bigint[], c: readonly bigint[],
    left: number, oneSided: boolean): boolean | undefined {
  if (!Array.isArray(b) || !Array.isArray(c) || !valid(A,left)
      || b.length !== A.length || c.length !== A[0].length || (oneSided && c.length === 20)) return false;
  const m = b.length;
  let peak = 0n;
  for (const row of [b,c,...A]) for (const x of row) {
    if (typeof x !== 'bigint') return false;
    const mag = x < 0n ? -x : x;
    if (mag > peak) peak = mag;
  }
  if (!rattleOnly) return peak < (1n << BigInt(Math.floor(8160/m)));
  // Magnitudes are unsigned. The ABI carries a bit length, never a rounded
  // JavaScript number for an input coefficient.
  const bits = peak.toString(2).length;
  return policy.call(({fn}) => {
    const code = receiptWord('pin_room',fn.pin_room(m,bits),fn.review_pin_room(m,bits));
    if (code > 1) throw new Error('Invalid pin_room status');
    return code === 1;
  });
}

// Each report concerns the previous row. Only Rattle selects the pair,
// decides strict improvement and issues the pivot count. The compare
// service sees the original coefficients, including their signs.
export function pinCharge(A: Matrix, c: readonly bigint[], plan: Uint8Array) {
  const m = A.length, n = c.length;
  if (!rattleOnly) {
    for (let i=0; i<m; i++) if (plan[3*i] === 2) {
      const f = plan[3*i+1]-1, g = plan[3*i+2]-1;
      if (A[i][f]*c[g] <= A[i][g]*c[f]) return;
    }
    return m;
  }
  let report = 0;
  for (let i=0; i<=m; i++) {
    const step = policy.call(api => {
      const {ptr} = api.workspace(plan.length);
      const args = [ptr,BigInt(plan.length),BigInt(m),BigInt(i),report] as const;
      function issue(review: boolean) {
        new Uint8Array(api.memory.buffer,Number(ptr),plan.length).set(plan);
        const code = review ? api.fn.review_pin_price(...args) : api.fn.pin_price(...args);
        verify(new Uint8Array(api.memory.buffer,Number(ptr),plan.length),0,plan);
        return code;
      }
      const [action,f,g] = receiptWords('pin_price',3,issue(false),issue(true));
      if (action > 3 || (action === 1 && (i !== m || f !== m || g)) ||
          (action === 2 && (f || g || i === m)) ||
          (action === 3 && (i === m || !f || !g || f > n || g > n || f === g)))
        throw new Error('Invalid pin_price command');
      return {action,f,g};
    });
    if (!step || !step.action) return;
    if (step.action === 1) return step.f;
    report = 0;
    if (step.action === 3) {
      const f = step.f-1, g = step.g-1;
      const order = compareProducts(A[i][f],c[g],A[i][g],c[f]);
      report = order > 0 ? 1 : order < 0 ? 2 : 0;
    }
  }
}

// Re-stage from the host snapshot, overwriting every output byte with
// a sentinel before *each* call. A genuine decline is not a negative
// certificate. A positive result must match the full second packet.
function checked(api: KernelApi, name: 'pin_plan' | 'pin_choose', xs: Uint8Array,
    ys: Uint8Array, length: number, invoke: (ptr: bigint, review: boolean) => unknown) {
  const offset = xs.length + ys.length, size = offset+length;
  const {ptr} = api.workspace(size);
  const view = () => new Uint8Array(api.memory.buffer,Number(ptr),size);
  function issue(review: boolean) {
    const data = view();
    data.set(xs);
    data.set(ys,xs.length);
    data.fill(0xff,offset);
    const status = invoke(ptr,review);
    const result = view();
    verify(result,0,xs);
    verify(result,xs.length,ys);
    if (Object.is(status,0) && !review) return;
    if (status !== 1) throw new Error('Invalid '+name+' status');
    return result.slice(offset);
  }
  const value = issue(false);
  if (!value) return;
  const replay = issue(true);
  if (!replay) throw new Error('Invalid '+name+' status');
  verify(value,0,replay);
  return value;
}

export function pinPlan(A: Matrix, left: number) {
  if (!rt.enabled || !valid(A,left)) return;
  return rt.call(api => {
    const m = A.length, n = A[0].length, size = m*n, length = 3*m+n;
    const input = new Uint8Array(size);
    let at = 0;
    for (const row of A) for (const x of row) input[at++] = x < 0n ? 2 : x > 0n ? 1 : 0;
    return checked(api,'pin_plan',input,new Uint8Array(0),length,(ptr,review) => {
      const args = [ptr,BigInt(size),BigInt(m),BigInt(n),BigInt(left),ptr+BigInt(size),BigInt(length)] as const;
      return review ? api.fn.review_pin_plan(...args) : api.fn.pin_plan(...args);
    });
  });
}

// Verify the entire partition, including unselected ports. Matching core
// rows and columns in increasing order gives a stable basis index order.
export function exactPinChoose(plan: Uint8Array, signs: Uint8Array) {
  if (!(plan instanceof Uint8Array) || !(signs instanceof Uint8Array)) return;
  const m = signs.length, n = plan.length-3*m;
  if (!m || m > 12 || n < m || n > 20) return;
  const roles = plan.subarray(3*m), seen = new Uint8Array(n), basis: number[] = [];
  let next = 0, core = 0;
  for (let i = 0; i < m; i++) {
    const kind = plan[3*i], u = plan[3*i+1], v = plan[3*i+2];
    if (signs[i] > 2 || (kind !== 2 && signs[i])) return;
    if (!kind) {
      if (u || v || ++core > 2) return;
      while (next < n && roles[next]) next++;
      if (next === n) return;
      basis.push(next++);
    } else {
      if (kind > 2 || !u || roles[u-1] !== kind || seen[u-1]) return;
      seen[u-1] = kind;
      if (kind === 2) {
        if (!v || roles[v-1] !== kind || seen[v-1]) return;
        seen[v-1] = kind;
      } else if (v) return;
      basis.push((signs[i] === 2 ? v : u)-1);
    }
  }
  if (core !== roles.filter(x => !x).length || roles.some((role,j) => role !== seen[j])) return;
  return basis;
}

export function pinChoose(plan: Uint8Array, signs: Uint8Array) {
  if (!rt.enabled || !(plan instanceof Uint8Array) || !(signs instanceof Uint8Array)) return;
  const p = plan.length, m = signs.length, n = p-3*m;
  if (!m || m > 12 || n < m || n > 20) return;
  return rt.call(api => {
    const ids = checked(api,'pin_choose',plan,signs,m,(ptr,review) => {
      const args = [ptr,BigInt(p),ptr+BigInt(p),BigInt(m),ptr+BigInt(p+m),BigInt(m)] as const;
      return review ? api.fn.review_pin_choose(...args) : api.fn.pin_choose(...args);
    });
    if (ids) return Array.from(ids);
  });
}
