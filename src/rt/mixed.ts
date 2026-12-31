import * as exactInt from './replayInteger';
import {
  addRational, compareRational, rationalFromNumber,
  rationalParts, type SourceRational,
} from './replayRational';
import { lpMin, type LpResult } from '../lp';
import { emptyPhaseStatus } from './lpphase';
import { isLegacySolveBlocked, legacyCalculation, rattleOnly } from './execution';
import { capturePoint, commitPrice, currentPrice, openPrice, shiftedPrice, type PriceFrame } from './lockedPrice';
import { verifyMixedRows } from './radixcheck';
import { exactQuantity } from '../exactQuantity';
import { extendMixedRow, mixedApproximation, mixedRightSides, rememberMixedOptimum, type MixedRhs } from './mixedLocks';
import {
  covered, extendsDomain, historyBytes, matchesDomain, recordPath, repeatCut, stageHistory, startPaths, type Cut, type EmptyPaths,
} from './emptyPaths';
import { feasibleAmounts } from './amounts';
import { priorityGoal } from './priority';
import { reviewStep } from './stepplan';
import { matchesGroupProjection } from './mixedguard';
import { driveCut } from './limbdiv';
import { limbFuse } from './limbfuse';
import { limbSign } from './limbadd';
import { optionalAdd, optionalFraction } from './strictRational';
import { wasm } from './mixed.generated';
import { kernelFailureEpoch, runtime, type KernelApi } from './runtime';

// Register statistics only in bundles that include this solver.
const rt = /* @__PURE__ */ runtime('mixed', wasm);
const zero: SourceRational = { numerator: '0', denominator: '1' };
const maxWord = (1n << 64n) - 1n;
type Witness = { exact: SourceRational[]; cost: SourceRational };
type Candidate = { x: number[]; value: number; cost: SourceRational; counts: bigint[] };
const maxDepth = 80;
const tableDepth = 3;

// One allocation per search. For deeper paths, reserve a contiguous
// branch table bounded by the same 100000 cells as dispatch and inspect.
// Keep the original single-row layout if this would displace history.
function stage(api: KernelApi, groups: number[][], n: number, rows: number, budget: number, paths?: EmptyPaths) {
  const entries = groups.reduce((count, group) => count + group.length, 0);
  const prefix = 32 * maxDepth + 16 * groups.length + 4 * entries;
  const single = n + maxDepth + 1;
  if (prefix + single > 0x2000_0000) return;
  const align = (bytes: number) => Math.ceil(bytes / 8) * 8;
  const extra = historyBytes(paths);
  const keep = extra > 0 && align(prefix + single) + extra <= 0x2000_0000;
  const depth = Math.min(maxDepth, budget - 1, 192 - rows);
  const cells = Math.min(100000, depth * (n + depth + 1));
  const packed = prefix + 8 * (depth + groups.length) + Math.max(single, cells);
  const batch = depth >= tableDepth && align(packed) + (keep ? extra : 0) <= 0x2000_0000;
  const bytes = batch ? packed : prefix + single;
  const start = align(bytes);
  const { ptr: path, buffer } = api.workspace(keep ? start + extra : bytes);
  const history = keep && paths ? stageHistory(buffer, path + BigInt(start), paths) : undefined;
  const ratios = path + BigInt(32 * maxDepth);
  const limits = ratios + BigInt(16 * groups.length);
  const ranges = limits + BigInt(batch ? 8 * depth : 0);
  const columns = ranges + BigInt(batch ? 8 * groups.length : 0);
  const row = columns + BigInt(4 * entries);
  const table = new Uint32Array(buffer, Number(columns), entries);
  const spans = batch ? new Uint32Array(buffer, Number(ranges), 2 * groups.length) : undefined;
  let offset = 0;
  const drivers = groups.map((group, i) => {
    const lo = offset;
    const start = columns + BigInt(4 * offset);
    table.set(group, offset);
    offset += group.length;
    if (spans) { spans[2*i] = lo; spans[2*i+1] = offset; }
    return { start, length: BigInt(group.length), lo, hi: offset };
  });
  const trail = batch ? { limits, ranges, depth, cells } : undefined;
  return { path, ratios, row, drivers, history, columns, entries, trail, n };
}
type Arena = NonNullable<ReturnType<typeof stage>>;

function equalWords(a: ArrayLike<number>, b: ArrayLike<number>) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

// Check only transport identity. Which frame advances, which sibling
// remains pending and when a root bound can end a search belong to Rattle.
function pathMatches(api: KernelApi, ptr: bigint, cuts: Cut[]) {
  const words = new BigUint64Array(api.memory.buffer, Number(ptr), 4 * cuts.length);
  for (let i = 0; i < cuts.length; i++) {
    const cut = cuts[i];
    if (words[4*i] !== BigInt(cut.group) || words[4*i+1] !== cut.low || words[4*i+2] !== cut.high
        || words[4*i+3] !== BigInt(cut.upper)) return false;
  }
  return true;
}

