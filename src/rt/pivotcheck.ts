// Exact LP recovery. The adapter checks the original packet and the
// result of the checked replay. Missing decisions decline the trial.
import type { LpCertificateIssueReason } from '../lp';
import { limbDot } from './limbfuse';
import { receiptWord, receiptWords } from './replayReceipt';
import { radixResiduals, witnessDirection } from './radixcheck';
import { wasm } from './pivotcheck.generated';
import { runtime } from './runtime';

const rt = runtime('pivotcheck', wasm);
export const pivotChecksEnabled = () => rt.enabled;
const within = (n: number, a: number, b: number) => Number.isInteger(n) && n >= a && n <= b;
function invalid(name: string): never { throw new Error('Invalid pivot check: ' + name); }

type Kind = 1 | 2 | 3;
type Vector = readonly bigint[];
const lower = -(1n << 63n), upper = -lower;
const narrow = (x: bigint) => lower <= x && x < upper;
const dotLimit = 1n << 16384n;

// A genuine i128 prefix overflow requests a wider calculation, even
// when later cancellation would bring the final dot product back in range.
function narrowDirection(kind: Kind, groups: readonly Vector[], weights: Vector) {
  const m = weights.length, n = groups.length * m;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(8*(n+m));
    const data = new BigInt64Array(buffer,Number(ptr),n+m);
    groups.forEach((row,i) => data.set(row,i*m));
    data.set(weights,n);
    const check = () => {
      if (memory.buffer !== buffer) invalid('direction');
      for (let j = 0; j < m; j++) if (data[n+j] !== weights[j]) invalid('weights');
      for (let i = 0; i < groups.length; i++)
        for (let j = 0; j < m; j++) if (groups[i][j] !== data[i*m+j]) invalid('coefficients');
    };
    const args = [ptr,BigInt(n),ptr+BigInt(8*n),BigInt(m),kind] as const;
    const code = fn.direction(...args);
    check();
    if (!Object.is(code,fn.review_direction(...args))) invalid('direction');
    check();
    return code === 0 ? null : code === 2;
  });
}

// Price the transposed groups with cost zero and vector -weights.
// Each returned residual is then the original dot, even for an empty
// column. At most 192 products of magnitudes below 2^736 keep all
// prefixes below 2^1480. Only this private counter pays for reads.
// Direction checks never spend the caller's pivot or certificate budget.
function batchDots(groups: readonly Vector[], weights: Vector) {
  const jobs = groups.length, m = weights.length;
  if (jobs < 8 || jobs > 192) return;
  const rows = new Array<bigint[]>(m);
  const numerators = new Array<bigint>(m);
  for (let j = 0; j < m; j++) {
    numerators[j] = -weights[j];
    const row = rows[j] = new Array<bigint>(jobs);
    for (let i = 0; i < jobs; i++) row[i] = groups[i][j];
  }
  const columns = Array.from({length:jobs},(_,i) => i);
  return radixResiduals(rows,columns,undefined,{numerators,denominator:1n},
    {operations:0},jobs*m,dotLimit);
}

// This is a signed wire encoding, never a two's-complement truncation.
// The endpoints are outside every guard boundary. Keep the full words
// unchanged for dot products and verify both representations on replay.
function pivotGuard(mode: 1 | 2, parts: readonly Vector[]) {
  const sizes = parts.map(row => row.length);
  const count = sizes.reduce((sum,n) => sum+n,0);
  const words = new Int32Array(count), originals = new Array<bigint>(count);
  let k = 0;
  for (const row of parts) for (let i = 0; i < row.length; i++) {
    const x = row[i];
    if (typeof x !== 'bigint') return;
    originals[k] = x;
    words[k++] = x < -2147483648n ? -2147483648 : x > 2147483647n ? 2147483647 : Number(x);
  }
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(words.byteLength);
    const packet = new Int32Array(buffer,Number(ptr),count);
    packet.set(words);
    const check = () => {
      if (memory.buffer !== buffer) invalid('guard memory');
      for (let i = 0, at = 0; i < parts.length; i++) {
        const row = parts[i];
        if (row.length !== sizes[i]) invalid('guard shape');
        for (let j = 0; j < row.length; j++, at++) {
          if (row[j] !== originals[at] || packet[at] !== words[at]) invalid('guard words');
        }
      }
    };
    const size = BigInt(count);
    const code = fn.pivot_guard(ptr,size,mode);
    check();
    if ((code !== 1 && code !== 2) || fn.review_pivot_guard(ptr,size,mode,code) !== 1) invalid('guard');
    check();
    return code === 2;
  });
}

