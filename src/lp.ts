// ============================================================================
// 小型线性规划(两阶段单纯形,Bland 反循环)—— 给「欠定虚线边」算可行区间 [min,max]。
// 解:minimize c·x  s.t.  A·x = b,  x ≥ 0。返回 optimal / unbounded / infeasible。
// 规模都很小(变量/约束个位到十几),够用且无依赖。
// ============================================================================
import { projectedPhase } from './rt/domainplan';
import { cleanupPhaseOne } from './rt/phaseplan';
import { sccPlan } from './rt/scc';
import { compareInteger, fuseInteger, multiplyInteger, quotientInteger, remainderInteger } from './rt/extendedInteger';
import { kernelFailureEpoch } from './rt/runtime';
import { legacyCalculation, legacySolve, rattleOnly, refuseLegacy } from './rt/execution';
import { rationalFromIntegers, rationalGcd, type SourceRational } from './rt/sourceArithmetic';
import { decodeLpRows, decodedUnits, packedSeparation, shiftDyadics } from './rt/dyads';
import { ordinaryBasis } from './rt/ordinaryBasis';
import { prepareSparseBasis, sparseStages, type SparseStage } from './rt/sparseBasis';
import { certificateDivide } from './rt/widediv';
import { batchEliminate } from './rt/bareissBatch';
import { ratioPick, ratioPickEnabled, repairPlan, repairScan, repairWindow, repairGroup } from './rt/limbcross';
import { limbDot, limbDotEnabled, limbFuse, limbPanel, limbPanelEnabled } from './rt/limbfuse';
import { hasMixedLock, mixedApproximation, mixedRightSides, sourceApproximation, type MixedRhs } from './rt/mixedLocks';
import { batchResiduals, certBatchEnabled, createPriceMatrix, priceIndex, preferBatchBasis, verifyBatchBasis } from './rt/certbatch';
import { auditPackedSeparation, preferRadixBasis, radixPackedSeparation, radixResiduals, verifyRadixBasis } from './rt/radixcheck';
import { slabScan } from './rt/slabcheck';
import { priceCutoff } from './rt/cutoff';
import { exactResidual, solveExactBasis, solveWideBasis, verifyExactBasis } from './rt/exactbasis';
import { rtMaxMixed, rtRangeFree } from './rt/reduction';
import { proposeScaledRows, tryCertificateForest, tryPresolveForcedZeros, tryVerifiedZeros } from './rt/presolve';
import { rattleLeavingRow, rattlePivot, rattleReducedCost, rattleRefineScan, rattleScan } from './rt/pivots';
import { certifiedPreparation, rebuildTableauRt, residentPhaseOne, restartPhaseOne, terminalRecovery, withResidentHistory } from './rt/refactor';
import { basisHistory, certifiedPhaseOne, withPhaseOne, recoverPhasePrices, runTableau, type PhaseTrial, type PhaseTwoTrial } from './rt/tableau';
import * as phase from './rt/lpphase';
import { basisProposal, equationWitness } from './linearBasis';
import { proposePivot, proposeWidePivot, runPivotRecovery, supportsWidePivot } from './exactPivotRecovery';
import * as pivotCheck from './rt/pivotcheck';
import {
  acceptDecision, auditDecision, auxiliaryResidual, auxiliaryWork, componentAction, componentDecision,
  lockedStep, lockedTrial, onMiss, recoveryBasis, recoveryBasisWork, recoveryColumnOrder, recoveryCommit, recoveryPlannerEnabled,
  recoveryWork, retryDecision,
} from './rt/recoverplan';
import { exactQuantity } from './exactQuantity';
import { projectWideCoordinate, projectWideObjective, projectWidePrimal, type WideValue } from './rt/wideObjective';

// Keep compatibility runs on their original arithmetic and call traces.
// A strict solve takes both its fast and its scalar results from Rattle.
const integer = rattleOnly ? {
  compare: compareInteger, multiply: multiplyInteger, quotient: quotientInteger,
  remainder: remainderInteger, fuse: fuseInteger,
} : {
  compare: (a: bigint, b: bigint) => a < b ? -1 : a > b ? 1 : 0,
  multiply: (a: bigint, b: bigint) => a * b,
  quotient: (a: bigint, b: bigint) => a / b,
  remainder: (a: bigint, b: bigint) => a % b,
  fuse: (a: bigint, b: bigint, c: bigint, d: bigint) => a * b + c * d,
};

const TOL = 1e-9;
// Phase 1 treats residuals within this tolerance as numerical zero. Keep the
// published non-negative domain consistent with that decision: a rejected
// artificial residue must not reappear as a tiny negative machine/process count.
const FEASIBILITY_TOL = 1e-6;
const EXACT_ZERO: SourceRational = Object.freeze({ numerator: '0', denominator: '1' });

export type LpCertificateIssueReason =
  | 'budget'
  | 'primal-infeasible'
  | 'artificial-residual'
  | 'singular-basis'
  | 'negative-reduced-cost'
  | 'repair-budget'
  | 'non-finite';

export interface LpCertificateIssue {
  reason: LpCertificateIssueReason;
  /** 原始 LP 的变量下标；不同独立块分别报告，不能把局部失败扩散到全图。 */
  variables: number[];
}

export interface LpResult {
  /** A feasible point and a negative-cost recession direction have both
   * been verified. An unmarked numeric unbounded result is only a hint. */
  unboundedCertificateComplete?: true;
  /** Verified separating weights on the exact nonnegative system,
   * including any source equations retained through presolve. */
  infeasibleCertificateComplete?: true;
  /** A verified separating certificate rules out the full domain.
   * Only the individually verified blocks of this diagnostic result apply. */
  partialDomainInfeasible?: true;
  /** Exact row weights on the supplied binary64 equalities. Aᵀw=0 and bᵀw≠0. */
  equationConflict?: bigint[];
  status: 'optimal' | 'unbounded' | 'infeasible';
  value: number; // 最优 c·x(unbounded → -Infinity)
  x?: number[];  // optimal 时给出最优解(原变量,长度 n)
  /**
   * 通过 exact primal/dual 后验验证、可安全从主目标最优面删除的原变量下标。
   *
   * 缺省表示调用方未请求认证；空数组表示没有任何连通块导出必零变量。
   * 某个连通块认证失败只会放弃该块，不影响彼此完全独立的其他块。
   */
  certifiedZeroIndices?: number[];
  /**
   * 通过完整后验验证、exact reduced cost 严格大于 0 的原变量下标。
   *
   * 该集合用于把词典序前序目标精确改写成 x_j=0；它与面向最终
   * determined 判定、保留 1e-7 数值契约的 certifiedZeroIndices 分开。
   */
  allPositiveReducedCostIndices?: number[];
  /** true 表示所有行/列连通块均通过后验验证；false 表示仅有局部安全结果。 */
  optimalFaceCertificateComplete?: boolean;
  /** 仅由 A·x=b、x≥0 推出的必零变量；不依赖当前顶点、目标或认证是否完成。 */
  forcedZeroIndices?: number[];
  /** 未完成最优性认证的局部块；索引不包含硬约束已证明的 forcedZeroIndices。 */
  unverifiedVariableIndices?: number[];
  certificateIssues?: LpCertificateIssue[];
  /**
   * Optional exact values of one certified optimal representative, indexed by
   * original LP variable. A value is not evidence that the variable is unique.
   * Failed components or values outside the source-arithmetic budget are absent.
   */
  exactValues?: (SourceRational | undefined)[];
}

export interface LpMinOptions {
  /** Only the exact lock of this intermediate integer proposal is consumed. */
  proposalLockOnly?: boolean;
  /** Request a separating certificate even for a near-feasible numeric
   * representative. Also enables optimal-face certification. */
  certifyInfeasible?: boolean;
  /** Preserve independent blocks of a partially certified numeric answer
   * for display. A strict request for infeasibility takes precedence. */
  retainPartialBlocks?: boolean;
  /** Check the supplied equalities themselves, independently of a numeric proposal. */
  certifyEquationConflict?: boolean;
  /** 为主目标启用 reduced-cost 后验认证；区间/IIS 等子 LP 应保持关闭。 */
  certifyOptimalFace?: boolean;
  /** Retain exact primal values from successful certificates; requires certifyOptimalFace. */
  retainExactPrimal?: boolean;
  /** Larger bounded certificate work only for a mixed-integer proposal. */
  mixedCertificate?: boolean;
}

const CERTIFIED_REDUCED_COST = 1e-7;
let reducedCostThreshold: Dyadic | undefined;
// 认证是同步后验步骤；超大/高动态范围组件宁可保守放弃，也不能让导入画布
// 因 BigInt 消元长期占住 Worker。预算不改变目标或允许域；未完成时保留数值候选，
// 不能把它当成已经验证的最优点。证书指导的收尾也必须在共享预算内完成。
const DEFAULT_LIMITS = { rows: 80, cells: 20_000, operations: 500_000 };
const MIXED_LIMITS = { rows: 192, cells: 100_000, operations: 5_000_000 };
const EXACT_CERT_MAX_BIGINT_MAGNITUDE = 1n << 16_384n;
const EXACT_CERT_LOWER = -EXACT_CERT_MAX_BIGINT_MAGNITUDE;
// 只限制新增的数值收尾/证书修复；同一次 LP 的所有修复共享额度，不能无限重试。
const MAX_REFINEMENT_PIVOTS = 16;

/**
 * b_i=0 且剩余非零系数同号时，非负性严格推出该行所有变量为 0。
 * 反复传播这个事实，再删除被吸收的 0=0 行。这里不看目标，也不看数值解；
 * 特别不能用“当前余量为 0”去关闭一个原本允许流动的出口。
 */
function presolveForcedZeros(A: number[][], b: number[], n: number, verify = false) {
  // A certified projection needs both the original implications and a
  // checked derivation of every removed variable, including in cycles.
  const reduced = verify ? tryVerifiedZeros(A, b, n) : tryPresolveForcedZeros(A, b, n);
  if (reduced) return reduced;
  // With no nonempty zero-RHS equation there is nothing to propagate.
  // Discard only 0 = 0, retaining even an empty row with a nonzero RHS.
  if (!A.some((row, i) => b[i] === 0 && row.some(value => value !== 0))) {
    return {
      variables: Array.from({ length: n }, (_, j) => j),
      rows: A.flatMap((_, i) => b[i] === 0 ? [] : [i]),
      forcedZeroIndices: [],
    };
  }
  return legacyCalculation('lp.forcedZeros', () => legacyForcedZeros(A, b, n));
}

function legacyForcedZeros(A: number[][], b: number[], n: number) {
  const occurrences = Array.from({ length: n }, () => [] as number[]);
  const positive = new Array<number>(A.length).fill(0);
  const negative = new Array<number>(A.length).fill(0);
  const eligible = A.map((row, i) => b[i] === 0 && row.length === n && row.every(Number.isFinite));
  for (let i = 0; i < A.length; i++) {
    for (let j = 0; j < n; j++) {
      if (A[i][j] === 0) continue;
      occurrences[j].push(i);
      if (A[i][j] > 0) positive[i]++;
      else if (A[i][j] < 0) negative[i]++;
    }
  }
  const sameSign = (row: number) => eligible[row]
    && positive[row] + negative[row] > 0 && (positive[row] === 0 || negative[row] === 0);
  const queue = A.flatMap((_, row) => sameSign(row) ? [row] : []);
  const forced = new Set<number>();
  for (let index = 0; index < queue.length; index++) {
    const row = queue[index];
    if (!sameSign(row)) continue;
    for (let variable = 0; variable < n; variable++) {
      if (A[row][variable] === 0 || forced.has(variable)) continue;
      forced.add(variable);
      for (const affected of occurrences[variable]) {
        if (A[affected][variable] > 0) positive[affected]--;
        else if (A[affected][variable] < 0) negative[affected]--;
        if (sameSign(affected)) queue.push(affected);
      }
    }
  }
  const variables = Array.from({ length: n }, (_, j) => j).filter((j) => !forced.has(j));
  const rows = A.flatMap((row, i) => b[i] === 0 && variables.every((j) => row[j] === 0) ? [] : [i]);
  return { variables, rows, forcedZeroIndices: [...forced].sort((left, right) => left - right) };
}

// An omitted slot is not a coefficient. Skip no indices during validation,
// even when a different entry is already nonfinite.
function finiteEntries(values: number[], rejectMissing = false) {
  let finite = true;
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (!Number.isFinite(value)) {
      if (rejectMissing && typeof value !== 'number') throw new RangeError('Missing LP coefficient');
      finite = false;
    }
  }
  return finite;
}

/**
 * Read-only hard-domain proof without an objective or a numeric LP solve.
 * Call with the original constraints, before adding any optimal-value locks.
 * These implications alone do not certify that the whole domain is feasible.
 */
export function lpForcedZeroIndices(A: number[][], b: number[], n: number): number[] {
  if (!Number.isInteger(n) || n < 0 || b.length !== A.length || !finiteEntries(b)) return [];
  for (const row of A) if (!row || row.length !== n || !finiteEntries(row)) return [];
  return presolveForcedZeros(A, b, n, true).forcedZeroIndices;
}

// JS number 本身是二进制有理数。后验认证里的点积不能再用 number 累加，
// 否则“数学上恰为 0”也会被舍入区间跨过 0。这里把 double 精确拆成
// coefficient × 2^exponent，用 BigInt 做加乘和最终不等式比较。
type Dyadic = { coefficient: bigint; exponent: number };
const floatBits = new DataView(new ArrayBuffer(8));

function toDyadic(value: number): Dyadic {
  if (!Number.isFinite(value)) return { coefficient: 0n, exponent: Number.NaN };
  return decodeLpRows([[value]])?.[0][0] ?? legacyCalculation('lp.dyadic', () => legacyDyadic(value));
}

function legacyDyadic(value: number): Dyadic {
  if (value === 0) return { coefficient: 0n, exponent: 0 };
  floatBits.setFloat64(0, value, false);
  const high = floatBits.getUint32(0, false), low = floatBits.getUint32(4, false);
  const exponentBits = (high >>> 20) & 0x7ff;
  if (exponentBits === 0x7ff) return { coefficient: 0n, exponent: Number.NaN };
  // Strip trailing zeros in the two significand words, including the
  // implicit bit of a normal number. Their join is at most 2^53 - 1.
  const upper = (high & 0xfffff) | (exponentBits ? 0x100000 : 0);
  const shift = low ? 31 - Math.clz32(low & -low) : 63 - Math.clz32(upper & -upper);
  const magnitude = BigInt(upper * 4294967296 + low) >> BigInt(shift);
  return { coefficient: high >>> 31 ? -magnitude : magnitude, exponent: (exponentBits || 1) - 1075 + shift };
}

type CommonRationalVector = { numerators: bigint[]; denominator: bigint };
const basisStage = Symbol();
type ExactCertificateBudget = {
  [basisStage]?: SparseStage;
  operations: number; exhausted?: boolean; limits: typeof DEFAULT_LIMITS;
  mixedRhs?: MixedRhs;
  ambiguousColumn?: boolean;
  unresolvedPrice?: boolean;
};

function withinExactOperationBudget(value: bigint, budget: ExactCertificateBudget): boolean {
  const charge = certification.chargePlan(budget.operations, budget.limits.operations, 1);
  budget.operations = charge.total;
  if (!charge.funded || !withinExactBigIntBudget(value)) {
    budget.exhausted = true;
    return false;
  }
  return true;
}

function withinExactBigIntBudget(value: bigint): boolean {
  return value > EXACT_CERT_LOWER && value < EXACT_CERT_MAX_BIGINT_MAGNITUDE;
}

const dotThreshold = 1n << 1024n;
const shortSide = 1n << 512n;
const shortFloor = -shortSide;
const shortPair = (x: bigint, y: bigint) =>
  (x > shortFloor && x < shortSide) || (y > shortFloor && y < shortSide);
const wideFactor = (v: bigint) => v >= dotThreshold || v <= -dotThreshold;
// Dense panels cost count * width² base-word products, even when many
// coefficients vanish. At >= 33 words only lengths 2..7 can fit 8192.
// Each exclusive ceiling is 2^(32 * floor(sqrt(8192 / count))).
const dotCeilings = [0n, 0n, 1n << 2048n, 1n << 1664n, 1n << 1440n,
  1n << 1280n, 1n << 1152n, 1n << 1088n];