function transition(api: KernelApi, ptr: bigint, length: number, propose: () => unknown, review: () => unknown) {
  const view = () => new Uint32Array(api.memory.buffer, Number(ptr), 8 * length);
  const before = view().slice();
  const raw = propose();
  if (typeof raw !== 'bigint') return;
  const changed = view().slice();
  view().set(before);
  if (review() !== raw || !equalWords(changed, view())) return;
  return Number(raw);
}

// A host LP exception is local to this attempt. It does not imply the
// Wasm instance itself trapped, nor that a different model will fail.
function request(solve: typeof lpMin, rows: number[][], rhs: number[], cost: number[]) {
  try {
    const options = { certifyOptimalFace: true, certifyInfeasible: true, retainExactPrimal: true, mixedCertificate: true };
    if (solve === lpMin) return solve(rows, rhs, cost, options);
    // Keep the witness replay independent of mutable callback arguments.
    // A different repair objective could turn a feasible child's zero
    // violation into a positive one and incorrectly prune its optimum.
    const sent = rows.map(row => extendMixedRow(row, []));
    const sides = rhs.slice(), objective = cost.slice();
    const result = solve(sent, sides, objective, options);
    if (!equalWords(sides, rhs) || !equalWords(objective, cost) || sent.length !== rows.length) return;
    for (let i = 0; i < rows.length; i++) if (!sent[i] || !equalWords(sent[i], rows[i])) return;
    return result;
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return undefined;
  }
}

function witness(
  result: LpResult, rows: number[][], rhs: number[], cost: number[], mixedRhs: MixedRhs, batch = false,
): Witness | undefined {
  const values = result.exactValues;
  if (result.status !== 'optimal' || !Number.isFinite(result.value) || result.x?.length !== cost.length
    || !result.x.every(Number.isFinite) || result.optimalFaceCertificateComplete !== true || result.certificateIssues?.length
    || result.unverifiedVariableIndices?.length || !values || values.length !== cost.length) return;
  return checkedPoint(values, rows, rhs, cost, mixedRhs, batch);
}

// A shifted price has a zero dual lower bound. Recheck every primal
// coordinate and equation, including branch slacks and new exact locks.
function checkedPoint(values: (SourceRational | undefined)[], rows: number[][], rhs: number[], cost: number[],
  mixedRhs: MixedRhs, batch: boolean): Witness | undefined {
  if (values.length !== cost.length) return;
  const exact: SourceRational[] = [];
  const points: { numerator: bigint; denominator: bigint }[] | undefined = batch ? [] : undefined;
  for (const value of values) {
    const parts = value && rationalParts(value);
    if (!value || !parts || parts.numerator < 0n) return;
    exact.push(value);
    if (batch && !parts.numerator && value.numerator !== '0') batch = false;
    points?.push(parts);
  }
  if (!batch || !points || !verifyMixedRows(rows, rhs, points, mixedRhs)) {
    for (let i = 0; i < rows.length; i++) {
      const source = mixedRhs.get(i);
      const lhs = exactQuantity(rows[i], exact, undefined, source?.wide, false, 'proposal');
      const target = source?.cost ?? rationalFromNumber(rhs[i]);
      if (!lhs || !target || compareRational(lhs, target) !== 0) return;
    }
  }
  const objective = exactQuantity(cost, exact, undefined, undefined, batch, 'proposal');
  if (objective) return { exact, cost: objective };
}

// Guard each referenced input on both traversals, including the sparse
// slice boundaries. Both signs of zero address the first column. LP row
// coefficients and cache keys still use sign-sensitive identity.
function checkedBranches(api: KernelApi, mem: Arena, n: number, groups: number[][],
  cuts: Cut[], repair: boolean, path: () => boolean) {
  const depth = cuts.length;
  const size = n + depth + Number(repair);
  const { trail, drivers } = mem;
  if (groups.length !== drivers.length || n !== mem.n || depth > maxDepth || n > 100000 || depth * size > 100000) return;
  const matrix = new Int8Array(depth * size);
  const limits = new BigUint64Array(depth);
  const bytes = (length: number) => new Int8Array(api.memory.buffer, Number(mem.row), length);
  const unchanged = (first: number, end: number) => {
    if (!path()) return false;
    const buffer = api.memory.buffer;
    const spans = trail && new Uint32Array(buffer, Number(trail.ranges), drivers.length * 2);
    const columns = new Uint32Array(buffer, Number(mem.columns), mem.entries);
    for (let i = first; i < end; i++) {
      const g = cuts[i].group, driver = drivers[g], original = groups[g];
      if (!driver || !original || original.length !== driver.hi - driver.lo
        || (spans && (spans[2*g] !== driver.lo || spans[2*g+1] !== driver.hi))) return false;
      for (let j = 0; j < original.length; j++) if (original[j] !== columns[driver.lo + j]) return false;
    }
    return true;
  };
  if (trail && depth >= tableDepth) {
    if (depth > trail.depth || matrix.length > trail.cells || !unchanged(0, depth)) return;
    const rhs = () => new BigUint64Array(api.memory.buffer, Number(trail.limits), depth);
    const args = [mem.row, BigInt(matrix.length), trail.limits, BigInt(depth),
      trail.ranges, BigInt(drivers.length), mem.columns, BigInt(mem.entries),
      mem.path, BigInt(depth), BigInt(n), Number(repair)] as const;
    bytes(matrix.length).fill(0);
    rhs().fill(maxWord);
    const built = api.fn.branch_rows(...args);
    if (!unchanged(0, depth) || built !== 1) return;
    matrix.set(bytes(matrix.length));
    limits.set(rhs());
    bytes(matrix.length).fill(0);
    rhs().fill(maxWord - 1n);
    const checked = api.fn.review_branch_rows(...args);
    if (!unchanged(0, depth) || checked !== 1 || !equalWords(matrix, bytes(matrix.length))) return;
    const echo = rhs();
    for (let i = 0; i < depth; i++) if (limits[i] !== echo[i] || limits[i] > BigInt(Number.MAX_SAFE_INTEGER)) return;
  } else {
    for (let i = 0; i < depth; i++) {
      if (!unchanged(i, i+1)) return;
      const driver = drivers[cuts[i].group];
      const args = [mem.row, BigInt(size), driver.start, driver.length, BigInt(n),
        mem.path, BigInt(depth), BigInt(i), Number(repair)] as const;
      bytes(size).fill(0);
      const bound = api.fn.branch_row(...args);
      if (!unchanged(i, i+1) || typeof bound !== 'bigint' || bound < 0n || bound > BigInt(Number.MAX_SAFE_INTEGER)) return;
      limits[i] = bound;
      const branch = matrix.subarray(i*size, (i+1)*size);
      branch.set(bytes(size));
      bytes(size).fill(0);
      const checked = api.fn.review_branch_row(...args);
      if (!unchanged(i, i+1) || checked !== bound || !equalWords(branch, bytes(size))) return;
    }
  }
  return { matrix, limits };
}