// Match the recover_start grant. These are the selected primitive
// matrix, RHS and objective before unitColumns, not the pivot proposal.
export function recoveryPeak(flat: Vector, rhs: Vector, cost: Vector) {
  if (!rt.enabled || !Array.isArray(flat) || !Array.isArray(rhs) || !Array.isArray(cost) ||
      !within(rhs.length,1,24) || !within(cost.length,1,32) || flat.length !== rhs.length*cost.length) return;
  return pivotGuard(2,[flat,rhs,cost]);
}

// Groups are [RHS, ...columns] for separation (1) and dependence (3),
// [cost, ...rows] for an improving ray (2).
// Direction alone checks only the grouped dot products. A primal ray
// needs both this test and nonnegativity of the restored coordinates.
export function direction(kind: Kind, groups: readonly Vector[], weights: Vector) {
  return checkGroups(kind,groups,weights,false);
}

export function improvingRay(groups: readonly Vector[], ray: Vector) {
  return checkGroups(2,groups,ray,true);
}

function checkGroups(kind: Kind, groups: readonly Vector[], weights: Vector, checkRay: boolean) {
  if (!Array.isArray(groups) || !Array.isArray(weights)) return;
  const m = weights.length;
  if (!rt.enabled || !within(kind,1,3) || !within(groups.length,1,193) || !within(m,1,192)) return;
  let small = true;
  for (const row of [weights,...groups]) {
    if (!row || row.length !== m) return;
    for (let j = 0; j < m; j++) {
      if (typeof row[j] !== 'bigint') return;
      if (!narrow(row[j])) small = false;
    }
  }
  if (checkRay) {
    // A negative coordinate rules this out even if it would disappear
    // in the wider sign-only dot receipt. No extra ledger entry applies.
    const nonnegative = pivotGuard(1,[weights]);
    if (nonnegative !== true) return nonnegative;
  }
  if (small) {
    const result = narrowDirection(kind,groups,weights);
    if (result !== null) return result;
  }
  // Retry a declined batch with the original scalar path. limb_dot
  // subtracts terms after the first. Verify each full dot against the
  // original operands before sending the signs to the decision kernel.
  const batch = batchDots(groups,weights);
  const factors = weights.map((v,j) => j === 0 ? v : -v);
  const signs: bigint[][] = [];
  for (const row of groups) {
    const proposal = batch?.(signs.length);
    if (batch && proposal === undefined) return;
    // limbDot already checks every prefix through the native word checker.
    // Check a batch against this replay as well, including the full magnitude.
    const value = limbDot(row,factors,dotLimit) ?? witnessDirection(row,weights);
    if (batch && value !== proposal) return;
    signs.push([value < 0n ? -1n : value > 0n ? 1n : 0n]);
  }
  return narrowDirection(kind,signs,[1n]) ?? undefined;
}

export function phaseBasis(basis: readonly number[], n: number) {
  const m = basis.length;
  if (!within(m,1,192) || !within(n,0,100000) || !basis.some(j => j >= n)) return;
  for (let k = 0; k < m; k++) if (!within(basis[k],0,n+m-1)) return;
  const size = m*(m+1);
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(4*(m+size));
    const ids = new Uint32Array(buffer,Number(ptr),m);
    const out = new Uint32Array(buffer,Number(ptr)+4*m,size);
    ids.set(basis);
    out.fill(0xffff_ffff);
    const ok = fn.phase_basis(ptr,BigInt(m),BigInt(n),ptr+BigInt(4*m),BigInt(size));
    if (memory.buffer !== buffer || ok !== 1) invalid('phase_basis');
    for (let k = 0, at = 0; k < m; k++) {
      const j = basis[k];
      if (ids[k] !== j) invalid('basis');
      for (let i = 0; i < m; i++) {
        const col = j < n ? j : n+1;
        const expected = j < n || j === n+i ? i*(n+2)+col+1 : 0;
        if (out[at++] !== expected) invalid('phase column');
      }
      if (out[at++] !== +(j >= n)) invalid('phase price');
    }
    return out.slice();
  });
}