// One back-substitution row, including the initial RHS product. No
// partial debit on decline: the scalar loop must see its original ledger
// and fail at the first over-budget prefix, even after cancellation.
function backDot(
  row: bigint[], index: number, numerators: bigint[], denominator: bigint, budget: ExactCertificateBudget,
) {
  const n = numerators.length, count = n - index, start = budget.operations;
  if (count < 2 || count >= dotCeilings.length || !limbDotEnabled()
      || budget.exhausted || start + count > budget.limits.operations) return;
  const cap = dotCeilings[count], floor = -cap;
  if (denominator <= floor || denominator >= cap || row[n] <= floor || row[n] >= cap) return;
  let asymmetric = shortPair(denominator, row[n]);
  let wide = wideFactor(denominator) || wideFactor(row[n]);
  for (let j = index + 1; j < n; j++) {
    const x = row[j], y = numerators[j];
    if (x <= floor || x >= cap || y <= floor || y >= cap) return;
    asymmetric &&= shortPair(x, y);
    wide ||= wideFactor(x) || wideFactor(y);
  }
  if (!wide) return;
  const xs = row.slice(index, n), ys = numerators.slice(index);
  xs[0] = row[n];
  ys[0] = denominator;
  // With w >= 33, a short side of at most 16 words and a padded long
  // side of at most w+1 give 2*16*(w+1) <= w^2. Keep exactly the same
  // eligibility and logical charge as the equal-width implementation.
  const value = asymmetric && limbPanelEnabled()
    ? limbPanel(xs, ys, EXACT_CERT_MAX_BIGINT_MAGNITUDE, 4096)
    : limbDot(xs, ys, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
  if (value === undefined || budget.operations !== start || budget.exhausted) return;
  budget.operations = start + count;
  return value;
}

/**
 * Fraction-free Bareiss elimination with one RHS. All returned rationals share
 * the final determinant denominator, so sign tests and reduced-cost dot
 * products stay in BigInt without repeated gcd reductions.
 */
// The receipt lives for one immediate solve and verification only. In
// particular, phase-I witnesses and conflicting locks do not pay this fee.
type BasisReceipt = { checked: CommonRationalVector | undefined };

function verifiedIntegerSystem(matrix: bigint[][], rhs: bigint[], budget: ExactCertificateBudget) {
  const receipt: BasisReceipt = { checked: undefined };
  const solution = ordinaryBasis(matrix, rhs, budget, true) ?? solveIntegerSystem(matrix, rhs, budget, receipt);
  return solution && verifiesIntegerSolution(matrix, rhs, solution, budget, receipt) ? solution : null;
}

function solveIntegerSystem(
  matrix: bigint[][],
  rhs: bigint[],
  budget: ExactCertificateBudget,
  receipt?: BasisReceipt,
): CommonRationalVector | null {
  const n = matrix.length;
  if (n === 0) return { numerators: [], denominator: 1n };
  if (matrix.some((row) => row.length !== n) || rhs.length !== n) return null;
  if (budget.exhausted) return null;
  const plan = certification.basisPlan(n, budget.operations, budget.limits.operations, !!budget.mixedRhs, !!receipt);
  if (plan.action !== 'dense' && plan.action !== 'wide') {
    const replay = plan.action === 'replay' ? budget[basisStage] : undefined;
    const prepared = prepareSparseBasis(matrix, rhs, EXACT_CERT_MAX_BIGINT_MAGNITUDE, budget, budget.limits.operations, replay);
    if (!prepared) { budget.exhausted = true; return null; }
    if ('exact' in prepared) return prepared.exact;
    // Keep a deterministic dense-equivalent charge even on sparse systems.
    const debit = certification.chargePlan(budget.operations, budget.limits.operations, plan.charge);
    budget.operations = debit.total;
    if (plan.action === 'short' || !debit.funded) { budget.exhausted = true; return null; }
    const sparse = prepared.sparse(receipt);
    if (sparse) return sparse;
    // Singular or beyond the bounded wide solve. No point may be published
    // without a solution that passes the original integer system.
    budget.exhausted = true;
    return null;
  }
  if (matrix.some((row) => row.some((value) => !withinExactBigIntBudget(value)))
      || rhs.some((value) => !withinExactBigIntBudget(value))) {
    budget.exhausted = true;
    return null;
  }
  if (plan.action === 'dense') {
    const solved = solveExactBasis(matrix, rhs, budget, budget.limits.operations);
    if (solved) return solved;
  }
  const wide = solveWideBasis(matrix, rhs, budget, budget.limits.operations);
  if (wide !== undefined) return wide;
  return legacyCalculation('lp.bareiss', () => legacyBareiss(matrix, rhs, n, budget));
}

function legacyBareiss(
  matrix: bigint[][], rhs: bigint[], n: number, budget: ExactCertificateBudget,
): CommonRationalVector | null {
  const augmented = matrix.map((row, i) => [...row, rhs[i]]);
  let previousPivot = 1n;
  for (let column = 0; column < n - 1; column++) {
    let pivotRow = column;
    while (pivotRow < n && augmented[pivotRow][column] === 0n) pivotRow++;
    if (pivotRow === n) return null;
    if (pivotRow !== column) [augmented[column], augmented[pivotRow]] = [augmented[pivotRow], augmented[column]];
    const pivotValues = augmented[column];
    const pivot = pivotValues[column];
    // All cells below this pivot share the same exact divisor. A batch
    // commits the whole column, including its charge, or leaves it intact.
    if (batchEliminate(augmented, column, previousPivot, budget,
      budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE)) {
      previousPivot = pivot;
      continue;
    }
    const scale = divideBareiss(pivot, previousPivot);
    for (let row = column + 1; row < n; row++) {
      const values = augmented[row];
      const eliminated = values[column];
      for (let j = column + 1; j <= n; j++) {
        // A zero cross term still scales this cell (including the RHS).
        // Charge and bound the undivided numerator before any shortcut.
        const single = eliminated === 0n || pivotValues[j] === 0n;
        const product = values[j] * pivot;
        const numerator = single ? product : product - eliminated * pivotValues[j];
        if (!withinExactOperationBudget(numerator, budget)) return null;
        if (numerator === 0n) {
          values[j] = 0n;
        } else if (single && scale !== undefined) {
          values[j] *= scale;
        } else {
          const quotient = divideBareiss(numerator, previousPivot);
          if (quotient == null) return null;
          values[j] = quotient;
        }
      }
      values[column] = 0n;
    }
    previousPivot = pivot;
  }
  let denominator = augmented[n - 1][n - 1];
  if (denominator === 0n) return null;
  const numerators = new Array<bigint>(n).fill(0n);
  numerators[n - 1] = augmented[n - 1][n];
  for (let row = n - 2; row >= 0; row--) {
    let numerator = backDot(augmented[row], row, numerators, denominator, budget);
    if (numerator === undefined) {
      numerator = augmented[row][n] * denominator;
      if (!withinExactOperationBudget(numerator, budget)) return null;
      for (let column = row + 1; column < n; column++) {
        numerator -= augmented[row][column] * numerators[column];
        if (!withinExactOperationBudget(numerator, budget)) return null;
      }
    }
    const diagonal = augmented[row][row];
    const quotient = divideBareiss(numerator, diagonal);
    if (quotient == null) return null;
    numerators[row] = quotient;
  }
  if (denominator < 0n) {
    denominator = -denominator;
    for (let i = 0; i < numerators.length; i++) numerators[i] = -numerators[i];
  }
  return { numerators, denominator };
}

// The caller has already charged the undivided numerator. Small quotients
// avoid the cost of packing words. Never truncate a non-exact quotient.
const wordLimit = 1n << 64n;
function divideBareiss(n: bigint, d: bigint): bigint | undefined {
  if (d === 0n) return;
  if (d === 1n) return n;
  if (d === -1n) return -n;
  if (n <= -wordLimit || n >= wordLimit) return certificateDivide(n, d);
  return n % d === 0n ? n / d : undefined;
}

/** The same dyadic interpretation used by the basis verifier. Row
 * multiplication by a strictly positive power of two preserves the kernel. */
export function integerLpRow(row: readonly number[]): bigint[] | undefined {
  const values: number[] = [], positions: number[] = [];
  for (let j = 0; j < row.length; j++) {
    const x = row[j];
    if (x === 0) continue;
    if (!Number.isFinite(x)) return;
    values.push(x);
    positions.push(j);
  }
  // Unlike a basis equation, this row has no implicit coefficient of one.
  // Even when split across calls, use the minimum nonzero exponent of
  // the entire row, which may be positive.
  const chunks: Dyadic[][] = [];
  let exponent = 1024;
  for (let i = 0; i < values.length; i += 262144) {
    const slice = values.length <= 262144 ? values : values.slice(i, i + 262144);
    const batch = decodeLpRows([slice])?.[0]
      ?? (rattleOnly ? undefined : legacyCalculation('lp.integerRow', () => slice.map(legacyDyadic)));
    if (!batch) return;
    chunks.push(batch);
    if (rattleOnly) {
      const minimum = unitPlan.unitExponent(batch,exponent);
      if (minimum === undefined) return;
      exponent = minimum;
    } else for (const value of batch) exponent = Math.min(exponent, value.exponent);
  }
  const result = new Array<bigint>(row.length).fill(0n);
  let k = 0;
  // The unit is shared even by disjoint decode packets. Do not expose a
  // partially aligned row to either the face builder or its later queries.
  for (const batch of chunks) {
    const aligned = shiftDyadics(batch.map(v => v.coefficient), batch.map(v => v.exponent),
      new Array(batch.length).fill(exponent));
    if (!aligned) return;
    for (const x of aligned) result[positions[k++]] = x;
  }
  return result;
}

function verifiesIntegerSolution(
  matrix: bigint[][],
  rhs: bigint[],
  solution: CommonRationalVector,
  budget: ExactCertificateBudget,
  receipt?: BasisReceipt,
): boolean {
  if (!rattleOnly) return referenceBasisCheck(matrix, rhs, solution, budget, receipt);
  const n = matrix.length, start = budget.operations, limit = budget.limits.operations;
  const reused = receipt?.checked === solution;
  const batch = !reused && preferBatchBasis(matrix, solution);
  const radix = !reused && preferRadixBasis(matrix, solution);
  let stage: 0 | 1 | 2 | 3 = 0;
  for (;;) {
    const { action, quota } = certification.auditPlan(n, start, limit, stage, !!budget.exhausted, reused, batch, radix);
    if (action === 5) return certification.auditFinish(n, budget, limit, quota, 0);
    if (action === 4) {
      let count = 0, sum = 0n, signal: certification.AuditSignal = 0;
      for (;;) {
        const step = certification.auditVisit(n, quota, count, signal);
        count = step.next;
        if (step.action === 1) {
          const a = matrix[step.row][step.column], b = solution.numerators[step.column];
          if (a && b) sum = integer.fuse(sum, 1n, a, b);
          signal = withinExactBigIntBudget(sum) ? 1 : 2;
        } else if (step.action === 2) {
          const target = integer.multiply(rhs[step.row], solution.denominator);
          signal = integer.compare(sum, target) === 0 ? 0 : 3;
          sum = 0n;
        } else {
          return certification.auditFinish(n, budget, limit, count, step.action === 3 ? 0 : step.action === 4 ? 1 : 2);
        }
      }
    }
    // A declined attempt cannot mutate the next attempt's ledger.
    const pending = { ...budget };
    const verify = action === 1 ? verifyBatchBasis : action === 2 ? verifyRadixBasis : verifyExactBasis;
    if (verify(matrix, rhs, solution, pending, limit, EXACT_CERT_MAX_BIGINT_MAGNITUDE)) {
      if (pending.exhausted || pending.operations !== certification.chargePlan(start, limit, quota).total) return refuseLegacy('lp.auditDebit');
      return certification.auditFinish(n, budget, limit, quota, 0);
    }
    stage = action as 1 | 2 | 3;
  }
}

function referenceBasisCheck(
  matrix: bigint[][],
  rhs: bigint[],
  solution: CommonRationalVector,
  budget: ExactCertificateBudget,
  receipt?: BasisReceipt,
): boolean {
  // The host already checked every original row against this exact tuple.
  // A prefix has at most 96 products of two magnitudes below 2^1280.
  // It fits strictly below 2^16384, including the zero terms skipped by
  // the sparse check. Replay normally for a partial or exhausted budget.
  const charge = matrix.length * matrix.length;
  if (receipt?.checked === solution && !budget.exhausted
    && budget.operations <= budget.limits.operations - charge) {
    budget.operations += charge;
    return true;
  }
  if (preferBatchBasis(matrix, solution) && verifyBatchBasis(matrix, rhs, solution, budget,
    budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE)) return true;
  if (preferRadixBasis(matrix, solution) && verifyRadixBasis(matrix, rhs, solution, budget,
    budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE)) return true;
  const checked = verifyExactBasis(matrix, rhs, solution, budget, budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
  if (checked !== undefined) return checked;
  for (let row = 0; row < matrix.length; row++) {
    let numerator = 0n;
    for (let column = 0; column < matrix.length; column++) {
      // Do not request arithmetic for a step that cannot be charged.
      if (budget.operations >= budget.limits.operations) {
        budget.operations++;
        budget.exhausted = true;
        return false;
      }
      const a = matrix[row][column], b = solution.numerators[column];
      if (a && b) numerator = integer.fuse(numerator, 1n, a, b);
      if (!withinExactOperationBudget(numerator, budget)) return false;
    }
    if (numerator !== integer.multiply(rhs[row], solution.denominator)) return false;
  }
  return true;
}

// For a verified basic value the denominator is positive. When both raw
// integers fit, the constructor already reduces the pair. Dividing both by
// their gcd preserves the Euclidean quotients and 4096-step rejection.
// A wider determinant still needs reduction before serialization.
const primalLimit = 1n << 4096n;
function primalFraction(n: bigint, d: bigint): SourceRational | undefined {
  if (n > -primalLimit && n < primalLimit && d > 0n && d < primalLimit) return rationalFromIntegers(n, d);
  const g = rationalGcd(n, d);
  return g ? rationalFromIntegers(integer.quotient(n, g), integer.quotient(d, g)) : undefined;
}

type ComponentCertificate = {
  wideValues?: Map<number, WideValue>;
  zeroBasics: number[];
  allPositiveIndices: number[];
  thresholdedZeroIndices: number[];
  exactValues?: Map<number, SourceRational>;
};
type ComponentCertificateFailure = {
  blocked?: bigint[];
  reason: LpCertificateIssueReason;
  /** 只有 exact primal 已验证，才允许这个负 RC 变量尝试进入基。 */
  repairVariable?: number;
  /** exact dual 可行时，用负 basic 行的精确比率选择换基；之后仍须重新完整认证。 */
  primalRepair?: { enter: number; leave: number };
};

type CertificateComponent = {
  rows: number[];
  variables: number[];
  basisRows: number[];
  scaled?: ReturnType<typeof scaleCertificateComponent>;
  support?: number[][];
};

// When the original system is connected, each local column number is
// its original index. Reuse the nonzero positions from the host forest
// scan and include the objective as the last independent row of units.
function packedCertificate(A: number[][], b: number[], c: number[], support: number[][], locks?: MixedRhs) {
  const m = A.length, n = c.length;
  const values: number[] = [], ends = new Uint32Array(m + 1);
  let wideRows = 0;
  for (let i = 0; i < m; i++) {
    const lock = locks?.get(i);
    if (lock?.wide) wideRows++;
    else {
      const row = A[i];
      for (const j of support[i]) values.push(row[j]);
      if (!lock && b[i] !== 0) values.push(b[i]);
    }
    ends[i] = values.length;
  }
  for (let j = 0; j < n; j++) if (c[j] !== 0) values.push(c[j]);
  ends[m] = values.length;
  const packed = decodedUnits(values, ends);
  if (!packed) return;
  const { integers, exponents: rowExponents } = packed;
  const objectiveExponent = rowExponents.pop()!;
  const integerRhs = new Array<bigint>(m), pending: number[] = [];
  // Price indexing pays for sparse, sufficiently large components. This
  // estimate counts nonzero RHS entries and treats every wide row as full.
  const sparse = certification.indexPrices(m,n,m === 0 ? 0 : ends[m-1],wideRows);
  const matrix = sparse ? createPriceMatrix(m, n) : undefined;
  const dense = matrix ? undefined : new Array<bigint[]>(m);
  let at = 0;
  for (let i = 0; i < m; i++) {
    const lock = locks?.get(i);
    if (lock?.wide) {
      const wide = lock.wide;
      if (wide.length !== n || rowExponents[i] !== 0 || at !== ends[i]) return;
      // The exact lock replaces the entire row, including any coordinates
      // whose floating hints were zero.
      if (matrix) {
        for (let j = 0; j < n; j++) matrix.set(i, j, wide[j]);
      } else {
        const row = new Array<bigint>(n);
        for (let j = 0; j < n; j++) row[j] = wide[j];
        dense![i] = row;
      }
      integerRhs[i] = lock.numerator;
      continue;
    }
    if (dense) dense[i] = new Array<bigint>(n).fill(0n);
    for (const j of support[i]) {
      const value = integers[at++];
      const coefficient = lock ? integer.multiply(value, lock.denominator) : value;
      if (matrix) matrix.set(i, j, coefficient);
      else dense![i][j] = coefficient;
    }
    integerRhs[i] = lock ? lock.numerator : at < ends[i] ? integers[at++] : 0n;
    if (lock && lock.numerator && rowExponents[i]) pending.push(i);
    if (at !== ends[i]) return;
  }
  // Only the exact RHS of an ordinary lock was absent from decodedUnits.
  if (pending.length) {
    const scaled = shiftDyadics(pending.map(i => integerRhs[i]), new Array(pending.length).fill(0),
      pending.map(i => rowExponents[i]));
    if (!scaled) return;
    for (let k = 0; k < pending.length; k++) integerRhs[pending[k]] = scaled[k];
  }
  const variablePosition = new Map<number, number>(), integerCost = new Map<number, bigint>();
  for (let j = 0; j < n; j++) {
    variablePosition.set(j, j);
    integerCost.set(j, c[j] === 0 ? 0n : integers[at++]);
  }
  if (at !== ends[m]) return;
  const scaledA = dense ?? matrix?.finish();
  if (!scaledA) return;
  return { scaledA, rowExponents, integerRhs, variablePosition, integerCost, objectiveExponent };
}

// Scaling depends on the source equations, objective and locks, never on the
// current basis. A row has an implicit artificial coefficient 1, so its
// exponent is at most zero even when all its visible entries are even.
function scaleCertificateComponent(
  { rows, variables }: CertificateComponent, A: number[][], rhs: number[], c: number[], mixed?: MixedRhs,
) {
  const locks = rows.map(i => mixed?.get(i));
  const packed: number[] = [];
  const columns: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (!locks[i]?.wide) {
      const row = A[rows[i]];
      for (let j = 0; j < variables.length; j++) {
        const x = row[variables[j]];
        if (x !== 0) { packed.push(x); columns.push(j); }
      }
    }
    ends.push(packed.length);
  }
  const batch = [packed, rows.map((row, i) => locks[i] ? 0 : rhs[row]), variables.map(j => c[j])];
  const [coefficients, targets, prices] = decodeLpRows(batch)
    ?? legacyCalculation('lp.certificateRows', () => batch.map(row => row.map(legacyDyadic)));
  const rowExponents: number[] = [], integerRhs: bigint[] = [], scaledA: bigint[][] = [];
  // Packet order is nonzero coefficients then RHS for each ordinary row,
  // followed by all objective terms. No rounded hints enter a wide row.
  const factors: bigint[] = [], powers: number[] = [], units: number[] = [];
  let start = 0;
  for (let i = 0; i < rows.length; i++) {
    const lock = locks[i];
    if (lock?.wide) {
      rowExponents.push(0);
      continue;
    }
    const end = ends[i];
    let exponent: number;
    if (rattleOnly) {
      const terms = coefficients.slice(start, end);
      terms.push(targets[i]);
      const unit = unitPlan.unitExponent(terms, 0);
      if (unit === undefined) return;
      exponent = unit;
    } else {
      exponent = Math.min(0, targets[i].exponent);
      for (let k = start; k < end; k++) exponent = Math.min(exponent, coefficients[k].exponent);
    }
    for (let k = start; k < end; k++) {
      factors.push(coefficients[k].coefficient);
      powers.push(coefficients[k].exponent);
      units.push(exponent);
    }
    factors.push(lock ? lock.numerator : targets[i].coefficient);
    powers.push(lock ? 0 : targets[i].exponent);
    units.push(exponent);
    rowExponents.push(exponent);
    start = end;
  }
  const objectiveExponent = rattleOnly ? unitPlan.unitExponent(prices, 0)
    : prices.reduce((e, price) => Math.min(e, price.exponent), 0);
  if (objectiveExponent === undefined) return;
  for (const price of prices) {
    factors.push(price.coefficient);
    powers.push(price.exponent);
    units.push(objectiveExponent);
  }
  const aligned = shiftDyadics(factors, powers, units);
  if (!aligned) return;
  let at = 0;
  start = 0;
  for (let i = 0; i < rows.length; i++) {
    const lock = locks[i];
    if (lock?.wide) {
      const wide = lock.wide;
      scaledA.push(variables.map(j => wide[j]));
      integerRhs.push(lock.numerator);
      continue;
    }
    const row = new Array<bigint>(variables.length).fill(0n);
    for (; start < ends[i]; start++) {
      const x = aligned[at++];
      row[columns[start]] = lock ? integer.multiply(x, lock.denominator) : x;
    }
    scaledA.push(row);
    integerRhs.push(aligned[at++]);
  }
  const variablePosition = new Map<number, number>(), integerCost = new Map<number, bigint>();
  for (let j = 0; j < variables.length; j++) {
    variablePosition.set(variables[j], j);
    integerCost.set(variables[j], aligned[at++]);
  }
  return { scaledA, rowExponents, integerRhs, variablePosition, integerCost, objectiveExponent };
}

import { branchCharge, branchSchedule } from './rt/branchplan';

// A scalar retry can be shorter than a column. Reserve only the remaining
// steps, before requesting even the first product.
function priceRoom(used: number, cap: number) {
  if (!rattleOnly) return cap - used;
  const next = branchSchedule(false, false, used, cap);
  if (next) return next.remaining;
  return certification.credit(used,cap);
}

// No receipt for a price is permission to spend later columns. A scan
// pays for its prefix in one operation. Without a scan the comparisons
// still run in order, charging a single column at a time.
function priceDebit(used: number, rows: number, columns = 1) {
  // A scalar debit uses the same checked command as one branch. The
  // rectangular meter also accepts zero-sized work and wider totals.
  if (rattleOnly && columns === 1 && rows > 0) {
    const next = branchCharge(used, rows);
    if (next !== undefined) return next;
  }
  return certification.chargePlan(used, Number.MAX_SAFE_INTEGER, rows, columns).total;
}

// Keep the comparison-only arithmetic outside the ledger's try block
// so the production bundler can erase the entire callback.
function scalarPriceStep(previous: bigint, scale: bigint, left: bigint, right: bigint) {
  return limbFuse(previous, scale, -left, right)
    ?? legacyCalculation('lp.scalarResidual', () => previous * scale - left * right);
}

// A price drives the next pivot or freezes a variable, even on a single
// column. If the packed dot declined, fuse the first two products before
// applying the magnitude guard, then charge every prefix including zeros.
function scalarResidual(
  matrix: bigint[][], column: number, cost: bigint, solution: CommonRationalVector,
  budget: ExactCertificateBudget,
): bigint | undefined {
  const packed = exactResidual(matrix, column, cost, solution, budget,
    budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
  if (packed !== undefined) return packed;
  const start = budget.operations;
  const room = priceRoom(start, budget.limits.operations);
  let value = cost, spent = 0;
  try {
    for (;;) {
      const live = spent < matrix.length && solution.numerators[spent] !== 0n && matrix[spent][column] !== 0n;
      const { action,next } = certification.priceVisit(matrix.length,room,spent,live);
      if (action === 5) return value;
      if (action === 4) {
        spent = next;
        budget.exhausted = true;
        return;
      }
      if (action !== 3) {
        value = scalarPriceStep(value,action === 1 ? solution.denominator : 1n,
          solution.numerators[spent],matrix[spent][column]);
      }
      spent = next;
      if (!withinExactBigIntBudget(value)) {
        budget.exhausted = true;
        return;
      }
    }
  } finally {
    // A missing arithmetic receipt can interrupt a partially priced dot.
    // Count every completed step, including a zero or a magnitude failure.
    budget.operations = priceDebit(start, spent);
  }
}

// Plan only when every inverse column and every possible comparison fits.
// The temporary ledger owns its readers. On rejection the original ordered
// loop still sees the exact same matrix, inverse row and operation budget.
function batchRepairColumn(
  columns: number[], costs: ReadonlyMap<number, bigint>, size: number,
  budget: ExactCertificateBudget,
  prepare: (ledger: ExactCertificateBudget) => ((column: number) => bigint | undefined) | undefined,
): number | null | undefined {
  const k = columns.length, start = budget.operations;
  if (repairWindow(1, size, k, start, budget.limits.operations, costs.size,
    ratioPickEnabled(), !!budget.exhausted) !== 2) return;
  const ledger = { ...budget }, inverse = prepare(ledger);
  if (!inverse) return;
  const variables: number[] = [], residuals: bigint[] = [];
  let previous = -1;
  for (const variable of costs.keys()) {
    if (variable <= previous) return;
    previous = variable;
    const residual = inverse(columns[variables.length]);
    if (residual === undefined) return;
    variables.push(variable);
    residuals.push(residual);
  }
  if (ledger.exhausted || ledger.operations !== priceDebit(start, k, size)) return;
  const plan = repairPlan(residuals, size);
  const indices = plan?.indices ?? [];
  if (!plan) {
    if (rattleOnly) return;
    legacyCalculation('lp.dualRepairFilter', () => {
      // Older modules can still compare two or more eligible columns.
      for (let i = 0; i < k; i++) if (residuals[i] > 0n) indices.push(i);
    });
    if (indices.length < 2) return;
  }
  let enter: number | null = null;
  if (indices.length === 1) enter = variables[indices[0]];
  else if (indices.length > 1) {
    // Each compared factor is strictly below 2^8192, so both products
    // of every comparison pass the original strict 2^16384 guard.
    const index = ratioPick(indices.map(i => costs.get(variables[i])!), indices.map(i => residuals[i]));
    if (index === undefined) return;
    enter = variables[indices[index]];
  }
  if (budget.operations !== start || budget.exhausted) return;
  budget.operations = plan ? priceDebit(start, plan.charge) : priceDebit(ledger.operations, 2, indices.length - 1);
  return enter;
}

/** Exact primal/dual certificate for one A-bipartite connected component. */
function certifyComponentExactly(
  component: CertificateComponent,
  basis: number[],
  A: number[][], rhs: number[], c: number[],
  nonbasic: number[],
  threshold: Dyadic,
  budget: ExactCertificateBudget,
  retainExactPrimal: boolean,
  mode: 'full' | 'accept-only',
): ComponentCertificate | ComponentCertificateFailure {
  const { rows, variables, basisRows } = component;
  const n = c.length;
  const size = rows.length;
  if (size === 0 || basisRows.length !== size) return { reason: 'singular-basis' };
  if (!certification.probeScope('component', size, variables.length, budget.limits, budget.exhausted))
    return { reason: 'budget' };
  const algebraFailure = (): ComponentCertificateFailure => ({
    reason: budget.exhausted ? 'budget' : 'singular-basis',
  });

  const scaled = component.scaled ??= (component.support &&
    packedCertificate(A, rhs, c, component.support, budget.mixedRhs))
    ?? scaleCertificateComponent(component, A, rhs, c, budget.mixedRhs);
  if (!scaled) return algebraFailure();
  const { scaledA, rowExponents, integerRhs, variablePosition, integerCost, objectiveExponent } = scaled;
  // Bind both halves of the exact certificate to one checked layout.
  // The source rows and the tableau slots can belong to different
  // blocks. An artificial unit names its source row even after a pivot.
  const keys = basisRows.map(i => basis[i]);
  const basisColumns = rattleOnly ? certification.locateBasis(rows, variables, keys, n) : [];
  if (!rattleOnly) for (const key of keys) {
    const local = key < n ? variablePosition.get(key) : rows.indexOf(key - n);
    if (local === undefined || local < 0) return algebraFailure();
    basisColumns.push(key < n ? local : ~local);
  }
  // Stage the row units in basis order. A new basis can reuse the
  // original scaling, but cannot reuse a previous artificial layout.
  let artificial: bigint[] = [];
  if (basisColumns.some(j => j < 0)) {
    const aligned = shiftDyadics(basisColumns.map(j => j < 0 ? 1n : 0n), new Array(size).fill(0),
      basisColumns.map(j => j < 0 ? rowExponents[~j] : 0));
    if (!aligned) return algebraFailure();
    artificial = aligned;
  }
  const indexed = priceIndex(scaledA);
  const integerBasis = new Array<bigint[]>(size);
  const transposedBasis = new Array<bigint[]>(size);
  for (let i = 0; i < size; i++) {
    integerBasis[i] = new Array<bigint>(size).fill(0n);
    transposedBasis[i] = new Array<bigint>(size).fill(0n);
  }
  for (let j = 0; j < size; j++) {
    const column = basisColumns[j];
    if (column < 0) {
      const i = ~column;
      integerBasis[i][j] = transposedBasis[j][i] = artificial[j];
      continue;
    }
    const live = indexed?.[column], count = live ? live.length : size;
    for (let k = 0; k < count; k++) {
      const i = live ? live[k] : k;
      integerBasis[i][j] = transposedBasis[j][i] = scaledA[i][column];
    }
  }
  const primal = verifiedIntegerSystem(integerBasis, integerRhs, budget);
  if (!primal) return algebraFailure();
  let negativeBasic = -1;
  const zeroBasics: number[] = [];
  // Preserve the original short-circuiting of exact comparisons. A
  // positive value needs a second comparison only for a nonzero cutoff.
  const scalarPrice = (value: bigint, artificial: boolean, limit: bigint) => {
    const sign = integer.compare(value, 0n);
    const relative = sign > 0 && limit ? integer.compare(value, limit) : sign;
    return certification.scalarPrice(artificial, sign, relative);
  };
  if (rattleOnly) {
    const scanned = slabScan(primal.numerators, 0n, basisColumns);
    let signs = scanned ?? new Uint32Array(size);
    for (let i = 0; i < signs.length; i++) {
      const artificial = basisColumns[i] < 0;
      // Original slab marks already carry the complete prefix. Only an
      // artificial column needs its separate publication mark.
      if (scanned && !artificial) continue;
      const price = scanned ? certification.slabPrice(artificial, scanned[i])
        : scalarPrice(primal.numerators[i], artificial, 0n);
      signs[i] = price.mark;
      if (price.terminal) { signs = signs.subarray(0, i + 1); break; }
    }
    const projected = certification.projectPrices(mode === 'full' ? 0 : 1, signs, size);
    if (projected.action === 4) return { reason: 'artificial-residual' };
    if (projected.action === 3) return { reason: 'primal-infeasible' };
    if (projected.action === 2) negativeBasic = signs.length - 1;
    else for (const i of projected.indices) zeroBasics.push(keys[i]);
  } else {
    for (let i = 0; i < size; i++) {
      const sign = integer.compare(primal.numerators[i], 0n);
      if (sign < 0) { negativeBasic = i; break; }
      if (basisColumns[i] < 0 && sign) return { reason: 'artificial-residual' };
    }
    if (negativeBasic >= 0 && mode === 'accept-only') return { reason: 'primal-infeasible' };
  }

  const integerBasisCost = basisColumns.map(j => j < 0 ? 0n : integerCost.get(variables[j])!);
  const dual = verifiedIntegerSystem(transposedBasis, integerBasisCost, budget);
  if (!dual) return algebraFailure();

  const allPositiveIndices: number[] = [];
  const thresholdedZeroIndices: number[] = [];
  const repairCosts = negativeBasic < 0 ? undefined : new Map<number, bigint>();
  // The component's nonbasic list already follows the original variable
  // order. Each read debits one column, including before an early exit.
  // A multi-row panel amortizes the two independent checks even when
  // the number of nonbasic columns is smaller than the original batch.
  const pricing = repairWindow(0, size, nonbasic.length, 0, 0, 0, certBatchEnabled(), false);
  const localColumns = !nonbasic.length ? [] : rattleOnly ? certification.locatePrices(variables, nonbasic)
    : nonbasic.map(variable => variablePosition.get(variable)!);
  const columns = pricing === 1 ? undefined : localColumns;
  const pricesFor = (vector: CommonRationalVector, costs?: bigint[], ledger = budget) => columns && (
    batchResiduals(scaledA, columns, costs, vector, ledger, ledger.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE)
    ?? radixResiduals(scaledA, columns, costs, vector, ledger, ledger.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE)
  );
  // For an integral numerator N, N > T iff N > floor(T). Convert the
  // original threshold once into the common scale of this dual result.
  let cutoff = 0n;
  if (!repairCosts && nonbasic.length) {
    const product = integer.multiply(dual.denominator, threshold.coefficient);
    const scaled = rattleOnly ? priceCutoff(product, threshold.exponent, objectiveExponent)
      : product << BigInt(threshold.exponent - objectiveExponent);
    if (scaled === undefined) return algebraFailure();
    cutoff = scaled;
  }
  // A successful batch has already reserved enough room for every read.
  // Obtain the prices on a private ledger so classification may stop at
  // the first negative. Only the consumed prefix debits the real ledger.
  const start = budget.operations;
  const pending = rattleOnly && columns ? { ...budget } : budget;
  const prices = columns && pricesFor(dual, nonbasic.map(variable => integerCost.get(variable)!), pending);
  let prepared: bigint[] | undefined, marks: Uint32Array | undefined;
  if (prices && columns && pending !== budget) {
    prepared = [];
    for (const column of columns) {
      const price = prices(column);
      if (price === undefined) return algebraFailure();
      prepared.push(price);
    }
    marks = slabScan(prepared, cutoff);
    if (pending.exhausted || pending.operations !== priceDebit(start, size, columns.length)
      || budget.operations !== start || budget.exhausted) return algebraFailure();
    if (marks) budget.operations = priceDebit(start, size, marks.length);
  }
  // The scanner consumes no price beyond a terminal. The scalar path
  // records the same prefix, charging each read as before. Project only
  // after that prefix has been paid; never charge for a second traversal.
  let labels = rattleOnly && nonbasic.length ? marks ?? new Uint32Array(nonbasic.length) : undefined;
  if (!marks) for (let i = 0; i < nonbasic.length; i++) {
    const variable = nonbasic[i], localVariable = localColumns[i];
    const reducedCostNumerator = prepared ? prepared[i] : prices?.(localVariable)
      ?? scalarResidual(scaledA, localVariable, integerCost.get(variable)!, dual, budget);
    if (reducedCostNumerator === undefined) return algebraFailure();
    if (prepared) budget.operations = priceDebit(budget.operations, size);
    if (labels) {
      const single = prepared ? undefined : slabScan([reducedCostNumerator], cutoff);
      const price = single ? certification.slabPrice(false, single[0])
        : scalarPrice(reducedCostNumerator, false, cutoff);
      labels[i] = price.mark;
      if (price.terminal) { labels = labels.subarray(0, i + 1); break; }
      repairCosts?.set(variable, reducedCostNumerator);
      continue;
    }
    const sign = integer.compare(reducedCostNumerator, 0n);
    if (sign < 0) return negativeBasic < 0
      ? { reason: 'negative-reduced-cost', repairVariable: variable }
      : { reason: 'primal-infeasible' };
    if (repairCosts) { repairCosts.set(variable, reducedCostNumerator); continue; }
    if (sign) {
      allPositiveIndices.push(variable);
      if (!cutoff || integer.compare(reducedCostNumerator, cutoff) > 0) thresholdedZeroIndices.push(variable);
    }
  }
  if (labels) {
    const projected = certification.projectPrices(repairCosts ? 3 : 2, labels, nonbasic.length);
    if (projected.action === 3) return { reason: 'primal-infeasible' };
    if (projected.action === 5)
      return { reason: 'negative-reduced-cost', repairVariable: nonbasic[labels.length - 1] };
    for (const i of projected.indices) allPositiveIndices.push(nonbasic[i]);
    for (const i of projected.strong) thresholdedZeroIndices.push(nonbasic[i]);
    // A packed terminal never needs a repair map. Only a complete,
    // nonnegative dual can authorize reading every repair coefficient.
    if (marks && repairCosts) {
      for (let i = 0; i < marks.length; i++) repairCosts.set(nonbasic[i], prepared![i]);
    }
  }
  if (repairCosts) {
    // Close upper bounds can tie in the numeric ratio test while differing
    // exactly. A negative basic value invalidates that basis, not the domain.
    // With every exact reduced cost nonnegative, a dual-simplex step preserves
    // dual feasibility: leave this row and minimize rc_j / -(B^-1 A)_ij over
    // its strictly negative nonbasic coefficients. No constraint is changed.
    const rowUnit = new Array<bigint>(size).fill(0n);
    rowUnit[negativeBasic] = 1n;
    const inverseRow = verifiedIntegerSystem(transposedBasis, rowUnit, budget);
    if (!inverseRow) return algebraFailure();
    const enter = columns && pricing === 3 ? batchRepairColumn(columns, repairCosts, size, budget,
      ledger => pricesFor(inverseRow, undefined, ledger)) : undefined;
    if (enter === null) return { reason: 'primal-infeasible', blocked: inverseRow.numerators };
    if (enter !== undefined) return {
      reason: 'primal-infeasible', primalRepair: { enter, leave: basisRows[negativeBasic] },
    };
    const inverse = pricesFor(inverseRow);
    type Entry = { variable: number; reducedCost: bigint; coefficient: bigint };
    let chosen: Entry | undefined;
    const panel: Entry[] = [];
    const flush = () => {
      if (!panel.length) return true;
      const scan = repairScan(panel);
      if (scan) {
        for (const product of scan.products) if (!withinExactOperationBudget(product, budget)) return false;
        chosen = scan.winner === null ? undefined : panel[scan.winner];
      } else {
        const compared = legacyCalculation('lp.dualRepair', () => {
          for (let i = chosen ? 1 : 0; i < panel.length; i++) {
            const entry = panel[i];
            if (entry.coefficient >= 0n) continue;
            if (!chosen) { chosen = entry; continue; }
            const left = entry.reducedCost * -chosen.coefficient;
            const right = chosen.reducedCost * -entry.coefficient;
            if (!withinExactOperationBudget(left, budget) || !withinExactOperationBudget(right, budget)) return false;
            if (left < right || (left === right && entry.variable < chosen.variable)) chosen = entry;
          }
          return true;
        });
        if (!compared) return false;
      }
      panel.length = 0;
      return true;
    };
    // Do not read ahead across a possible failing comparison. Reserve
    // two products per challenger plus one dot for the next column.
    // A factor of 8193 bits or more closes the panel immediately.
    let read = 0;
    for (const [variable, reducedCost] of repairCosts) {
      const column = localColumns[read];
      const residual = inverse?.(column) ?? scalarResidual(scaledA, column, 0n, inverseRow, budget);
      if (residual === undefined) {
        flush(); // settle earlier, necessarily in-range comparisons
        return algebraFailure();
      }
      const coefficient = -residual;
      // The previous winner precedes every challenger in original
      // column order, so a strict comparison also preserves ties.
      if (!panel.length && chosen) panel.push(chosen);
      const entry = { variable, reducedCost, coefficient };
      panel.push(entry);
      // No work intervenes between this reserve check and the next
      // residual read. The last entry always settles the current panel.
      const step = repairWindow(2, size, panel.length, budget.operations, budget.limits.operations,
        repairGroup(entry, chosen), ++read === repairCosts.size, false);
      if (step === 2 && !flush()) return algebraFailure();
    }
    return chosen
      ? { reason: 'primal-infeasible', primalRepair: { enter: chosen.variable, leave: basisRows[negativeBasic] } }
      : { reason: 'primal-infeasible', blocked: inverseRow.numerators };
  }
  // This is the already verified B^-1 b, not a fraction guessed from numeric x.
  // Keep its construction off the default path. Bareiss shares a determinant
  // denominator that can be much larger than an individual reduced value, so
  // reduce before applying the smaller source-arithmetic serialization budget.
  const exactValues = retainExactPrimal ? new Map<number, SourceRational>() : undefined;
  let wideValues: Map<number, WideValue> | undefined;
  if (exactValues) {
    for (const variable of nonbasic) exactValues.set(variable, EXACT_ZERO);
    for (let index = 0; index < size; index++) {
      if (basisColumns[index] < 0) continue;
      const variable = keys[index];
      const value = primalFraction(primal.numerators[index], primal.denominator);
      if (value) exactValues.set(variable, value);
      else (wideValues ??= new Map()).set(variable, {
        numerator: primal.numerators[index], denominator: primal.denominator,
      });
    }
  }
  if (!rattleOnly) for (let i = 0; i < size; i++) {
    if (!primal.numerators[i] && basisColumns[i] >= 0) zeroBasics.push(keys[i]);
  }
  return { allPositiveIndices, thresholdedZeroIndices, zeroBasics, exactValues, wideValues };
}

/**
 * 用原始 A/b/c 与最终 basis 对完整主目标做 exact 后验验证。
 *
 * IEEE-754 输入先逐行缩放为整数，再用 fraction-free Bareiss 分别求
 * Bx=b 与 Bᵀy=cB。只有 exact primal 可行、basic artificial 严格为 0、
 * 且该连通块所有原非基 reduced cost 都非负时，才接受这个块。
 */
type ReducedCostCertificate = {
  blocked?: { rows: number[]; inverse: bigint[] };
  wideValues?: Map<number, WideValue>;
  zeroBasics: number[];
  allPositiveIndices: number[];
  thresholdedZeroIndices: number[];
  complete: boolean;
  unverifiedVariableIndices: number[];
  issues: LpCertificateIssue[];
  repairVariables: number[];
  primalRepairs: { enter: number; leave: number }[];
  exactValues?: (SourceRational | undefined)[];
};

// A second Rattle partition can certify the same graph when the dense
// forest could not be checked. Each nonzero becomes two opposite arcs.
// SCC member order is irrelevant: rows and columns are still collected
// by their original indices, including isolated vertices.
function symmetricCertificateRoots(A: number[][], n: number): Uint32Array | undefined {
  const m = A.length, size = m + n;
  if (!size) return new Uint32Array(0);
  if (size > 65536) return;
  const offsets = new Uint32Array(size + 1);
  let count = 0;
  for (let i = 0; i < m; i++) {
    if (!A[i] || A[i].length !== n) return;
    for (let j = 0; j < n; j++) {
      const value = A[i][j];
      if (!Number.isFinite(value)) return;
      if (value === 0) continue;
      if (++count > 131072) return;
      offsets[i + 1]++;
      offsets[m + j + 1]++;
    }
  }
  for (let i = 1; i <= size; i++) offsets[i] += offsets[i - 1];
  const cursor = offsets.slice(), edges = new Uint32Array(2 * count);
  for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
    if (A[i][j] === 0) continue;
    edges[cursor[i]++] = m + j;
    edges[cursor[m + j]++] = i;
  }
  const partition = sccPlan(offsets, edges);
  if (!partition) return;
  const { members, ends } = partition;
  const roots = new Uint32Array(size);
  let start = 0;
  for (const end of ends) {
    for (let i = start; i < end; i++) roots[members[i]] = members[start];
    start = end;
  }
  return roots;
}

function legacyCertificateRoots(A: number[][], n: number) {
  const m = A.length;
  const parent = Array.from({ length: m + n }, (_, i) => i);
  const find = (node: number): number => {
    let root = node;
    while (parent[root] !== root) root = parent[root];
    while (parent[node] !== node) { const next = parent[node]; parent[node] = root; node = next; }
    return root;
  };
  const union = (left: number, right: number) => {
    const l = find(left), r = find(right);
    if (l !== r) parent[r] = l;
  };
  for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
    if (!Number.isFinite(A[i][j])) return;
    if (A[i][j] !== 0) union(i, m + j);
  }
  return parent.map((_, i) => find(i));
}