// Preserve the original coefficients, including signed zeros, and let
// Rattle populate the branch equations in order from the current path.
function model(api: KernelApi, mem: Arena, A: number[][], b: number[], c: number[],
  groups: number[][], cuts: Cut[], repair: boolean) {
  const depth = cuts.length;
  const padding = new Array<number>(depth + Number(repair)).fill(0);
  const rows = A.map(row => extendMixedRow(row, padding)), rhs = b.slice();
  const size = c.length + padding.length;
  const bytes = () => new Int8Array(api.memory.buffer, Number(mem.row), size);
  const path = () => {
    if (pathMatches(api, mem.path, cuts)) return true;
    // The next coverage lookup would see a corrupted history. Retire
    // this instance even if the row check gets there before covered().
    if (mem.history) throw new Error('Invalid mixed branch history');
    return false;
  };
  if (!path()) return;
  if (depth === 0 && !repair) {
    const intact = () => rows.length === A.length && rhs.length === rows.length;
    return { rows, rhs, cost: c.slice(), intact };
  }
  const staged = checkedBranches(api, mem, c.length, groups, cuts, repair, path);
  if (!staged) return;
  const { matrix, limits } = staged;
  for (let i = 0; i < depth; i++) {
    const branch = new Array<number>(size);
    for (let j = 0; j < size; j++) branch[j] = matrix[i*size+j];
    rows.push(branch);
    rhs.push(Number(limits[i]));
  }
  let cost: number[];
  if (!repair) cost = c.concat(padding);
  else {
    bytes().fill(0);
    if (api.fn.repair_goal(mem.row, BigInt(size)) !== undefined) return;
    cost = Array.from(bytes());
    bytes().fill(0);
    if (api.fn.review_repair_goal(mem.row, BigInt(size)) !== undefined || !equalWords(cost,bytes()) || !path()) return;
  }
  // Preserve the independently reviewed repair price as well as the
  // branch rows. They bind both attempts to the very same violation LP.
  const goal = repair ? cost.slice() : undefined;
  const intact = () => {
    if (!path() || rows.length !== A.length + depth || rhs.length !== rows.length
        || (goal && !equalWords(goal, cost))) return false;
    for (let i = 0; i < depth; i++) {
      const branch = rows[A.length+i];
      if (branch?.length !== size || !Object.is(Number(limits[i]), rhs[A.length+i])) return false;
      for (let j = 0; j < size; j++) if (!Object.is(matrix[i*size+j], branch[j])) return false;
    }
    return true;
  };
  return { rows, rhs, cost, intact };
}

// The splitter consumes the verified fold in source order. The first
// operand needs normalization, but no addition to an artificial zero.
function driverTotal(group: number[], values: SourceRational[]) {
  const first = rationalParts(values[group[0]]);
  if (!first) return;
  if (group.length === 1 && first.denominator === 1n) return first;
  let sum = optionalFraction(first.numerator, first.denominator);
  for (let i = 1; sum && i < group.length; i++) sum = optionalAdd(sum, values[group[i]]);
  return sum && rationalParts(sum);
}

// Independent check of an integral candidate or a proposed split.
function replayTotal(group: number[], values: SourceRational[]) {
  let sum = zero;
  for (const j of group) {
    const next = addRational(sum, values[j]);
    if (!next) return;
    sum = next;
  }
  return rationalParts(sum);
}