// null requests the original exact dyadic decode. undefined means the
// trial itself is unavailable and must not supply prices.
export function priceGrid(xs: readonly number[]): bigint[] | null | undefined {
  const m = xs.length;
  if (!within(m,1,100000)) return;
  for (let j = 0; j < m; j++) if (!Number.isFinite(xs[j])) return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(16*m);
    const v = new Float64Array(buffer,Number(ptr),2*m);
    v.set(xs);
    v.fill(NaN,m);
    const args = [ptr,BigInt(m),ptr+BigInt(8*m),BigInt(m)] as const;
    const check = () => {
      if (memory.buffer !== buffer) invalid('price_grid');
      for (let i = 0; i < m; i++) if (!Object.is(v[i],xs[i])) invalid('prices');
    };
    const q = fn.price_grid(...args);
    check();
    const receipt = v.slice(m);
    v.fill(NaN,m);
    if (typeof q !== 'number' || !within(q,1,17) || fn.review_price_grid(...args) !== q) invalid('price_grid');
    check();
    if (q === 17) return null;
    const prices = new Array<bigint>(m);
    for (let i = 0; i < m; i++) {
      if (!Number.isSafeInteger(v[i+m]) || !Object.is(v[i+m],receipt[i])) invalid('price multiple');
      prices[i] = BigInt(receipt[i]);
    }
    return prices;
  });
}

function scalarDecision(name: 'rank_trial' | 'retry_vector' | 'tiny_row' | 'wrong_row',
  xs: readonly number[], args: number[]) {
  const m = xs.length;
  if (!within(m,0,1000000)) return;
  for (let i = 0; i < m; i++) if (typeof xs[i] !== 'number') return;
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(8*(m || 1));
    const data = new Float64Array(buffer,Number(ptr),m);
    if (name === 'rank_trial' && fn.rank_trial === fn.review_rank_trial) invalid(name);
    const original = name === 'rank_trial' ? xs.slice() : undefined;
    data.set(xs);
    const n = BigInt(m);
    const [a,b,c,d,e,f,g,h,i,j] = args;
    const check = () => {
      if (memory.buffer !== buffer) invalid(name);
      if (original && xs.length !== m) invalid(name);
      for (let i = 0; i < m; i++) {
        if (!Object.is(data[i],xs[i]) || (original && !Object.is(data[i],original[i]))) invalid(name);
      }
    };
    const code = name === 'rank_trial' ? fn.rank_trial(ptr,n,a,b,c,d,e,f,g,h,i,j)
      : name === 'retry_vector' ? fn.retry_vector(ptr,n,a)
      : name === 'tiny_row' ? fn.tiny_row(ptr,n,a,b) : fn.wrong_row(ptr,n,a,b);
    check();
    const replay = name === 'rank_trial' ? fn.review_rank_trial(ptr,n,a,b,c,d,e,f,g,h,i,j)
      : name === 'retry_vector' ? fn.review_retry_vector(ptr,n,a)
      : name === 'tiny_row' ? fn.review_tiny_row(ptr,n,a,b) : fn.review_wrong_row(ptr,n,a,b);
    if (name === 'rank_trial') {
      const trial = receiptWord(name,code,replay);
      if (trial > 2) invalid(name);
      check();
      return trial;
    }
    if (typeof code !== 'number' || !Object.is(code,replay)) invalid(name);
    check();
    return code;
  });
}

export function retryVector(xs: readonly number[], price: number) {
  if (typeof price !== 'number') return;
  return scalarDecision('retry_vector',xs,[price]);
}

export function wrongRow(xs: readonly number[], rhs: number, zeros: boolean) {
  if (!Number.isFinite(rhs) || !xs.every(Number.isFinite) || typeof zeros !== 'boolean') return;
  return scalarDecision('wrong_row',xs,[rhs,+zeros]);
}