import * as certification from './rt/certcontrol';

function certificateComponents(A: number[][], n: number) {
  const m = A.length;
  // 用 A 的二分图(约束行 ↔ 原变量列)拆连通块。每个块独立做 exact
  // primal/dual 认证；失败的块不导出，但也不污染完全独立的块。
  const scan = tryCertificateForest(A, n);
  const roots = scan?.roots
    ?? (rattleOnly ? symmetricCertificateRoots(A, n) : undefined)
    ?? legacyCalculation('lp.certificateForest', () => legacyCertificateRoots(A, n));
  if (!roots) return;
  const numbers = certification.blockNumbers(roots);
  const components = new Map<number, CertificateComponent>();
  const blocks: CertificateComponent[] = [];
  for (let i = 0; i < m + n; i++) {
    const id = numbers[i] - 1;
    if (!blocks[id]) {
      blocks[id] = { rows: [], variables: [], basisRows: [] };
      components.set(roots[i], blocks[id]);
    }
    if (i < m) blocks[id].rows.push(i);
    else blocks[id].variables.push(i - m);
  }
  if (scan?.support && blocks.length === 1) blocks[0].support = scan.support;
  return components;
}

// Local to one immutable source system. A retry can change the basis and
// remaining budget, but a new solve (even on reused arrays) starts fresh.
function certificateSystem(
  A: number[][], rhs: number[], c: number[], budget: ExactCertificateBudget, retainExactPrimal: boolean,
) {
  const prices = phase.costReport(c, CERTIFIED_REDUCED_COST);
  const components = prices.state && phase.costReport(rhs, CERTIFIED_REDUCED_COST).state
    ? certificateComponents(A, c.length) : undefined;
  const blocks = components ? [...components.values()] : [];
  const owner = new Uint32Array(c.length + A.length);
  for (let k = 0; k < blocks.length; k++) {
    const block = blocks[k];
    for (const j of block.variables) owner[j] = 2 * (k + 1);
    for (const i of block.rows) owner[c.length + i] = 2 * (k + 1);
  }
  const acceptedComponents = new Map<string, ComponentCertificate>();
  return { A, rhs, c, budget, retainExactPrimal, components, blocks, prices, owner, acceptedComponents };
}