function materialize(A: number[][], b: number[], c: number[], groups: number[][],
  lp: Witness, ratios: BigUint64Array): Candidate | undefined {
  const x: number[] = [];
  for (let j = 0; j < c.length; j++) {
    const value = mixedApproximation(lp.exact[j]);
    if (value == null || value < 0) return;
    x.push(value);
  }
  // Check the exact driver sum independently before projecting to the UI.
  // A floating-point guard may reject a projection, never certify an integer.
  // driverTotal reduces every sum. An integral result already carries
  // its count over 1. Verify it against the source, outside the arena.
  const counts: bigint[] = [];
  if (ratios.length !== 2 * groups.length) return;
  for (const [i,group] of groups.entries()) {
    const count = ratios[2*i];
    if (ratios[2*i+1] !== 1n) return;
    const total = replayTotal(group, lp.exact);
    if (!total || total.numerator !== exactInt.mul(count, total.denominator)) return;
    if (!matchesGroupProjection(x, group, count)) return;
    counts.push(count);
  }
  if (!feasibleAmounts(A, b, x, c.length, groups)) return;
  const goal = mixedApproximation(lp.cost);
  if (goal == null) return;
  const value = priorityGoal(c, x, goal);
  if (value == null) return;
  return { x, value, cost: lp.cost, counts };
}

// Only the LP witness replay above compares on the host. Incumbent order,
// root-bound equality and positive violation are search decisions. A failed
// cross difference cannot certify a tie, a prune or an empty child.
function compareCosts(left: SourceRational, right: SourceRational) {
  // Parse the captured spellings so a second read cannot substitute a
  // different source fraction between validation and conversion.
  const x = rattleOnly && left ? { numerator: left.numerator, denominator: left.denominator } : left;
  const y = rattleOnly && right ? { numerator: right.numerator, denominator: right.denominator } : right;
  const a = rationalParts(x), b = rationalParts(y);
  if (!a || !b) return;
  const epoch = kernelFailureEpoch();
  const intact = () => left.numerator === x.numerator && left.denominator === x.denominator
    && right.numerator === y.numerator && right.denominator === y.denominator && kernelFailureEpoch() === epoch;
  const difference = limbFuse(a.numerator, b.denominator, -b.numerator, a.denominator);
  if (difference === undefined) return;
  if (!rattleOnly) return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  if (!intact()) return;
  const order = limbSign(difference);
  if (order !== undefined && intact()) return order;
}

// Records represent cuts of the integer domain, never LP values or scores.
// Most sums fit directly. A larger fraction strictly between k and k+1
// induces precisely the same integer cuts as (2k+1)/2 (wide_cut in AnTT).
function totals(groups: number[][], values: SourceRational[]) {
  // Keep a host-side copy for transport checks. The only wide division
  // needed for classification is driveCut, which independently checks
  // q*d+r=n and the reduced remainder before returning a representative.
  const ratios = new BigUint64Array(2 * groups.length);
  for (let i = 0; i < groups.length; i++) {
    const parts = driverTotal(groups[i], values) ?? (rattleOnly ? undefined
      : legacyCalculation('mixed.driverTotal', () => replayTotal(groups[i], values)));
    if (!parts || parts.numerator < 0n) return;
    let { numerator, denominator } = parts;
    if (numerator > maxWord || denominator > maxWord) {
      const cut = driveCut(numerator, denominator);
      if (cut === null || (!cut && rattleOnly)) return;
      const pair = cut ?? legacyCalculation('mixed.driverCut', () => {
        const whole = numerator / denominator;
        if (whole > BigInt(Number.MAX_SAFE_INTEGER)) return;
        return numerator % denominator ? [2n * whole + 1n, 2n] : [whole, 1n];
      });
      if (!pair) return;
      [numerator, denominator] = pair;
    }
    ratios[2 * i] = numerator;
    ratios[2 * i + 1] = denominator;
  }
  return ratios;
}

// Both entries read the same immutable image. Even an unused trailing
// ratio is protected. A missing or changed receipt declines this optional
// proposal before any child LP, without a second wide division request.
function classify(api: KernelApi, ptr: bigint, ratios: BigUint64Array,
    canvas: boolean, incumbent: boolean, competing: boolean, order: number) {
  const saved = new Uint32Array(ratios.buffer, ratios.byteOffset, 2 * ratios.length);
  const view = () => new Uint32Array(api.memory.buffer, Number(ptr), saved.length);
  const intact = () => {
    const data = view();
    for (let i = 0; i < saved.length; i++) if (data[i] !== saved[i]) return false;
    return true;
  };
  view().set(saved);
  const args = [+canvas, +incumbent, +competing, order, ptr, BigInt(ratios.length / 2)] as const;
  const raw = api.fn.classify(...args);
  if (typeof raw !== 'bigint' || !intact()) return;
  if (raw !== api.fn.review_classify(...args) || !intact()) return;
  return Number(raw);
}