export function tinyRow(xs: readonly number[], rhs: number, tol: number) {
  if (!Number.isFinite(rhs) || !Number.isFinite(tol)) return;
  return scalarDecision('tiny_row',xs,[rhs,tol]);
}

// Transfer the entire diagnostic list in source order. An empty list
// is different from a list containing only singular-basis failures.
const issueTags: Record<LpCertificateIssueReason, number> = {
  budget: 1, 'primal-infeasible': 2, 'artificial-residual': 3, 'singular-basis': 4,
  'negative-reduced-cost': 5, 'repair-budget': 6, 'non-finite': 7,
};

function issueTag(issue: { reason: LpCertificateIssueReason } | undefined) {
  const reason = issue?.reason;
  return typeof reason === 'string' && Object.hasOwn(issueTags,reason) ? issueTags[reason] : undefined;
}

export function rankShape(rows: number, cols: number, sourceRows: number, sourceCols: number,
  optimal: boolean, issues: readonly { reason: LpCertificateIssueReason }[] = []) {
  if (![rows,cols,sourceRows,sourceCols].every(x => within(x,0,0xffff_ffff) && !Object.is(x,-0))
      || typeof optimal !== 'boolean' || !Array.isArray(issues) || issues.length > 0x2000_0000 / 4) return;
  const count = issues.length;
  const tags = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const tag = issueTag(issues[i]);
    if (!Object.hasOwn(issues,i) || tag === undefined) return;
    tags[i] = tag;
  }
  return rt.call(({ fn, workspace, memory }) => {
    if (fn.rank_shape === fn.review_rank_shape) invalid('rank_shape');
    const { ptr, buffer } = workspace(4 * (count || 1));
    const data = new Uint32Array(buffer,Number(ptr),count);
    data.set(tags);
    const check = () => {
      if (buffer !== memory.buffer || issues.length !== count) invalid('rank_shape');
      for (let i = 0; i < count; i++) {
        if (data[i] !== tags[i] || !Object.hasOwn(issues,i)
          || issueTag(issues[i]) !== tags[i]) invalid('rank_shape');
      }
    };
    const args = [rows,cols,sourceRows,sourceCols,+optimal,ptr,BigInt(count)] as const;
    const first = fn.rank_shape(...args);
    check();
    const replay = fn.review_rank_shape(...args);
    check();
    const [singular,original] = receiptWords('rank_shape',2,first,replay);
    if (singular > 1 || original > 1) invalid('rank_shape');
    return { singular: singular === 1, original: original === 1 };
  });
}

export function rankTrial(cost: readonly number[], ruled: boolean, complete: boolean,
  partialDomain: boolean, conflict: boolean, infeasible: boolean, singular: boolean,
  request: boolean, equation: boolean, partial: boolean, original: boolean) {
  const flags = [ruled,complete,partialDomain,conflict,infeasible,singular,request,equation,partial,original];
  if (!flags.every(f => typeof f === 'boolean')) return;
  return scalarDecision('rank_trial',cost,flags.map(Number));
}

export function pivotWork(m: number, n: number, limit: number, remaining: number) {
  if (!within(m,1,64) || !within(n,1,64) || !within(limit,0,16)
      || !(remaining === Infinity || (Number.isSafeInteger(remaining) && remaining >= 0))) return;
  const left = Math.min(0x7fff_ffff,remaining);
  return rt.call(({ fn }) => {
    const code = fn.pivot_work(m,n,limit,left);
    if (typeof code !== 'number' || !Object.is(code,fn.review_pivot_work(m,n,limit,left))) invalid('pivot_work');
    return code;
  });
}