function certifyZeroReducedCosts(
  system: ReturnType<typeof certificateSystem>, basis: number[],
  mode: 'full' | 'accept-only' = 'full',
): ReducedCostCertificate {
  const { A, rhs, c, budget, retainExactPrimal, components, blocks, prices, owner, acceptedComponents } = system;
  const n = c.length;
  const nonFinite = (): ReducedCostCertificate => {
    const variables = Array.from({ length: n }, (_, j) => j);
    return {
      allPositiveIndices: [], thresholdedZeroIndices: [], zeroBasics: [], complete: false,
      unverifiedVariableIndices: variables,
      issues: [{ reason: 'non-finite', variables }], repairVariables: [], primalRepairs: [],
    };
  };

  if (!components) return nonFinite();
  const bound = certification.bindRows(owner, basis);
  for (const block of blocks) block.basisRows.length = 0;
  for (let i = 0; i < basis.length; i++) blocks[bound.rows[i] - 1].basisRows.push(i);
  // This fixed IEEE threshold is shared by every basis attempt.
  const threshold = reducedCostThreshold ??= toDyadic(CERTIFIED_REDUCED_COST);
  const allPositiveIndices: number[] = [];
  const thresholdedZeroIndices: number[] = [];
  const flags = new Uint8Array(n);
  const zeroBasics: number[] = [];
  const issues: LpCertificateIssue[] = [];
  const primalRepairs: { enter: number; leave: number }[] = [];
  const exactValues = retainExactPrimal ? new Array<SourceRational | undefined>(n) : undefined;
  let wideValues: Map<number, WideValue> | undefined;
  let blocked: ReducedCostCertificate['blocked'];
  // A change of basis in another block cannot invalidate a certified
  // component. Resolve cache hits before applying the remaining budget.
  let index = 0, complete = true;
  for (;;) {
    const component = blocks[index];
    const rows = component?.rows ?? [], variables = component?.variables ?? [];
    const basisRows = component?.basisRows ?? [];
    const nonbasic = variables.filter(j => !(bound.slots[j] & 1));
    const key = rows.length && rows.length === basisRows.length
      ? `${rows.join(',')}|${basisRows.map(row => `${row}:${basis[row]}`).join(',')}` : '';
    const cached = key ? acceptedComponents.get(key) : undefined;
    // An isolated column forms one singleton block. A basic column
    // contributes nothing to this nonbasic cost test.
    const free = !rows.length && nonbasic.length ? prices.labels[nonbasic[0]] : 2;
    const action = certification.nextBlock(index, blocks.length, rows.length, variables.length, basisRows.length,
      free, !!cached, !!budget.exhausted, budget.limits.rows, budget.limits.cells);
    if (action === 'end') break;
    let result: ComponentCertificate | ComponentCertificateFailure | undefined;
    switch (action) {
      case 'negative': result = { reason: 'negative-reduced-cost' }; break;
      case 'singular': result = { reason: 'singular-basis' }; break;
      case 'budget': result = { reason: 'budget' }; break;
      case 'reuse': result = cached; break;
      case 'solve':
        result = certifyComponentExactly(component, basis, A, rhs, c, nonbasic, threshold, budget, retainExactPrimal, mode);
        break;
      case 'zero': case 'positive': case 'strong':
        for (const j of nonbasic) {
          if (action !== 'zero') allPositiveIndices.push(j);
          if (action === 'strong') thresholdedZeroIndices.push(j);
          if (exactValues) exactValues[j] = EXACT_ZERO;
        }
        break;
      default: return nonFinite();
    }
    const failure = result && 'reason' in result ? result : undefined;
    const merge = certification.collect(index, blocks.length, complete, !!blocked, !!failure,
      !!failure?.blocked, failure?.repairVariable != null, !!failure?.primalRepair);
    index = merge.next;
    complete = merge.complete;
    if (failure) {
      for (const j of variables) flags[j] = 1;
      issues.push({ reason: failure.reason, variables: [...variables] });
      if (merge.block) blocked = { rows, inverse: failure.blocked! };
      if (merge.repair) flags[failure.repairVariable!] = 2;
      if (merge.primal) primalRepairs.push(failure.primalRepair!);
    } else if (result && !('reason' in result)) {
      acceptedComponents.set(key, result);
      zeroBasics.push(...result.zeroBasics);
      allPositiveIndices.push(...result.allPositiveIndices);
      thresholdedZeroIndices.push(...result.thresholdedZeroIndices);
      if (exactValues) for (const [j, value] of result.exactValues ?? []) exactValues[j] = value;
      if (result.wideValues) for (const [j, value] of result.wideValues) (wideValues ??= new Map()).set(j, value);
    }
  }
  const { unverified, repairs } = complete ? { unverified: [], repairs: [] } : certification.issueOrder(flags);
  return {
    allPositiveIndices, thresholdedZeroIndices, zeroBasics, complete,
    unverifiedVariableIndices: unverified,
    issues, blocked, repairVariables: repairs, primalRepairs,
    wideValues,
    ...(exactValues ? { exactValues } : {}),
  };
}

// A session owns one immutable constraint system and uses numeric mode only.
// Phase 1 depends on A/b/column order, never on the objective. Save its complete
// mutable state after artificial-variable cleanup and before Phase 2; clone on
// both save and restore so one objective cannot affect any later query.
interface PreparationSnapshot {
  // Read-only source equations, separate from the mutable phase-two table.
  A: number[][];
  recoveryTableau: number[][];
  certifiedRhs: number[];
  T: number[][];
  b: number[];
  basis: number[];
  effectiveRhs: number[];
}
type NumericScope = { resident: typeof residentPhaseOne; reset: () => void; open: boolean };

interface PreparationCache {
  stage?: { scope: NumericScope; prior?: PreparationCache['domain']; ready?: PreparationSnapshot };
  domain?: { A: number[][]; b: number[]; variables: number[]; forcedZeroIndices: number[] };
  state?: { kind: 'ready'; snapshot: PreparationSnapshot } | { kind: 'failed' };
}

/** Repeated numeric minima over a fixed domain; caller inputs are snapshotted. */
export function createLpQuerySession(A: number[][], b: number[], n: number): (c: number[]) => LpResult {
  const rows: number[][] = [];
  for (const row of A) {
    if (!row) throw new RangeError('Inconsistent LP dimensions');
    rows.push(row.slice());
  }
  return queryOnSnapshot(rows, b.slice(), n);
}

function queryOnSnapshot(
  fixedA: number[][], fixedB: number[], n: number, preparation: PreparationCache = {},
): (c: number[]) => LpResult {
  return (c) => {
    // Unsupported objectives take the existing cold path and cannot populate
    // or consume the snapshot. Invalid constraints are excluded by canPresolve.
    if (c.length !== n) return lpMin(fixedA, fixedB, c);
    for (let i = 0; i < n; i++) if (!Number.isFinite(c[i])) return lpMin(fixedA, fixedB, c);
    return lpMinWithPreparation(fixedA, fixedB, c, {}, preparation);
  };
}

/** One numeric domain at a time, scoped to a single lexicographic solve. */
export function createLpStageSession(): typeof lpMin {
  return stageSession();
}

// The only caller wraps one synchronous runPhasePlan. Escaped callbacks
// and nested solves use the ordinary solver, never another stage's history.
export function withNumericStages<T>(run: (stage: typeof lpMin) => T): T {
  return withResidentHistory((resident, reset) => {
    const scope = { resident, reset, open: true };
    const solve = stageSession(scope);
    let busy = false;
    try {
      return run((A, b, c, options) => {
        if (!scope.open || busy) {
          scope.open = false;
          reset();
          return lpMin(A, b, c, options);
        }
        busy = true;
        try { return solve(A, b, c, options); }
        catch (error) { reset(); throw error; }
        finally { busy = false; }
      });
    } finally { scope.open = false; }
  });
}

// Phase I candidates, a preparation hint and verified integer subsystems
// may recur. Every objective still has its own source, budget and checks.
export function withCertifiedStages<T>(run: (stage: typeof lpMin) => T): T {
  return withPhaseOne((phaseOne, clear) => {
    const ordinary = createLpStageSession();
    const systems = rattleOnly ? sparseStages() : undefined;
    let open = true, busy = false;
    try {
      return run((A, b, c, options = {}) => {
        if (!open || busy) {
          open = false;
          clear(true);
          systems?.clear();
          return lpMin(A, b, c, options);
        }
        busy = true;
        try {
          if (!options.certifyOptimalFace) {
            clear();
            systems?.clear();
            return ordinary(A, b, c, options);
          }
          systems?.begin();
          const result = lpMinWithPreparation(A, b, c, options, undefined, phaseOne, systems);
          systems?.end(open && result.status === 'optimal' && !!result.optimalFaceCertificateComplete);
          return result;
        } catch (error) {
          systems?.clear();
          clear();
          throw error;
        } finally { busy = false; }
      });
    } finally { open = false; systems?.clear(); }
  });
}