// Native search optimizes one stage at a time. If competing integral
// allocations are tied at the public comparison precision, let the public
// 11-objective search resolve the tie, including its ordered count vector.
function competingCounts(best: Candidate, trial: Witness, groups: number[][]): boolean {
  const value = mixedApproximation(trial.cost);
  if (value == null) return true;
  if (Math.abs(value - best.value) > Math.max(1e-8, Math.max(Math.abs(value), Math.abs(best.value)) * 1e-9)) return false;
  let different = false;
  for (let i = 0; i < groups.length; i++) {
    const total = replayTotal(groups[i], trial.exact);
    if (!total) return true;
    if (exactInt.rem(total.numerator, total.denominator) !== 0n) return false;
    if (best.counts[i] !== exactInt.quot(total.numerator, total.denominator)) different = true;
  }
  return different;
}

// Minimize violation of the newest cut with every ancestor cut intact.
// Neither auxiliary solve counts as a search node. The Rattle command
// permits one retry for a built-in primal or reduced-cost certificate failure.
function proveEmpty(api: KernelApi, solve: typeof lpMin, depth: number,
  aux: NonNullable<ReturnType<typeof model>>, mixedRhs: MixedRhs): boolean {
  const { rows, rhs, cost } = aux;
  let trial = request(solve, rows, rhs, cost);
  let retried = false;
  for (;;) {
    // Always check the witness in the original order, including source locks.
    const proof = trial && witness(trial, rows, rhs, cost, mixedRhs, solve === lpMin);
    const positive = !!proof && compareCosts(proof.cost, zero) === 1;
    const negative = trial?.certificateIssues?.some(issue => issue.reason === 'negative-reduced-cost');
    const primal = trial?.certificateIssues?.some(issue => issue.reason === 'primal-infeasible');
    const args = [depth, Number(!!proof), Number(positive), Number(solve === lpMin),
      Number(!!negative), Number(!!primal), Number(retried)] as const;
    const command = api.fn.repair_order(...args);
    if (!Object.is(command, api.fn.review_repair_order(...args)) || !aux.intact()) return false;
    if (command !== 2 && command !== 3) return command === 1;
    // Change pivot priority without altering the matrix. Keep each row
    // object (and its source locks) paired with its original right side.
    const last = rows.length - 1;
    trial = command === 3
      ? request(solve, rows.slice().reverse(), rhs.slice().reverse(), cost)
      : request(solve, [rows[last], ...rows.slice(0, last)], [rhs[last], ...rhs.slice(0, last)], cost);
    retried = true;
  }
}

/** One minimization stage of A x = b, x >= 0, sum(x[group]) integral.
 * Rattle schedules the search and decides each LP disposition and both cuts.
 * Rattle stores the active path and pending siblings in one depth-first
 * stack. The host supplies exact arithmetic and primal/dual LP certificates.
 * A failed, empty or incomplete search returns no publication candidate.
 */
export function mixedProposal(
  A: number[][], b: number[], c: number[], groups: number[][], budget: number, solve: typeof lpMin = lpMin,
) {
  return search(A, b, c, groups, budget, solve, false);
}

// This path supplies a private proposal only. Cycle proofs and direct
// integer queries never opt in by accident.
export function mixedCanvasProposal(A: number[][], b: number[], c: number[], groups: number[][], budget: number, _lockOnly = false) {
  return search(A, b, c, groups, budget, lpMin, true);
}

type Frame = { saved?: EmptyPaths; price?: PriceFrame; lockOnly: boolean; current: () => boolean };

// A native frame owns this closure. Never share proofs across proposals
// or allow a caller to provide a callback or an initial set of proofs.
export function mixedCanvasSession(): typeof mixedCanvasProposal {
  let saved: EmptyPaths | undefined, price: PriceFrame | undefined, generation = 0;
  return (A, b, c, groups, budget, lockOnly = false) => {
    const id = ++generation;
    const frame = { saved, price, lockOnly: rattleOnly && lockOnly === true, current: () => id === generation };
    saved = undefined;
    price = undefined;
    const result = search(A, b, c, groups, budget, lpMin, true, frame);
    if (result && frame.current()) {
      saved = frame.saved;
      price = frame.price;
    }
    return result;
  };
}

// Only an intermediate objective is consumed here. Over x >= 0, c >= 0
// proves a lower bound of zero (zero dual prices). Independently prove
// attainment and integrality on the actual root. Never infer uniqueness.
function originPrice(paths: EmptyPaths, price: PriceFrame, rows: number[][], rhs: number[],
  cost: number[], groups: number[][], locks: MixedRhs) {
  if (rows.length !== paths.A.length || rhs.length !== rows.length || cost.length !== price.price.length) return;
  for (let i = 0; i < rhs.length; i++) {
    if (rhs[i] !== 0 || (locks.get(i)?.numerator ?? 0n) !== 0n) return;
  }
  // Check the unconstrained lower bound with the exact sign rule. A
  // negative price says nothing about this constrained problem.
  if (emptyPhaseStatus(cost, true) !== 'optimal') return;
  const point = checkedPoint(new Array<SourceRational>(cost.length).fill(zero), rows, rhs, cost, locks, true);
  if (point?.cost.numerator !== '0' || point.exact.length !== price.price.length
    || point.exact.some(x => x.numerator !== '0' || x.denominator !== '1')) return;
  const staged = mixedRightSides(rows, rhs);
  if (staged.size !== paths.locks.size || !extendsDomain(paths, rows, rhs, groups, staged)) return;
  for (let j = 0; j < price.price.length; j++) {
    if (!Object.is(cost[j], price.price[j]) || cost[j] < 0) return;
  }
  return point;
}