// Two placements use the same selected rows. Packed mode emits all
// structural columns first, followed by the unselected artificial tail.
export function mergeBasis(m: number, n: number, rows: ArrayLike<number>,
  columns: ArrayLike<number>, packed: boolean) {
  const r = rows.length;
  if (!within(m,1,64) || !within(n,1,64) || !within(r,0,Math.min(m,n))
      || columns.length !== r || typeof packed !== 'boolean') return;
  for (let j = 0; j < r; j++) {
    if (!within(rows[j],j ? rows[j-1]+1 : 0,m-1) || !within(columns[j],j ? columns[j-1]+1 : 0,n-1)) return;
  }
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(4*(2*r+m));
    const words = new Uint32Array(buffer,Number(ptr),2*r+m);
    words.set(rows);
    words.set(columns,r);
    words.fill(0xffff_ffff,2*r);
    const width = BigInt(r);
    const code = fn.merge_basis(ptr,width,ptr+4n*width,width,n,+packed,ptr+8n*width,BigInt(m));
    if (code !== 1 || memory.buffer !== buffer) invalid('merge_basis');
    const out = Array.from(words.subarray(2*r));
    const taken = new Set<number>();
    for (let j = 0; j < r; j++) {
      if (words[j] !== rows[j] || words[r+j] !== columns[j] ||
          out[packed ? j : rows[j]] !== columns[j]) invalid('merge selection');
      taken.add(rows[j]);
    }
    for (let i = 0, k = r; i < m; i++) {
      if (!taken.has(i) && out[packed ? k++ : i] !== n+i) invalid('merge artificial');
    }
    return out;
  });
}

// A structural proposal only. Never remove a column from the final
// separation test, even if its support has exactly one nonzero.
export function sharedColumns(rows: readonly Vector[], n: number) {
  const m = rows.length;
  if (!within(m,1,192) || !within(n,0,192)) return;
  for (const row of rows) {
    if (!row || row.length !== n+2) return;
    for (let j = 0; j < n; j++) if (typeof row[j] !== 'bigint') return;
  }
  return rt.call(({ fn, workspace, memory }) => {
    const cells = m*n;
    const { ptr, buffer } = workspace(cells+n || 1);
    const packet = new Uint8Array(buffer,Number(ptr),cells+n);
    for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) packet[j*m+i] = +!!rows[i][j];
    packet.fill(255,cells);
    const args = [ptr,BigInt(cells),BigInt(m),ptr+BigInt(cells),BigInt(n)] as const;
    const check = () => {
      if (memory.buffer !== buffer) invalid('shared_columns');
      for (let j = 0; j < n; j++) for (let i = 0; i < m; i++)
        if (packet[j*m+i] !== +!!rows[i][j]) invalid('incidence');
    };
    if (fn.shared_columns(...args) !== 1) invalid('shared_columns');
    check();
    const receipt = packet.slice(cells);
    packet.fill(255,cells);
    if (fn.review_shared_columns(...args) !== 1) invalid('shared_columns');
    check();
    const shared: number[] = [];
    for (let j = 0; j < n; j++) {
      if (receipt[j] !== packet[cells+j] || receipt[j] > 1) invalid('shared_columns');
      if (receipt[j]) shared.push(j);
    }
    return shared;
  });
}

export function rankSetup(k: number, n: number, mixed: boolean) {
  if (!within(k,0,64) || !within(n,1,64) || typeof mixed !== 'boolean') return;
  return rt.call(({ fn }) => {
    if (fn.rank_setup === fn.review_rank_setup) invalid('rank_setup');
    const cmd = receiptWord('rank_setup',fn.rank_setup(k,n,+mixed),fn.review_rank_setup(k,n,+mixed));
    if (cmd === 0 || cmd === 1 || cmd === 2 || cmd === 3) return cmd;
    invalid('rank_setup');
  });
}

export function rankFinish(separate: boolean, complete: boolean, blocked: boolean, exhausted: boolean) {
  if (![separate,complete,blocked,exhausted].every(x => typeof x === 'boolean')) return;
  return rt.call(({ fn }) => {
    if (fn.rank_finish === fn.review_rank_finish) invalid('rank_finish');
    const args = [+separate,+complete,+blocked,+exhausted] as const;
    const cmd = receiptWord('rank_finish',fn.rank_finish(...args),fn.review_rank_finish(...args));
    if (cmd === 0 || cmd === 1 || cmd === 2) return cmd;
    invalid('rank_finish');
  });
}