function sameVector(left: number[], right: number[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (!Object.is(left[i], right[i])) return false;
  return true;
}

function extendsEquations(old: { A: number[][]; b: number[] }, A: number[][], b: number[]): boolean {
  if (old.b.length + 1 !== b.length) return false;
  for (let i = 0; i < old.A.length; i++) {
    if (!Object.is(old.b[i], b[i]) || !sameVector(old.A[i], A[i])) return false;
  }
  return true;
}

function stageSession(scope?: NumericScope): typeof lpMin {
  let last: {
    A: number[][]; b: number[]; n: number; preparation: PreparationCache;
    query: (c: number[]) => LpResult;
  } | undefined;
  return (A, b, c, options = {}) => {
    if (options.certifyOptimalFace || options.certifyInfeasible || options.retainExactPrimal || options.certifyEquationConflict
      || !finiteEntries(c) || b.length !== A.length || !finiteEntries(b)) {
      scope?.reset();
      return lpMin(A, b, c, options);
    }
    for (const row of A) {
      if (!row || row.length !== c.length || !finiteEntries(row)) {
        scope?.reset();
        return lpMin(A, b, c, options);
      }
    }
    // The fixed-domain cache stays available exactly as before, but using
    // it is itself a stage. A parent cannot jump over that stage.
    if (last && last.n === c.length && sameVector(last.b, b)
      && last.A.every((row, i) => sameVector(row, A[i]))) {
      scope?.reset();
      return last.query(c);
    }
    const fixedA = A.map(row => row.slice()), fixedB = b.slice();
    const preparation: PreparationCache = {};
    if (scope?.open && !options.mixedCertificate && !options.retainPartialBlocks) {
      const prior = last && last.n === c.length && extendsEquations(last, fixedA, fixedB)
        ? last.preparation.domain : undefined;
      if (!prior) scope.reset();
      const state = last?.preparation.state;
      preparation.stage = { scope, prior, ready: prior && state?.kind === 'ready' ? state.snapshot : undefined };
    } else scope?.reset();
    const query = queryOnSnapshot(fixedA, fixedB, c.length, preparation);
    last = { A: fixedA, b: fixedB, n: c.length, preparation, query };
    if (!preparation.stage) return query(c);
    try {
      const result = query(c);
      if (preparation.state?.kind !== 'ready' || result.status !== 'optimal'
        || !result.x || result.partialDomainInfeasible) preparation.stage.scope.reset();
      return result;
    } finally { preparation.stage = undefined; }
  };
}

/** minimize c·x s.t. A·x=b, x≥0 */
export function lpMin(A0: number[][], b0: number[], c0: number[], options: LpMinOptions = {}): LpResult {
  return lpMinWithPreparation(A0, b0, c0, options.certifyInfeasible && !options.certifyOptimalFace
    ? {...options,certifyOptimalFace:true} : options);
}

// Scale by an exact power of two to propose a different basis. Do not
// rescale costs, tolerance tests or source certificates. A subnormal
// coefficient that would lose a bit leaves its entire equation intact.
function scaledProposal(A: number[][], b: number[], mode: 'balance' | 'recover') {
  const proposal = proposeScaledRows(A, b, mode);
  if (proposal !== undefined) return proposal ?? undefined;
  // A missing Phase I recovery must not be cached as an infeasible LP.
  // Equilibration has independent proof paths later in the same budget.
  if (rattleOnly && mode === 'balance') return null;
  return legacyCalculation('lp.scaledProposal', () => {
    const recover = mode === 'recover';
    const floatBits = new DataView(new ArrayBuffer(8));
    let changed = false;
    const rhs = b.slice();
    const scaled = A.map((row, i) => {
      // Phase I can overlook a tiny positive pivot alongside a unit slack.
      let size = recover ? 1 : 0;
      for (const v of row) {
        if (v !== 0) size = recover ? Math.min(size, Math.abs(v)) : Math.max(size, Math.abs(v));
      }
      if (!size || !Number.isFinite(size) || (recover && size > TOL)) return row;
      floatBits.setFloat64(0, size, false);
      const exponent = floatBits.getUint32(0, false) >>> 20;
      const factor = 2 ** Math.min(1023, (recover ? 1023 : 1027) - exponent);
      if (factor === 1) return row;
      const next = b[i] * factor;
      if (!Number.isFinite(next) || next / factor !== b[i]) return row;
      const out = row.map(x => x * factor);
      if (!out.every((x, j) => Number.isFinite(x) && x / factor === row[j])) return row;
      changed = true;
      rhs[i] = next;
      return out;
    });
    return changed ? { A: scaled, b: rhs } : undefined;
  });
}

// Even an ordinary tableau can lose the low bits of a nearly singular
// basis. Recover both the representative and the price from its witness.
function certifiedRetry(
  result: LpResult, cost: number[], retain: boolean, project = mixedApproximation,
): LpResult | undefined {
  if (!rattleOnly) return referenceCertifiedRetry(result, cost, retain, project);
  const values = result.exactValues;
  const route = (after: 0 | 1 | 2 | 3, present = false) => certification.wideRetry(after,
    project === sourceApproximation, result.status === 'optimal', !!result.optimalFaceCertificateComplete,
    values?.length === cost.length, present);
  if (route(0) !== 2 || !values) return;
  const x: number[] = [];
  for (let j = 0; j < cost.length; j++) {
    const exact = values[j];
    const v = exact && project(exact);
    if (!certification.wideCoordinate(v)) return;
    x.push(v);
  }
  const total = exactQuantity(cost, values, undefined, undefined, true);
  let step = route(1, !!total);
  let value: number | undefined;
  if (step === 3 || step === 4) {
    value = step === 3 ? project(total!) : projectWideObjective(cost, values);
    step = route(2, value !== undefined);
  }
  if (step === 5) {
    // The fallback prices projected coordinates in original order.
    // Only a complete, independently reviewed receipt can be used.
    const receipt = phase.phaseResult(cost, x.map((_, j) => j), x, true);
    value = receipt?.value;
    step = route(3, value !== undefined && Number.isFinite(value));
  }
  if (step !== 6 || value === undefined || !pivotCheck.retryVector(x, value)) return;
  const recovered = { ...result, x, value };
  if (!retain) delete recovered.exactValues;
  return recovered;
}

function referenceCertifiedRetry(
  result: LpResult, cost: number[], retain: boolean, project: typeof mixedApproximation,
): LpResult | undefined {
  if (result.status !== 'optimal' || !result.optimalFaceCertificateComplete ||
      result.exactValues?.length !== cost.length) return;
  const x: number[] = [];
  let value = 0;
  for (let j = 0; j < cost.length; j++) {
    const exact = result.exactValues[j];
    const v = exact && project(exact);
    if (v === undefined || v < 0) return;
    x.push(v);
    value += cost[j] * v;
  }
  const total = exactQuantity(cost, result.exactValues, undefined, undefined, true);
  const price = total ? project(total)
    : project === sourceApproximation ? projectWideObjective(cost, result.exactValues) : undefined;
  if (price !== undefined) value = price;
  if (!Number.isFinite(value)) return;
  const recovered = { ...result, x, value };
  if (!retain) delete recovered.exactValues;
  return recovered;
}

// Work on original row and column indices, including any dropped by
// presolve. The dyadic integers use a separate exponent per equation to
// avoid charging the largest scale difference to every basis product.
function equalityConflict(A: number[][], b: number[], n: number, budget: ExactCertificateBudget) {
  const m = A.length;
  if (b.length !== m || !certification.probeScope('equality', m, n, budget.limits, budget.exhausted)) return;
  for (let i = 0; i < m; i++) {
    if (A[i]?.length !== n || !Number.isFinite(b[i])) return;
    for (const x of A[i]) if (!Number.isFinite(x)) return;
  }
  const augmented = A.map((row, i) => [...row, b[i]]);
  const rows = decodeLpRows(augmented)
    ?? (rattleOnly ? undefined : legacyCalculation('lp.conflictRows', () => augmented.map(row => row.map(legacyDyadic))));
  if (!rows) return;
  const exponents: number[] = [];
  for (const row of rows) {
    const exponent = rattleOnly ? unitPlan.unitExponent(row.filter(v => v.coefficient !== 0n), 1024)
      : row.reduce((e, v) => v.coefficient ? Math.min(e,v.exponent) : e, 1024);
    if (exponent === undefined) return;
    exponents.push(exponent);
  }
  const aligned = shiftDyadics(rows.flatMap(row => row.map(v => v.coefficient)),
    rows.flatMap(row => row.map(v => v.exponent)), exponents.flatMap(e => new Array(n + 1).fill(e)));
  if (!aligned) return;
  const ints = rows.map((_, i) => aligned.slice(i * (n + 1), (i + 1) * (n + 1)));
  const witness = equationWitness(ints.map(row => row.slice(0,n)), ints.map(row => row[n]),
    (matrix, rhs) => budget.exhausted ? null : solveIntegerSystem(matrix, rhs, budget));
  if (!witness) return;
  // A_i=2^e_i R_i. From sum u_i R_i=0, obtain weights u_i 2^(E-e_i)
  // for the original A_i. Only participating rows affect E.
  let top: number;
  if (rattleOnly) {
    const maximum = unitPlan.unitWitnessExponent(exponents, witness);
    if (maximum === undefined) return;
    top = maximum;
  } else top = exponents.reduce((e,v,i) => witness[i] ? Math.max(e,v) : e, -1074);
  const weights = shiftDyadics(witness, new Array(m).fill(top), exponents.map((e, i) => witness[i] ? e : top));
  if (!weights) return;
  if (rattleOnly) return unitPlan.unitEquality(weights);
  const gcd = weights.reduce((g,x) => rationalGcd(g,x) ?? 1n, 0n);
  return gcd > 1n ? weights.map(w => integer.quotient(w, gcd)) : weights;
}

import * as unitPlan from './rt/unitplan';

// Divide an entire integral equation (or cost) by a positive common
// factor. Mixing scales within a row would change the feasible cone.
function primitivePivotRow(row: bigint[]) {
  if (rattleOnly) return unitPlan.unitPrimitive(row);
  let g = 0n;
  for (const x of row) if (x && g !== 1n) {
    const next = rationalGcd(g, x);
    if (!next) return;
    g = next;
  }
  return g > 1n ? row.map(x => integer.quotient(x, g)) : row;
}

// Change the unit of each x_j by a positive factor shared by its whole
// column. Multiplying every price by the same positive unit first lets
// us divide the priced columns too, without increasing any price.
function pivotUnits(A: bigint[][], cost: bigint[]) {
  const units: bigint[] = [];
  let price = 0n;
  for (let j = 0; j < cost.length; j++) {
    let g = 0n;
    for (let i = 0; i < A.length && g !== 1n; i++) {
      if (A[i][j]) g = rationalGcd(g, A[i][j]) ?? 1n;
    }
    units.push(g);
    if (cost[j] && g && price !== 1n) price = rationalGcd(price, g) ?? 1n;
  }
  if (!price) price = 1n;
  const reduced = cost.map((c, j) => {
    if (!c) {
      if (!units[j]) units[j] = 1n;
      return 0n;
    }
    const g = units[j] ? rationalGcd(integer.quotient(units[j], price), c) ?? 1n : 1n;
    units[j] = integer.multiply(price, g);
    return integer.quotient(c, g);
  });
  if (units.every(g => g === 1n)) return;
  const scale = (row: bigint[]) => row.map((x, j) => integer.quotient(x, units[j]));
  return { A: A.map(scale), cost: reduced, units };
}

// Clear the denominators of a proposal in the original units. The
// resulting vector must still pass every original equality and price.
function restoreRay(ray: bigint[], units: bigint[]) {
  if (rattleOnly) return unitPlan.unitRay(ray,units,withinExactBigIntBudget);
  let common = 1n;
  for (let j = 0; j < ray.length; j++) if (ray[j] && units[j] !== 1n) {
    const g = rationalGcd(common, units[j]);
    if (!g) return;
    common = integer.multiply(common, integer.quotient(units[j], g));
    if (!withinExactBigIntBudget(common)) return;
  }
  const result = ray.map((x, j) => x && integer.multiply(x, integer.quotient(common, units[j])));
  return result.every(withinExactBigIntBudget) ? result : undefined;
}

// Minimize the sum of nonnegative residual variables s in A x + s = b.
// If the minimum is positive, no point with s = 0 exists. Keep this
// witness distinct from an infeasibility guess by the numerical Phase I.
function impossibleBase(
  A: bigint[][], b: bigint[], limit: number, budget: ExactCertificateBudget & { pivots: number }, work: number,
) {
  const m = A.length, n = A[0].length;
  const safe = (v: bigint) => Number.isFinite(Number(v)) && BigInt(Number(v)) === v;
  const exact = b.every(safe) && A.every(row => row.every(safe));
  const debit = auxiliaryWork(m,n,limit,!!budget.mixedRhs?.size,exact);
  // Only use the suffix already reserved and funded by recover_plan.
  if (!debit || debit !== work) return false;
  budget.operations = certification.chargePlan(budget.operations,budget.limits.operations,debit).total;
  const extended = A.map((row, i) => [...row, ...b.map((_, j) => i === j ? 1n : 0n)]);
  const cost = [...A[0].map(() => 0n), ...b.map(() => 1n)];
  const trial = proposePivot(extended, b, cost, limit);
  const settled = recoveryCommit(true,limit,m,!!trial,!!trial?.ray,trial?.steps ?? 0,0);
  budget.pivots = certification.chargePlan(budget.pivots,MAX_REFINEMENT_PIVOTS,
    settled?.charge ?? trial?.steps ?? 0).total;
  if (settled?.action !== 1 || !trial) return false;
  const system = certificateSystem(extended.map(row => row.map(Number)), b.map(Number), cost.map(Number), budget, true);
  const check = certifyZeroReducedCosts(system, trial.basis);
  const flags = Array.from(check.exactValues ?? [], v => v && v.numerator !== '0' ? 1 : 0);
  return auxiliaryResidual(check.complete,n,flags) === true;
}

// Refinement can be blocked by roundoff of either sign in a theoretically
// zero entering column. Retry once within the remaining pivot allowance.
// All sign changes are applied to whole equalities. The verifier still
// takes the original binary64 rows and any exact source locks.
function recoverPivot(
  rows: number[][], rhs: number[], cost: number[], options: LpMinOptions,
  budget: ExactCertificateBudget & { pivots: number }, suspectRay: boolean, retry = false,
): LpResult | undefined {
  const m = rows.length, n = cost.length, limit = certification.credit(budget.pivots,MAX_REFINEMENT_PIVOTS);
  const face = !!options.certifyOptimalFace;
  const work = recoveryWork(m,n,limit,face,rhs.includes(0),!!budget.exhausted,
    budget.operations,budget.limits.operations);
  if (!work) return;
  const total = certification.fundedTotal(budget,work,1,budget.limits.operations);
  if (total === undefined) return;
  const source: number[][] = [], A: bigint[][] = [], b: bigint[] = [];
  for (let i = 0; i < m; i++) {
    const row = rhs[i] < 0 ? rows[i].map(x => -x) : rows[i];
    source.push(row);
    const entry = budget.mixedRhs?.get(i);
    let scaled: bigint[] | undefined;
    if (entry?.wide) scaled = [...entry.wide, entry.numerator];
    else if (entry) {
      // For A x = u/v, clear the dyadic denominator of [A,1] before
      // multiplying the coefficients by v and the unit column by u.
      const joint = integerLpRow([...row, 1]);
      if (!joint) return;
      scaled = joint.map((x, j) => integer.multiply(x, j === n ? entry.numerator : entry.denominator));
    } else scaled = integerLpRow([...row, Math.abs(rhs[i])]);
    const primitive = scaled && primitivePivotRow(scaled);
    if (!primitive || primitive.length !== n + 1) return;
    A.push(primitive.slice(0, n));
    b.push(primitive[n]);
  }
  const objective = integerLpRow(cost), c = objective && primitivePivotRow(objective);
  if (!c) return;
  budget.operations = total;
  // Dividing A and b by two *global* positive factors just changes the
  // common unit of x. This keeps small RHS values, including subnormals,
  // from making a unit-coefficient proposal exceed the machine width.
  const byRow = primitivePivotRow(A.flat()), rowB = primitivePivotRow(b);
  if (!byRow || !rowB) return;
  // The low bits of unequal RHS values can inflate the pivots of a
  // row-scaled system. Compare both exact encodings before spending fuel.
  const matrix = !budget.mixedRhs?.size && integerLpRow(source.flat());
  const values = matrix && integerLpRow(rhs.map(Math.abs));
  const blockA = matrix && primitivePivotRow(matrix), blockB = values && primitivePivotRow(values);
  const peak = (v: bigint[]) => v.reduce((a, x) => {
    if (!x) return a;
    const magnitude = x < 0n ? -x : x;
    return !a || integer.compare(magnitude, a) > 0 ? magnitude : a;
  }, 0n);
  const block = rattleOnly ? unitPlan.unitBlock(byRow,blockA || undefined,blockB || undefined)
    : !!blockA && !!blockB && integer.compare(peak(blockA), peak(byRow)) < 0 && peak(blockB) < (1n << 63n);
  if (block === undefined || (block && (!blockA || !blockB))) return;
  const flat = block && blockA ? blockA : byRow, scaledB = block && blockB ? blockB : rowB;
  const scaledA = A.map((_, i) => flat.slice(i * n, (i + 1) * n));
  const unit = rattleOnly ? unitPlan.unitColumns(scaledA,c) : pivotUnits(scaledA,c);
  if (rattleOnly && unit === undefined) return;
  const table = unit?.A ?? scaledA, prices = unit?.cost ?? c;
  // A nearly invisible homogeneous row can rule out the entire base
  // even if every nonzero RHS is well scaled. Recheck both phases.
  const mixed = !!budget.mixedRhs?.size;
  const ambiguous = rattleOnly && !!budget.ambiguousColumn;
  const probe = phase.recoveryProbe(face, suspectRay, ambiguous, mixed,
    ambiguous && supportsWidePivot(table, scaledB, prices));
  const tiny = probe === 3 && rhs.some((x,i) => rattleOnly
    ? pivotCheck.tinyRow(source[i],x,FEASIBILITY_TOL) === 1
    : x ? Math.abs(x) <= FEASIBILITY_TOL : source[i].some(v => v !== 0 && Math.abs(v) <= FEASIBILITY_TOL));
  if (rattleOnly && probe === 3 && !pivotCheck.pivotChecksEnabled()) return;
  function referencePeak(objective: bigint[]) {
    const high = (x: bigint) => !!x && integer.compare(x < 0n ? -x : x, 65536n) >= 0;
    return flat.some(high) || scaledB.some(high) || objective.some(high);
  }
  const high = probe === 1 ? false : rattleOnly ? pivotCheck.recoveryPeak(flat,scaledB,c) : referencePeak(c);
  if (high === undefined) return;
  // A numerical price can point at a column too small for the ratio
  // test. Permit the same wide proposal as an exact request, without
  // increasing the initial grant or enabling another search on refusal.
  const { plan, proposal: initial } = runPivotRecovery(table,scaledB,prices,limit,{
    face:probe !== 1, suspect:suspectRay, tiny, infeasible:!!options.certifyInfeasible, mixed,
    peak:high, retry, blocks:!!blockA && !!blockB,
  });
  let proposal = initial;
  if (!proposal) {
    // A refusal does not expose the path length. Charge the full prefix
    // before using the disjoint suffix for the auxiliary certificate.
    budget.pivots = certification.chargePlan(budget.pivots,MAX_REFINEMENT_PIVOTS,plan.quota).total;
    // A quarantined dispatcher cannot authorize a new auxiliary or basis
    // attempt. Retain all costs incurred before the failure.
    if (rattleOnly && !recoveryPlannerEnabled()) return;
    if (plan.miss === onMiss.stop) return;
    const next = phase.recoveryMiss(plan.miss, budget.operations, budget.limits.operations,
      plan.work, !!budget.exhausted);
    if (next === 2 && blockA && blockB && impossibleBase(
      A.map((_, i) => blockA.slice(i * n, (i + 1) * n)), blockB, plan.reserve, budget, plan.work)) {
      return { status: 'infeasible', value: NaN };
    }
    // Different source rows may have identical floating approximations.
    // Propose independent rows and columns using the original integers.
    // The modular rank is never used to declare feasibility or dependence.
    if (next !== 3) return;
    budget.operations = certification.chargePlan(budget.operations,budget.limits.operations,plan.work).total;
    const keep = basisProposal(A);
    const columns = basisProposal(cost.map((_, j) => keep.map(i => A[i][j])));
    if (columns.length !== keep.length) return;
    const basis = rattleOnly ? pivotCheck.mergeBasis(m,n,keep,columns,true) : columns;
    if (!basis) return;
    if (!rattleOnly) for (let i = 0; i < m; i++) if (!keep.includes(i)) basis.push(n + i);
    proposal = { basis, steps: 0 };
  }
  const { basis, steps } = proposal;
  budget.pivots = certification.chargePlan(budget.pivots,MAX_REFINEMENT_PIVOTS,steps).total;
  if (proposal.conflict) {
    // A positive rescaling of each equation, the RHS as a whole or an
    // entire column preserves this alternative. Recheck before using it.
    const y = proposal.conflict;
    if (y.length !== m) return;
    if (rattleOnly) {
      const columns = cost.map((_,j) => scaledA.map(row => row[j]));
      if (!pivotCheck.direction(1,[scaledB,...columns],y)) return;
    } else {
      if (scaledB.reduce((sum,x,i) => sum+x*y[i], 0n) <= 0n) return;
      for (let j = 0; j < n; j++) {
        if (scaledA.reduce((sum,row,i) => sum+row[j]*y[i], 0n) > 0n) return;
      }
    }
    return { status:'infeasible', value:NaN, infeasibleCertificateComplete:true };
  }
  const ray = unit && proposal.ray ? restoreRay(proposal.ray, unit.units) : proposal.ray;
  if (proposal.ray && !ray) return;
  // A verified feasible point and a negative-cost recession direction
  // certify unboundedness. A failed numeric ratio test alone does not.
  const system = certificateSystem(source, rhs.map(Math.abs), ray ? cost.map(() => 0) : cost, budget, true);
  const check = certifyZeroReducedCosts(system, basis);
  // An incomplete check permits at most one retry on the same ledger.
  const action = rattleOnly ? unitPlan.unitRetry(check.complete,retry) : check.complete ? 1 : retry ? 3 : 2;
  if (action === 2) return recoverPivot(rows, rhs, cost, options, budget, suspectRay, true);
  if (action !== 1) return;
  function referenceRay(objective: bigint[], direction: readonly bigint[]) {
    if (direction.some(v => v < 0n)) return false;
    const dot = (row: bigint[]) => row.reduce((acc, a, j) => acc + a*direction[j], 0n);
    return A.every(row => dot(row) === 0n) && dot(objective) < 0n;
  }
  if (ray) {
    if (ray.length !== n) return;
    if (!(rattleOnly ? pivotCheck.improvingRay([c,...A],ray) : referenceRay(c,ray))) return;
    return { status: 'unbounded', value: -Infinity,
      ...(options.certifyOptimalFace ? { unboundedCertificateComplete: true as const } : {}) };
  }
  const certified = certifiedBasis(check, cost, !!options.retainExactPrimal);
  if (!certified || options.certifyOptimalFace) return certified;
  return { status: 'optimal', x: certified.x, value: certified.value };
}

function certifiedBasis(check: ReducedCostCertificate, cost: number[], keep: boolean) {
  if (!check.complete) return;
  return certifiedRetry({
    status: 'optimal', value: NaN, exactValues: check.exactValues, optimalFaceCertificateComplete: true,
    certifiedZeroIndices: check.thresholdedZeroIndices, allPositiveReducedCostIndices: check.allPositiveIndices,
    unverifiedVariableIndices: [], certificateIssues: [],
  }, cost, keep);
}

// A numerical basis can retain artificial residue or turn out to be
// singular. Try one direct basis without a pivot. Select independent
// columns too: paired +/- residuals cannot both belong to the basis.
// Modular choices are hints only. The original equations, every artificial
// value and the reduced costs of all omitted columns still need proof.
function recoverRankBasis(
  rows: number[][], rhs: number[], cost: number[], keep: boolean, budget: ExactCertificateBudget, separate: boolean,
) {
  const m = rows.length, n = cost.length;
  if (budget.exhausted) return;
  const work = recoveryBasisWork(m,n,certification.credit(budget.operations,budget.limits.operations));
  if (!work) return;
  const total = certification.fundedTotal(budget,work,1,budget.limits.operations);
  if (total === undefined) return;
  budget.operations = total;
  const source = rows.map((row, i) => rhs[i] < 0 ? row.map(x => -x) : row);
  const b = rhs.map(Math.abs);
  const packed = packedCertificateRows(source, b, n, budget, budget.mixedRhs);
  if (!packed) return;
  const selected = basisProposal(packed.map(row => row.slice(0, n)));
  const mixed = !!budget.mixedRhs?.size;
  const setup = rattleOnly ? pivotCheck.rankSetup(selected.length, n, mixed)
    : !selected.length ? 0 : selected.length >= n ? 1 : mixed ? 2 : 3;
  if (!setup) return;
  let columns = cost.map((_, j) => j);
  if (setup !== 1) {
    // Every feasible basis contains all mandatory columns. Moving them
    // to the front preserves a successful greedy modular basis: each
    // previously skipped column is still spanned by earlier columns.
    const order = setup === 3 ? recoveryColumnOrder(source, b, selected, n) ?? columns : columns;
    const chosen = basisProposal(order.map(j => selected.map(i => packed[i][j])));
    columns = chosen.map(k => order[k]).sort((i, j) => i - j);
  }
  const basis = recoveryBasis(m, n, selected, columns);
  if (!basis) return;
  const system = certificateSystem(source, b, cost, budget, true);
  // This is the final attempt on a private budget. Unless we need a
  // separator, a negative verified primal already rejects this basis.
  // It says nothing about feasibility with a different basis.
  const check = certifyZeroReducedCosts(system, basis, separate ? 'full' : 'accept-only');
  // A blocked negative basic variable suggests −B⁻ᵀeᵢ. The block's
  // row coordinates may differ from its basis positions. Check the
  // proposed multiplier against the complete oriented input.
  const finish = rattleOnly ? pivotCheck.rankFinish(separate, check.complete, !!check.blocked, !!budget.exhausted)
    : check.complete ? 1 : separate && check.blocked && !budget.exhausted ? 2 : 0;
  if (!finish) return;
  if (finish === 2 && check.blocked) {
    const { rows, inverse } = check.blocked;
    const weights = new Array<bigint>(m).fill(0n);
    rows.forEach((i, k) => { weights[i] = -inverse[k]; });
    if (provesSeparation(packed, n, weights, budget)) {
      return { status: 'infeasible', value: NaN, infeasibleCertificateComplete: true } as const;
    }
  }
  return certifiedBasis(check, cost, keep);
}

function lpMinWithPreparation(
  A0: number[][], b0: number[], c0: number[], options: LpMinOptions, cache?: PreparationCache,
  phaseOne: PhaseTrial = certifiedPhaseOne, systems?: SparseStage,
): LpResult {
  // 非有限输入不能在删列后被“清洗”成看似可认证的问题，保留给原数值路径/认证拒绝。
  // Each cache belongs to one private, immutable session. The projection is
  // independent of c. The caller still supplies a new objective on every run.
  let mixedRhs: MixedRhs | undefined;
  let domain = cache?.domain;
  let valid = true;
  if (!domain) {
    if (A0.length !== b0.length) throw new RangeError('Inconsistent LP dimensions');
    valid = finiteEntries(b0, true);
    if (!finiteEntries(c0, true)) valid = false;
    for (const row of A0) {
      if (!row || row.length !== c0.length) throw new RangeError('Inconsistent LP dimensions');
      if (!finiteEntries(row, true)) valid = false;
    }
    const { variables, rows, forcedZeroIndices } = valid ? presolveForcedZeros(A0, b0, c0.length,
      !!options.certifyOptimalFace || !!options.certifyInfeasible) : {
      variables: Array.from({ length: c0.length }, (_, j) => j),
      rows: Array.from({ length: A0.length }, (_, i) => i),
      forcedZeroIndices: [],
    };
    domain = {
      variables, forcedZeroIndices,
      A: rows.map(row => {
        const values = new Array<number>(variables.length);
        for (let j = 0; j < variables.length; j++) values[j] = A0[row][variables[j]];
        return values;
      }),
      b: rows.map(row => b0[row]),
    };
    if ((options.mixedCertificate && options.retainExactPrimal) || (options.certifyOptimalFace && hasMixedLock(A0))) {
      const locks = mixedRightSides(A0, b0);
      // Presolve drops zero rows. Re-index exact locks, taking account
      // of the sign change performed by phaseInitial on a negative RHS.
      const projected = new Map();
      rows.forEach((row, index) => {
        const entry = locks.get(row);
        if (entry?.wide) projected.set(index, { ...entry, wide: variables.map(j => entry.wide![j]) });
        else if (entry) projected.set(index, b0[row] < 0 ? { ...entry, numerator: -entry.numerator } : entry);
      });
      mixedRhs = projected;
    }
    if (!valid) cache = undefined;
    else if (cache) cache.domain = domain;
  }
  const stage = cache?.stage, previous = stage?.prior;
  if (previous && cache) {
    // A new lock may be a duplicate after propagating forced zeros. Only
    // reuse a numeric pre-objective snapshot of the very same projected
    // rows, RHS and ordered coordinates. No costs or final values survive.
    const columns = sameVector(previous.variables, domain.variables);
    const extra = columns && extendsEquations(previous, domain.A, domain.b);
    const same = rattleOnly && columns && !!stage.ready && sameVector(previous.b, domain.b)
      && previous.A.every((row, i) => sameVector(row, domain!.A[i]));
    const action = rattleOnly ? projectedPhase(stage.scope.open, !!stage.ready, columns, same, extra) : +extra;
    if (action !== 1) stage.scope.reset();
    if (action === 2 && stage.ready && stage.scope.open) cache.state = { kind: 'ready', snapshot: stage.ready };
  }
  const { variables, forcedZeroIndices } = domain;
  const cost = variables.map((variable) => c0[variable]);
  const budget: ExactCertificateBudget & { pivots: number } = {
    operations: 0, pivots: 0, limits: mixedRhs ? MIXED_LIMITS : DEFAULT_LIMITS, mixedRhs,
  };
  if (systems && mixedRhs) budget[basisStage] = systems;
  const certified = !!options.certifyOptimalFace;
  const keep = !!options.retainExactPrimal;
  let result = lpMinReduced(domain.A, domain.b, cost,
    certified && !keep ? { ...options, retainExactPrimal: true } : options, cache, budget, undefined, phaseOne, valid);
  let missingBalance = false;
  if (certified && result.optimalFaceCertificateComplete) {
    // This optimum has already passed its exact checks. Round each output
    // separately, so underflow of one coordinate cannot discard another
    // coordinate or its contribution to the exact objective. Trial bases
    // and subsequent locks still reject a nonzero quantity rounded to zero.
    result = certifiedRetry(result, cost, keep, sourceApproximation) ?? result;
  }
  if (certified && !keep && result.exactValues) delete result.exactValues;
  const requested = !!options.certifyInfeasible, partial = !!options.retainPartialBlocks;
  // Unresolved numerical prices allow display only. An in-budget
  // replacement must still certify the original source equations.
  let ruledOut = false;
  const equation = !!options.certifyEquationConflict;
  let pass = 0, price: ReturnType<typeof phase.pricePolicy>;
  for (;;) {
    price = phase.pricePolicy(certified, result.status === 'optimal', !!budget.ambiguousColumn,
      !!budget.unresolvedPrice, equation, requested);
    // Only the initial result is subject to the numeric warning. Later
    // passes can supply independent evidence on the original equations.
    if (pass === 0 && price.mark) result.optimalFaceCertificateComplete = false;
    pass = phase.certificatePass(pass,!!result.optimalFaceCertificateComplete,certified,
      price.recover,equation,requested,!rattleOnly || recoveryPlannerEnabled());
    if (pass === 0) break;
    // Schedule from observations made so far. A scaled proposal can consume
    // the shared budget and only replaces the first result after source
    // certification. Only compatibility mode reschedules a missing receipt.
    if (pass === 1) {
      cache?.stage?.scope.reset();
      let after = 0;
      for (;;) {
        const step = retryDecision(after, certified, !!result.optimalFaceCertificateComplete,
          !!budget.ambiguousColumn, !!budget.exhausted, budget.pivots,
          domain.A.length, cost.length, budget.limits.rows, budget.limits.cells);
        if (!step) break;
        if (!after && (!domain.b.every(Number.isFinite) || !cost.every(Number.isFinite)
          || !domain.A.every(row => row.length === cost.length && row.every(Number.isFinite)))) break;
        if (step === 1) {
          after = step;
          const trial = scaledProposal(domain.A, domain.b, 'balance');
          if (trial === null) missingBalance = true;
          if (!trial) continue;
          // Restore the nonnegative RHS orientation used by phaseInitial
          // before attaching locks. All checks still read the original rows.
          const source = {
            A: domain.A.map((row, i) => domain.b[i] < 0 ? row.map(x => -x) : row),
            b: domain.b.map(Math.abs),
          };
          const checked = lpMinReduced(trial.A, trial.b, cost, { ...options, retainExactPrimal: true },
            undefined, budget, source, phaseOne);
          result = certifiedRetry(checked, cost, keep) ?? result;
          continue;
        }
        if (domain.b.length !== domain.A.length) break;
        const repaired = recoverPivot(domain.A, domain.b, cost, options, budget, result.status === 'unbounded');
        // The auxiliary residual LP can rule out this domain without
        // publishing a separating vector on the original system.
        ruledOut = repaired?.status === 'infeasible';
        const action = acceptDecision(!!repaired, ruledOut, result.status === 'optimal',
          requested, !!mixedRhs?.size, partial, !!repaired?.infeasibleCertificateComplete);
        if (action === 1 && repaired) result = repaired;
        else if (action === 2) result = { ...result, partialDomainInfeasible: true };
        break;
      }
      continue;
    }

    // Diagnose the original system. Read the updated evidence after each
    // test, so an established contradiction cannot trigger a second locked
    // proof or suppress a requested independent equation witness.
    if (pass === 2) {
      const locked = (requested || equation) && hasMixedLock(A0);
      let after = 0;
      for (;;) {
        const step = auditDecision(after, !!result.optimalFaceCertificateComplete, certified,
          result.status === 'unbounded', requested, partial, forcedZeroIndices.length > 0, equation,
          locked, !!options.mixedCertificate, !!result.infeasibleCertificateComplete);
        if (!step) break;
        if (step === 3) {
          if (lockedEquationConflict(A0, b0, c0.length, budget)) {
            return { status: 'infeasible', value: NaN, infeasibleCertificateComplete: true };
          }
          break;
        }
        if (step === 4) {
          const equationConflict = equalityConflict(A0, b0, c0.length, budget);
          if (equationConflict) return { status: 'infeasible', value: NaN, equationConflict };
          break;
        }
        // A ray needs a feasible base. A wrong-sign RHS contradicts x ≥ 0.
        // After forced-zero elimination a nonzero 0 = b also rules out even
        // a partial numeric representative, independently of any tolerance.
        after = step;
        if (c0.every(Number.isFinite) && b0.every(Number.isFinite)
          && A0.every(row => row.length === c0.length && row.every(Number.isFinite))
          && (rattleOnly ? domain.A.some((row,i) => domain.b[i] !== 0 && pivotCheck.wrongRow(row,domain.b[i],step === 2))
            : step === 1 ? domain.A.some((row, i) => (domain.b[i] < 0 && row.every(v => v >= 0))
              || (domain.b[i] > 0 && row.every(v => v <= 0)))
            : domain.A.some((row, i) => domain.b[i] !== 0 && row.every(v => v === 0)))) {
          result = { status: 'infeasible', value: NaN, infeasibleCertificateComplete: true };
        }
      }
      continue;
    }
    if (pass === 3) {
      const shape = rattleOnly
        ? pivotCheck.rankShape(domain.A.length,cost.length,A0.length,c0.length,
          result.status === 'optimal',result.certificateIssues)
        : { singular: result.status === 'optimal' && !!result.certificateIssues?.length
            && result.certificateIssues.every(issue => issue.reason === 'singular-basis'),
          original: domain.A.length === A0.length && cost.length === c0.length };
      const trial = shape && (rattleOnly
        ? pivotCheck.rankTrial(cost,ruledOut,!!result.infeasibleCertificateComplete,!!result.partialDomainInfeasible,
          !!result.equationConflict,result.status === 'infeasible',shape.singular,requested,equation,partial,shape.original)
        : ruledOut || result.infeasibleCertificateComplete || result.partialDomainInfeasible ||
            result.equationConflict || !(result.status === 'infeasible' || shape.singular) ? 0
          : requested && equation && !partial && shape.original && cost.every(v => v === 0) ? 2 : 1);
      if (trial) result = recoverRankBasis(domain.A, domain.b, cost, keep, budget, trial === 2) ?? result;
    }
  }

  const mapIndices = (indices: number[]) => indices.map((variable) => variables[variable])
    .sort((left, right) => left - right);
  // An interrupted optional proposal cannot invalidate a later independent
  // certificate, but a numerical status alone is no substitute for it.
  const exit = phase.certificateExit(price.required,
    missingBalance,recoveryPlannerEnabled() && pivotCheck.pivotChecksEnabled(),!!result.optimalFaceCertificateComplete,
    !!result.unboundedCertificateComplete,!!result.infeasibleCertificateComplete,
    !!result.partialDomainInfeasible,!!result.equationConflict);
  if (exit === 1) legacySolve('lp.balanceCertificate');
  if (exit === 2) legacySolve('lp.recoveryPlanner');
  const x = result.x == null ? undefined : new Array<number>(c0.length).fill(0);
  if (x && result.x) variables.forEach((variable, index) => { x[variable] = result.x![index]; });
  const exactValues = options.certifyOptimalFace && options.retainExactPrimal && result.status === 'optimal'
    ? new Array<SourceRational | undefined>(c0.length) : undefined;
  if (exactValues) {
    for (const variable of forcedZeroIndices) exactValues[variable] = EXACT_ZERO;
    variables.forEach((variable, index) => { exactValues[variable] = result.exactValues?.[index]; });
  }
  return {
    ...result,
    ...(x ? { x } : {}),
    ...(exactValues ? { exactValues } : {}),
    ...(forcedZeroIndices.length ? { forcedZeroIndices: forcedZeroIndices.slice() } : {}),
    ...(result.certifiedZeroIndices ? { certifiedZeroIndices: mapIndices(result.certifiedZeroIndices) } : {}),
    ...(result.allPositiveReducedCostIndices ? {
      allPositiveReducedCostIndices: mapIndices(result.allPositiveReducedCostIndices),
    } : {}),
    ...(result.unverifiedVariableIndices ? {
      unverifiedVariableIndices: mapIndices(result.unverifiedVariableIndices),
    } : {}),
    ...(result.certificateIssues ? {
      certificateIssues: result.certificateIssues.map((issue) => ({ ...issue, variables: mapIndices(issue.variables) })),
    } : {}),
  };
}

// The last two slots are the exact RHS and the positive row multiplier.
// Phase I uses projected, oriented locks. The independent equality check
// uses original row indices, coefficients and signs, even for removed rows.
function packedCertificateRows(
  A: number[][], b: number[], n: number, budget: ExactCertificateBudget, locks: MixedRhs | undefined,
): bigint[][] | undefined {
  const proposal = packedSeparation(A, b, n, budget, locks, budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
  if (proposal) return proposal;
  const rows: bigint[][] = [];
  for (let i = 0; i < A.length; i++) {
    if (A[i].length !== n || !Number.isFinite(b[i])) return;
    const lock = locks?.get(i);
    // Append b, then the single nonzero artificial coefficient of this
    // row. Both receive the same positive scale as all ordinary columns.
    let row: bigint[] | undefined;
    if (lock?.wide) row = [...lock.wide,lock.numerator,1n];
    else if (lock) {
      const ints = integerLpRow([...A[i],1]);
      if (!ints || lock.denominator <= 0n) return;
      row = ints.map(v => integer.multiply(v, lock.denominator));
      row.push(row[n]);
      row[n] = integer.multiply(ints[n], lock.numerator);
    } else row = integerLpRow([...A[i],b[i],1]);
    if (!row || row.length !== n+2 || !row.every(v => withinExactOperationBudget(v,budget))) return;
    rows.push(row);
  }
  return rows;
}

function provesSeparation(rows: bigint[][], n: number, weights: bigint[], budget: ExactCertificateBudget) {
  // Even a corrupt basis or an incorrect linear solve cannot authorize
  // a rejection. The integer numerators themselves must be a witness.
  const proposal = radixPackedSeparation(rows, n, weights, budget, budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
  if (proposal !== undefined) return proposal;
  return auditPackedSeparation(rows, n, weights, budget,
    budget.limits.operations, EXACT_CERT_MAX_BIGINT_MAGNITUDE);
}

// Disconnected rows must not consume the width of a small Phase I
// problem. Use the component only to propose weights. A wrong split, an
// omitted nonzero or a corrupt pivot still faces the full original scan.
function lockedComponentConflict(
  A: number[][], n: number, rows: bigint[][], locks: MixedRhs, budget: ExactCertificateBudget & { pivots: number },
) {
  const split = componentDecision(0,0,0,0,budget.pivots,!!budget.exhausted,false,0,false);
  if (split?.action !== componentAction.split) return false;
  const components = certificateComponents(A, n);
  if (!components) return false;
  for (const { rows: indices, variables } of components.values()) {
    const m = indices.length, k = variables.length, locked = indices.some(i => locks.has(i));
    const plan = componentDecision(1,components.size,m,k,budget.pivots,!!budget.exhausted,locked,0,false);
    if (!plan || plan.action === componentAction.stop) break;
    if (plan.action !== componentAction.prepare) continue;
    const { limit } = plan;
    const orient = (i: number, value: bigint) => rows[i][n] < 0n ? -value : value;
    const block = indices.map(i => variables.map(j => orient(i, rows[i][j])));
    const rhs = indices.map(i => orient(i, rows[i][n]));
    const cost = variables.map(() => 0n);
    const work = rattleOnly ? pivotCheck.pivotWork(m,k,limit,certification.credit(budget.operations,budget.limits.operations))
      : (m + k + 1) * m * (1 + 3 * limit);
    const funded = work && certification.fundedTotal(budget,work,1,budget.limits.operations) !== undefined ? work : 0;
    const grant = componentDecision(2,components.size,m,k,budget.pivots,!!budget.exhausted,locked,
      funded,!!funded && supportsWidePivot(block,rhs,cost));
    if (!grant || grant.action === componentAction.stop) break;
    if (grant.action !== componentAction.attempt) continue;
    budget.operations = certification.chargePlan(budget.operations,budget.limits.operations,grant.debit).total;
    const proposal = proposeWidePivot(block, rhs, cost, grant.limit);
    const local = proposal?.conflict;
    const settled = recoveryCommit(false,grant.limit,m,!!proposal,!!proposal?.ray,
      proposal?.steps ?? 0,local?.length ?? 0);
    // An unaccounted attempt cannot start a second proposal for free.
    budget.pivots = certification.chargePlan(budget.pivots,MAX_REFINEMENT_PIVOTS,settled?.charge ?? grant.limit).total;
    if (!settled) break;
    if (settled.action !== 2 || !local) continue;
    const weights = Array<bigint>(rows.length).fill(0n);
    indices.forEach((i, j) => { weights[i] = orient(i, local[j]); });
    if (provesSeparation(rows, n, weights, budget)) return true;
  }
  return false;
}

// A dependency of the exact rows need not be one of the displayed doubles.
// Never return these weights as an equationConflict on the binary64 inputs.
function lockedEquationConflict(
  A: number[][], b: number[], n: number, budget: ExactCertificateBudget & { pivots: number },
) {
  const m = A.length;
  if (b.length !== m || !certification.probeScope('locked', m, n, budget.limits, budget.exhausted)) return false;
  const locks = mixedRightSides(A, b);
  const rows = packedCertificateRows(A, b, n, budget, locks);
  if (!rows) return false;
  // A variable occurring only once may be a nonnegative outlet. Omit
  // such columns only when proposing weights. Even a supply variable
  // or an independent process can have that shape. Check every original
  // column, including those omitted, before accepting either orientation.
  const shared = rattleOnly ? pivotCheck.sharedColumns(rows,n) : [];
  if (!rattleOnly && shared) for (let j = 0; j < n; j++) {
    let seen = false;
    for (const row of rows) if (row[j]) {
      if (seen) { shared.push(j); break; }
      seen = true;
    }
  }
  let after = 0, hit = false;
  for (;;) {
    const step = lockedTrial(after, shared?.length, n, !!budget.exhausted, hit);
    if (step === lockedStep.accepted) return hit;
    if (!step) return false;
    after = step;
    if (step === lockedStep.component) {
      hit = lockedComponentConflict(A, n, rows, locks, budget);
      continue;
    }
    const matrix = step === lockedStep.projected
      ? rows.map(row => shared!.map(j => row[j])) : rows.map(row => row.slice(0, n));
    hit = !!equationWitness(matrix, rows.map(row => row[n]),
      (square, rhs) => budget.exhausted ? null : solveIntegerSystem(square, rhs, budget),
      { separate: weights => provesSeparation(rows, n, weights, budget) });
  }
}

/** Phase I can fail numerically on a feasible system. Its basis can only
 * propose a separating multiplier. Check every original column and the
 * RHS with exact integers before allowing an infeasibility conclusion. */
function phaseSeparation(A: number[][], b: number[], n: number, basis: number[], budget: ExactCertificateBudget) {
  const m = A.length;
  if (!certification.probeScope('phase', m, n, budget.limits, budget.exhausted)
    || b.length !== m || basis.length !== m || !basis.some(j => j >= n)
    || basis.some(j => !Number.isInteger(j) || j < 0 || j >= n+m)) return false;
  const rows = packedCertificateRows(A, b, n, budget, budget.mixedRhs);
  if (!rows) return false;
  // One-based addresses refer to [A | b | unit]. A zero address is
  // a structural zero, not a reference to the first column.
  const plan = rattleOnly ? pivotCheck.phaseBasis(basis,n) : undefined;
  if (rattleOnly && !plan) return false;
  const transposed = plan ? basis.map((_,k) => rows.map((row,i) => {
    const slot = plan[k*(m+1)+i];
    return slot ? row[slot-1-i*(n+2)] : 0n;
  })) : basis.map(j => rows.map((row,i) => j < n ? row[j] : j === n+i ? row[n+1] : 0n));
  const target = plan ? basis.map((_,k) => BigInt(plan[k*(m+1)+m])) : basis.map(j => j < n ? 0n : 1n);
  // A separating vector can be scaled by any positive factor. Its actual
  // signs and every original column still have to pass provesSeparation.
  const y = ordinaryBasis(transposed, target, budget, false) ?? solveIntegerSystem(transposed,target,budget);
  if (!y || y.denominator <= 0n || y.numerators.length !== m) return false;
  return provesSeparation(rows, n, y.numerators, budget);
}

// A Phase-I tableau proposes y = c_artᵀ B⁻¹ on the oriented equations.
// No basis solve: check the proposed vector against the exact input columns,
// including every active lock. A bad table can at most lose a certificate.
function checkArtificialPrices(
  A: number[][], b: number[], n: number, prices: number[], budget: ExactCertificateBudget,
) {
  const m = A.length;
  if (prices.length !== m || !prices.every(Number.isFinite) || !prices.some(x => x > 0)) return false;
  // Recover small common denominators when a multiply gives integers.
  // The exact signed inequalities below are the only acceptance criterion.
  let weights: bigint[] | undefined;
  if (rattleOnly) {
    const grid = pivotCheck.priceGrid(prices);
    weights = grid === null ? integerLpRow(prices) : grid;
  } else {
    let q = 1;
    while (q <= 16 && !prices.every(x => Number.isSafeInteger(x * q))) q++;
    weights = q <= 16 ? prices.map(x => BigInt(x * q)) : integerLpRow(prices);
  }
  if (!weights) return false;
  const rows = packedCertificateRows(A, b, n, budget, budget.mixedRhs);
  if (!rows) return false;
  if (rattleOnly) {
    const adjusted = unitPlan.unitPriceWeights(weights, rows.map(row => row[n + 1]),
      value => withinExactOperationBudget(value, budget));
    return !!adjusted && provesSeparation(rows,n,adjusted,budget);
  }
  // Dividing by each positive row unit keeps the proposed price in its
  // original equation units. Clear these divisors with one positive LCM.
  let multiplier = 1n;
  for (let i = 0; i < m; i++) if (weights[i]) {
    const unit = rows[i][n + 1];
    if (unit <= 0n) return false;
    if (integer.remainder(multiplier, unit)) {
      const g = rationalGcd(multiplier, unit);
      if (!g) return false;
      multiplier = integer.multiply(multiplier, integer.quotient(unit, g));
      if (!withinExactOperationBudget(multiplier, budget)) return false;
    }
  }
  for (let i = 0; i < m; i++) if (weights[i]) {
    weights[i] = integer.multiply(weights[i], integer.quotient(multiplier, rows[i][n + 1]));
    if (!withinExactOperationBudget(weights[i], budget)) return false;
  }
  return provesSeparation(rows, n, weights, budget);
}

// Identity only. A nested LP invalidates its caller's local fine-pass
// witness even when the nested solve exits early or restores a snapshot.
let latestReduction: symbol;
function lpMinReduced(
  A0: number[][], b0: number[], c0: number[], options: LpMinOptions, cache: PreparationCache | undefined,
  certificateBudget: ExactCertificateBudget & { pivots: number },
  source?: { A: number[][]; b: number[] },
  phaseOne: PhaseTrial = certifiedPhaseOne, finiteInput = true,
): LpResult {
  const ticket = latestReduction = Symbol();
  const { mixedRhs } = certificateBudget;
  if (cache?.state?.kind === 'failed') return { status: 'infeasible', value: NaN };
  const m = A0.length;
  const n = c0.length;
  if (m === 0) {
    const empty = phase.emptyPhaseStatus(c0, !!options.certifyOptimalFace);
    const unbounded = empty === undefined
      ? legacyCalculation('lp.empty', () => !c0.every(v => v >= -TOL)
        || (options.certifyOptimalFace && c0.some(v => v < 0)))
      : empty === 'unbounded';
    if (!options.certifyOptimalFace) {
      return unbounded ? { status: 'unbounded', value: -Infinity }
        : { status: 'optimal', value: 0, x: new Array<number>(n).fill(0) };
    }
    const { state, labels } = phase.costReport(c0, CERTIFIED_REDUCED_COST);
    if (unbounded) {
      return { status: 'unbounded', value: -Infinity,
        ...(state === 1 ? { unboundedCertificateComplete: true as const } : {}) };
    }
    const positive: number[] = [], strong: number[] = [], unknown: number[] = [];
    const issues: LpCertificateIssue[] = [];
    for (let j = 0; j < n; j++) {
      if (labels[j] >= 3) positive.push(j);
      if (labels[j] === 4) strong.push(j);
      if (labels[j] < 2) {
        unknown.push(j);
        issues.push({ reason: labels[j] ? 'negative-reduced-cost' : 'non-finite', variables: [j] });
      }
    }
    return {
      status: 'optimal', value: 0, x: new Array<number>(n).fill(0),
      certifiedZeroIndices: strong,
      allPositiveReducedCostIndices: positive,
      optimalFaceCertificateComplete: state === 2,
      unverifiedVariableIndices: unknown,
      certificateIssues: issues,
      ...(options.retainExactPrimal ? {
        exactValues: c0.map((_, j) => labels[j] >= 2 ? EXACT_ZERO : undefined),
      } : {}),
    };
  }
  // b ≥ 0（整行取反）。exact 后验读取同一组原始 double 方程，
  // 不把增量 tableau 的舍入结果当成证明。
  const total = n + m;
  const saved = cache?.state?.kind === 'ready' ? cache.state.snapshot : undefined;
  const initial = saved ? undefined : phase.phaseInitial(A0, b0, n);
  const { A, b, certifiedRhs, basis, T, recoveryTableau } = saved ? {
    A: saved.A, certifiedRhs: saved.certifiedRhs, recoveryTableau: saved.recoveryTableau,
    T: saved.T.map(row => row.slice()), b: saved.b.slice(), basis: saved.basis.slice(),
  } : initial ?? legacyCalculation('lp.phaseInitial', () => {
    const A = A0.map(row => row.slice());
    const b = b0.slice();
    for (let i = 0; i < m; i++) if (b[i] < 0) {
      b[i] = -b[i];
      for (let j = 0; j < n; j++) A[i][j] = -A[i][j];
    }
    const T = A.map((row, i) => [
      ...row,
      ...Array.from({ length: m }, (_, k) => (k === i ? 1 : 0)),
    ]);
    return {
      A, b, T, certifiedRhs: b.slice(), recoveryTableau: T.map(row => row.slice()),
      basis: Array.from({ length: m }, (_, i) => n + i),
    };
  });

  const leavingRow = (enter: number): number => {
    const selected = rattleLeavingRow(T, b, basis, enter, !!options.certifyOptimalFace);
    if (selected !== undefined) return selected;
    return legacyCalculation('lp.leaving', () => {
      if (options.certifyOptimalFace) {
        let leave = -1;
        let best = Infinity;
        for (let i = 0; i < m; i++) if (T[i][enter] > TOL) {
          const ratio = b[i] / T[i][enter];
          if (ratio < best - 1e-12 || (Math.abs(ratio - best) < 1e-12
            && (leave === -1 || basis[i] < basis[leave]))) {
            best = ratio;
            leave = i;
          }
        }
        return leave;
      }
      // Ignore sub-tableau-tolerance positive fill-in when choosing a limiting
      // row; complete elimination can create such signs in columns that are zero
      // in the source model. Among real pivots, use the actual limiting ratio. A
      // fixed absolute "tie" in ratio space is dimensionally unsafe because its
      // equation-space effect grows with the pivot coefficient.
      let leave = -1;
      let best = Infinity;
      for (let i = 0; i < m; i++) {
        const coefficient = T[i][enter];
        if (!(coefficient > TOL) || !Number.isFinite(coefficient)) continue;
        const ratio = b[i] / coefficient;
        if (ratio < best || (ratio === best && (leave === -1 || basis[i] < basis[leave]))) {
          best = ratio;
          leave = i;
        }
      }
      return leave;
    });
  };
  const pivot = (enter: number, leave: number) => {
    if (rattlePivot(T, b, basis, enter, leave, !!options.certifyOptimalFace)) return;
    return legacyCalculation('lp.pivot', () => {
      const piv = T[leave][enter];
      for (let j = 0; j < total; j++) T[leave][j] /= piv;
      b[leave] /= piv;
      for (let i = 0; i < m; i++) {
        if (i === leave) continue;
        const f = T[i][enter];
        // Every non-zero entry in the entering column must be eliminated.  An
        // absolute coefficient cutoff breaks the canonical tableau: a tiny
        // multiplier can still make a material contribution when the new basic
        // value is large (for example 1e-12 * 1e4 after a 1e9-scale pivot).
        // IEEE subtraction is cheap here and f - f * 1 also restores the pivot
        // column to an exact zero, so skipping small finite values buys no useful
        // stability.
        if (options.certifyOptimalFace ? Math.abs(f) > 1e-12 : f !== 0) {
          for (let j = 0; j < total; j++) T[i][j] -= f * T[leave][j];
          b[i] -= f * b[leave];
        }
      }
      basis[leave] = enter;
    });
  };

  // Incremental pivots select the basis efficiently but can accumulate large
  // cancellation error in its basic values. Re-factor that selected basis
  // against one stable source system before further optimization or publishing.
  // This is numeric maintenance, not the optional exact product gate.
  const rebuildTableau = (rhs: number[]): boolean => {
    if (rhs.length !== m || rhs.some((value) => !Number.isFinite(value))) return false;
    const rebuilt = rebuildTableauRt(recoveryTableau, basis, rhs, n, T, b);
    if (rebuilt !== undefined) return rebuilt;
    return legacyCalculation('lp.rebuild', () => legacyTableau(rhs));
  };

  const legacyTableau = (rhs: number[]): boolean => {
    const augmented = recoveryTableau.map((row, equation) => [
      ...basis.map((variable) => row[variable]),
      ...row,
      rhs[equation],
    ]);
    const width = m + total + 1;
    const pivotScales = augmented.map((row) => Math.max(...row.slice(0, m).map(Math.abs)));
    for (let column = 0; column < m; column++) {
      let pivotRow = column;
      for (let row = column + 1; row < m; row++) {
        const score = pivotScales[row] === 0 ? 0 : Math.abs(augmented[row][column]) / pivotScales[row];
        const bestScore = pivotScales[pivotRow] === 0
          ? 0 : Math.abs(augmented[pivotRow][column]) / pivotScales[pivotRow];
        if (score > bestScore || (score === bestScore && pivotScales[row] > pivotScales[pivotRow])) pivotRow = row;
      }
      const piv = augmented[pivotRow][column];
      if (piv === 0 || !Number.isFinite(piv)) return false;
      if (pivotRow !== column) {
        [augmented[column], augmented[pivotRow]] = [augmented[pivotRow], augmented[column]];
        [pivotScales[column], pivotScales[pivotRow]] = [pivotScales[pivotRow], pivotScales[column]];
      }
      const pivotValues = augmented[column];
      for (let j = 0; j < width; j++) pivotValues[j] /= piv;
      for (let row = 0; row < m; row++) {
        if (row === column) continue;
        const rowValues = augmented[row];
        const factor = rowValues[column];
        if (factor === 0) continue;
        // Distinct rows cannot alias. Keep every scalar multiply/subtract and
        // its visitation order unchanged, including zero and tiny entries;
        // only remove repeated row lookups and some loop-control overhead.
        let j = 0;
        for (; j + 3 < width; j += 4) {
          rowValues[j] -= factor * pivotValues[j];
          rowValues[j + 1] -= factor * pivotValues[j + 1];
          rowValues[j + 2] -= factor * pivotValues[j + 2];
          rowValues[j + 3] -= factor * pivotValues[j + 3];
        }
        for (; j < width; j++) rowValues[j] -= factor * pivotValues[j];
      }
    }
    const nextT = augmented.map((row) => row.slice(m, m + total));
    const nextB = augmented.map((row) => row[width - 1]);
    // Gauss-Jordan selects a stable basis, but a single solve can still have a
    // poor backward error when that basis spans very different magnitudes.
    // The artificial columns contain B^-1, so use them for a few bounded
    // iterative-refinement steps on the RHS. This is part of computing the
    // answer, not a post-result acceptance gate, and never rejects a previously
    // usable finite solution when refinement cannot improve it.
    const stableDot = (left: number[], right: number[]) => {
      let sum = 0;
      let compensation = 0;
      for (let index = 0; index < left.length; index++) {
        const product = left[index] * right[index];
        const next = sum + product;
        compensation += Math.abs(sum) >= Math.abs(product)
          ? (sum - next) + product
          : (product - next) + sum;
        sum = next;
      }
      return sum + compensation;
    };
    const basisMatrix = recoveryTableau.map((row) => basis.map((variable) => row[variable]));
    const inverse = nextT.map((row) => row.slice(n, n + m));
    const residualOf = (solution: number[]) => {
      const residual = new Array<number>(m);
      let score = 0;
      for (let equation = 0; equation < m; equation++) {
        const coefficients = basisMatrix[equation];
        // Reuse each product for the compensated dot and absolute sum, keeping
        // both additions in their original order. This avoids allocating a
        // temporary row and evaluating the same products twice per refinement.
        let sum = 0, compensation = 0, absoluteSum = 0;
        for (let column = 0; column < m; column++) {
          const product = coefficients[column] * solution[column];
          const next = sum + product;
          compensation += Math.abs(sum) >= Math.abs(product)
            ? (sum - next) + product
            : (product - next) + sum;
          sum = next;
          absoluteSum += Math.abs(product);
        }
        residual[equation] = rhs[equation] - (sum + compensation);
        const magnitude = Math.max(1, Math.abs(rhs[equation])
          + absoluteSum);
        score = Math.max(score, Math.abs(residual[equation]) / magnitude);
      }
      return { residual, score };
    };
    let currentResidual = residualOf(nextB);
    for (let iteration = 0; iteration < 3 && currentResidual.score > 0; iteration++) {
      const candidate = nextB.map((value, row) => value + stableDot(inverse[row], currentResidual.residual));
      if (candidate.some((value) => !Number.isFinite(value))) break;
      const candidateResidual = residualOf(candidate);
      if (!(candidateResidual.score < currentResidual.score)) break;
      for (let row = 0; row < m; row++) nextB[row] = candidate[row];
      currentResidual = candidateResidual;
    }
    if (nextT.some((row) => row.some((value) => !Number.isFinite(value)))
      || nextB.some((value) => !Number.isFinite(value))) return false;
    for (let row = 0; row < m; row++) {
      T[row] = nextT[row];
      b[row] = nextB[row];
    }
    return true;
  };

  // A ratio test is performed on the current tableau, but re-solving the
  // selected basis against the source equations can expose cancellation that
  // makes a newly basic variable materially negative. Such a basis is not a
  // valid simplex step. Keep the last feasible basis and let Bland's scan try
  // another candidate instead of baking the negative value into a nearby RHS.
  const pivotAndRefactor = (nextBasis: number[], leave: number, rhs: number[]): boolean => {
    const enter = nextBasis[leave];
    // A full refactor reads only the original equations, RHS and proposed
    // basis. The incremental tableau would be immediately overwritten.
    // Keep the current tableau and basis intact until the trial is feasible.
    const result = rebuildTableauRt(recoveryTableau, nextBasis, rhs, n, T, b, -FEASIBILITY_TOL);
    if (result !== undefined) {
      if (result) basis[leave] = enter;
      return result;
    }
    const previousBasis = basis.slice();
    const previousB = b.slice();
    const previousT = T.map((row) => row.slice());
    pivot(enter, leave);
    if (rebuildTableau(rhs) && (rattleOnly
      ? phase.nearbyBasisFeasible(b) ?? refuseLegacy('lp.exchangeFeasible')
      : b.every(value => value >= -FEASIBILITY_TOL))) return true;
    for (let row = 0; row < m; row++) {
      T[row] = previousT[row];
      b[row] = previousB[row];
      basis[row] = previousBasis[row];
    }
    return false;
  };

  // enterMax excludes artificial variables in Phase II. Only the fused
  // second phase can return a prefix for a final scalar inspection.
  let untouchedFine = false;
  const run = (
    cost: number[], enterMax: number, refactorRhs?: number[], finish = false,
    trial?: PhaseTwoTrial,
  ): 'optimal' | 'unbounded' | 'resume' => {
    const exact = !!options.certifyOptimalFace;
    const dispatch = (after: 'start' | 'fused' | 'coarse' | 'fine') =>
      phase.scanRoute(after, !!refactorRhs, finish, trial?.limit ?? 0, exact, enterMax === total);
    let route = dispatch('start');
    while (route === 'fused' || route === 'coarse' || route === 'fine') {
      const solved = runTableau(T, b, basis, cost, enterMax, exact, route === 'fine', 'skip',
        route === 'fused' ? trial : undefined);
      // A resume has published a prefix. Only an uncommitted decline
      // can request the next scan on the unchanged tableau.
      if (solved !== undefined) return solved;
      route = dispatch(route);
    }
    const visit = basisHistory(basis, total, route === 'occupied');
    for (;;) {
      const basic = finish && !rattleOnly ? new Set(basis) : undefined;
      let pivoted = false;
      for (let j = 0; j < enterMax; j++) {
        const entering = finish
          ? rattleRefineScan(T, basis, cost, j, enterMax, true)
          : rattleScan(T, basis, cost, j, enterMax);
        if (entering === -1) break;
        untouchedFine = false;
        if (entering !== undefined) j = entering;
        else {
          const skip = legacyCalculation('lp.scan', () => {
            if (basic) {
              if (basic.has(j)) return true;
              const primary = reducedCost(cost, j);
              return primary.value >= -primary.roundoff;
            }
            let rc = cost[j];
            for (let i = 0; i < m; i++) rc -= cost[basis[i]] * T[i][j];
            return rc >= -1e-7;
          });
          if (skip) continue;
        }
        const leave = leavingRow(j);
        const nextBasis = leave === -1 ? undefined : basis.slice();
        if (nextBasis) nextBasis[leave] = j;
        // Rejecting a refactor preserves the visit. Resume at the next
        // column, even if a kernel failure requires the TS fallback.
        const fresh = nextBasis ? visit(nextBasis, leave) : false;
        const action = phase.phaseTrial(T, j, finish, !!nextBasis, fresh, !!refactorRhs)
          ?? legacyCalculation('lp.trial', () => {
            if (!nextBasis) return !finish && T.every(row => row[j] <= 0) ? 'unbounded' : 'skip';
            return !fresh ? 'skip' : refactorRhs ? 'refactor' : 'pivot';
          });
        if (action === 'unbounded') return 'unbounded';
        if (action === 'skip' || !nextBasis) continue;
        if (action === 'refactor') {
          if (!refactorRhs || !pivotAndRefactor(nextBasis, leave, refactorRhs)) continue;
        } else pivot(j, leave);
        pivoted = true;
        break; // Bland: 取第一个未循环且数值可行的改进列
      }
      if (!pivoted) return 'optimal';
    }
  };

  const reducedCost = (cost: number[], variable: number) => {
    const computed = rattleReducedCost(T, basis, cost, variable);
    if (computed) return computed;
    return legacyCalculation('lp.reducedCost', () => {
      let value = cost[variable];
      let magnitude = Math.abs(value);
      for (let i = 0; i < m; i++) {
        const term = cost[basis[i]] * T[i][variable];
        value -= term;
        magnitude += Math.abs(term);
      }
      return {
        value,
        // A cancellation-sized guard, rather than a tolerance scaled by the
        // largest unrelated coefficient in the LP.
        roundoff: 16 * Number.EPSILON * (m + 1) * magnitude,
      };
    });
  };

  let effectiveRhs: number[];
  if (saved) {
    effectiveRhs = saved.effectiveRhs.slice();
  } else {
    // Only Phase-1 exits may populate this state. A failure after the original
    // objective is installed can depend on c and must never poison the session.
    // Price an oversized failed Phase I without extending the dense
    // rank limit. Reserve room for all original cells, equation weights
    // and dot prefixes on the same ledger. Do not reuse a scaled retry.
    const { limits } = certificateBudget;
    const price = options.certifyInfeasible && options.certifyEquationConflict && !source
      && !certificateBudget.exhausted
      && phase.priceRequest(m, n, limits.rows, limits.cells, certification.credit(certificateBudget.operations, limits.operations));
    const failPreparation = (): LpResult => {
      cache?.stage?.scope.reset();
      const next = (after: 0 | 1 | 2 | 3 | 4, success = false, complete = false, valid = false) =>
        phase.failureStep(after, !!options.certifyInfeasible, !!price, !!source, finiteInput,
          !!options.certifyOptimalFace, success, complete, valid);
      let action = next(0);
      if (action === 'separate') {
        action = next(1, phaseSeparation(source?.A ?? A, source?.b ?? certifiedRhs, n, basis, certificateBudget));
      }
      if (action === 'prices') {
        // Fused scans leave T intact. The scalar path and the rebuilt
        // table keep the artificial columns at the end of each row.
        let prices = hint.prices;
        // An empty request still needs a price from T. Undefined means
        // the fused table already declined it; T cannot stand in for it.
        if (prices?.length === 0) {
          if (rattleOnly) prices = recoverPhasePrices(basis, n, (i, j) => T[i][j]);
          else {
            prices = Array<number>(m).fill(0);
            for (let i = 0; i < m; i++) if (basis[i] >= n) {
              for (let j = 0; j < m; j++) prices[j] += T[i][n + j];
            }
          }
        }
        action = next(2, !!prices && checkArtificialPrices(A, certifiedRhs, n, prices, certificateBudget));
      }
      if (action === 'proven') return { status:'infeasible', value:NaN, infeasibleCertificateComplete:true };
      // A positive but tiny pivot can be skipped in Phase 1. Try once with
      // an exact power-of-two change of equation units. The retry only
      // proposes a basis. Certify it on the unscaled rows, including any
      // source coefficients and exact objective locks. Never cache a
      // failed retry, since acceptance also depends on the objective.
      // An invalid input cannot be repaired by changing row units.
      // Keep the uncached numeric failure without claiming a certificate.
      if (action === 'scale') {
        const trial = scaledProposal(A, certifiedRhs, 'recover');
        action = next(3, !!trial);
        if (action === 'retry' && trial) {
          const checked = lpMinReduced(trial.A, trial.b, c0,
            { ...options, certifyOptimalFace: true }, undefined, certificateBudget, { A, b: certifiedRhs }, phaseOne);
          action = next(4, checked.status === 'optimal', !!checked.optimalFaceCertificateComplete,
            Number.isFinite(checked.value) && !!checked.x?.every(v => v >= 0 && Number.isFinite(v)));
          if (action === 'exact') return checked;
          if (action === 'project') return { status: 'optimal', x: checked.x, value: checked.value };
        }
      }
      if (action === 'cache' && cache) cache.state = { kind: 'failed' };
      return { status: 'infeasible', value: NaN };
    };
    // 阶段 1:minimize Σ人工。可行 ⟺ 最优值 ≈ 0。
    const cost1 = initial?.cost1 ?? new Array<number>(total).fill(0);
    if (!initial) for (let k = 0; k < m; k++) cost1[n + k] = 1;
    let residentFinished = false;
    // Only the ordered bases survive this pair. The next step rebuilds
    // from the source equations, trying the coarse basis on failure.
    // In particular no incremental table is published by a failed trial.
    const hint = price ? { prepare: false, prices: [] as number[] } : { prepare: false };
    const exact = !!options.certifyOptimalFace;
    const scope = cache?.stage?.scope;
    const entry = phase.phaseEntry(m, exact, !!scope?.open, !!source, !!mixedRhs,
      limits === DEFAULT_LIMITS, certificateBudget.operations, certificateBudget.pivots);
    const selected = entry === 'paired' ? phaseOne(T, b, basis, cost1, hint) : undefined;
    let beforeFine: number[] | undefined;
    let prepare = false;
    if (selected) {
      beforeFine = selected.before;
      for (let i = 0; i < m; i++) basis[i] = selected.after[i];
      // A failed Phase I never publishes the rebuilt table. Use the
      // original RHS and the full acceptance test before taking that exit.
      const route = phase.basisRoute(m, total, true, hint.prepare, 0, false);
      prepare = route === 'prepare';
      if (route === 'inspect') {
        const rejected = phaseOne === certifiedPhaseOne ? undefined
          : phaseOne.first?.(recoveryTableau, basis, certifiedRhs, n);
        if (rejected === true) return failPreparation();
        if (rejected === undefined) {
          const first = terminalRecovery(recoveryTableau, basis, certifiedRhs, certifiedRhs, n, true);
          if (first && phase.phaseOneFinish(n, basis, first, certifiedRhs, recoveryTableau, true) === null) {
            return failPreparation();
          }
        }
      }
    } else {
      const phaseOneRhs = options.certifyOptimalFace ? undefined : certifiedRhs;
      const resident = entry === 'shared' ? scope!.resident : residentPhaseOne;
      const epoch = kernelFailureEpoch();
      const fine = rattleOnly && !!initial && !exact && m >= 12 && m <= 192
        && n > 0 && total <= 512 ? { mirrored: false } : undefined;
      const steps = phaseOneRhs && (entry === 'resident' || entry === 'shared')
        ? resident(recoveryTableau, basis, phaseOneRhs, n, T, b, 512, fine) : undefined;
      if (steps === undefined) {
        scope?.reset();
        run(cost1, total, phaseOneRhs);
      }

      // `run` intentionally uses the historical 1e-7 objective threshold. Before
      // accepting a sub-micro Phase-1 residue, finish that objective down to its
      // own floating dot-product noise floor. Otherwise the nearby system chosen
      // below would depend on a coarse, non-minimal Phase-1 representative (for
      // example x=1 instead of x=0 behind a 1e-8 coefficient).
      beforeFine = options.certifyOptimalFace ? basis.slice() : undefined;
      // A positive resident prefix ends in a full source rebuild. If all
      // basics are original, their Phase I costs are zero. On this finite
      // table every reduced cost is then 0 or 1, so there is no fine pivot.
      residentFinished = phase.basisRoute(m, total, false, false, steps ?? 0,
        steps !== undefined && steps > 0 && basis.every(id => id < n)) === 'finished';
      if (!residentFinished) {
        // A positive resident pass has already rebuilt every row from
        // the original equations. Keep that physical result only when
        // the fine scan itself confirms there is no entering column.
        // A trial, including a rejected one, loses the witness.
        untouchedFine = !!fine?.mirrored && steps !== undefined && steps > 0;
        run(cost1, total, phaseOneRhs, true);
        residentFinished = untouchedFine && ticket === latestReduction && epoch === kernelFailureEpoch();
      }
    }

    // The incremental RHS can only suggest whether to try a batch.
    // Check Phase I against the FIRST rebuilt solution and its original
    // basis. An exchange may hide a positive artificial residual.
    const prepared = prepare
      ? certifiedPreparation(recoveryTableau, basis, certifiedRhs, n) : undefined;
    const gate = prepared && phase.phaseOneFinish(
      n, basis, prepared.initial, certifiedRhs, recoveryTableau, true,
    );
    if (prepared && gate && gate.b.length === m && gate.effectiveRhs.length === m
      && gate.b.every((v, i) => Object.is(v, prepared.initial[i]))
      && gate.effectiveRhs.every((v, i) => Object.is(v, certifiedRhs[i]))) {
      // Every accepted exchange ends in a full source rebuild. With the
      // same RHS, rebuilding once more would give the very same table.
      effectiveRhs = gate.effectiveRhs;
      for (let i = 0; i < m; i++) {
        T[i] = prepared.T[i];
        b[i] = prepared.b[i];
        basis[i] = prepared.basis[i];
      }
    } else {
      // Evaluate the selected Phase-1 basis against the stable source equations.
      // Otherwise a tiny skipped/cancelled tableau tail can be mistaken for a real
      // artificial residual, or an inaccurate basic value can be baked into the
      // production nearby system below.
      const action = phase.rebuildAction(false, residentFinished || rebuildTableau(certifiedRhs),
        !!beforeFine, false, exact, m);
      if (action === 'reject') return failPreparation();
      if (action === 'restore') {
        // On a degenerate face the fine scan can pivot on cancellation
        // noise and end at a singular basis. This says nothing about
        // feasibility. Rebuild the previous basis from the original rows,
        // then validate every proposed exchange before committing it.
        for (let i = 0; i < m; i++) basis[i] = beforeFine![i];
        const rebuilt = rebuildTableau(certifiedRhs);
        const feasible = rebuilt && (rattleOnly
          ? phase.nearbyBasisFeasible(b) ?? refuseLegacy('lp.coarseFeasible')
          : !b.some(v => v < -FEASIBILITY_TOL));
        const next = phase.rebuildAction(true, rebuilt, true, feasible, exact, m);
        if (next !== 'fine') {
          // The coarse scan can suffer the same failure. Its initial
          // artificial basis is an identity matrix with nonnegative RHS.
          for (let i = 0; i < m; i++) {
            basis[i] = n + i;
            T[i] = recoveryTableau[i].slice();
            b[i] = certifiedRhs[i];
          }
          // Only a completed certified restart replaces this coarse pass.
          // Any unavailable, rejected or partial execution keeps the seed.
          if (next !== 'restart'
            || restartPhaseOne(recoveryTableau, basis, certifiedRhs, n, T, b) === undefined) {
            run(cost1, total, certifiedRhs);
          }
        }
        run(cost1, total, certifiedRhs, true);
        if (!rebuildTableau(certifiedRhs)) return failPreparation();
      }

      const first = phase.phaseOneFinish(n, basis, b, certifiedRhs, recoveryTableau, !!options.certifyOptimalFace);
      if (first === null) return failPreparation();
      if (first !== undefined) {
        for (let i = 0; i < m; i++) b[i] = first.b[i];
        effectiveRhs = first.effectiveRhs;
      } else {
        const exact = options.certifyOptimalFace;
        const rhs = legacyCalculation('lp.phaseFinish', () => {
          if (exact) {
            let p1 = 0;
            for (let i = 0; i < m; i++) p1 += cost1[basis[i]] * b[i];
            if (p1 > FEASIBILITY_TOL) return null;
          } else {
            // Production accepts each artificial residual independently. At a large
            // RHS, 1e-6 can be smaller than a representable dot-product increment; the
            // local bound accounts only for arithmetic in that source equation, not an
            // unrelated global coefficient. Phase 1 has already been fully optimized
            // and refactored above, so this cannot hide a still-improving basis.
            for (let basisRow = 0; basisRow < m; basisRow++) if (basis[basisRow] >= n) {
              const equation = basis[basisRow] - n;
              const residual = Math.max(0, b[basisRow]);
              let magnitude = Math.abs(certifiedRhs[equation]);
              for (let row = 0; row < m; row++) {
                magnitude += Math.abs(recoveryTableau[equation][basis[row]] * b[row]);
              }
              const roundoff = 16 * Number.EPSILON * (m + 1) * magnitude;
              if (residual > FEASIBILITY_TOL + roundoff) return null;
            }
          }
          if (options.certifyOptimalFace) return certifiedRhs.slice();

          // Numeric production mode deliberately accepts the configured physical
          // residual plus unavoidable local floating-point roundoff. While every
          // artificial column is still canonical, turn an accepted value into a
          // perturbation of its own RHS by setting that tableau value to zero.
          // Subsequent pivots then solve one fixed nearby system, so the residue cannot
          // be divided by a tiny coefficient or propagated through a large coupled
          // coefficient. Exact test mode retains the source RHS for certification.
          for (let row = 0; row < m; row++) if (basis[row] >= n) b[row] = 0;
          return recoveryTableau.map((row) => basis.reduce(
            (sum, variable, basisRow) => sum + row[variable] * b[basisRow],
            0,
          ));
        });
        if (rhs === null) return failPreparation();
        effectiveRhs = rhs;
      }

      // On a dependent row the remaining original coefficients vanish
      // mathematically. Scaling can leave a floating remnant above TOL.
      // In certificate mode test each proposed exchange against the original
      // system before dropping the artificial column. A dependent row can
      // retain it at zero, which the exact basis check must still establish.
      // Keep a lone artificial row on the small scalar scan. For several
      // rows, stage the nearby system once per instance. A declined batch
      // leaves the first row untouched for the scalar kernels.
      let canBatch = rattleOnly && !options.certifyOptimalFace;
      for (let i = 0; i < m; i++) {
        if (basis[i] < n) continue; // 已是原变量
        if (canBatch) {
          canBatch = false;
          if (basis.some((id, row) => row > i && id >= n) && cleanupPhaseOne(T, b, basis, n)) break;
        }
        const selected = phase.cleanupColumn(T[i], basis, n, !!options.certifyOptimalFace);
        let j = selected ?? legacyCalculation('lp.cleanup', () => {
          if (options.certifyOptimalFace) {
            for (let jj = 0; jj < n; jj++) if (Math.abs(T[i][jj]) > 1e-9) return jj;
            return -1;
          }
          const basic = new Set(basis);
          // Preserve Bland order among stable pivots. Only if the row has no
          // stable nonbasic coefficient may a strongest tiny coefficient remove
          // the artificial; leaving it basic would let Phase 2 violate the fixed
          // nearby equality and can turn a bounded problem into a false ray.
          for (let jj = 0; jj < n; jj++) if (!basic.has(jj) && Number.isFinite(T[i][jj])
            && Math.abs(T[i][jj]) > TOL) return jj;
          let strongest = -1;
          for (let jj = 0; jj < n; jj++) if (!basic.has(jj) && T[i][jj] !== 0 && Number.isFinite(T[i][jj])
            && (strongest === -1 || Math.abs(T[i][jj]) > Math.abs(T[i][strongest]))) strongest = jj;
          return strongest;
        });
        if (j === -1) continue; // 冗余约束(原变量系数全 0,b[i]≈0)→ 留着不动
        if (!options.certifyOptimalFace) {
          pivot(j, i);
          continue;
        }
        const trial = basis.slice();
        while (j < n) {
          const candidate = phase.nextCleanup(T[i], basis, j, n) ?? legacyCalculation('lp.cleanupScan', () => {
            let next = j;
            while (next < n && (!Number.isFinite(T[i][next]) || Math.abs(T[i][next]) <= TOL || basis.includes(next))) next++;
            return next === n ? -1 : next;
          });
          if (candidate === -1) break;
          j = candidate;
          trial[i] = j;
          if (pivotAndRefactor(trial, i, effectiveRhs)) break;
          j++;
        }
      }
      if (options.certifyOptimalFace && !rebuildTableau(effectiveRhs)) {
        return failPreparation();
      }
    }

    if (cache) cache.state = {
      kind: 'ready',
      snapshot: {
        A, certifiedRhs, recoveryTableau,
        T: T.map((row) => row.slice()),
        b: b.slice(),
        basis: basis.slice(),
        effectiveRhs: effectiveRhs.slice(),
      },
    };
  }

  // 阶段 2:minimize c·x(入基只在原变量,人工列冻结在 0)
  const cost2 = [...c0, ...new Array<number>(m).fill(0)];
  // The square-domain reserve depends on the post-coarse basis. If it
  // could be needed, stop at that boundary and decide before polishing.
  const { reserve, grant } = phase.secondPass(m, n, certificateBudget.pivots, MAX_REFINEMENT_PIVOTS,
    !!options.certifyOptimalFace, !!options.retainPartialBlocks);
  const trial: PhaseTwoTrial | undefined = grant ? { limit: grant } : undefined;
  const phaseTwo = run(cost2, n, undefined, false, trial);
  if (phaseTwo === 'unbounded') return { status: 'unbounded', value: -Infinity };

  // 数值优化精度与最终显示的 1e-7 RC 阈值是两回事。快速探针和完整求解共享
  // 有界收尾，避免前者留下微负 RC 的旧顶点、后者才改变代表点。exact 认证仍
  // 检查原始目标，并且不会因为收尾采用较细阈值就把近同优自由度宣称为确定。
  // A verified history starts with the coarse result, which costs
  // nothing. Exact repairs must see all later
  // exchanges in order unless mixed pricing starts a new history below.
  const polished = trial?.history;
  const settlement = phase.settlePass(certificateBudget.pivots, MAX_REFINEMENT_PIVOTS,
    polished?.length ?? 0, grant, reserve, reserve && basis.some(j => j >= n),
    phaseTwo === 'resume', !!options.certifyOptimalFace, !!mixedRhs);
  certificateBudget.pivots = settlement.pivots;
  let refinementPivots = settlement.pivots;
  const replay = settlement.replay ? polished : undefined;
  let visit = basisHistory(replay?.[0] ?? basis, total);
  if (replay) {
    for (let i = 1; i < replay.length; i++) {
      const previous = replay[i - 1], current = replay[i];
      visit(current, current.findIndex((entry, row) => entry !== previous[row]));
    }
  }
  let blockedPrice = 0;
  const refine = (enter: number, exactLeave?: number): 'pivoted' | 'blocked' | 'unbounded' => {
    const leave = exactLeave ?? leavingRow(enter);
    const exact = exactLeave != null;
    let ray = false;
    if (phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, 'leave', leave !== -1, exact) === 'inspect') {
      const inspected = phase.inspectColumn(T, enter, n) ?? legacyCalculation('lp.ray', () => ({
        ray: T.every(row => row[enter] <= 0),
        ambiguous: m <= 12 && n <= 20 && T.some(row => row[enter] !== 0 && Math.abs(row[enter]) <= TOL),
      }));
      ray = inspected.ray;
      if (rattleOnly && !options.certifyOptimalFace) blockedPrice = enter + 1;
      else if (inspected.ambiguous) certificateBudget.ambiguousColumn = true;
    }
    const entry = exact && leave !== -1 ? T[leave][enter] : 0;
    const action = phase.refineStep(refinementPivots, MAX_REFINEMENT_PIVOTS, exact, leave !== -1, ray, entry)
      ?? legacyCalculation('lp.refineStep', () => {
        if (refinementPivots >= MAX_REFINEMENT_PIVOTS) return 'blocked';
        if (leave === -1) return ray ? 'unbounded' : 'blocked';
        if (exact && (!Number.isFinite(entry) || entry >= -TOL)) return 'blocked';
        return 'candidate';
      });
    if (action !== 'candidate') return action;
    const nextBasis = basis.slice();
    nextBasis[leave] = enter;
    // Admission records the attempted basis. Never call it again on fallback.
    const fresh = visit(nextBasis, leave);
    const next = phase.commitStep(refinementPivots, MAX_REFINEMENT_PIVOTS, fresh)
      ?? legacyCalculation('lp.commit', () => fresh ? refinementPivots + 1 : refinementPivots);
    if (next === refinementPivots) return 'blocked';
    certificateBudget.pivots = refinementPivots = next;
    pivot(enter, leave);
    return 'pivoted';
  };
  const refineNumerically = (route = phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, 'start')) => {
    while (route === 'scan') {
      const enter = rattleRefineScan(T, basis, cost2, 0, n, false) ?? legacyCalculation('lp.refineScan', () => {
        const basic = new Set(basis);
        for (let j = 0; j < n; j++) {
          if (basic.has(j)) continue;
          const { value: rc, roundoff } = reducedCost(cost2, j);
          // 只筛掉本次点积量级上的舍入噪声，不用整个 LP 的最大成本做全局归一化。
          // 这不是证书；难以分辨的符号仍交给后面的 exact 验证和有界修复。
          if (rc < -roundoff) return j;
        }
        return -1;
      });
      if (phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, 'offer', enter !== -1) !== 'try') break;
      const outcome = refine(enter);
      route = phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, 'numeric', outcome);
    }
    return route === 'ray' ? 'unbounded' : 'optimal';
  };
  // On a missing leaving row the fine pass stopped *before* accepting
  // that offer. Reinspect it on this basis, after charging only completed
  // pivots. This preserves the original ray and ambiguous-column checks.
  if (settlement.refine && refineNumerically() === 'unbounded') {
    return { status: 'unbounded', value: -Infinity };
  }
  // An unresolved price can invalidate the candidate even when the
  // table exceeds the existing exact recovery scope. Never grow that
  // grant or infer infeasibility from a failed price audit.
  // The audit applies to finite LP inputs. Use the original A/b/c
  // check, so a later overflow or a missing receipt cannot opt out.
  const exactPrice = !!options.certifyOptimalFace;
  if (phase.priceAudit(exactPrice, finiteInput, 0) === 'review') {
    const review = phase.reviewPrice(T,basis,cost2,n,blockedPrice) ?? refuseLegacy('lp.reviewPrice');
    const action = phase.priceAudit(exactPrice, finiteInput, review);
    if (action === 'recover') certificateBudget.ambiguousColumn = true;
    if (action === 'mark') certificateBudget.unresolvedPrice = true;
  }
  // 所有独立块和证书指导的重试共享一次 BigInt 运算预算。负 RC 换基要求
  // A basis visited only by floating refinement has not yet been tried
  // with exact pricing. Start a new history once, sharing the pivot limit.
  if (phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, 'history', !!mixedRhs) === 'reset') {
    visit = basisHistory(basis, total);
  }
  // exact primal 可行；负 basic 换基要求 exact dual 可行。每次仍重新验证原始 A/b/c。
  const system = options.certifyOptimalFace ? certificateSystem(source?.A ?? A, source?.b ?? certifiedRhs,
    c0, certificateBudget, options.retainExactPrimal === true) : undefined;
  let certificate = system && certifyZeroReducedCosts(system, basis);
  while (system && certificate) {
    const primal = certificate.primalRepairs.length > 0;
    const reduced = certificate.repairVariables.length > 0;
    const action = phase.repairStep(primal, reduced, !!certificateBudget.exhausted, refinementPivots, MAX_REFINEMENT_PIVOTS)
      ?? legacyCalculation('lp.repairStep', () => !primal && !reduced ? 'complete'
        : refinementPivots >= MAX_REFINEMENT_PIVOTS ? 'repair-budget'
        : certificateBudget.exhausted ? 'operation-budget'
        : primal ? 'primal' : 'reduced');
    if (action === 'repair-budget') {
      const pending = new Set(certificate.primalRepairs.map((repair) => repair.enter));
      certificate.issues = certificate.issues.map((issue) => issue.reason === 'negative-reduced-cost'
        || (issue.reason === 'primal-infeasible' && issue.variables.some((variable) => pending.has(variable)))
        ? { ...issue, reason: 'repair-budget' }
        : issue);
      break;
    }
    if (action !== 'primal' && action !== 'reduced') break;
    const repair = certificate.primalRepairs[0];
    const outcome = action === 'primal' ? refine(repair.enter, repair.leave) : refine(certificate.repairVariables[0]);
    // A primal repair always needs rechecking before another ratio test.
    const route = phase.refineRoute(refinementPivots, MAX_REFINEMENT_PIVOTS, action, outcome);
    if (route === 'stop') break;
    if (route === 'scan' && refineNumerically(route) === 'unbounded') return { status: 'unbounded', value: -Infinity };
    certificate = certifyZeroReducedCosts(system, basis);
  }

  // All pivots and certificate-directed repairs are complete. Only
  // the basic values are observed from here, never the tableau. The
  // prepared snapshot has its own copies of T, b and basis.
  const terminal = terminalRecovery(recoveryTableau, basis, certifiedRhs, effectiveRhs,
    n, !!options.certifyOptimalFace);
  if (!terminal && options.certifyOptimalFace) {
    const rebuilt = rebuildTableau(effectiveRhs);
    const action = phase.recoveryStep('exact', rebuilt, b, basis, n)
      ?? legacyCalculation('lp.recoveryExact', () => rebuilt ? 'accept' : 'reject');
    if (action === 'reject') return { status: 'infeasible', value: NaN };
  } else if (!terminal) {
    // Prefer the original source RHS when the selected optimal basis remains
    // genuinely non-negative there. Reduced costs do not depend on the RHS, so
    // the same basis is still optimal and this removes a Phase-1 perturbation
    // that was needed only for a nearby-infeasible input. A materially negative
    // source basic means the configured tolerance really was needed; in that
    // case solve the already chosen nearby system instead. Neither refactor is
    // allowed to turn a usable numeric answer into a product-level rejection.
    const previousB = b.slice();
    const previousT = T.map((row) => row.slice());
    const restore = () => {
      for (let row = 0; row < m; row++) {
        T[row] = previousT[row];
        b[row] = previousB[row];
      }
    };
    const rebuilt = rebuildTableau(certifiedRhs);
    const source = phase.recoveryStep('source', rebuilt, b, basis, n)
      ?? legacyCalculation('lp.recoverySource', () => rebuilt && b.every((value, row) => (
        // Even a tiny negative basic can be multiplied by a huge coefficient
        // in another equation. Require nonnegative original variables.
        basis[row] < n ? value >= 0 : Math.abs(value) <= 1e-12
      )) ? 'accept' : 'retry');
    if (source === 'retry') {
      restore();
      const retried = rebuildTableau(effectiveRhs);
      const nearby = phase.recoveryStep('nearby', retried, b, basis, n)
        ?? legacyCalculation('lp.recoveryNearby', () => retried && !b.some((value) => value < -FEASIBILITY_TOL)
          ? 'accept' : 'restore');
      if (nearby === 'restore') restore();
    }
  }

  const finalB = terminal ?? b;
  // A solved zero has an exact representation. Do not publish a negative
  // roundoff residue when the original equations certified that zero.
  if (certificate?.complete && certificate.zeroBasics.length) {
    for (let i = 0; i < m; i++) {
      if (certificate.zeroBasics.includes(basis[i])) finalB[i] = phase.zeroTail(finalB[i]);
    }
  }
  const { value, x } = phase.phaseResult(c0, basis, finalB, !!options.certifyOptimalFace)
    ?? legacyCalculation('lp.phaseResult', () => {
      let value = 0;
      const x = new Array<number>(n).fill(0);
      for (let i = 0; i < m; i++) if (basis[i] < n) {
        // Ratio-test pivots preserve nonnegativity. Clamp only floating-point tails;
        // the production path no longer creates scale-amplified negative basics by
        // forcing accepted-residual artificials out of the basis.
        const basicValue = !options.certifyOptimalFace && finalB[i] <= 0 ? 0 : finalB[i];
        value += c0[basis[i]] * basicValue;
        x[basis[i]] = basicValue;
      }
      return { value, x };
    });
  // Only a final, complete certificate can use the wider determinant
  // pairs. Proposals on scaled rows and public exactValues stay unchanged.
  let projected: ReturnType<typeof projectWidePrimal>;
  if (certificate) {
    const { complete, exactValues, wideValues } = certificate;
    const publish = (after: 0 | 1) => certification.widePublish(after, !!source, complete,
      !!exactValues, !!wideValues, value);
    let action = publish(0);
    if (action === 2) {
      projected = projectWidePrimal(c0, exactValues!, wideValues!);
      if (!projected) action = publish(1);
    }
    // A declined joint projection keeps the price. The independent
    // coordinate route cannot fill any missing public exact-value slot.
    if (action === 3) {
      for (let j = 0; j < n; j++) {
        const exact = exactValues![j], raw = wideValues?.get(j);
        const v = exact ? sourceApproximation(exact) : raw && projectWideCoordinate(raw.numerator, raw.denominator);
        if (certification.wideCoordinate(v)) x[j] = v;
      }
    }
  }
  return {
    status: 'optimal',
    value: projected?.value ?? value,
    x: projected?.x ?? x,
    ...(certificate == null ? {} : {
      certifiedZeroIndices: certificate.thresholdedZeroIndices,
      allPositiveReducedCostIndices: certificate.allPositiveIndices,
      optimalFaceCertificateComplete: certificate.complete,
      unverifiedVariableIndices: certificate.unverifiedVariableIndices,
      certificateIssues: certificate.issues,
      ...(certificate.exactValues ? { exactValues: certificate.exactValues } : {}),
    }),
  };
}