function finiteRow(values: number[]) {
  for (let j = 0; j < values.length; j++) {
    if (!Object.hasOwn(values, j) || !Number.isFinite(values[j])) return false;
  }
  return true;
}

// Group positions can be referenced by paths in later canvas stages.
// Reorder only independent exact searches, before their first LP. This
// operation never changes a row, a column or a group's recipe membership.
function orderedGroups(api: KernelApi, A: number[][], cost: number[], groups: number[][]): number[][] {
  if (groups.length < 2) return groups;
  const price = (j: number, value: number) => value === 1 && cost[j] === 0 ? 1
    : cost[j] !== 1 ? 0 : value === 1 ? 2 : value === -1 ? 3 : 0;
  const linked = new Set<number>();
  for (const row of A) {
    const columns: number[] = [];
    for (let j = 0; j < row.length && columns.length < 4; j++) if (row[j] !== 0) columns.push(j);
    if (columns.length !== 3) continue;
    const [a,b,c] = columns.map(j => price(j, row[j]));
    const key = api.fn.distance_axis(a,b,c);
    if (typeof key !== 'number' || !Object.is(key, api.fn.review_distance_axis(a,b,c)))
      throw new Error('Invalid distance axis');
    if (key) linked.add(columns[key - 1]);
  }
  if (!linked.size) return groups;
  const size = groups.length, n = BigInt(size);
  const flags = Uint8Array.from(groups, g => Number(g.length === 1 && linked.has(g[0])));
  const { ptr, buffer } = api.workspace(5 * size);
  const mask = ptr + 4n * n;
  new Uint8Array(buffer, Number(mask), size).set(flags);
  new Uint32Array(buffer, Number(ptr), size).fill(0xffff_ffff);
  if (api.fn.group_order(mask, n, ptr, n) !== undefined) throw new Error('Unexpected group order result');
  const echo = () => new Uint8Array(api.memory.buffer, Number(mask), size);
  const view = () => new Uint32Array(api.memory.buffer, Number(ptr), size);
  if (!equalWords(flags,echo())) throw new Error('Changed group flags');
  const order = view().slice();
  view().fill(0xffff_fffe);
  if (api.fn.review_group_order(mask, n, ptr, n) !== undefined || !equalWords(flags,echo()) || !equalWords(order,view()))
    throw new Error('Invalid integer group order');
  const result = new Array<number[]>(size);
  for (let i = 0; i < size; i++) result[order[i]] = groups[i];
  return result;
}