/** maximize c·x s.t. A·x=b, 前 nScaleVars 个变量 ≥0、其余自由。返回最大值(无界→Infinity、不可行→null)。
 *  自由变量经 x=x⁺−x⁻ 拆分后转交 lpMin。 */
export function lpMaxMixed(A: number[][], b: number[], c: number[], nScaleVars: number, nVars: number): number | null {
  const mapped = rtMaxMixed(lpMin, A, b, c, nScaleVars, nVars);
  if (mapped !== undefined) return mapped;
  return legacyCalculation('lp.maxMixed', () => {
    const split = (row: number[]) => [...row.slice(0, nScaleVars), ...row.slice(nScaleVars).flatMap((v) => [v, -v])];
    const A2 = A.map(split);
    const cMin = split(c).map((v) => -v); // minimize −c·x
    const r = lpMin(A2, b, cMin);
    if (r.status === 'infeasible') return null;
    if (r.status === 'unbounded') return Infinity;
    return -r.value;
  });
}

/** 区间:over {t∈R^k : P·t ≥ q}(t 自由),求 g·t 的 [min, max]。无界 → ±Infinity;空集 → null。
 *  t 自由经 t=t⁺−t⁻ 拆分;≥ 约束加剩余变量化等式。 */
export function lpRangeFree(g: number[], P: number[][], q: number[]): { min: number; max: number } | null {
  const mapped = rtRangeFree(lpMin, g, P, q);
  if (mapped !== undefined) return mapped;
  return legacyCalculation('lp.rangeFree', () => {
    const k = g.length;
    const m = q.length;
    // 标准形变量: t⁺(k), t⁻(k), 剩余 s(m)。 约束: P t⁺ − P t⁻ − s = q
    const A = q.map((_, i) => [...P[i], ...P[i].map((v) => -v), ...Array.from({ length: m }, (_, j) => (j === i ? -1 : 0))]);
    const cMin = [...g, ...g.map((v) => -v), ...new Array<number>(m).fill(0)];
    const lo = lpMin(A, q, cMin);
    if (lo.status === 'infeasible') return null;
    const hi = lpMin(A, q, cMin.map((v) => -v)); // maximize g·t = −minimize(−g·t)
    return {
      min: lo.status === 'unbounded' ? -Infinity : lo.value,
      max: hi.status === 'unbounded' ? Infinity : -hi.value,
    };
  });
}