function search(A: number[][], b: number[], c: number[], groups: number[][], budget: number,
  solve: typeof lpMin, canvas: boolean, frame?: Frame): { x: number[]; value: number; spent: number; tiedPrice?: true } | undefined {
  const n = c.length;
  if (!rt.enabled || !groups.length || !n || !A.length || b.length !== A.length
    || !Number.isSafeInteger(budget) || budget <= 0 || budget > 0xffff_ffff
    || !finiteRow(c) || !finiteRow(b)) return;
  for (let i = 0; i < A.length; i++) {
    if (!Object.hasOwn(A, i) || A[i]?.length !== n || !finiteRow(A[i])) return;
  }
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    if (!Object.hasOwn(groups, i) || !group?.length || !finiteRow(group)
      || new Set(group).size !== group.length || group.some(j => !Number.isInteger(j) || j < 0 || j >= n)) return;
  }

  const mixedRhs = mixedRightSides(A, b);
  return rt.call(api => {
    if (!canvas && solve === lpMin) groups = orderedGroups(api, A, c, groups);
    const paths = frame && canvas && solve === lpMin && typeof api.fn.decide === 'function'
      && typeof api.fn.covered === 'function' ? startPaths(frame.saved, A, b, groups, mixedRhs) : undefined;
    const prices = paths && frame?.lockOnly ? openPrice(c) : undefined;
    const shift = prices && paths && frame?.price && frame.saved
      ? shiftedPrice(api, frame.saved, paths, frame.price, c, budget) : undefined;
    const mem = stage(api, groups, n, A.length, budget, paths);
    if (!mem) return;
    let best: Candidate | undefined, rootBound: SourceRational | undefined;
    // A later strict improvement excludes every branch tied at the old
    // price. A tie still on the winning face is a price proof only.
    let tied: SourceRational | undefined;
    let cursor = 1; // root, then depth + 1, or zero for an empty frontier
    // The mirror can veto a bad transition, never choose the next node.
    const cuts: Cut[] = [];
    const resume = (depth: number, accepted: boolean, hit: boolean) => {
      if (!pathMatches(api, mem.path, cuts)) return -1;
      const args = [mem.path, BigInt(depth), Number(canvas), Number(accepted), Number(hit)] as const;
      const next = transition(api, mem.path, depth,
        () => api.fn.resume(...args), () => api.fn.review_resume(...args));
      if (next == null) return -1;
      const size = next ? next - 1 : 0;
      const path = new BigUint64Array(api.memory.buffer, Number(mem.path), 4 * size);
      cuts.length = size;
      for (let i = 0; i < size; i++) cuts[i].upper = path[4*i+3] === 1n;
      return next;
    };
    let spent = 0, shifted = false, origin = false;
    for (;;) {
      if (!Number.isInteger(cursor) || cursor < 0 || cursor > maxDepth + 1) return;
      const depth = cursor ? cursor - 1 : 0;
      if (cuts.length !== depth || !pathMatches(api, mem.path, cuts)) return;
      const dispatch = [mem.path, BigInt(depth), Number(cursor !== 0), spent, budget,
        Number(!!best), Number(canvas), A.length, n] as const;
      const command = api.fn.dispatch(...dispatch);
      if (!pathMatches(api, mem.path, cuts) || !Object.is(command, api.fn.review_dispatch(...dispatch))
        || !pathMatches(api, mem.path, cuts)) return;
      if (command === 2 && best) {
        if (shifted && (!frame?.current() || !frame.price || !currentPrice(frame.price))) return;
        if (origin && (!frame?.current() || !prices || !currentPrice(prices))) return;
        if (frame) {
          frame.saved = paths;
          frame.price = prices && commitPrice(prices, spent, best.cost);
        }
        rememberMixedOptimum(best.x, c, best.cost);
        if (tied && compareCosts(best.cost, tied) !== -1) {
          return { x: best.x, value: best.value, spent, tiedPrice: true };
        }
        return { x: best.x, value: best.value, spent };
      }
      if (command !== 1) return;
      const history = !!(canvas && frame?.current() && paths && mem.history && typeof api.fn.repeat_cut === 'function');
      const opening = [+canvas,+history,+!!shift,A.length,n,depth,spent,budget] as const;
      const opened = api.fn.open_node(...opening), receipt = api.fn.review_open_node(...opening);
      if (!Array.isArray(opened) || opened.length !== 2 || !Array.isArray(receipt) || receipt.length !== 2
        || typeof opened[1] !== 'number' || !Object.is(opened[0],receipt[0]) || !Object.is(opened[1],receipt[1])) return;
      const route = opened[0], charge = opened[1] >>> 0;
      if (route !== 1 && route !== 2) return;
      const allowance = budget-spent;
      spent = charge;
      if (route === 2 && mem.history) {
        const next = repeatCut(api, mem.history, mem.path, maxDepth, cuts, groups.length, allowance);
        if (next !== undefined) { cursor = next; continue; }
      }
      const current = model(api, mem, A, b, c, groups, cuts, false);
      if (!current?.intact()) return;
      const { rows, rhs, cost } = current;
      // Reusing a contradiction saves the LP request, never a node charge.
      // Both paths still require inspect, decide, and the ordinary resume.
      const inherited = depth > 0 && paths && mem.history && covered(api, mem.history, mem.path, cuts)
        && matchesDomain(paths, rows, rhs, groups, depth);
      // The kernel chooses one source at a time. A failed warm witness
      // cannot change the charged node, path, objective or LP domain.
      let phase = 0, proven: Witness | undefined, result: LpResult | undefined;
      for (;;) {
        const ready = !!frame?.current(), canShift = ready && !!shift, canOrigin = ready && !!prices && !!paths;
        const quote = [phase,+!!inherited,+canShift,+canOrigin,depth,spent,+!!proven] as const;
        const source = api.fn.quote_node(...quote);
        if (!Object.is(source, api.fn.review_quote_node(...quote))) return;
        if (source === 1) {
          result = { status:'infeasible', value:NaN, infeasibleCertificateComplete:true };
          break;
        }
        if (source === 4) {
          if (phase === 1) shifted = true;
          else origin = true;
          break;
        }
        if (source === 2) {
          if (!shift) return;
          const previous = shift(spent,cuts);
          const verified = previous && checkedPoint(previous,rows,rhs,cost,mixedRhs,true);
          if (verified?.cost.numerator === '0' && frame?.current() && frame.price && currentPrice(frame.price))
            proven = verified;
          phase = 1;
          continue;
        }
        if (source === 3) {
          if (!paths || !prices) return;
          const point = originPrice(paths,prices,rows,rhs,cost,groups,mixedRhs);
          if (point && frame?.current() && currentPrice(prices)) proven = point;
          phase = 2;
          continue;
        }
        if (source !== 5) return;
        result = request(solve,rows,rhs,cost);
        // A certificate belongs to the exact branch sent to the LP.
        // A changed row invalidates its use here as well as in a later stage.
        if (!current.intact()) return;
        break;
      }
      const status = proven || result?.status === 'optimal' ? 1 : result?.status === 'infeasible' ? 2 : 0;
      const rejected = result?.optimalFaceCertificateComplete === false;
      const primal = result?.certificateIssues?.some(issue => issue.reason === 'primal-infeasible');
      const inspection = [depth, A.length, n, status, Number(rejected), Number(!!primal)] as const;
      const check = api.fn.inspect(...inspection);
      if (!Object.is(check, api.fn.review_inspect(...inspection))) return;
      if (check === 2) {
        // Only the built-in LP can supply an exact empty-node certificate.
        // Numeric rejection and custom callbacks still need a repair LP.
        const builtin = solve === lpMin;
        const complete = result?.infeasibleCertificateComplete === true;
        const available = typeof api.fn.decide === 'function';
        const proof = [status, Number(canvas), Number(builtin), Number(complete), Number(available), Number(!!inherited)] as const;
        const route = api.fn.proof_route(...proof);
        if (!Object.is(route, api.fn.review_proof_route(...proof))) return;
        if (route === 1 || route === 3) {
          if (api.fn.decide(1, 0, mem.ratios, 0n) !== 1n) return;
          if (route === 1 && paths && matchesDomain(paths, rows, rhs, groups, depth)
            && current.intact()) recordPath(paths, cuts);
        } else {
          if (route !== 2) return;
          const aux = model(api, mem, A, b, c, groups, cuts, true);
          if (!aux || !proveEmpty(api, solve, depth, aux, mixedRhs)) return;
        }
        cursor = resume(depth, false, false);
        continue;
      }
      if (check !== 1) return;
      const lp = proven ?? (result && witness(result, rows, rhs, cost, mixedRhs, solve === lpMin));
      if (!lp) return;
      if (prices && lp.cost.numerator === '0') capturePoint(prices, spent, cuts, lp.exact);
      if (!depth) rootBound = lp.cost;
      const comparison = best ? compareCosts(lp.cost, best.cost) : -2;
      const ratios = totals(groups, lp.exact);
      if (!ratios) return;
      // Check all drivers together. A later fractional group rules out a
      // competing integral allocation even after an earlier mismatch.
      const rival = comparison != null && canvas ? best : undefined;
      const review = reviewStep(ratios, rival, rival && mixedApproximation(lp.cost));
      if (review === 'invalid' || (review === undefined && rattleOnly)) return;
      const competing = review === undefined
        ? !!rival && legacyCalculation('mixed.competingCounts', () => competingCounts(rival, lp, groups))
        : review === 'competing';
      const ptr = mem.ratios;
      // 0 has no incumbent, 1 improves, 2 ties, 3 is worse, 4 is unknown.
      const order = comparison == null ? 4 : comparison + 2;
      // An intermediate stage contributes only its exact objective lock.
      // Equal lower bounds cannot improve that price, and the next search
      // still sees every tied allocation. A rounded tie or the final stage
      // must continue to defer to the full ordered count comparison.
      let priceOnly = false;
      if (competing && rival && frame?.lockOnly && frame.current()) {
        const decision = api.fn.price_only(1, order);
        if ((decision !== 0 && decision !== 1) || !Object.is(decision, api.fn.review_price_only(1, order))
          || !frame.current()) return;
        priceOnly = decision === 1;
        if (priceOnly && comparison !== 0) return;
        if (priceOnly) tied = rival.cost;
      }
      const action = classify(api, ptr, ratios, canvas, !!best, competing && !priceOnly, order);
      if (priceOnly && action !== 1) return;
      if (action === undefined || action === 0) return;
      if (action === 2) {
        if (review !== undefined && review !== 'integral') return;
        best = materialize(A, b, c, groups, lp, ratios);
        if (!best) return;
      }
      if (action === 1 || action === 2) {
        let hit = false;
        if (action === 2 && canvas && rootBound) {
          const order = compareCosts(lp.cost, rootBound);
          if (order === undefined) return;
          hit = order === 0;
        }
        cursor = resume(depth, action === 2, hit);
        continue;
      }
      if (review !== undefined && review !== 'fractional') return;
      const group = action - 3;
      if (!Number.isInteger(group) || group < 0 || group >= groups.length) return;
      const [num, den] = new BigUint64Array(api.memory.buffer, Number(ptr) + 16 * group, 2);
      // A wide ratio changes the staged representation, but must retain
      // the same strict integer split as the exact driver sum.
      const parts = replayTotal(groups[group], lp.exact);
      if (!parts || !den || depth === maxDepth) return;
      const child = [mem.path, BigInt(maxDepth), BigInt(depth), BigInt(group), num, den] as const;
      const next = transition(api, mem.path, maxDepth, () => api.fn.descend(...child),
        () => api.fn.review_descend(...child));
      if (!next) return;
      // Only the frame written by descend supplies either endpoint.
      // Replay its order, adjacency and strict bracket on the original
      // sum before requesting a child or saving this cut for another stage.
      const [selected, low, high, side] = new BigUint64Array(api.memory.buffer, Number(mem.path) + 32 * depth, 4);
      const { numerator, denominator } = parts;
      if (selected !== BigInt(group) || side !== 0n || high !== exactInt.add(low, 1n) ||
        high > BigInt(Number.MAX_SAFE_INTEGER) || numerator <= exactInt.mul(low, denominator)
        || numerator >= exactInt.mul(high, denominator)) return;
      if (numerator > maxWord || denominator > maxWord) {
        if (num !== exactInt.fuse(2n, low, 1n, 1n) || den !== 2n) return;
      } else if (num !== numerator || den !== denominator) return;
      cursor = next;
      cuts.push({ group, low, high, upper: false });
    }
  });
}
