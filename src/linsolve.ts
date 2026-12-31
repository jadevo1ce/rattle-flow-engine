import { rememberNumericLeaf, replayZeroSpillCost } from './rt/orderWitness';
import * as exactInt from './rt/replayInteger';
import {
  activityProbe, activityQuery, activitySize, countEndpoint, countSource, countWindow, importBudget, ImportBudget,
  importDirection, importMaximum, importSample, Probe, sourceDomain,
} from './rt/activity';
import { cutAfter, cutRoute, distanceCut, latticeCut, prepareResidualCut, requestResidual } from './rt/boxdistance';
import { rtRangeState } from './rt/rangestate';
import { isLegacySolveBlocked, legacyCalculation, rattleOnly, refuseLegacy } from './rt/execution';
import { branchIdOrder } from './rt/branchplan';
import { tryPartitionLinearGraph, visitHiddenSources, type AdditionalLinearIncidence } from './component-solve';
import { remainderInteger } from './rt/extendedInteger';
import { indexRecipes, materialVisitor, type RecipeIndex } from './recipeIndex';
import {
  Branch, Candidate, Publication, advanceBranch, candidateStep, chargeBranch, nativeAllowance, reuseProbe,
  deferRootReport, nodeDisposition, pruneGate, publicationStep, rootPartition, rootPlan, rootResume, scheduleBranch,
} from './rt/branching';
import { chooseFrontier, coversFrontier, excludeFrontier, frontierBound,
  NearAction, nearAction, nearAxis, nearGate } from './rt/frontier';
import { issueSourceReceipt, sourceCut, type SourceReceipt } from './rt/sourceBound';
import { mergeSupplyFaces } from './supplyEnvelope';
import { priorityAnchor, priorityCharge, postCost, posting, supplyFaceOrder, objectiveSignal, popPriorityQueue, priorityCandidate, priorityOrder, priorityQueue, sortPriorityQueue } from './rt/priority';
import { verifyDenseLinear, verifyThermalConflict } from './rt/thermalLinear';
import { coordinateMask } from './rt/coordinates';
import { rtDetermined, rtDot, rtRangeBasis, rtRangeDecision, rtSolveLinear, rtReviewPublication } from './rt/reduction';
import { compareAmounts, driverAmounts, feasibleAmounts, fixedCountSource, fixedMaterialDeficit, fixedMaterialNet, snapAmount, supplyAmounts } from './rt/amounts';
import { createNumericProbeSession } from './numericProbeBackend';
import { certifiedBlocks, certifiedFace, isPointFace } from './exactFace';
import { kernelFailureEpoch } from './rt/runtime';
import { hasNumericLeaf, numericLeafCount, type OrderWitness, verifyOrderWitness, witnessCount } from './rt/orderWitness';
import { exactQuantity } from './exactQuantity';
import { readReceipt, recordAmount, recordExchange } from './flowReceipt';
import { flowBranch, flowKernelEnabled, flowOrder } from './flow-kernel';
import * as supplyKernel from './rt/supply';
import { attachSourceBalance, attachSourceRhs, extendMixedRow, hasMixedLock, hasMixedOptimum, matchesSourceRhs, mixedApproximation, mixedObjectiveLock } from './rt/mixedLocks';
import { isCanvasTrial, nativeIntegerProposal, nativeProposalGeneration, recordNativeAcceptance } from './nativeIntegerBackend';
// ============================================================================
// 通用计算图的线性求解和整数搜索。
//
// 思路:把整张二分图(物质 ↔ 驱动)写成线性方程组 A·x = b,一次全局求解:
//   - 变量 x = 各配方规模(每单位台数) + 各边界的外部流
//   - 方程 = 每个物质的物料平衡 + 用户钉的固定值
// 解的「形状」直接给三态:
//   - 确定   : 唯一解 → 实数
//   - 欠定   : 零空间非平凡 → 落在自由方向上的边 = 虚线(逐边判定)
//   - 冲突   : 无解(方程不一致) → 报矛盾
// 「逐边判定」= 某条边的流量(一个线性泛函)对整个零空间正交 → 确定,否则自由。
//   ⚠️ 不能用「连到自由拆分节点就画虚线」的粗暴判据;必须逐量对零空间正交判。
//
// 模型契约见 contract.ts。这里不依赖画布、状态管理或游戏数据。
// ============================================================================
import { closeDomain, rejectStage } from './rt/domainplan';
import { lpRangeFree, lpMaxMixed, lpMin, lpForcedZeroIndices, createLpQuerySession, createLpStageSession, withNumericStages, withCertifiedStages } from './lp';
import * as locks from './rt/locks';
import { runPhasePlan } from './rt/phaseplan';
import type { IndeterminateReason } from './determination';
import { serialSpillObjectives } from './serial-spill';
import { splitPrice } from './rt/splitprice';
import * as spillKernel from './rt/spill';
import { conditionFixedCount } from './rt/presolve';
import { legacyBoundaryFlowMaterials } from './source-encoding';
import { compileSourceBalance, integerizeSourceEquation, type SourceRational } from './exact/sourceRational';
import { compileSourceBoundary, type SourceBoundaryEncoding } from './exact/sourceBoundary';
import { buildBreakpointCutPlan, type BreakpointSupplyGroup } from './breakpoint-cut';
import * as cutControl from './rt/cutcontrol';
import { planBreakpointSupplies } from './breakpoint-supply-planning';
import { finishIntegerBreakpointResidual, intersectBound, residualObjective } from './rt/replan';
import { withMaterialSurplusBalances } from './material-surplus';
import { rationalParts, addRational, compareRational, divideRational, multiplyRational, negateRational, rationalFromNumber } from './rt/sourceArithmetic';

const TOL = 1e-7; // 主元/一致性容差
const DOT_TOL = 1e-6; // 判定泛函是否对零空间正交的容差

import type {
  ComputationGraph, ComponentResult, Mat, Recipe, DriverNode, Boundary,
  SolveStatus, FlowRange, EdgeResult, ScaleResult, ExternalResult, SolverConflictPhase, SolverConstraintRef,
} from './contract';
export type {
  Mat, Recipe, DriverNode, Boundary, SolveStatus, FlowRange, EdgeResult, ScaleResult, ExternalResult,
  SolverConflictPhase, SolverConstraintRef,
} from './contract';

// Search state belongs to the engine. It cannot be supplied by a graph client.
export interface Graph extends ComputationGraph {
  /** 求解器内部的供给利用目标，不是用户输入，也不增加外补资格。空数组表示已经完成规划。 */
  breakpointSupplies?: readonly BreakpointSupplyTarget[];
  /** 规划阶段需要在完整最优面上认证的供给总量，不能用单个代表解代替。 */
  breakpointSupplyQueries?: readonly BreakpointSupplyGroup[];
  /** 某层供给未获认证时必须保持待求，不能丢掉该层目标后发布另一套确定结果。 */
  breakpointSupplyFailures?: readonly BreakpointSupplyGroup[];
  /** 线上范围求解失败时使用同一可行主解的保守供给值；保留数值但不得宣称唯一。 */
  breakpointSupplyNumericFallbacks?: readonly BreakpointSupplyGroup[];
}

interface BreakpointSupplyTarget extends BreakpointSupplyGroup {
  target: number;
  certain: boolean;
  exactTarget?: SourceRational;
}

interface BreakpointSupplyFlow {
  id: string;
  value: number;
  determined: boolean;
  range?: FlowRange;
  indeterminateReason?: IndeterminateReason;
  exactValue?: SourceRational;
}

function grossMaterialRate(recipe: Recipe, material: Mat, direction: 'input' | 'output', usePorts = true): number {
  const measured = supplyKernel.grossRate(recipe, material, direction, usePorts);
  if (measured !== undefined) return measured;
  return legacyCalculation('linsolve.grossRate', () => {
    const gross = usePorts ? recipe.materialFlows?.[material] : undefined;
    if (gross) return gross[direction];
    const rate = recipe.rates[material] ?? 0;
    return Math.max(0, direction === 'input' ? -rate : rate);
  });
}

// A net coefficient cannot identify two simultaneous gross rates, even
// when one direction is tiny. Compare the raw port pair before consulting
// its source formula, which may differ from the raw rate by a rounding bit.
function netIdentifiesPort(recipe: Recipe, material: Mat): boolean {
  const pair = recipe.materialFlows?.[material];
  return !pair || supplyKernel.singleSide(pair.input, pair.output, recipe.rates[material] ?? 0);
}

function assertStrictClosedMaterials(g: Graph): void {
  if (!g.strictClosedMaterials?.length) return;
  const closed = new Set(g.strictClosedMaterials);
  const invalid = g.boundaries.find((boundary) => closed.has(boundary.material));
  if (invalid) throw new Error(`Strictly closed material cannot have an external boundary: ${invalid.material}`);
}

/** min/max 核使用的统一带符号界：正数=输入上限，负数=输出下限。 */
export function boundaryLimit(boundary: Boundary): number | undefined {
  if (boundary.maxImport != null) return supplyKernel.positivePart(boundary.maxImport);
  if (boundary.minExport != null) return -supplyKernel.positivePart(boundary.minExport);
  return boundary.fixedValue;
}

// For direct Graph callers exactLimit is already a signed rational.
// Accept it beyond the small tableau budget only if its own projection
// matches the supplied number. Only a replayed unit conversion may have
// rounded more than once. Never infer a fraction from the floating hint.
export function canReplayLimit(value:number, source:SourceRational, authored:boolean) {
  return authored ? matchesSourceRhs(value,source) : mixedApproximation(source) === value;
}

// ----------------------------------------------------------------------------
// 线性代数:高斯-约当消元(RREF),解 A·x=b,给出 一致性 / 特解 / 零空间基
// ----------------------------------------------------------------------------

/** 原地化简增广矩阵 M(每行 nVars 个变量列 + 末列 b)。返回各主元行的主元列(长度=秩)。 */
function rref(M: number[][], nVars: number): number[] {
  const rows = M.length;
  const pivots: number[] = [];
  let r = 0;
  for (let c = 0; c < nVars && r < rows; c++) {
    // 该列 r..rows 选绝对值最大者作主元(数值稳定)
    let piv = r;
    let max = Math.abs(M[r][c]);
    for (let i = r + 1; i < rows; i++) {
      const v = Math.abs(M[i][c]);
      if (v > max) { max = v; piv = i; }
    }
    if (max < TOL) continue; // 此列无主元 → 自由变量
    [M[r], M[piv]] = [M[piv], M[r]];
    const pv = M[r][c];
    for (let j = 0; j < M[r].length; j++) M[r][j] /= pv;
    for (let i = 0; i < rows; i++) {
      if (i === r) continue;
      const f = M[i][c];
      if (Math.abs(f) < TOL) continue;
      for (let j = 0; j < M[i].length; j++) M[i][j] -= f * M[r][j];
    }
    pivots[r] = c;
    r++;
  }
  return pivots;
}

export interface LinSol {
  consistent: boolean;    // false = 无解(冲突)
  particular: number[];   // 一个特解(自由变量取 0);长度 nVars
  nullspace: number[][];  // 零空间基,每个向量长度 nVars
}

/** Public numerical solves certify the affine space of the original
 * binary64 equations. Internal projections keep their own sweep policy. */
export function solveDenseLinear(A: number[][], b: number[], nVars: number, thermal = false): LinSol {
  if (!rattleOnly) return solveLinear(A, b, nVars, thermal);
  const epoch = kernelFailureEpoch();
  const unavailable = () => linearFailure(A, b, nVars);
  // Bound the input before copying it. These are the packed equation
  // and modular selection limits, including the transposed proposal.
  if (!Array.isArray(A) || !Array.isArray(b) || b.length !== A.length || A.length > 192
      || !Number.isInteger(nVars) || nVars < 0 || nVars > 640 || A.length * nVars > 100_000) return unavailable();
  const source = Array.from(A), rhs = Array.from(b);
  if (!rhs.every(Number.isFinite)
      || !source.every(row => Array.isArray(row) && row.length === nVars)) return unavailable();
  const matrix = source.map(row => Array.from(row));
  if (!matrix.every(row => row.every(Number.isFinite))) return unavailable();
  const review = { skipped: false };
  const reduced = rtSolveLinear(matrix, rhs, nVars, review);
  const result = reduced && verifyDenseLinear(matrix, rhs, nVars, thermal && review.skipped);
  if (!result || A.length !== source.length || b.length !== rhs.length
      || !rhs.every((x, i) => Object.is(x, b[i]))
      || !matrix.every((row, i) => A[i] === source[i] && source[i].length === nVars
        && row.every((x, j) => Object.is(x, source[i][j])))
      || kernelFailureEpoch() !== epoch) return unavailable();
  return result;
}

/** 解 A·x = b。A: rows×nVars, b: rows。 */
export function solveLinear(A: number[][], b: number[], nVars: number, thermal = false): LinSol {
  const review = thermal && rattleOnly ? { skipped: false } : undefined;
  const reduced = rtSolveLinear(A, b, nVars, review);
  if (reduced) {
    if (!review?.skipped) return reduced;
    // A skipped inlet can also change a supposedly fixed temperature.
    // The store publishes no coordinate if every one has a free direction.
    if (reduced.consistent && coordinateMask(reduced.particular, reduced.nullspace).allFree) return reduced;
    const checked = verifyThermalConflict(A, b, nVars, reduced);
    if (checked) return checked;
  }
  return linearFailure(A, b, nVars);
}

// Both callers share the same route. The strict build retains only the
// refusal, and comparison builds retain the original numerical callback.
function linearFailure(A: number[][], b: number[], nVars: number): LinSol {
  return legacyCalculation('linsolve.solveLinear', () => {
    const rows = A.length;
    const M = A.map((row, i) => [...row, b[i]]);
    const pivots = rref(M, nVars);
    const rank = pivots.length;

    // 一致性:任一行变量部分全 0 但 b≠0 → 无解
    let consistent = true;
    for (let i = 0; i < rows; i++) {
      let allZero = true;
      for (let j = 0; j < nVars; j++) if (Math.abs(M[i][j]) > TOL) { allZero = false; break; }
      if (allZero && Math.abs(M[i][nVars]) > TOL) { consistent = false; break; }
    }

    const pivotCols = new Set(pivots);
    const particular = new Array<number>(nVars).fill(0);
    for (let i = 0; i < rank; i++) particular[pivots[i]] = M[i][nVars];

    // 每个自由列 → 一个零空间基向量:该列=1,主元列= -它在该自由列的系数
    const nullspace: number[][] = [];
    for (let c = 0; c < nVars; c++) {
      if (pivotCols.has(c)) continue;
      const v = new Array<number>(nVars).fill(0);
      v[c] = 1;
      for (let i = 0; i < rank; i++) v[pivots[i]] = -M[i][c];
      nullspace.push(v);
    }
    return { consistent, particular, nullspace };
  });
}

function dot(a: number[], b: number[]): number {
  const value = rtDot(a, b);
  if (value !== undefined) return value;
  return legacyCalculation('linsolve.dot', () => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  });
}

// A floating objective lock can duplicate a material balance after the integer
// counts have been fixed. A second simplex phase on the dependent equations
// can manufacture a pivot and report a unique outlet on a whole segment.
// Keep original pivot rows (no transformed rates). Check both the discarded
// equations and every proposed endpoint against the original numeric system.
function spillRangeBasis(A: number[][], b: number[], n: number, rank: number) {
  // Strict execution also stages small systems. A completed negative
  // audit requires certification on the original equations.
  const selectedRows = rattleOnly ? rtRangeDecision(A, b, n, rank)
    : n * A.length >= 32 ? rtRangeBasis(A, b, n, rank) : undefined;
  if (selectedRows !== undefined) return selectedRows ?? undefined;
  return legacyCalculation('linsolve.spillRangeBasis', () => {
    const columns = Array.from({ length: n }, (_, j) => A.map(row => row[j]));
    const pivots = rref(columns, A.length);
    if (pivots.length !== rank) return;
    const selected = new Set(pivots);
    for (let i = 0; i < A.length; i++) {
      if (selected.has(i)) continue;
      for (let j = 0; j <= n; j++) {
        let reconstructed = 0;
        for (let k = 0; k < rank; k++) {
          reconstructed += columns[k][i] * (j === n ? b[pivots[k]] : A[pivots[k]][j]);
        }
        if (!(Math.abs(reconstructed - (j === n ? b[i] : A[i][j])) < TOL)) return;
      }
    }
    return pivots;
  });
}

function spillRangeQuery(A: number[][], b: number[], n: number, rank: number) {
  if (rank <= 0 || rank >= n || rank >= A.length) return;
  const pivots = spillRangeBasis(A, b, n, rank);
  // A negative audit cannot authorize a numerical uniqueness claim on
  // the dependent rows. Keep it distinct from an inapplicable reduction.
  if (!pivots) return rattleOnly ? null : undefined;
  const rows = pivots.map(i => A[i]), rhs = pivots.map(i => b[i]);
  const independent = createLpQuerySession(rows, rhs, n);
  let original: ReturnType<typeof createLpQuerySession> | undefined;
  return (cost: number[]) => {
    const endpoint = independent(cost);
    if (endpoint.status === 'optimal' && endpoint.x && feasibleAmounts(A, b, endpoint.x, n, [])) return endpoint;
    if (rattleOnly) return null;
    original ??= createLpQuerySession(A, b, n);
    return original(cost);
  };
}

/** 线性泛函 c·x 是否在整个解集上恒定 ⟺ c 对零空间每个基向量正交。 */
function isDetermined(coeffs: number[], nullspace: number[][]): boolean {
  return rtDetermined(coeffs, nullspace) ?? legacyCalculation('linsolve.isDetermined', () =>
    nullspace.every((v) => Math.abs(dot(coeffs, v)) < DOT_TOL));
}

// ----------------------------------------------------------------------------
// 图 → 线性系统 → 结果(逐边确定/自由)
// ----------------------------------------------------------------------------

type ConflictSrc = { kind: 'driver' | 'boundary'; id: string };
export interface SolveResult extends ComponentResult {
  /** 仅供断点目标规划使用；数值及范围来自完整最优面的联合投影。 */
  breakpointSupplyFlows?: BreakpointSupplyFlow[];
}

type DriverSearchBound = Readonly<{ min?: number; max?: number }>;
type ActivityDomain = {
  A: number[][];
  b: number[];
  n: number;
  indices: ReadonlyMap<string, number>;
  externalInputs: ReadonlyMap<Mat, number>;
  externalOutputs: ReadonlyMap<Mat, number>;
};

function spillRelaxation(graph: ComputationGraph, closed: ReadonlySet<Mat>): Graph {
  const existing = new Set(graph.boundaries.map(boundary => boundary.material));
  const vents = new Set<Mat>();
  for (const driver of graph.drivers) for (const recipe of driver.recipes) {
    for (const [material, rate] of Object.entries(recipe.rates)) {
      if (rate > 0 && !existing.has(material) && !closed.has(material)) vents.add(material);
    }
  }
  return { ...graph, breakpointSupplies: [], boundaries: [
    ...graph.boundaries,
    ...[...vents].map(material => ({ material, exportOnly: true })),
  ] };
}

function countProjection(driver: DriverNode, scales: readonly ScaleResult[], n: number,
    indices: ReadonlyMap<string, number>, count?: number) {
  const rows = scales.filter(s => s.driver === driver.id);
  if (!rows.length || rows.length !== driver.recipes.length) return;
  // A privately retained integer pin must agree with the sole scale.
  // Never round a display or assume the total of a split allocation.
  if (count !== undefined && (rows.length !== 1 || !Number.isSafeInteger(count)
      || count < 0 || !Object.is(rows[0].value, count))) return;
  const total = new Array<number>(n).fill(0);
  let k: SourceRational = { numerator: '0', denominator: '1' };
  for (const [i, recipe] of driver.recipes.entries()) {
    const column = indices.get(`${driver.id}#${i}`);
    if (column == null || total[column] !== 0 || rows[i].recipe !== recipe.id) return;
    total[column] = 1;
    const amount = count === undefined ? readReceipt(rows[i])?.quantity : fixedCountSource(count);
    const next = amount && addRational(k, amount);
    if (!next) return;
    k = next;
  }
  // Never derive k by rounding a representative scale. A driver may
  // split an integral total between several fractional recipes.
  if (k.denominator !== '1' || k.numerator.startsWith('-')) return;
  return { total, k };
}

// A representative integer solution does not determine which imports
// are possible in every other plan. Only waive the extra ambiguity mask
// when every unfixed integer total has a singleton integer projection.
// This never resolves a free coordinate on the continuous optimal face.
export function certifyUniqueCounts(graph: ComputationGraph, result: ComponentResult,
    witness?: OrderWitness): boolean {
  if (!rattleOnly || result.status !== 'determined' || !result.verification?.complete
      || !result.integerSearch?.complete || missingSourceReasons(graph)
      || !fitsCycleActivityProbeBudget(graph)) return false;
  const groups = graph.drivers.filter(d => d.discrete && d.fixedCount == null);
  if (!groups.length || graph.drivers.some(d => d.fixedCountOrigin === 'solver'
        || new Set(d.recipes.map(r => r.id)).size !== d.recipes.length)
      || new Set(graph.boundaries.map(b => b.material)).size !== graph.boundaries.length) return false;
  const epoch = kernelFailureEpoch();
  // Drop all search-selected counts, utilization goals and objective
  // locks by starting with the caller's graph. Include every possible
  // automatic spill, even if a particular integer trial closed it.
  const relaxation = spillRelaxation(graph, new Set(graph.strictClosedMaterials));
  const expanded = relaxation.boundaries.length > graph.boundaries.length;
  let receipts = 0;
  for (const s of result.scales) if (readReceipt(s)) receipts++;
  for (const e of result.externals) if (readReceipt(e)) receipts++;
  const source = countSource(receipts > 0, receipts === result.scales.length + result.externals.length,
    hasNumericLeaf(graph, result), !!witness, !!witness && verifyOrderWitness(witness, graph, result),
    graph.boundaries.some(b => b.surplusPolicy === 'all' && b.minExport != null),
    expanded || result.externals.length !== graph.boundaries.length
      || graph.boundaries.some(b => b.directionOrigin === 'solver'));
  if (!source || kernelFailureEpoch() !== epoch) return false;
  const pointOnly = source === 3;
  let proven = false;
  if (expanded) {
    // Variable outlet sets and cleanup caps can change the continuous
    // domain even when the integer vector is fixed. Require the same
    // unrestricted spill set as the certified representative.
    if (graph.boundaries.some(b => supplyKernel.supplyClass(b.surplusPolicy === 'hold',
        !!b.maximizeImport, b.penaltyIn ?? 0, boundaryLimit(b), TOL) === 2)) return false;
    const visible = new Set([...result.externals.map(e => e.material), ...result.activitySpills ?? []]);
    if (relaxation.boundaries.some(b => !visible.has(b.material))) return false;
  }
  solveMinMaxCore(relaxation, {
    exactVerification: true,
    inspectActivityDomain({ A, b, n, indices }) {
      let pin: ReturnType<typeof countProjection>;
      proven = withCertifiedStages(stage => countWindow(groups.length, A.length, n, (index, upper) => {
        if (!upper) {
          const driver = groups[index];
          const count = witness ? witnessCount(witness, driver)
            : pointOnly ? numericLeafCount(graph, result, driver) : undefined;
          if ((witness || pointOnly) && count === undefined) return;
          pin = countProjection(driver, result.scales, n, indices, count);
        }
        if (!pin) return;
        const { total, k } = pin;
        const bound = stage(A, b, upper ? total.map(x => -x) : total, {
          certifyOptimalFace: true, retainExactPrimal: true,
        });
        if (bound.status !== 'optimal' || !bound.optimalFaceCertificateComplete || !bound.exactValues) return;
        const limit = exactQuantity(total, bound.exactValues);
        const neighbor = addRational(k, { numerator: upper ? '1' : '-1', denominator: '1' });
        if (!limit || !neighbor) return;
        const center = compareRational(limit, k), edge = compareRational(limit, neighbor);
        // A nonpoint without an objective witness is not a checked
        // rejection authorizing an alternative order proof.
        if (center == null || edge == null || countEndpoint(source, center, edge) !== 1) return;
        return [center, edge];
      }));
    },
  });
  return proven && (witness ? verifyOrderWitness(witness, graph, result)
    : !pointOnly || hasNumericLeaf(graph, result)) && epoch === kernelFailureEpoch();
}

// An LP can certify an endpoint only on its own domain. A display sum
// may underestimate even an exactly tied integer cost after cancellation.
// The receipt route requires every minimized port, including
// displayed zeroes. Without receipts or an independent replay of the
// entire point, leave the hard domain unrestricted.
function breakpointImportCost(result: SolveResult, minimized: ReadonlySet<Mat>) {
  if (!result.verification?.complete || result.integerSearch?.complete === false) return;
  const unseen = new Set(minimized);
  const zero = { numerator: '0', denominator: '1' };
  let total: SourceRational = zero;
  for (const external of result.externals) {
    if (!minimized.has(external.material)) continue;
    const amount = readReceipt(external)?.quantity;
    if (!amount) return;
    const sign = compareRational(amount, zero);
    const term = importSample(true, sign === undefined ? 0 : sign + 2, true, true, true);
    if (term !== 0 && term !== 1) return;
    if (term === 1) {
      const next = addRational(total, amount);
      if (!next) return;
      total = next;
    }
    unseen.delete(external.material);
  }
  return unseen.size ? undefined : total;
}

/** Bound a port over the hard relaxation, optionally restricted to plans
 * no more expensive than the certified representative. No integer count,
 * spill choice or downstream preference from that representative is fixed. */
export function certifyZeroBreakpointImports(
  graph: Graph, result: SolveResult, candidates: readonly Mat[], maxQueries = 8,
  mode: 'visibility' | 'zero' = 'visibility', onIncomplete?: () => void,
): ReadonlySet<Mat> {
  const zero = new Set<Mat>();
  if (!candidates.length || !fitsCycleActivityProbeBudget(graph) || missingSourceReasons(graph)) return zero;
  const minimized = new Set(graph.boundaries.filter(boundary => boundary.minimizeImport).map(boundary => boundary.material));
  const net = rattleOnly && mode === 'zero';
  const exactCost = rattleOnly ? breakpointImportCost(result, minimized)
    ?? (net ? replayZeroSpillCost(graph, result) : undefined) : undefined;
  let cap: number | undefined;
  let capOrder: -1 | 0 | 1 | undefined;
  if (net) {
    // This hint is valid only together with the exact mixed RHS below.
    if (exactCost) cap = mixedApproximation(exactCost);
  } else if (rattleOnly) {
    // Historical display probes retain the rounded margin. Admit it
    // only when it encloses the separately checked exact total.
    const imports: number[] = [];
    for (const external of result.externals) {
      if (!minimized.has(external.material)) continue;
      const value = external.value;
      if (value === -Infinity) continue;
      const amount = compareAmounts([value], [0]);
      if (amount === undefined) return zero;
      if (importDirection(amount) === 2) imports.push(amount);
    }
    const total = rtDot(imports, new Array<number>(imports.length).fill(1));
    if (total === undefined || !Number.isFinite(total)) return zero;
    if (exactCost) {
      const relative = compareAmounts([total], [1]);
      if (relative === undefined) return zero;
      const hint = rtDot([total, importDirection(relative) === 2 ? total : 1], [1, 1e-10]);
      if (hint === undefined || !Number.isFinite(hint)) return zero;
      const limit = rationalFromNumber(hint);
      capOrder = limit && compareRational(exactCost, limit);
      cap = hint;
    }
  } else {
    const total = result.externals.reduce((sum, external) => sum
      + (minimized.has(external.material) ? Math.max(0, external.value) : 0), 0);
    if (!Number.isFinite(total)) return zero;
    cap = total + Math.max(1e-10, total * 1e-10);
  }
  // No cost evidence means a larger relaxation. A missing command instead
  // interrupts this probe. Neither case can introduce a tighter cutoff.
  const route = rattleOnly ? importBudget(net, !!exactCost, cap !== undefined, false, capOrder)
    : ImportBudget.Display;
  if (route === undefined) { onIncomplete?.(); return zero; }
  const closed = new Set([...(graph.strictClosedMaterials ?? []), ...(graph.mustProcessMaterials ?? [])]);
  const relaxation = spillRelaxation(graph, closed);
  try { solveMinMaxCore(relaxation, { exactVerification: rattleOnly,
    inspectActivityDomain: ({ A, b, n, externalInputs, externalOutputs }) => {
      if (!activitySize(1, A.length, n)) return;
      let rows = A, rhs = b, columns = n;
      if (cap !== undefined && (route === ImportBudget.Display || route === ImportBudget.Bind)) {
        const budget = new Array<number>(n + 1).fill(0);
        for (const material of minimized) {
          const index = externalInputs.get(material);
          if (index != null) budget[index] = 1;
        }
        budget[n] = 1;
        // Keep wide source rows intact. Never install a projected-only
        // budget if the exact RHS could not be attached to the new row.
        let install = route === ImportBudget.Display;
        if (route === ImportBudget.Bind && exactCost) {
          const attached = attachSourceRhs(budget, cap, exactCost);
          const confirmed = importBudget(net, true, true, attached, capOrder);
          if (confirmed === undefined) { onIncomplete?.(); return; }
          install = confirmed === ImportBudget.Exact;
        }
        if (install) {
          rows = [...A.map(row => rattleOnly ? extendMixedRow(row, [0]) : [...row, 0]), budget];
          rhs = [...b, cap];
          columns = n + 1;
        }
      }
      // Canonical UTF-16 material order, including duplicates. Resolve
      // ports only inside the granted prefix. A missing port spends its
      // slot and cannot admit another material from outside the window.
      const sorted = rattleOnly ? branchIdOrder(candidates, true) : [...candidates].sort();
      if (!sorted) { onIncomplete?.(); return; }
      const window = activityQuery(sorted.length, maxQueries, sorted.length, false);
      if (!window) return;
      const queries: [Mat, number][] = [];
      for (let i = 0; i < window[0]; i++) {
        const material = sorted[i], index = externalInputs.get(material);
        const ticket = activityQuery(sorted.length, maxQueries, i, index != null);
        if (!ticket) return;
        if (ticket[1] === 2) queries.push([material, index!]);
      }
      for (const [material, index] of queries) {
        // A two-way port can import and export the same amount in an
        // uncapped relaxation. Only the signed difference is physical.
        const outlet = net ? externalOutputs.get(material) : undefined;
        if (net && outlet == null) continue;
        const cost = new Array<number>(columns).fill(0);
        cost[index] = -1;
        if (outlet != null) cost[outlet] = 1;
        const bound = rattleOnly
          ? lpMin(rows, rhs, cost, { certifyOptimalFace: true, retainExactPrimal: true })
          : lpMin(rows, rhs, cost);
        if (bound.status !== 'optimal' || !bound.x) continue;
        if (rattleOnly) {
          const value = outlet == null ? bound.x[index] : compareAmounts([bound.x[index]], [bound.x[outlet]]);
          if (value === undefined) continue;
          const negative = outlet != null && bound.exactValues ? exactQuantity(cost, bound.exactValues) : undefined;
          const upper = outlet == null ? bound.exactValues?.[index] : negative && negateRational(negative);
          // Display probes retain their inclusive binary64 threshold.
          // Only a nonpositive certified maximum can rule out a strictly
          // positive alternative during integer publication.
          const limit = net ? 0 : TOL;
          const delta = compareAmounts([value], [limit]);
          const threshold = rationalFromNumber(limit);
          const cmp = upper && threshold && compareRational(upper, threshold);
          const excluded = importMaximum(bound.status === 'optimal',
            bound.optimalFaceCertificateComplete === true, cmp, delta);
          if (excluded === undefined) { onIncomplete?.(); return; }
          if (excluded) zero.add(material);
        } else if (bound.x[index] <= TOL) zero.add(material);
      }
    },
  }); } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    // A failed proof cannot turn a possibly valid import into zero.
  }
  return zero;
}

export type CycleActivityProbe = 'zero-only' | 'positive' | 'unknown';

export function fitsCycleActivityProbeBudget(graph: Graph): boolean {
  let columns = 0;
  const materials = new Set(graph.boundaries.map(boundary => boundary.material));
  if (!activitySize(0, materials.size, columns)) return false;
  for (const driver of graph.drivers) for (const recipe of driver.recipes) {
    if (!activitySize(0, materials.size, ++columns)) return false;
    for (const material of Object.keys(recipe.rates)) {
      if (materials.has(material)) continue;
      materials.add(material);
      if (!activitySize(0, materials.size, columns)) return false;
    }
  }
  return true;
}

/** A bounded, objective-independent feasibility query. The graph must contain the
 * actual permitted surplus outlets, without search-selected integer counts. */
export function probeCycleActivity(graph: Graph, driverIds: readonly string[], integerBudget = 16): CycleActivityProbe {
  if (!fitsCycleActivityProbeBudget(graph) || missingSourceReasons(graph)) return 'unknown';
  let outcome: CycleActivityProbe = 'unknown';
  try { solveMinMaxCore(graph, { exactVerification: rattleOnly, inspectActivityDomain: ({ A, b, n, indices }) => {
    if (!activitySize(0, A.length, n)) return;
    const selected = new Set(driverIds);
    const columns = graph.drivers.filter(driver => selected.has(driver.id))
      .flatMap(driver => driver.recipes.map((_, index) => indices.get(`${driver.id}#${index}`)!));
    if (!columns.length) return;
    const c = new Array<number>(n).fill(0);
    for (const index of columns) c[index] = -1;
    const result = lpMin(A, b, c, { certifyOptimalFace: true, retainExactPrimal: true });
    const ready = result.status === 'optimal' && result.optimalFaceCertificateComplete === true && !!result.x;
    const zeroBound = (result: ReturnType<typeof lpMin>) => result.status === 'optimal'
      && result.optimalFaceCertificateComplete === true
      && columns.every(index => result.exactValues?.[index]?.numerator === '0');
    // An exact zero upper bound plus non-negative scales proves zero activity
    // for every feasible point, including every integer point.
    const zero = ready && zeroBound(result);
    const groups = !ready || zero ? [] : graph.drivers.filter(driver => driver.discrete && driver.fixedCount == null)
      .map(driver => driver.recipes.map((_, index) => indices.get(`${driver.id}#${index}`)!));
    const start = activityProbe(0, { ready, zero, groups: !!groups.length });
    if (start === Probe.Zero) { outcome = 'zero-only'; return; }
    if (start === Probe.Positive) { outcome = 'positive'; return; }
    if (start !== Probe.Groups) return;
    const cycleGroups = graph.drivers.filter(driver => selected.has(driver.id) && driver.discrete && driver.fixedCount == null)
      .map(driver => driver.recipes.map((_, index) => indices.get(`${driver.id}#${index}`)!));
    const integral = groups.every(group => {
      let sum: SourceRational = { numerator: '0', denominator: '1' };
      for (const index of group) {
        const value = result.exactValues?.[index];
        if (!value) return false;
        const next = addRational(sum, value);
        if (!next) return false;
        sum = next;
      }
      return remainderInteger(BigInt(sum.numerator), BigInt(sum.denominator)) === 0n;
    });
    const search = activityProbe(1, { ready: true, integral, selected: !!cycleGroups.length, budget: integerBudget });
    if (search === Probe.Positive) { outcome = 'positive'; return; }
    if (search !== Probe.Integer) return;
    const ci = new Array<number>(n).fill(0);
    for (const group of cycleGroups) for (const index of group) ci[index] = -1;
    try {
      const native = nativeIntegerProposal(() => createNumericProbeSession(lpMin, groups)(A, b, ci), integerBudget);
      const next = activityProbe(2, { ready: native?.result.status === 'optimal' && !!native.result.x,
        value: native?.result.value ?? NaN });
      if (next === Probe.Positive) { outcome = 'positive'; return; }
      if (next !== Probe.Locked) return;
      // A zero integer upper bound fixes these integer sums to zero. Relaxing
      // other integers afterwards is safe for proving the continuous remainder.
      const zeroRows = cycleGroups.map(group => {
        const row = new Array<number>(n).fill(0);
        for (const index of group) row[index] = 1;
        return row;
      });
      const locked = lpMin([...A, ...zeroRows], [...b, ...zeroRows.map(() => 0)], c,
        { certifyOptimalFace: true, retainExactPrimal: true });
      if (activityProbe(3, { ready: locked.status === 'optimal', zero: zeroBound(locked) }) === Probe.Zero) {
        outcome = 'zero-only';
      }
    } catch (error) {
      if (isLegacySolveBlocked(error)) throw error;
      // An unproved diagnostic leaves activity unknown.
    }
  } }); } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    return 'unknown';
  }
  return outcome;
}
type LexicographicObjective = Readonly<{
  breakpointImport: number;
  demandExcess: number;
  materialEntities: number;
  materialActivity: number;
  residualExport: number;
  fairSupply: number;
  totalSupply: number;
  reference: number;
  sourcePriority: number;
  sinkPriority: number;
  main: number;
}>;
const LEXICOGRAPHIC_OBJECTIVE = Symbol('solver.lexicographicObjective');
const SOURCE_RECEIPTS = Symbol('solver.sourceReceipts');
const LEAF_RECEIPTS = Symbol('solver.leafReceipts');
const PROPOSAL_PROBE = Symbol('solver.proposalProbe');
const INTEGER_REPLAY = Symbol('solver.integerReplay');
type IntegerReplay = { counts: ReadonlyMap<string, number>; proved?: SolveResult };
// Presentation may round away a tiny single-recipe fraction. Keep its LP
// value private to the probe so the integer frontier can still split it.
const probeFractions = new WeakMap<readonly ScaleResult[], Map<string, number>>();
// Private per-call state. Public graphs and option properties never select
// an optimization face. Replaying the same LP must keep its original face.
const SUPPLY_FACE = Symbol('solver.supplyFace');
type SupplyValues = Readonly<Record<keyof LexicographicObjective, SourceRational | undefined>>;
type SupplyFace = { fair: boolean; omitted: ReadonlySet<Mat>; values?: SupplyValues };

// Equal rounded projections cannot safely move the comparison to a later
// key. Each exact order is -1, 0 or 1, so Rattle can use the same tuple
// comparator on these signs without rounding the underlying prices.
function supplyPriceOrder(a: SupplyValues, b: SupplyValues) {
  const left = {} as Record<keyof LexicographicObjective, number>;
  const right = {} as Record<keyof LexicographicObjective, number>;
  for (const key of Object.keys(a) as (keyof LexicographicObjective)[]) {
    const x = a[key], y = b[key];
    if (!x || !y) return;
    const order = x === y ? 0 : compareRational(x, y);
    if (order == null) return;
    left[key] = order;
    right[key] = 0;
  }
  return supplyFaceOrder(left, right);
}
const ROOT_IIS = Symbol('solver.rootIis');
const ROOT_REPORT = Symbol('solver.rootReport');
// Unrequested proof and failed proof are distinct. Record only the former
// and only for the selected integer LP's original array identities.
const numericLeaves = new WeakMap<ScaleResult[], { drivers: DriverNode[]; score: number }>();
const orderOwners = new WeakMap<ComponentResult, object>();
/** @internal Read-only identity of an actual winner. No setter or data cross the module boundary. */
export function orderLeafKey(result: ComponentResult) {
  return orderOwners.get(result);
}
type RootReport = {
  ordinary: boolean; shared: boolean; discrete: boolean; provider: boolean; retry: boolean;
  continuations: WeakMap<SolveResult, () => SolveResult>;
};
type RootDiagnosis = { finish: (() => SolveResult) | undefined };
type SolveResultWithObjective = SolveResult & {
  [LEXICOGRAPHIC_OBJECTIVE]?: LexicographicObjective;
};

export function solve(g: Graph): SolveResult {
  const missing = missingSource(g, solve);
  if (missing) return missing;
  assertStrictClosedMaterials(g);
  // 1) 变量表:各配方规模 + 各边界外部流
  const scaleIndex = new Map<string, number>(); // `${driver}#${ri}` → var idx
  let nVars = 0;
  for (const d of g.drivers) d.recipes.forEach((_, ri) => scaleIndex.set(`${d.id}#${ri}`, nVars++));
  const nScaleVars = nVars; // 规模变量在前 [0,nScaleVars)、外部流在后;只有规模有 ≥0 约束
  const extIndex = new Map<Mat, number>();
  for (const bd of g.boundaries) if (!extIndex.has(bd.material)) extIndex.set(bd.material, nVars++);

  // 2) 物质集合
  const mats = new Set<Mat>();
  for (const d of g.drivers) for (const r of d.recipes) for (const m of Object.keys(r.rates)) mats.add(m);
  for (const bd of g.boundaries) mats.add(bd.material);

  // 3) 物料平衡行(b=0,结构约束,永不移除):Σ(scale·rate) + ext = 0(无边界则无 ext 项 → 硬 net=0)
  const balanceA: number[][] = [];
  for (const m of mats) {
    const row = new Array<number>(nVars).fill(0);
    for (const d of g.drivers) {
      d.recipes.forEach((r, ri) => {
        const rate = r.rates[m];
        if (rate) row[scaleIndex.get(`${d.id}#${ri}`)!] += rate;
      });
    }
    const ei = extIndex.get(m);
    if (ei != null) row[ei] += 1;
    balanceA.push(row);
  }

  // 4) 固定约束行(可移除,用于冲突定位):节点台数(Σscale=count)、边界值(ext=value)。带来源标签。
  type FixedRow = { coeffs: number[]; b: number; src: ConflictSrc };
  const fixedRows: FixedRow[] = [];
  for (const d of g.drivers) {
    if (d.fixedCount == null) continue;
    const row = new Array<number>(nVars).fill(0);
    d.recipes.forEach((_, ri) => { row[scaleIndex.get(`${d.id}#${ri}`)!] = 1; });
    fixedRows.push({ coeffs: row, b: d.fixedCount, src: { kind: 'driver', id: d.id } });
  }
  for (const bd of g.boundaries) {
    const fixedValue = boundaryLimit(bd);
    if (fixedValue == null) continue;
    const row = new Array<number>(nVars).fill(0);
    row[extIndex.get(bd.material)!] = 1;
    fixedRows.push({ coeffs: row, b: fixedValue, src: { kind: 'boundary', id: bd.material } });
  }

  const assemble = (fixed: FixedRow[]) => ({
    A: [...balanceA, ...fixed.map((f) => f.coeffs)],
    b: [...balanceA.map(() => 0), ...fixed.map((f) => f.b)],
  });
  const full = assemble(fixedRows);
  let sol = solveLinear(full.A, full.b, nVars);

  if (!sol.consistent) {
    // 删除过滤求 IIS(不可约冲突核心):逐个试移除固定约束,仍不可行则永久移除 → 剩下的即互不相容核心
    let iis = fixedRows.slice();
    for (const f of fixedRows) {
      const cand = iis.filter((x) => x !== f);
      const { A, b } = assemble(cand);
      if (!solveLinear(A, b, nVars).consistent) iis = cand; // 没它仍冲突 → 它非冲突必需,移除
    }
    const driverIds = Array.from(new Set(iis.filter((f) => f.src.kind === 'driver').map((f) => f.src.id)));
    const materialIds = Array.from(new Set(iis.filter((f) => f.src.kind === 'boundary').map((f) => f.src.id)));
    return { status: 'conflict', edges: [], scales: [], externals: [], conflict: { driverIds, materialIds } };
  }

  // ── 边优先级:字典序解析欠定(高优先边先吃满,残余落低优先)。仅当有非默认优先级且欠定时跑。──
  const hasPriority = g.drivers.some((d) => (d.edgePriority && Object.keys(d.edgePriority).length) || d.recipes.some((r) => r.priority != null && r.priority !== 5));
  if (hasPriority && sol.nullspace.length > 0) {
    // 被赋非默认优先级的物质 → 其【全部】驱动边纳入排序(默认边按 5 级,自然落低位/残余)
    const priMats = new Set<Mat>();
    for (const d of g.drivers) if (d.edgePriority) for (const m of Object.keys(d.edgePriority)) priMats.add(m);
    const flows: { level: number; coeffs: number[] }[] = [];
    for (const d of g.drivers) {
      const coeffByMat = new Map<Mat, number[]>();
      const netRate = new Map<Mat, number>();
      d.recipes.forEach((r, ri) => {
        const idx = scaleIndex.get(`${d.id}#${ri}`)!;
        for (const [m, rate] of Object.entries(r.rates)) {
          if (!rate || !priMats.has(m)) continue;
          let c = coeffByMat.get(m);
          if (!c) { c = new Array<number>(nVars).fill(0); coeffByMat.set(m, c); }
          c[idx] += rate;
          netRate.set(m, (netRate.get(m) ?? 0) + rate);
        }
      });
      for (const [m, c] of coeffByMat) {
        const mc = (netRate.get(m) ?? 0) >= 0 ? c : c.map((v) => -v); // 幅值方向(吃满/产出 ≥0)
        flows.push({ level: d.edgePriority?.[m] ?? 5, coeffs: mc });
      }
    }
    // 配方级优先级:把带优先级的配方「规模」本身作为一个流量(最大化=多跑这条配方),并入同一字典序。
    //  脱盐器例:盐水配方设高优先 → 先吃满盐水规模、不够再溢出到低优先的污染浓盐水配方。
    for (const d of g.drivers) {
      d.recipes.forEach((r, ri) => {
        if (r.priority == null || r.priority === 5) return;
        const c = new Array<number>(nVars).fill(0);
        c[scaleIndex.get(`${d.id}#${ri}`)!] = 1;
        flows.push({ level: r.priority, coeffs: c });
      });
    }
    // 从高(9)到低,逐级最大化该级流量之和并固定为约束 → 偏好定的解
    const levels = Array.from(new Set(flows.map((f) => f.level))).sort((a, b) => b - a);
    const A2 = full.A.map((r) => r.slice());
    const b2 = full.b.slice();
    for (const L of levels) {
      const obj = new Array<number>(nVars).fill(0);
      for (const f of flows) if (f.level === L) for (let j = 0; j < nVars; j++) obj[j] += f.coeffs[j];
      const vL = lpMaxMixed(A2, b2, obj, nScaleVars, nVars);
      if (vL == null || !isFinite(vL)) continue; // 无界/不可行 → 该级不约束(保持自由)
      A2.push(obj);
      b2.push(vL);
    }
    // 各级约束都是「在当前可行域上的可达最大值」→ 增广系统必然可行;consistent 偶发 false 是 vL 的浮点误差,
    // 不据此拒绝。nullspace 与 RHS 无关、恒正确;particular 也基本正确。故无条件采用。
    sol = solveLinear(A2, b2, nVars);
  }

  // 欠定边可行区间用:零空间在规模变量上的行 P、q=-particular[scale](约束 x_p+N·t ≥0 → N·t ≥ -x_p)
  const Pscale = sol.nullspace.length
    ? Array.from({ length: nScaleVars }, (_, i) => sol.nullspace.map((v) => v[i]))
    : [];
  const qscale = Array.from({ length: nScaleVars }, (_, i) => -sol.particular[i]);
  // 把带符号流量区间 [lo,hi] 映射成幅值区间(跨 0 → 下界 0)
  const magRange = (lo: number, hi: number) => {
    const crosses = lo < -1e-9 && hi > 1e-9;
    const a = Math.abs(lo), b = Math.abs(hi);
    return { min: crosses ? 0 : Math.min(a, b), max: Math.max(a, b) };
  };

  // 5) 逐边:每个驱动 × 它碰到的每个物质 → 聚合流量泛函(合并节点的多配方在此求和)
  const edges: EdgeResult[] = [];
  for (const d of g.drivers) {
    const coeffByMat = new Map<Mat, number[]>();
    const netRate = new Map<Mat, number>();
    d.recipes.forEach((r, ri) => {
      const idx = scaleIndex.get(`${d.id}#${ri}`)!;
      for (const [m, rate] of Object.entries(r.rates)) {
        if (!rate) continue;
        let c = coeffByMat.get(m);
        if (!c) { c = new Array<number>(nVars).fill(0); coeffByMat.set(m, c); }
        c[idx] += rate;
        netRate.set(m, (netRate.get(m) ?? 0) + rate);
      }
    });
    for (const [m, c] of coeffByMat) {
      const determined = isDetermined(c, sol.nullspace);
      const e: EdgeResult = {
        driver: d.id,
        material: m,
        dir: (netRate.get(m) ?? 0) >= 0 ? 'out' : 'in',
        value: Math.abs(dot(c, sol.particular)),
        determined,
      };
      // 欠定 → 算非负约束下该边流量的可行区间(t 空间 LP):c·x = offset + (c·N)·t
      if (!determined) {
        const offset = dot(c, sol.particular);
        const g2 = sol.nullspace.map((v) => dot(c, v));
        const rng = lpRangeFree(g2, Pscale, qscale);
        if (rng) e.range = magRange(offset + rng.min, offset + rng.max);
      }
      edges.push(e);
    }
  }

  // 规模 / 外部流(各自是单变量泛函)
  const unit = (i: number) => { const e = new Array<number>(nVars).fill(0); e[i] = 1; return e; };
  const scales: ScaleResult[] = [];
  for (const d of g.drivers) {
    d.recipes.forEach((r, ri) => {
      const i = scaleIndex.get(`${d.id}#${ri}`)!;
      scales.push({ driver: d.id, recipe: r.id, value: sol.particular[i], determined: isDetermined(unit(i), sol.nullspace) });
    });
  }
  const externals: ExternalResult[] = [];
  for (const bd of g.boundaries) {
    const i = extIndex.get(bd.material)!;
    externals.push({ material: bd.material, value: sol.particular[i], determined: isDetermined(unit(i), sol.nullspace), fixed: boundaryLimit(bd) != null });
  }

  // 确定系统里若解出负规模 → 物理不可行(建筑跑负台数),也算冲突
  if (sol.nullspace.length === 0 && scales.some((s) => s.value < -TOL)) {
    return { status: 'conflict', edges, scales, externals };
  }

  return { status: sol.nullspace.length === 0 ? 'determined' : 'underdetermined', edges, scales, externals };
}

// ============================================================================
// 新版 min/max 求解:
//   · maxImport 是输入上限，minExport 是输出下限；旧 fixedValue 仅作兼容。
//   · maximizeImport 先于边优先级与台数目标，严格最大化受限供给的实际利用率。
//   · 其后才处理边优先级，并最小化 discrete 驱动总台数(+ ε·其余,破并取最小)。
// ============================================================================
export interface SolveMinMaxOptions {
  /** 供反事实候选筛选使用：只返回最优点，不计算昂贵的最优面区间与 determined。 */
  fastProbe?: boolean;
  /**
   * 仅用于内部探测与对照测试。公开图和分量的最终结果均要求认证。
   */
  exactVerification?: boolean;
  /** 整数分支定界内部使用；约束的是一个离散驱动全部配方规模之和。 */
  driverBounds?: ReadonlyMap<string, DriverSearchBound>;
  /** 整数搜索对严格连续理想点的 L1 距离；来源优先级后、去处优先级前用于保护原链。 */
  driverReference?: ReadonlyMap<string, number>;
  /** 整数候选清理临时余量口时的反事实硬约束：各物质净外部输入不得超过当前值。 */
  externalImportCaps?: ReadonlyMap<Mat, number>;
  /** 整数余量收尾内部使用：先最大化已选末端断点的净输出。 */
  residualExportTargets?: ReadonlySet<Mat>;
  /** @deprecated 断点现在始终从建模开始剪开；保留旧调用参数兼容性。 */
  settleBalanceBreakpoints?: boolean;
}

/** Internal retry controls; never exposed as part of the product solver API. */
interface SolveMinMaxCoreOptions extends SolveMinMaxOptions {
  [SUPPLY_FACE]?: SupplyFace;
  [SOURCE_RECEIPTS]?: WeakMap<SolveResult, SourceReceipt>;
  [LEAF_RECEIPTS]?: WeakMap<SolveResult, LexicographicObjective>;
  [PROPOSAL_PROBE]?: WeakSet<SolveResult>;
  [INTEGER_REPLAY]?: IntegerReplay;
  [ROOT_IIS]?: RootDiagnosis;
  [ROOT_REPORT]?: RootReport;
  /** Recheck the same failed node without asking for user-facing ranges or IIS. */
  verifyProbe?: boolean;
  /** Exact rejection of the initial domain, before any objective locks. */
  onStrictInfeasible?: () => void;
  /** Inspect the original assembled constraints before any objective locks. */
  inspectActivityDomain?: (domain: ActivityDomain) => void;
  /** Only these temporary outlets may be omitted from the final display. */
  displaySpills?: ReadonlySet<Mat>;
  /**
   * Fixed-count row scaling is only a numeric preconditioner. If it makes the
   * floating Phase-1 reject an otherwise feasible graph, retry the same model
   * once with the original user equalities before reporting a conflict.
   */
  disableFixedCountConditioning?: boolean;
}

// 范围上界只封顶“尽量利用”的目标。欠定配方仍共享原来的真实收支。
// 线上次级范围失败时只允许使用同一份已验证主解中的实际流。
function fallbackSupplyTarget(flow: BreakpointSupplyFlow | undefined, complete: boolean): supplyKernel.SupplyDecision {
  if (!flow || flow.indeterminateReason === 'verification-incomplete') return { action: 'fail' };
  const numericFallback = flow.indeterminateReason === 'numeric-range-unavailable';
  if (numericFallback && !complete) return { action: 'fail' };
  const target = flow.determined ? flow.value : flow.range?.optimal?.max ?? flow.range?.max ?? (numericFallback ? flow.value : undefined);
  if (target == null || !Number.isFinite(target)) return { action: 'fail' };
  return target <= TOL ? { action: 'skip', numericFallback } : { action: 'use', target, numericFallback };
}

/**
 * 在整数搜索前按剪开的区域传递有限供给目标。每次仍在原来的共享守恒域中联合探测，
 * 只读取生产侧总量的已认证范围；绝不把某个配方代表值或自动台数变成用户固定值。
 * 迟到的独立供给会继续推进下游；带着自身来源的回流不能重新驱动其祖先区域。
 */
function prepareBreakpointSupplies(g: Graph, solveLayer: (graph: Graph) => SolveResult): Graph {
  if (g.breakpointSupplies != null) return g;
  const prepared: Graph = { ...g, breakpointSupplies: [] };
  const candidates = buildBreakpointCutPlan(g).layers.flat();
  if (!candidates.length) return prepared;
  const directions = new Map<Mat, Set<'input' | 'output'>>();
  for (const boundary of g.boundaries) {
    const limit = boundaryLimit(boundary);
    if (limit == null) continue;
    const role = supplyKernel.boundaryRole(boundary, limit) ?? legacyCalculation('linsolve.boundaryRole', () =>
      limit >= 0 && (boundary.maximizeImport || (boundary.penaltyIn ?? 0) < 0) ? 'supply'
        : boundary.minExport != null || limit < 0 ? 'demand' : 'none');
    if (role === 'none') continue;
    const ports = directions.get(boundary.material) ?? new Set<'input' | 'output'>();
    ports.add(role === 'supply' ? 'input' : 'output');
    directions.set(boundary.material, ports);
  }
  const marks = supplyKernel.sourceMarks(g.drivers, directions, grossMaterialRate);
  // A cut region with an original fixed count or explicit supply/demand already
  // has its own calculation target. Inheriting another region's utilization
  // objective would override that target (e.g. grow five hatches for one diner).
  // Keep the material conservation equations; only unanchored regions inherit
  // a new utilization objective. Inspect the whole region, not just the consumer
  // adjacent to the cut: its fixed diner can be several conversions downstream.
  const roots = new Map<readonly string[], boolean>();
  const anchored = (ids: readonly string[]) => {
    let known = roots.get(ids);
    if (known === undefined) {
      known = cutControl.activation(ids.map(id => marks.get(id) ?? 0), false) === 2;
      roots.set(ids, known);
    }
    return known;
  };
  const groups = candidates.flatMap((group) => {
    const recipients = group.recipients.filter(recipient => !anchored(recipient.regionDriverIds));
    return recipients.length ? [{ ...group, recipients }] : [];
  });
  if (!groups.length) return prepared;
  // 只有原始数量/供需条件，或别区传来的供给，才能激活向后的供给传播。
  // 容量本身不驱动，单纯被下游需求反推的产量也不是一份自主供给。
  const rootRegionIds = new Set(groups.filter(group => anchored(group.regionDriverIds))
    .map((group) => group.regionId));
  const numericFallbackIds = new Set<string>();
  // 每个接收区域至少包含一名消费者。上面已排除含用户锁定数量的整个区域，
  // 留下的消费者均未锁定或仅有临时计数，满足规划器默认的可变条件。
  const plan = planBreakpointSupplies<BreakpointSupplyGroup, BreakpointSupplyTarget>({
    groups,
    rootRegionIds,
    isCertainTarget: (target) => target.certain,
    targetSignature: (target) => JSON.stringify({ ...target, target: target.exactTarget ?? target.target }),
    maxProbeCalls: supplyKernel.probeLimit(groups.length)
      ?? legacyCalculation('linsolve.probeLimit', () => Math.min(256, Math.max(64, groups.length * 4))),
    probe: (queries, activeTargets) => {
      const queryGraph: Graph = { ...prepared, breakpointSupplies: activeTargets, breakpointSupplyQueries: queries };
      let result = solveLayer(queryGraph);
      const summarize = (candidate: SolveResult) => {
        // Match the first measurement for each requested id, independent of
        // probe output order. Missing and numerical rows are distinct.
        const flows = new Map<string, BreakpointSupplyFlow>();
        for (const flow of candidate.breakpointSupplyFlows ?? []) if (!flows.has(flow.id)) flows.set(flow.id, flow);
        const receipt = cutControl.projection(queries.map(group => {
          const flow = flows.get(group.id);
          return !flow || flow.indeterminateReason === 'verification-incomplete' ? 1
            : flow.indeterminateReason === 'numeric-range-unavailable' ? 2 : 0;
        }));
        return { ...receipt, flows };
      };
      let projection = summarize(result);
      const originalMissing = projection.missing;
      const conflict = result.status === 'conflict';
      const numeric = !conflict && projection.numeric;
      const basisIssue = !conflict && originalMissing > 0 && !numeric && !!result.verification?.issues.some((issue) =>
        ['primal-infeasible', 'singular-basis', 'negative-reduced-cost'].includes(issue.reason));
      if (supplyKernel.retryProjection(conflict, originalMissing, numeric, basisIssue)
        ?? legacyCalculation('linsolve.retryProjection', () => !conflict && originalMissing > 0 && (numeric || basisIssue))) {
        // 近退化顶点可能因变量次序留在未通过精确验证的基上。仅重排同一LP的变量
        // 做一次有界重试；不改约束/目标/供给，并只采用整体缺失投影更少的共同解。
        const retry = solveLayer({ ...queryGraph, drivers: [...queryGraph.drivers].reverse() });
        const retryConflict = retry.status === 'conflict';
        const proposed = retryConflict ? projection : summarize(retry);
        const missing = proposed.missing;
        if (supplyKernel.preferRetry(retryConflict, missing, originalMissing)
          ?? legacyCalculation('linsolve.preferRetry', () => !retryConflict && missing < originalMissing)) {
          result = retry;
          projection = proposed;
        }
      }
      const supplies: BreakpointSupplyTarget[] = [];
      const failedGroupIds: string[] = [];
      for (const group of queries) {
        const flow = projection.flows.get(group.id);
        const selected = supplyKernel.selectTarget(flow, result.verification?.complete === true, TOL)
          ?? legacyCalculation('linsolve.selectTarget', () => fallbackSupplyTarget(flow, result.verification?.complete === true));
        if (!flow || selected.action === 'fail') {
          numericFallbackIds.delete(group.id);
          failedGroupIds.push(group.id);
          continue;
        }
        const { numericFallback } = selected;
        if (numericFallback) numericFallbackIds.add(group.id);
        else numericFallbackIds.delete(group.id);
        if (selected.action === 'skip') continue;
        const { target } = selected;
        // 小分数保留认证来源以免26/3被舍入成一条近乎重合的约束。复杂来源若超出
        // 编码范围，target仍只定义浮点优化预算；实际分配同时受原生产表达式的硬约束，
        // 不能凭此把舍入差额变成实物，更不能覆盖用户输入的exactLimit。
        const exactTarget = !numericFallback && flow.exactValue
          && compileSourceBoundary(target, flow.exactValue) ? flow.exactValue : undefined;
        supplies.push({ ...group, target, certain: flow.determined, ...(exactTarget ? { exactTarget } : {}) });
      }
      return { targets: supplies, failedGroupIds };
    },
  });
  // The live list is in stable ID order. Reports follow physical group
  // order, so do not sort either list in order to combine them.
  const index = new Map(groups.map((group, i) => [group.id, i]));
  const flags = groups.map(() => 0);
  for (const target of plan.targets) flags[index.get(target.id)!] |= 1;
  for (const id of plan.failedGroupIds) flags[index.get(id)!] |= 2;
  for (const id of plan.pendingGroupIds) flags[index.get(id)!] |= 4;
  for (const id of numericFallbackIds) flags[index.get(id)!] |= 8;
  const { masks, complete } = cutControl.settle(flags);
  const numeric = groups.filter((_, i) => masks[i] & 4);
  return {
    ...prepared,
    breakpointSupplies: plan.targets.filter(target => masks[index.get(target.id)!] & 1),
    ...(!complete ? { breakpointSupplyFailures: groups.filter((_, i) => masks[i] & 2) } : {}),
    ...(numeric.length ? { breakpointSupplyNumericFallbacks: numeric } : {}),
  };
}

function withBreakpointSupplyVerification(g: Graph, result: SolveResult): SolveResult {
  const conflict = result.status === 'conflict';
  const failed = !!g.breakpointSupplyFailures?.length;
  const numeric = !!g.breakpointSupplyNumericFallbacks?.length;
  const state = supplyKernel.verificationState(conflict, failed, numeric)
    ?? legacyCalculation('linsolve.verificationState', () =>
      conflict ? 'unchanged' : failed ? 'failed' : numeric ? 'numeric' : 'unchanged');
  if (state === 'unchanged') return result;
  const fixedSingleRecipe = new Set(g.drivers.filter((driver) => driver.fixedCount != null
    && driver.fixedCountOrigin !== 'solver' && driver.recipes.length === 1).map((driver) => driver.id));
  if (state === 'numeric') {
    const pending = { determined: false, indeterminateReason: 'numeric-range-unavailable' as const };
    return {
      ...result,
      status: 'underdetermined',
      // Keep the jointly feasible primary answer visible, while making it
      // explicit that the conservative inter-region target is not a proven
      // optimum-face maximum. User-fixed single recipes remain source facts.
      scales: result.scales.map((scale) => fixedSingleRecipe.has(scale.driver) ? scale : {
        ...scale, ...pending, range: undefined,
      }),
      edges: result.edges.map((edge) => fixedSingleRecipe.has(edge.driver) ? edge : ({
        ...edge, ...pending, range: undefined,
        ...(edge.materialFlow ? { materialFlow: {
          input: { ...edge.materialFlow.input, ...pending, range: undefined },
          output: { ...edge.materialFlow.output, ...pending, range: undefined },
        } } : {}),
      })),
      externals: result.externals.map((external) => ({ ...external, ...pending, range: undefined })),
    };
  }
  const pending = { determined: false, indeterminateReason: 'verification-incomplete' as const };
  return {
    ...result,
    status: 'underdetermined',
    scales: result.scales.map((scale) => fixedSingleRecipe.has(scale.driver) ? scale : { ...scale, ...pending, range: undefined }),
    edges: result.edges.map((edge) => ({
      ...edge, ...pending, range: undefined,
      ...(edge.materialFlow ? { materialFlow: {
        input: { ...edge.materialFlow.input, ...pending, range: undefined },
        output: { ...edge.materialFlow.output, ...pending, range: undefined },
      } } : {}),
    })),
    externals: result.externals.map((external) => ({ ...external, ...pending, range: undefined })),
    verification: {
      complete: false,
      issues: [...result.verification?.issues ?? [], {
        reason: 'breakpoint-supply-unverified',
        driverIds: g.drivers.map((driver) => driver.id),
        materialIds: [...new Set(g.drivers.flatMap((driver) => driver.recipes.flatMap((recipe) => Object.keys(recipe.rates))))],
      }],
    },
  };
}

type VerificationIssues = NonNullable<SolveResult['verification']>['issues'];

function sourceMaterials(recipe: Recipe) {
  const materials = new Set(Object.keys(recipe.rates).filter(m => recipe.rates[m] !== 0));
  if (recipe.materialFlows) for (const [m, pair] of Object.entries(recipe.materialFlows))
    if (pair.input > 0 || pair.output > 0) materials.add(m);
  visitHiddenSources(recipe, material => materials.add(material));
  return [...materials];
}

function affectedRows(drivers: readonly DriverNode[], materials: Iterable<Mat>, reasons: readonly string[]) {
  const driverIds = drivers.map(driver => driver.id), materialIds = [...materials];
  return reasons.map(reason => ({ reason, driverIds, materialIds }));
}

function unverifiedRows(g: Graph, bMat: ReadonlyMap<Mat, number | undefined>,
  mats: ReadonlySet<Mat>, issue: string | VerificationIssues): SolveResult {
  const pending = () => ({ value: 0, determined: false, indeterminateReason: 'verification-incomplete' as const });
  const gross = new Set(g.boundaries.filter(b => b.balanceBreakpoint || b.surplusPolicy).map(b => b.material));
  for (const query of g.breakpointSupplyQueries ?? []) gross.add(query.material);
  return {
    status: 'underdetermined',
    scales: g.drivers.flatMap(driver => driver.recipes.map(recipe => ({
      driver: driver.id, recipe: recipe.id, ...pending(),
    }))),
    edges: g.drivers.flatMap(driver => [...new Set(driver.recipes.flatMap(sourceMaterials))].map(material => ({
        driver: driver.id, material,
        dir: driver.recipes.reduce((sum, recipe) => sum + (recipe.rates[material] ?? 0), 0) < 0 ? 'in' as const : 'out' as const,
        ...pending(),
        ...(gross.has(material) ? { materialFlow: { input: pending(), output: pending() } } : {}),
      }))),
    externals: [...bMat].map(([material, value]) => ({ material, fixed: value != null, ...pending() })),
    ...(g.breakpointSupplyQueries ? {
      breakpointSupplyFlows: g.breakpointSupplyQueries.map(({ id }) => ({ id, ...pending() })),
    } : {}),
    verification: { complete: false, issues: typeof issue === 'string' ? affectedRows(g.drivers, mats, [issue]) : issue },
  };
}

// A decimal entered by the user and a legacy number can have identical
// binary64 fields. The missing decimal proof must travel with this graph
// through partitioning and must be checked before any breakpoint probe.
function missingSourceReasons(g: Graph) {
  if (!rattleOnly) return;
  const boundary = g.boundaries.some(b => b.authoredLimit && !b.exactLimit && boundaryLimit(b) != null);
  const balance = missingBalanceSource(g);
  if (boundary) return balance ? ['source-boundary-unverified', balance] : ['source-boundary-unverified'];
  if (balance) return [balance];
}

function missingBalanceSource(g: Graph) {
  // A numeric probe, a legacy pin or a hard fixed quantity can bypass
  // the compiled row. Check the original recipe and count signs first.
  const invalidSource = (value: number, source?: SourceRational) => {
    if (source == null) return false;
    const n = rationalParts(source)?.numerator;
    return n == null || Math.sign(value) !== (n < 0n ? -1 : n > 0n ? 1 : 0);
  };
  for (const d of g.drivers) {
    if (d.fixedCount != null && d.fixedCountOrigin !== 'solver'
        && (d.sourceCountUnavailable || invalidSource(d.fixedCount, d.exactFixedCount)))
      return 'source-balance-unverified';
    for (const r of d.recipes) {
      if (r.sourceRateUnavailable || (r.requiresExactRates
          && Object.keys(r.rates).some(m => r.rates[m] !== 0 && r.exactRates?.[m] == null)))
        return 'source-balance-unverified';
      if (r.exactRates) for (const m of Object.keys(r.exactRates)) {
        if (invalidSource(r.rates[m] ?? 0, r.exactRates[m])) return 'source-balance-unverified';
      }
    }
  }
}

function pendingSources(g: Graph, reasons: string[]) {
  const limits = new Map(g.boundaries.map(b => [b.material, boundaryLimit(b)] as const));
  const materials = new Set(limits.keys());
  for (const d of g.drivers) for (const r of d.recipes)
    for (const m of sourceMaterials(r)) materials.add(m);
  for (const row of g.breakpointSupplyQueries ?? []) materials.add(row.material);
  return unverifiedRows(g, limits, materials, affectedRows(g.drivers, materials, reasons));
}

// Direct callers can submit several independent groups at once. A
// breakpoint query or lock depends on every named region, even before
// the usual layer planner runs. Keep those incidences in the partition.
function sourceIncidences(g: Graph) {
  const extra: AdditionalLinearIncidence[] = [];
  for (const rows of [g.breakpointSupplies, g.breakpointSupplyQueries,
    g.breakpointSupplyFailures, g.breakpointSupplyNumericFallbacks]) {
    for (const group of rows ?? []) {
      const link = (driverId: string) => extra.push({ driverId, material: group.material });
      group.regionDriverIds.forEach(link);
      group.producerDriverIds.forEach(link);
      for (const target of group.recipients) {
        target.regionDriverIds.forEach(link);
        target.consumerDriverIds.forEach(link);
      }
    }
  }
  return extra;
}

function missingSource(g: Graph, solveReady: (subgraph: Graph) => SolveResult): SolveResult | undefined {
  const reasons = missingSourceReasons(g);
  if (!reasons) return;
  const parts = tryPartitionLinearGraph(g, sourceIncidences(g));
  if (!parts || parts.length < 2) return pendingSources(g, reasons);
  const blockedDrivers = new Set<string>(), blockedMaterials = new Set<Mat>();
  const issues: VerificationIssues = [];
  for (const part of parts) {
    const defects = missingSourceReasons(part.graph);
    if (!defects) continue;
    issues.push(...affectedRows(part.graph.drivers, part.materials, defects));
    for (const id of part.driverIds) blockedDrivers.add(id);
    for (const m of part.materials) blockedMaterials.add(m);
  }
  function select(blocked: boolean): Graph {
    const keep = (material: Mat) => blockedMaterials.has(material) === blocked;
    const group = (row: BreakpointSupplyGroup) => keep(row.material);
    return {
      drivers: g.drivers.filter(d => blockedDrivers.has(d.id) === blocked),
      boundaries: g.boundaries.filter(b => keep(b.material)),
      strictClosedMaterials: g.strictClosedMaterials?.filter(keep),
      mustProcessMaterials: g.mustProcessMaterials?.filter(keep),
      breakpointSupplies: g.breakpointSupplies?.filter(group),
      breakpointSupplyQueries: g.breakpointSupplyQueries?.filter(group),
      breakpointSupplyFailures: g.breakpointSupplyFailures?.filter(group),
      breakpointSupplyNumericFallbacks: g.breakpointSupplyNumericFallbacks?.filter(group),
    };
  }
  const healthy = select(false);
  if (!issues.length || missingSourceReasons(healthy)) return pendingSources(g, reasons);
  const blocked = select(true);
  const limits = new Map(blocked.boundaries.map(b => [b.material, boundaryLimit(b)] as const));
  const pending = unverifiedRows(blocked, limits, blockedMaterials, issues);
  if (!healthy.drivers.length && !healthy.boundaries.length) return pending;

  // Solve the remainder in its original order with a single budget.
  // Never give each surviving group a fresh integer allowance.
  const known = solveReady(healthy);
  const driverOrder = new Map(g.drivers.map((d, i) => [d.id, i]));
  const materialOrder = new Map(g.boundaries.map((b, i) => [b.material, i]));
  const queryOrder = new Map(g.breakpointSupplyQueries?.map((q, i) => [q.id, i]));
  const byDriver = (x: {driver: string}, y: {driver: string}) =>
    (driverOrder.get(x.driver) ?? driverOrder.size) - (driverOrder.get(y.driver) ?? driverOrder.size);
  return {
    ...known,
    status: known.status === 'conflict' ? 'conflict' : 'underdetermined',
    scales: [...known.scales, ...pending.scales].sort(byDriver),
    edges: [...known.edges, ...pending.edges].sort(byDriver),
    externals: [...known.externals, ...pending.externals].sort((x, y) =>
      (materialOrder.get(x.material) ?? materialOrder.size) - (materialOrder.get(y.material) ?? materialOrder.size)),
    ...(g.breakpointSupplyQueries ? {
      breakpointSupplyFlows: [...(known.breakpointSupplyFlows ?? []), ...(pending.breakpointSupplyFlows ?? [])]
        .sort((x, y) => (queryOrder.get(x.id) ?? queryOrder.size) - (queryOrder.get(y.id) ?? queryOrder.size)),
    } : {}),
    verification: { complete: false, issues: [...(known.verification?.issues ?? []), ...issues] },
  };
}

export function solveMinMax(g: Graph, options: SolveMinMaxOptions = {}): SolveResult {
  const missing = missingSource(g, graph => solveMinMax(graph, options));
  if (missing) return missing;
  const prepared = prepareBreakpointSupplies(g, (graph) => solveMinMaxCore(graph, {
    exactVerification: options.exactVerification,
  }));
  const base = withBreakpointSupplyVerification(prepared, solveMinMaxCore(prepared, options));
  if (options.fastProbe) return base;
  return withMaterialSurplusBalances(prepared, base);
}

// A positive input limit x<=T permits x<0 when a cut can export. Its
// utilization is max(0,x/T), the larger of zero and its signed ratio.
// The total is the maximum over subsets on the SAME hard domain.
// The minimum is either zero or the usual fair LP with all ratios >= u.
// A rejection of just the latter LP cannot diagnose a hard conflict.
function solveSupplyFaces(
  optional: Mat[], excluded: Mat[], multiple: boolean, options: SolveMinMaxCoreOptions,
  run: (options: SolveMinMaxCoreOptions) => SolveResult,
  pending: () => SolveResult,
): SolveResult {
  if (options.inspectActivityDomain) {
    return run({ ...options, [SUPPLY_FACE]: { fair: false, omitted: new Set() } });
  }
  let winner: SolveResult | undefined, price: LexicographicObjective | undefined;
  let values: SupplyValues | undefined;
  let winnerProof = false;
  let hadIssue = false;
  const proof = options[INTEGER_REPLAY];
  for (let step = 0; ; step++) {
    const plan = supplyKernel.supplyBranches(optional.length, excluded.length > 0, multiple, step);
    if (!plan || plan.kind === 'limit') return pending();
    if (plan.kind === 'end') break;
    const fair = plan.kind === 'fair';
    const omitted = new Set(excluded);
    if (!fair) optional.forEach((m, index) => {
      if (!(plan.mask & (1 << index))) omitted.add(m);
    });

    // Only the unrestricted subset can publish a hard conflict or finish
    // the root diagnosis. Only the winner may prove a proposed integer.
    const replay: IntegerReplay | undefined = proof && { counts: proof.counts };
    const face: SupplyFace = { fair, omitted };
    // Every competing branch needs the same precision. A fast LP proposal
    // on just one sign cannot close an integer box or break a face tie.
    const candidate = run({
      ...options, [SUPPLY_FACE]: face, [ROOT_REPORT]: undefined,
      exactVerification: true, fastProbe: false, verifyProbe: !!(options.fastProbe || options.verifyProbe),
      [ROOT_IIS]: fair ? undefined : options[ROOT_IIS],
      [INTEGER_REPLAY]: replay,
      onStrictInfeasible: fair ? undefined : options.onStrictInfeasible,
    });
    if (candidate.status === 'conflict') {
      if (!fair) return winner ? pending() : candidate;
      continue;
    }
    const objective = (candidate as SolveResultWithObjective)[LEXICOGRAPHIC_OBJECTIVE];
    if (candidate.verification?.issues.some(issue =>
        issue.reason === 'source-boundary-unverified' || issue.reason === 'source-balance-unverified')) {
      return candidate;
    }
    if (!objective || candidate.verification?.complete === false) {
      // Never certify a winner by ignoring an unverified alternative.
      hadIssue = true;
      continue;
    }
    let order: number | undefined;
    if (face.values && values) order = supplyPriceOrder(face.values, values);
    else if (face.values && !price) {
      if (supplyPriceOrder(face.values, face.values) === 0) order = -1;
    } else if (!rattleOnly) order = price ? supplyFaceOrder(objective, price) : -1;
    if (order === undefined) return pending();
    if (order < 0) {
      winner = candidate;
      price = objective;
      values = face.values;
      winnerProof = replay?.proved === candidate;
    } else if (order === 0 && winner && !options.fastProbe && !options.verifyProbe
        && !mergeSupplyFaces(winner, candidate)) {
      return pending();
    }
  }
  if (!winner || hadIssue) return pending();
  if (winnerProof && proof) proof.proved = winner;
  return winner;
}

function solveMinMaxCore(g: Graph, options: SolveMinMaxCoreOptions = {}, recipeIndex?: RecipeIndex,
  previousFailures = 0): SolveResult {
  assertStrictClosedMaterials(g);
  const EPS = 1e-6;          // 目标里 ε 破并
  const DET = 1e-5;          // 区间小于此 → 视为确定
  // lpMin 的入基判据使用绝对容差；严格词典序目标整体放大不改变数学最优面，
  // 但能避免 5e-8 量级的真实供给利用率差被当成“同目标”而交给后序目标。
  const STRICT_LEX_SCALE = 1e4;
  // A fixed supply uses the ordinary dynamic spill search. Its final LP
  // must check the same written decimals even if no native probe runs.
  // A legacy pin can be smaller than a floating range tolerance or too
  // large to scale the objective without overflowing.
  // Request a certificate in that case, including on integer finalists.
  // This threshold selects a proof path. It never changes a written limit.
  const needsCertificate = (v: number | undefined) => v != null &&
    locks.control.sensitive(v, DET, Number.MAX_VALUE / STRICT_LEX_SCALE);
  // Even an integral floating hint can hide a different authored rational.
  // Recheck declared limits, counts and catalog splits in both backends.
  // An internal verification probe must assemble the original equations,
  // even if its caller was using the numeric projection for display.
  const requested = !options.verifyProbe && options.exactVerification === false && !options.fastProbe && (
    g.boundaries.some(b => b.exactLimit != null || needsCertificate(boundaryLimit(b)))
    || g.drivers.some(d => (d.fixedCountOrigin !== 'solver' &&
      (d.exactFixedCount != null || needsCertificate(d.fixedCount))) || d.recipes.some(r => r.phaseOutputs?.length))
  );
  const { requireExactVerification, certifyOptimalFace, auditFloating } = locks.control.mode(
    !!options.verifyProbe, options.exactVerification !== false, !!options.fastProbe, requested);
  let needsSourceReplay = false, projectedBalance = false;
  const scaleIdx = new Map<string, number>();
  let nScale = 0;
  for (const d of g.drivers) d.recipes.forEach((_, ri) => scaleIdx.set(`${d.id}#${ri}`, nScale++));
  // 边界物质 → 带符号单向界(undefined=自由开口/缓冲);去重(同物质同一外部流)。
  // bPen/bPenIn=外排/进口的目标权重(默认 EPS)。
  const bMat = new Map<Mat, number | undefined>();
  const bExact = new Map<Mat, SourceRational>();
  const authoredLimits = new Set<Mat>();
  const bPen = new Map<Mat, number>();
  const bPenIn = new Map<Mat, number>();
  const bPriIn = new Map<Mat, number>();
  const bPriOut = new Map<Mat, number>();
  const maximizeImports = new Map<Mat, number>();
  const exportOnly = new Set<Mat>(); // 只排不进:进口 extP 硬钉 0 → 缺口即不可行(物流取>送=硬冲突)
  const importOnly = new Set<Mat>(); // 只进不排:外排 extN 硬钉 0 → 盈余即不可行(外部输入方向反了=硬冲突)
  const exportOnlyOrigin = new Map<Mat, 'user' | 'model' | 'solver'>();
  const importOnlyOrigin = new Map<Mat, 'user' | 'model' | 'solver'>();
  const settledBreakpointMats = new Set<Mat>();
  const surplusPolicies = new Map(g.boundaries.flatMap((boundary) => boundary.surplusPolicy
    ? [[boundary.material, boundary.surplusPolicy] as const] : []));
  for (const bd of g.boundaries) if (!bMat.has(bd.material)) {
    const fixedValue = boundaryLimit(bd);
    bMat.set(bd.material, fixedValue);
    if (fixedValue != null && bd.exactLimit) bExact.set(bd.material, bd.exactLimit);
    if (bd.authoredLimit) authoredLimits.add(bd.material);
    bPen.set(bd.material, bd.surplusPolicy ? 0 : bd.penalty ?? EPS);
    bPenIn.set(bd.material, bd.penaltyIn ?? (bd.surplusPolicy ? EPS : bd.penalty ?? EPS));
    bPriIn.set(bd.material, bd.importPriority ?? bd.priority ?? 5);
    bPriOut.set(bd.material, bd.exportPriority ?? bd.priority ?? 5);
    if (bd.balanceBreakpoint && !bd.surplusPolicy) settledBreakpointMats.add(bd.material);
    // Only an explicitly maximized input can join this LP. The integer
    // branch preference inferred from a negative penalty stays separate.
    if (bd.maximizeImport && fixedValue != null
        && supplyKernel.supplyClass(bd.surplusPolicy === 'hold',true,0,fixedValue,TOL) === 2) {
      maximizeImports.set(bd.material, fixedValue);
    }
    if (bd.exportOnly) {
      exportOnly.add(bd.material);
      exportOnlyOrigin.set(bd.material, bd.directionOrigin ?? 'user');
    }
    if (bd.importOnly && bd.surplusPolicy !== 'hold') {
      importOnly.add(bd.material);
      importOnlyOrigin.set(bd.material, bd.directionOrigin ?? 'user');
    }
  }
  const mats = new Set<Mat>();
  for (const d of g.drivers) for (const r of d.recipes) for (const m of Object.keys(r.rates)) mats.add(m);
  for (const m of bMat.keys()) mats.add(m);
  // A legacy pin retained only its converted g/s number. Do not combine that
  // encoding with newly replayed unit fractions along the same continuous chain.
  // Decide the encoding before every LP pass from the original graph/settings,
  // never from a successful solve or a temporary integer-search pin.
  const sourceLimits = new Map<Mat, SourceBoundaryEncoding | { kind: 'wide'; value: SourceRational }>();
  for (const [material, value] of bMat) {
    const originalSource = bExact.get(material);
    if (value == null || !originalSource) continue;
    const source = compileSourceBoundary(value, originalSource);
    if (source) sourceLimits.set(material, source);
    else if ((flowKernelEnabled || requireExactVerification)
      && canReplayLimit(value,originalSource,authoredLimits.has(material))) {
      // A long decimal may not fit a scaled tableau or a short sum of dyadics.
      // Carry its original fraction into both the cap and the fair-use row.
      sourceLimits.set(material, { kind: 'wide', value: originalSource });
    }
  }
  const legacyFlowMaterials = legacyBoundaryFlowMaterials(g, new Set(
    [...bMat].filter(([material, value]) => value != null && !bExact.has(material))
      .map(([material]) => material),
  ));
  const demandedOutputMats = new Set([...bMat.entries()].filter(([, fv]) => fv != null && fv < 0).map(([m]) => m));
  const materialFlowRate = (recipe: Recipe, material: Mat, direction: 'input' | 'output'): number => {
    return grossMaterialRate(recipe, material, direction, settledBreakpointMats.has(material) || surplusPolicies.has(material));
  };
  const breakpointSupplies = g.breakpointSupplies ?? [];
  const breakpointTargets = new Map<Mat, { target: number; certain: boolean; exactTarget?: SourceRational }>();
  const breakpointBudgetSources = new Map<string, SourceBoundaryEncoding>();
  for (const supply of breakpointSupplies) {
    const previous = breakpointTargets.get(supply.material);
    const exactTarget = supply.exactTarget ?? rationalFromNumber(supply.target);
    const exactTotal = previous
      ? previous.exactTarget && exactTarget && addRational(previous.exactTarget, exactTarget)
      : exactTarget;
    breakpointTargets.set(supply.material, {
      target: postCost(posting.sum, previous?.target ?? 0, supply.target),
      certain: (previous?.certain ?? true) && supply.certain,
      ...(exactTotal ? { exactTarget: exactTotal } : {}),
    });
    const encoding = exactTarget && compileSourceBoundary(supply.target, exactTarget);
    if (encoding) breakpointBudgetSources.set(supply.id, encoding);
  }
  const breakpointFairSources = new Map<Mat, SourceBoundaryEncoding>();
  for (const [material, target] of breakpointTargets) {
    const encoding = target.exactTarget && compileSourceBoundary(target.target, target.exactTarget);
    if (encoding) breakpointFairSources.set(material, encoding);
  }

  const supplyFace = options[SUPPLY_FACE];
  if (!supplyFace && maximizeImports.size) {
    const optional: Mat[] = [];
    const excluded: Mat[] = [];
    for (const m of maximizeImports.keys()) {
      // Material balance sums nonnegative recipe scales. A rounded zero
      // can still have a nonzero signed source coefficient.
      let supply = false, demand = false;
      for (const driver of g.drivers) for (const recipe of driver.recipes) {
        const rate = recipe.rates[m] ?? 0;
        supply ||= rate > 0;
        demand ||= rate < 0;
        const source = recipe.exactRates?.[m]?.numerator;
        if (source && source !== '0') {
          supply ||= !source.startsWith('-');
          demand ||= source.startsWith('-');
        }
      }
      const role = supplyKernel.portFace(importOnly.has(m), exportOnly.has(m), supply, demand);
      if (role === 'omit') excluded.push(m);
      else if (role === 'split') optional.push(m);
    }
    if (optional.length || excluded.length) {
      const multiple = maximizeImports.size > 1 || [...breakpointTargets.values()].some(target => target.certain);
      return solveSupplyFaces(optional, excluded, multiple, options,
        branch => solveMinMaxCore(g, branch, recipeIndex, previousFailures),
        () => unverifiedRows(g, bMat, mats, 'supply-optimization-incomplete'));
    }
  }

  // 同一物料内，按最高优先级与当前优先级的差乘实际流量。
  // 来源与去处各自锁定最优值，最后一层只比较仍可自由选择的成本。
  // The final compatibility score uses 1/50. The two independent stages
  // use a common power of two instead. Rounding 4 * 0.02 * 22.5 but
  // exactly representing 4 * 0.02 * 500 would give equal flows different
  // priorities. Only the entire stage may be scaled by a positive factor.
  type PriorityCost = { main: number; stage: number; exact?: SourceRational; material?: Mat };
  const strictPrice = certifyOptimalFace || isCanvasTrial();
  let replayPrice = false;
  const stageWeight = (recipe: Recipe, m: Mat) => {
    if (!strictPrice || !recipe.exactRates?.[m]) return;
    if (legacyFlowMaterials.has(m) && !recipe.phaseOutputs?.includes(m)) return;
    if ((settledBreakpointMats.has(m) || surplusPolicies.has(m)) && !netIdentifiesPort(recipe, m)) return;
    const rate = recipe.exactRates[m];
    return recipe.rates[m] < 0 ? negateRational(rate) : rate;
  };
  const sourceScalePen = new Map<string, PriorityCost>();
  const sinkScalePen = new Map<string, PriorityCost>();
  const importPen = new Map<Mat, PriorityCost>();
  const exportPen = new Map<Mat, PriorityCost>();
  type Member = { kind: 'scale'; net: boolean; key: string; exact?: SourceRational; weight: number; pri: number } | { kind: 'ext'; weight: number; pri: number };
  // 组内相对惩罚:maxP 边 0 惩罚(先满足),低优先边按 (maxP−p)·PRI·flow 罚。ext 的惩罚记到 extDst[m]。
  // 外部口还与默认内部优先级 5 比较：即使管线只有 withdraw、当前 poolKey 上没有 deposit，
  // 优先级 1 的外补也仍是最后手段，并可经守恒方程推动另一物质上的本地产者。
  const applyGroup = (
    members: Member[],
    scaleDst: Map<string, PriorityCost>,
    extDst: Map<Mat, PriorityCost>,
    m: Mat,
    baseline?: number,
  ) => {
    if (members.length === 0) return;
    const maxP = priorityAnchor(members, baseline);
    for (const s of members) {
      const dest = s.kind === 'scale' ? scaleDst : extDst;
      const key = s.kind === 'scale' ? s.key : m;
      const previous = dest.get(key);
      const charge = priorityCharge(maxP, s.pri, s.weight, previous?.main ?? 0, previous?.stage ?? 0);
      if (charge.code === 0) continue;
      if (charge.code === 2) replayPrice = true;
      // External ports have unit weight and occur once per material.
      const unit = strictPrice && s.kind === 'scale' && rationalFromNumber(charge.unit);
      const weight = unit && (s.exact ?? rationalFromNumber(s.weight));
      const term = unit && weight && multiplyRational(unit, weight);
      const exact = term && previous ? previous.exact && addRational(previous.exact, term) : term || undefined;
      dest.set(key, {
        exact,
        material: previous?.material ?? (s.kind === 'scale' && s.net ? m : undefined),
        main: charge.main,
        stage: charge.stage,
      });
    }
  };
  const visitPriority = materialVisitor(g, recipeIndex);
  for (const m of mats) {
    const fv = bMat.get(m);
    // 源组:m 的产者(rate>0)+ 进口口(可进口:自由缓冲 / 输入型 pin)。Boundary.priority = 进口侧优先级。
    const srcs: Member[] = [];
    // 成员优先级:**配方级 r.priority 优先**(同驱动多配方溢出,如脱盐器/多食物小动物),否则回退 driver 的 edgePriority,再否则默认 5。
    visitPriority(m, (d, r, ri) => {
      const rate = materialFlowRate(r, m, 'output');
      if (rate > 0) srcs.push({ kind: 'scale', key: `${d.id}#${ri}`, net: !!r.rates[m], exact: stageWeight(r, m), weight: rate, pri: r.priority ?? d.edgePriority?.[m] ?? 5 });
    });
    const hasImport = bMat.has(m) && !exportOnly.has(m) && (fv == null || fv > 0);
    if (hasImport) srcs.push({ kind: 'ext', weight: 1, pri: bPriIn.get(m) ?? 5 });
    // 断点生产侧是普通输出端；消费侧收到的 gross 输入是内部交接，不作为免费的外部来源。
    // 只有原边界已允许的净进口继续参与来源竞争，保留外补的低优先级。
    applyGroup(srcs, sourceScalePen, importPen, m, hasImport || settledBreakpointMats.has(m) ? 5 : undefined);
    // 汇组:m 的耗者(rate<0)+ 外排口(可外排:自由缓冲 / 输出型 pin)竞争盈余去向。
    // solveIntMinMax 给内部盈余软排放口 priority=1,显式放在图上的消费者默认 5 → 先喂消费者,剩余再外排。
    // 若消费者的同一配方已经在产出固定需求物,则它由输出需求决定,不再为了吃中间盈余额外放大。
    const sinks: Member[] = [];
    visitPriority(m, (d, r, ri) => {
      const rate = materialFlowRate(r, m, 'input');
      if (!(rate > 0)) return;
      const explicitPri = r.priority ?? d.edgePriority?.[m];
      const producesDemandedOutput = Object.entries(r.rates).some(([om, ov]) => ov > 0 && demandedOutputMats.has(om));
      sinks.push({ kind: 'scale', key: `${d.id}#${ri}`, net: !!r.rates[m], exact: stageWeight(r, m), weight: rate, pri: explicitPri ?? (producesDemandedOutput ? 1 : 5) });
    });
    const hasExport = bMat.has(m) && !importOnly.has(m) && (fv == null || fv < 0);
    if (hasExport && !settledBreakpointMats.has(m)) sinks.push({ kind: 'ext', weight: 1, pri: bPriOut.get(m) ?? 5 });
    // 建模时把生产与消费分在断点两侧：净盈余不再与消费者争优先级，否则会反向
    // 缩小连续产者来压平断点净额。消费侧仍使用普通开口的默认优先级基线。
    const exportBaseline = settledBreakpointMats.has(m)
      || (hasExport && exportOnlyOrigin.get(m) !== 'solver') ? 5 : undefined;
    // Keeping stock is a valid choice. A legacy preference for internal sinks
    // must not make this newly authorized stock drive more production.
    if (surplusPolicies.get(m) !== 'hold') applyGroup(sinks, sinkScalePen, exportPen, m, exportBaseline);
  }

  // 按「启用哪些 pin / 哪些钉死台数」装配 LP(IIS 删除过滤时复用)。变量:scales、每边界 extP/extN、每启用 pin 的 slack。
  type LP = {
    A: number[][];
    b: number[];
    c: number[];
    N: number;
    extP: Map<Mat, number>;
    extN: Map<Mat, number>;
    stageTerms: Map<PriorityCost, number>;
    copies: { id: number; from: number[]; scale: number; fees: Map<Map<string,PriorityCost>, number> }[];
    referencePositive: Map<string, number>;
    referenceNegative: Map<string, number>;
    minUtilization?: number;
    supplyCost?: SupplyCost;
    breakpointAllocations: { index: number; supply: BreakpointSupplyTarget; regionId: string; consumerDriverIds: string[] }[];
    candidateOnlyRows: Set<number>;
    conflictRows: () => Map<string, number[]>[];
    unresolvedCounts: Set<string>;
    unresolvedBalanceVariables: Set<number>;
  };
  const driverById = new Map(g.drivers.map((d) => [d.id, d] as const));
  const sumRow = (id: string, N: number) => { const row = new Array<number>(N).fill(0); driverById.get(id)!.recipes.forEach((_, ri) => { row[scaleIdx.get(`${id}#${ri}`)!] = 1; }); return row; };
  // A face may optimize only a subset of the signed imports. All faces
  // must still be priced in the same units. Compile the ratios as fractions
  // before solving (e.g. 3/3 must tie 1/1 even within a single face).
  type SupplyCost = {
    display: number[];
    terms: Map<number, SourceRational>;
    stage: number[];
    balance?: number[];
  };
  function signedSupplyCost(size: number, positive: Map<Mat, number>, negative: Map<Mat, number>,
    allocations: LP['breakpointAllocations'], face: SupplyFace): SupplyCost | undefined {
    const terms = new Map<number, SourceRational>();
    const scale = rationalFromNumber(STRICT_LEX_SCALE);
    const display = new Array<number>(size).fill(0);
    const add = (index: number, factor: number, target: SourceRational | undefined, rate?: SourceRational) => {
      const value = rate ?? rationalFromNumber(factor);
      const weighted = value && scale && multiplyRational(scale, value);
      const ratio = weighted && target && divideRational(weighted, target);
      const old = terms.get(index);
      const sum = old && ratio ? addRational(old, ratio) : ratio;
      const hint = sum && mixedApproximation(sum);
      if (!sum || hint == null || !Number.isFinite(hint)) return false;
      terms.set(index, sum);
      display[index] = hint;
      return true;
    };
    for (const [m, limit] of maximizeImports) {
      if (face.omitted.has(m)) continue;
      // Unsupported original limits are reported separately by the source
      // check. A bad denominator must not hide its more specific diagnosis.
      const target = sourceLimits.has(m) ? bExact.get(m) : rationalFromNumber(limit);
      if (!add(positive.get(m)!, -1, target) || !add(negative.get(m)!, 1, target)) return;
    }
    for (const {index, supply} of allocations) {
      if (!add(index, -1, breakpointTargets.get(supply.material)?.exactTarget)) return;
    }
    for (const supply of breakpointSupplies) if (!supply.certain) {
      const m = supply.material, target = breakpointTargets.get(m)?.exactTarget;
      for (const driverId of supply.producerDriverIds) {
        const recipes = driverById.get(driverId)?.recipes ?? [];
        for (const [i, recipe] of recipes.entries()) {
          const rate = grossMaterialRate(recipe, m, 'output');
          if (!rate) continue;
          const exact = netIdentifiesPort(recipe, m) ? recipe.exactRates?.[m] : undefined;
          if (!add(scaleIdx.get(`${driverId}#${i}`)!, rate, target, exact)) return;
        }
      }
    }
    const compiled = compileSourceBalance(display, terms);
    if (!compiled) return;
    if (compiled.kind !== 'wide') {
      return {display, terms, stage: compiled.kind === 'direct' ? compiled.row : display};
    }
    // For wide ratios introduce a free signed value p-n = c·x. This does
    // not constrain x. The LP optimizes p-n with a unit cost, while the
    // original equation carries the exact coefficients into verification.
    const balance = [...display, -1, 1];
    const lifted = compileSourceBalance(balance, terms);
    if (!lifted || lifted.kind === 'numeric') return;
    if (lifted.kind === 'wide') attachSourceBalance(balance, lifted.coefficients);
    const stage = new Array<number>(size).fill(0);
    stage.push(1, -1);
    display.push(0, 0);
    return {display, terms, stage, balance: lifted.kind === 'direct' ? lifted.row : balance};
  }
  const assemble = (
    pins: Set<Mat>,
    counts: Set<string>,
    caps: Set<string>,
    exports: Set<Mat> = exportOnly,
    imports: Set<Mat> = importOnly,
  ): LP => {
    let nVar = nScale;
    const extP = new Map<Mat, number>(), extN = new Map<Mat, number>(), slackIdx = new Map<Mat, number>(), capSlack = new Map<string, number>();
    const externalImportCapSlack = new Map<Mat, number>();
    const searchLowerSlack = new Map<string, number>(), searchUpperSlack = new Map<string, number>();
    const referencePositive = new Map<string, number>(), referenceNegative = new Map<string, number>();
    for (const m of bMat.keys()) { extP.set(m, nVar++); extN.set(m, nVar++); }
    for (const m of pins) slackIdx.set(m, nVar++);
    for (const id of caps) capSlack.set(id, nVar++);
    for (const [id, bound] of options.driverBounds ?? []) {
      if (!driverById.has(id)) continue;
      if (bound.min != null) searchLowerSlack.set(id, nVar++);
      if (bound.max != null) searchUpperSlack.set(id, nVar++);
    }
    for (const [id] of options.driverReference ?? []) if (driverById.has(id)) {
      referencePositive.set(id, nVar++);
      referenceNegative.set(id, nVar++);
    }
    for (const [material] of options.externalImportCaps ?? []) if (extP.has(material)) {
      externalImportCapSlack.set(material, nVar++);
    }
    const activeSupplyTargets = [...maximizeImports].filter(([m]) => pins.has(m));
    // 每份外区供给只分配一次；同一个接收区的总分配也不能超过它的实际消费。
    // 辅助流量只是优化记账，取零总是可行，不会增加实物或收紧原来的物料可行域。
    const breakpointAllocations: LP['breakpointAllocations'] = [];
    const breakpointBudgetSlack = new Map<string, number>();
    const breakpointProductionSlack = new Map<string, number>();
    const breakpointConsumptionSlack = new Map<string, { index: number; material: Mat; consumerDriverIds: string[] }>();
    const consumerKey = (material: Mat, regionId: string) => JSON.stringify([material, regionId]);
    for (const supply of breakpointSupplies) {
      breakpointBudgetSlack.set(supply.id, nVar++);
      breakpointProductionSlack.set(supply.id, nVar++);
      for (const recipient of supply.recipients) {
        breakpointAllocations.push({ index: nVar++, supply, ...recipient });
        const key = consumerKey(supply.material, recipient.regionId);
        if (!breakpointConsumptionSlack.has(key)) breakpointConsumptionSlack.set(key, {
          index: nVar++, material: supply.material, consumerDriverIds: recipient.consumerDriverIds,
        });
      }
    }
    // 多个固定供给先做 max-min 公平，再最大化总利用率，避免不同量纲或数值较大的资源吞掉目标。
    // 欠定配方的每种产物不是独立固定供给；把它们纳入公平目标会把 A+B=10 错锁成 5/5。
    const fairBreakpointTargets = [...breakpointTargets].filter(([, supply]) => supply.certain);
    const minUtilization = supplyFace?.fair !== false && activeSupplyTargets.length + fairBreakpointTargets.length > 1
      ? nVar++ : undefined;
    const utilizationSlack = new Map<Mat, number>();
    if (minUtilization != null) for (const [m] of activeSupplyTargets) utilizationSlack.set(m, nVar++);
    const breakpointUtilizationSlack = new Map<Mat, number>();
    if (minUtilization != null) for (const [m] of fairBreakpointTargets) breakpointUtilizationSlack.set(m, nVar++);
    // A decimal input multiplied by its native unit fraction need not fit in
    // one exact double. Keep its few exact dyadic parts as fixed variables;
    // this preserves the source RHS without huge row coefficients or rounding.
    const sourceConstants = new Map<Mat, { index: number; value: number }[]>();
    const sourceUtilizationParts = new Map<Mat, { index: number; value: number }[]>();
    const breakpointConstants = new Map<string, { index: number; value: number }[]>();
    const breakpointUtilizationParts = new Map<Mat, { index: number; value: number }[]>();
    for (const m of pins) {
      const source = sourceLimits.get(m);
      if (source?.kind === 'factored') {
        sourceConstants.set(m, source.parts.map((value) => ({ index: nVar++, value })));
        if (minUtilization != null && maximizeImports.has(m)) {
          sourceUtilizationParts.set(m, source.parts.map((value) => ({ index: nVar++, value })));
        }
      }
    }
    for (const [id, source] of breakpointBudgetSources) if (source.kind === 'factored') {
      breakpointConstants.set(id, source.parts.map((value) => ({ index: nVar++, value })));
    }
    if (minUtilization != null) for (const [material] of fairBreakpointTargets) {
      const source = breakpointFairSources.get(material);
      if (source?.kind === 'factored') breakpointUtilizationParts.set(material, source.parts.map((value) => ({ index: nVar++, value })));
    }
    // A common tail within the same conservation row needs just one
    // aggregate variable. Reuse identical equations across source and sink.
    const stageTerms: LP['stageTerms'] = new Map(), copies: LP['copies'] = [];
    const unsupportedPrices = new Set<number>();
    const reusable = new Map<string, LP['copies']>();
    if (strictPrice && !options.inspectActivityDomain) for (const prices of [sourceScalePen, sinkScalePen]) {
      type Tail = { from: number[]; scale: number; fee: number };
      const tails = new Map<string, Tail>();
      const individual: { price: PriorityCost; groups: Tail[] }[] = [];
      const external = prices === sourceScalePen ? importPen : exportPen;
      for (const [key, price] of prices) {
        const from = scaleIdx.get(key);
        if (from == null) continue;
        // Only a lone positive variable may replace its entire objective
        // by unit cost. Keep the original cost for cross-node comparisons.
        const unit = prices.size === 1 && !external.size
          && price.main > 0 && Number.isFinite(price.main) && price.stage > 0 && Number.isFinite(price.stage);
        const split = splitPrice(price.exact, false, unit);
        if (!split) { unsupportedPrices.add(from); continue; }
        const { scale, parts } = split;
        stageTerms.set(price, scale === 1 ? parts[0] : 0);
        const own = scale === 1 && parts.length > 1 ? [] as Tail[] : undefined;
        if (own) individual.push({ price, groups: own });
        for (let i = scale === 1 ? 1 : 0; i < parts.length; i++) {
          const fee = parts[i];
          const id = JSON.stringify([price.material ?? from, scale, fee]);
          const group = tails.get(id) ?? { from: [], scale, fee };
          group.from.push(from);
          own?.push(group);
          tails.set(id, group);
        }
      }
      // Low-aligned chunks can carry more significant bits in the last fee.
      // Keep the existing groups, row count, shared fees and original-variable
      // incidence. Change only coefficients of private, unscaled copies.
      for (const { price, groups } of individual) {
        if (groups.some(g => g.from.length > 1)) continue;
        const parts = splitPrice(price.exact, true)?.parts;
        if (!parts || parts.length !== groups.length + 1) continue;
        stageTerms.set(price, parts[0]);
        groups.forEach((g, i) => { g.fee = parts[i + 1]; });
      }
      for (const { from, scale, fee } of tails.values()) {
        const id = JSON.stringify([scale, from]);
        const queue = reusable.get(id) ?? [];
        const shared = prices === sinkScalePen && queue.pop();
        if (shared) shared.fees.set(prices, fee);
        else {
          const copy = { id: nVar++, from, scale, fees: new Map([[prices, fee]]) };
          copies.push(copy);
          if (prices === sourceScalePen) {
            queue.push(copy);
            reusable.set(id, queue);
          }
        }
      }
    }
    const supplyCost = supplyFace && pins === allPins && !options.inspectActivityDomain
      ? signedSupplyCost(nVar, extP, extN, breakpointAllocations, supplyFace) : undefined;
    const N = nVar + (supplyCost?.balance ? 2 : 0);
    const A: number[][] = [], b: number[] = [];
    const candidateOnlyRows = new Set<number>();
    const unresolvedBalanceVariables = new Set<number>();
    const unresolvedCounts = new Set<string>();
    const appendSource = (rows: ReturnType<typeof supplyKernel.compiledRows>) => {
      A.push(...rows.A);
      b.push(...rows.b);
    };
    const enforceZero = (port: number, limit = 0, demandSlack?: number) => {
      const row = supplyKernel.zeroRow(N, port, limit, demandSlack) ?? legacyCalculation('supply.clear', () => {
        const reference = new Array<number>(N).fill(0);
        reference[limit < 0 ? demandSlack ?? port : port] = 1;
        return reference;
      });
      A.push(row); b.push(0);
    };
    // Integer proposals certify the source equations. Rebuild the public
    // numeric view with its historical row scaling after counts are fixed.
    const sourceModel = requireExactVerification || isCanvasTrial();
    type RateTerms = ReadonlyMap<number, SourceRational | undefined>;
    const grossSources = new Map<Mat, RateTerms>();
    const appendBalance = (row: number[], replay?: RateTerms, missingRequiredSource = false, terms = replay) => {
      let balance = row;
      if (missingRequiredSource || replay) {
        if (sourceModel && (flowKernelEnabled || requireExactVerification)) {
          const exact = missingRequiredSource || !replay ? undefined : compileSourceBalance(row, replay);
          if (!exact) {
            // This row is only a simplex hint. It cannot prove a downstream
            // zero, infeasibility or optimality for the source equations.
            candidateOnlyRows.add(A.length);
            for (let i = 0; i < row.length; i++) {
              if (row[i] || terms?.has(i)) unresolvedBalanceVariables.add(i);
            }
          } else if (exact.kind === 'wide') attachSourceBalance(row, exact.coefficients);
          else if (exact.kind === 'direct') balance = exact.row;
        } else if (replay && !missingRequiredSource) {
          const projected = integerizeSourceEquation(row, 0, replay);
          if (!projected && !options.fastProbe) {
            for (const [column, value] of replay) {
              if (!value) continue;
              const raw = rationalFromNumber(row[column]);
              if (!raw || raw.numerator !== value.numerator || raw.denominator !== value.denominator) {
                needsSourceReplay = true;
                break;
              }
            }
          }
          balance = projected?.row ?? row;
        } else if (missingRequiredSource) {
          needsSourceReplay = true;
        }
      }
      A.push(balance); b.push(0);
    };
    const appendGross = (row: number[], m: Mat, direction: 'input' | 'output', ids: readonly string[]) => {
      const sources = grossSources.get(m);
      const terms = new Map<number, SourceRational>();
      if (sources?.size) for (const id of ids) driverById.get(id)?.recipes.forEach((recipe, ri) => {
        const column = scaleIdx.get(`${id}#${ri}`)!;
        const signed = sources.get(column);
        if (!signed || !row[column] || !netIdentifiesPort(recipe, m)) return;
        // Both ceilings have the form allocated + slack − gross = 0.
        const debit = direction === 'input' ? signed : negateRational(signed);
        if (debit) terms.set(column, debit);
      });
      appendBalance(row, terms.size ? terms : undefined);
    };
    const visitBalance = materialVisitor(g, recipeIndex);
    for (const m of mats) { // ① 平衡:Σ scale·rate + (extP−extN) = 0
      const rates: [number, number][] = [];
      const sourceTerms = new Map<number, SourceRational | undefined>();
      let missingRequiredSource = false;
      const legacy = legacyFlowMaterials.has(m);
      let fractions: Map<number, SourceRational> | undefined;
      visitBalance(m, (d, recipe, recipeIndex) => {
        const rate = recipe.rates[m];
        const evidence = sourceModel ? recipe.exactRates : recipe.projectionRates ?? recipe.exactRates;
        if (!rate && evidence?.[m] == null) return;
        // A display projection may omit a formula or supply a different
        // fraction. Even a feasible projected point can hide a free direction
        // in the original equations. Compare before any objective is locked.
        if (rattleOnly && auditFloating && !sourceModel && !legacy && !projectedBalance
            && recipe.projectionRates && recipe.exactRates?.[m]) {
          const projected = evidence?.[m] ?? rationalFromNumber(rate);
          if (!projected || compareRational(recipe.exactRates[m], projected) !== 0) {
            projectedBalance = true;
            needsSourceReplay = true;
          }
        }
        if (recipe.requiresExactRates && evidence?.[m] == null) missingRequiredSource = true;
        const index = scaleIdx.get(`${d.id}#${recipeIndex}`)!;
        rates.push([index, rate ?? 0]);
        sourceTerms.set(index, evidence?.[m]);
        if (legacy && recipe.phaseOutputs?.includes(m) && recipe.exactRates?.[m]) {
          (fractions ??= new Map()).set(index, recipe.exactRates[m]);
        }
      });
      const row = supplyKernel.balanceRow(N, rates, extP.has(m) ? [extP.get(m)!, extN.get(m)!] : undefined);
      // Legacy pins retain the original IEEE encoding except for the
      // phase outputs explicitly selected above. Share precisely these
      // sources with one-way production and consumption ceilings.
      const replay = legacy ? fractions : sourceTerms;
      appendBalance(row, replay, missingRequiredSource, sourceTerms);
      if (replay && breakpointTargets.has(m)) grossSources.set(m, replay);
    }
    // Record row boundaries, including all pieces of a factored source.
    // Deletion probes only remove rows. Rebuilding the graph without a
    // pin can change the *meaning* of another constraint (e.g. "all").
    const pinStarts: number[] = [], utilizationStarts: number[] = [];
    for (const m of pins) { // ② 单向界:extP−extN+slack = fixedValue(slack≥0 ⟹ ext ≤ fixedValue)
      pinStarts.push(A.length);
      const exact = sourceLimits.get(m);
      if (bExact.has(m) && !exact) candidateOnlyRows.add(A.length);
      const rows = supplyKernel.compiledRows(N, {
        positive: extP.get(m)!, negative: extN.get(m)!, slack: slackIdx.get(m)!,
        target: bMat.get(m)!, source: exact?.kind === 'wide' ? undefined : exact, parts: sourceConstants.get(m),
      });
      // A wide source attaches exact metadata to the very same reviewed
      // row. It must not select a separate floating-point row constructor.
      if (exact?.kind === 'wide' && !attachSourceRhs(rows.A[0], rows.b[0], exact.value)) {
        throw new Error('Changed authored boundary');
      }
      appendSource(rows);
    }
    pinStarts.push(A.length);
    for (const [material, policy] of surplusPolicies) if (policy === 'all') {
      // Clear the slack of an active demand, never its reserved delivery.
      enforceZero(extN.get(material)!, bMat.get(material) ?? 0, pins.has(material) ? slackIdx.get(material) : undefined);
    }
    for (const supply of breakpointSupplies) {
      const grossProduction = supplyKernel.grossRow(
        N, driverById, scaleIdx, supply.producerDriverIds, supply.material, 'output', breakpointAllocations,
        (a) => a.supply.id === supply.id, breakpointProductionSlack.get(supply.id)!,
      );
      const production = grossProduction ?? legacyCalculation('supply.production', () => {
        const production = new Array<number>(N).fill(0);
        for (const allocation of breakpointAllocations) if (allocation.supply.id === supply.id) production[allocation.index] = 1;
        production[breakpointProductionSlack.get(supply.id)!] = 1;
        for (const driverId of supply.producerDriverIds) driverById.get(driverId)?.recipes.forEach((recipe, ri) => {
          production[scaleIdx.get(`${driverId}#${ri}`)!] -= grossMaterialRate(recipe, supply.material, 'output');
        });
        return production;
      });
      const source = breakpointBudgetSources.get(supply.id);
      if (!source && supply.exactTarget) candidateOnlyRows.add(A.length);
      appendSource(supplyKernel.compiledRows(N, {
        allocations: breakpointAllocations, matches: (a) => a.supply.id === supply.id,
        slack: breakpointBudgetSlack.get(supply.id)!, target: supply.target, source,
        parts: breakpointConstants.get(supply.id),
      }));
      appendGross(production, supply.material, 'output', supply.producerDriverIds);
    }
    for (const [key, consumption] of breakpointConsumptionSlack) {
      const grossConsumption = supplyKernel.grossRow(
        N, driverById, scaleIdx, consumption.consumerDriverIds, consumption.material, 'input', breakpointAllocations,
        (a) => consumerKey(a.supply.material, a.regionId) === key, consumption.index,
      );
      const row = grossConsumption ?? legacyCalculation('supply.consumption', () => {
        const row = new Array<number>(N).fill(0);
        for (const allocation of breakpointAllocations) {
          if (consumerKey(allocation.supply.material, allocation.regionId) === key) row[allocation.index] = 1;
        }
        row[consumption.index] = 1;
        for (const driverId of consumption.consumerDriverIds) driverById.get(driverId)?.recipes.forEach((recipe, ri) => {
          row[scaleIdx.get(`${driverId}#${ri}`)!] -= grossMaterialRate(recipe, consumption.material, 'input');
        });
        return row;
      });
      appendGross(row, consumption.material, 'input', consumption.consumerDriverIds);
    }
    if (minUtilization != null) for (const [m, target] of activeSupplyTargets) {
      utilizationStarts.push(A.length);
      // ext/target ≥ u  ⇔ extP−extN−target·u−slack=0。u 与 slack 均非负。
      const exact = sourceLimits.get(m);
      if (bExact.has(m) && !exact) candidateOnlyRows.add(A.length);
      const rows = supplyKernel.compiledRows(N, {
        positive: extP.get(m)!, negative: extN.get(m)!, slack: utilizationSlack.get(m)!,
        utilization: minUtilization, target, source: exact?.kind === 'wide' ? undefined : exact,
        parts: sourceUtilizationParts.get(m),
      });
      if (exact?.kind === 'wide') {
        const row = rows.A[0];
        const den = BigInt(exact.value.denominator);
        attachSourceBalance(row, row.map((v, i) => i === minUtilization
          ? -BigInt(exact.value.numerator) : exactInt.mul(BigInt(v), den)));
      }
      appendSource(rows);
    }
    utilizationStarts.push(A.length);
    if (minUtilization != null) for (const [material, supply] of fairBreakpointTargets) {
      const source = breakpointFairSources.get(material);
      if (!source && supply.exactTarget) candidateOnlyRows.add(A.length);
      appendSource(supplyKernel.compiledRows(N, {
        allocations: breakpointAllocations, matches: (a) => a.supply.material === material,
        slack: breakpointUtilizationSlack.get(material)!, utilization: minUtilization, target: supply.target,
        source, parts: breakpointUtilizationParts.get(material),
      }));
    }
    const countStart = A.length;
    for (const id of counts) { // ③ 固定台数:Σscale=count；候选整数不能充当原始硬事实。
      const driver = driverById.get(id)!;
      if (driver.fixedCountOrigin === 'solver') candidateOnlyRows.add(A.length);
      const exact = driver.fixedCountOrigin === 'solver' ? undefined : driver.exactFixedCount;
      const sum = sumRow(id, N);
      const compiled = exact && integerizeSourceEquation(sum, driver.fixedCount!, new Map(), exact);
      // 高费率会放大台数误差。按原配方选二的幂，整数化后的整行必须能同时缩放。
      const { row, rhs, scale: countScale } = conditionFixedCount(
        driver.recipes.flatMap(recipe => Object.values(recipe.rates)),
        compiled?.row ?? sum, compiled?.rhs ?? driver.fixedCount!, driver.fixedCount!,
        !!options.disableFixedCountConditioning,
      );
      if (exact && !compiled) {
        // Carry the exact decimal through the certificate only. Even a
        // 17-digit coefficient may exceed the exact integer range of f64.
        const sign = rationalFromNumber(countScale);
        const scaled = sign && multiplyRational(exact, sign);
        if (!scaled || !attachSourceRhs(row, rhs, scaled)) {
          candidateOnlyRows.add(A.length);
          unresolvedCounts.add(id);
        }
      }
      A.push(row); b.push(rhs);
    }
    const capStart = A.length;
    for (const id of caps) { const row = sumRow(id, N); row[capSlack.get(id)!] = 1; A.push(row); b.push(driverById.get(id)!.capCount!); } // ④ 上限:Σscale+capSlack=cap(≤cap)
    for (const [id, bound] of options.driverBounds ?? []) {
      if (!driverById.has(id)) continue;
      if (bound.min != null) { // Σscale−slack=min ⟹ Σscale≥min
        const row = sumRow(id, N);
        row[searchLowerSlack.get(id)!] = -1;
        candidateOnlyRows.add(A.length);
        A.push(row); b.push(bound.min);
      }
      if (bound.max != null) { // Σscale+slack=max ⟹ Σscale≤max
        const row = sumRow(id, N);
        row[searchUpperSlack.get(id)!] = 1;
        candidateOnlyRows.add(A.length);
        A.push(row); b.push(bound.max);
      }
    }
    for (const [id, reference] of options.driverReference ?? []) if (driverById.has(id)) {
      // Σscale−positive+negative=reference，positive+negative=|Σscale−reference|。
      const row = sumRow(id, N);
      row[referencePositive.get(id)!] = -1;
      row[referenceNegative.get(id)!] = 1;
      candidateOnlyRows.add(A.length);
      A.push(row); b.push(reference);
    }
    for (const [material, rawCap] of options.externalImportCaps ?? []) {
      const positive = extP.get(material), negative = extN.get(material);
      const slack = externalImportCapSlack.get(material);
      if (positive == null || negative == null || slack == null) continue;
      // extP−extN 是 UI 所见的净外部输入。加非负 slack 将其硬封顶到 cap，
      // 仍允许原有输出方向，不会把平衡口误改成只进口。
      candidateOnlyRows.add(A.length);
      appendSource(supplyKernel.compiledRows(N, { positive, negative, slack, target: rawCap, cap: true }));
    }
    const exportStart = A.length;
    for (const m of exports) enforceZero(extP.get(m)!); // ⑤ 只排不进:extP=0(进口禁止)→ 缺口不可行=硬冲突
    const importStart = A.length;
    for (const m of imports) enforceZero(extN.get(m)!); // ⑥ 只进不排:extN=0(外排禁止)→ 盈余即不可行
    for (const { id, from, scale } of copies) {
      const row = new Array<number>(N).fill(0);
      for (const i of from) row[i] = -1;
      row[id] = scale;
      A.push(row); b.push(0);
    }
    if (supplyCost?.balance) {
      A.push(supplyCost.balance);
      b.push(0);
    }
    for (const id of unsupportedPrices) unresolvedBalanceVariables.add(id);
    const c = new Array<number>(N).fill(0); // 目标:min Σ discrete台数 + ε·其余规模 + 每外流各自权重(默认 ε,软排放口更高)
    for (const d of g.drivers) d.recipes.forEach((_, ri) => { c[scaleIdx.get(`${d.id}#${ri}`)!] = d.discrete ? 1 : EPS; });
    for (const [m, k] of extP) c[k] = settledBreakpointMats.has(m) ? 0 : bPenIn.get(m) ?? EPS; // extP=进口(净喂入+)→ 进口权重
    for (const [m, k] of extN) c[k] = settledBreakpointMats.has(m) ? 0 : (bPen.get(m) ?? EPS); // extN=外排(净流出−)→ 外排权重
    // 成对普通开口各按自身流量付 ε 成本，不能仅按相减后的净额付成本。
    // 净变量仍参与原守恒/方向/容量约束及获准外补的来源惩罚，也直接用于最优面区间认证。
    for (const m of settledBreakpointMats) visitBalance(m, (d, recipe, ri) => {
      const column = scaleIdx.get(`${d.id}#${ri}`)!;
      c[column] = postCost(posting.throughput, c[column], materialFlowRate(recipe, m, 'input'), materialFlowRate(recipe, m, 'output'));
    });
    const conflictRows = () => {
      const span = (starts: number[], i: number) =>
        Array.from({ length: starts[i + 1] - starts[i] }, (_, j) => starts[i] + j);
      const boundary = new Map([...pins].map((key, i) => [key, span(pinStarts, i)]));
      if (minUtilization != null) activeSupplyTargets.forEach(([key], i) => {
        boundary.get(key)!.push(...span(utilizationStarts, i));
      });
      const single = (keys: Set<string>, start: number) =>
        new Map<string, number[]>([...keys].map((key, i) => [key, [start + i]]));
      const fixed = single(counts, countStart);
      for (const [key, [row]] of fixed) if (candidateOnlyRows.has(row)) fixed.delete(key);
      return [boundary, fixed, single(caps, capStart), single(exports, exportStart), single(imports, importStart)];
    };
    // Source and sink prices have independent locked stages. Adding the
    // rounded prices again can reverse a tie, even on a certified face.
    return { A, b, c, N, extP, extN, stageTerms, copies, referencePositive, referenceNegative, minUtilization, breakpointAllocations, supplyCost,
      candidateOnlyRows, unresolvedCounts, unresolvedBalanceVariables, conflictRows };
  };

  const allPins = new Set([...bMat.entries()].filter(([, v]) => v != null).map(([m]) => m));
  const allCounts = new Set(g.drivers.filter((d) => d.fixedCount != null).map((d) => d.id));
  const allCaps = new Set(g.drivers.filter((d) => d.capCount != null).map((d) => d.id));
  const lp = assemble(allPins, allCounts, allCaps);
  if (supplyFace && !options.inspectActivityDomain && !lp.supplyCost)
    return unverifiedRows(g, bMat, mats, 'supply-optimization-incomplete');
  // Replay the original equations before trusting floating objective locks
  // or a displayed point (including any snapped integer scales). A small
  // absolute residual can consume a large fraction of a small supply. These
  // checks only request a certificate. They never establish infeasibility.
  if (locks.control.retry(auditFloating, replayPrice, !!options.inspectActivityDomain, false, false))
    return solveMinMaxCore(g, { ...options, exactVerification: true }, recipeIndex);
  const originalRows = lp.A.length;
  const orderedMaterials = auditFloating ? [...mats] : [];
  const internalSpills = new Set(auditFloating
    ? g.boundaries.filter(b => b.directionOrigin === 'solver').map(b => b.material) : []);
  const scaleOwners = auditFloating ? g.drivers.flatMap(d => d.recipes.map(() => d)) : [];
  // A bound can be several free conversions away from a rounded product.
  // Test the whole connected solve, including internal and one-way rows.
  // A changed original balance itself needs replay, even without a pin.
  // A search reference can select a nonzero point on a homogeneous face.
  const constrained = auditFloating && (projectedBalance || allPins.size > 0 || allCounts.size > 0 ||
    allCaps.size > 0 || g.drivers.some(d => d.discrete));
  if (needsSourceReplay && locks.control.retry(auditFloating, false, false, constrained, needsSourceReplay))
    return solveMinMaxCore(g, { ...options, exactVerification:true }, recipeIndex);
  const needsRowVerification = (values: number[], counts?: ScaleResult[]): boolean => {
    if (!auditFloating) return false;
    let checked = { replay: false, supply: false, demand: false, uncertain: false };
    const terms: number[] = [], owners: number[] = [];
    for (let i = 0; i < originalRows; i++) {
      const row = lp.A[i];
      terms.length = 0;
      owners.length = 0;
      for (let j = 0; j < lp.N; j++) {
        if (row[j] === 0) continue;
        const amount = counts && j < nScale ? counts[j].value : values[j];
        terms.push(row[j], amount, Number(j < nScale));
        if (j < nScale) {
          const owner = scaleOwners[j];
          owners.push(amount, owner.recipes.length, Number(owner.fixedCount != null),
            Number(owner.fixedCountOrigin === 'solver'), Number(!!owner.discrete), Number(!!counts?.[j].determined));
        }
      }
      const material = i < orderedMaterials.length, m = orderedMaterials[i];
      const cap = material ? bMat.get(m) : undefined;
      const positive = material ? lp.extP.get(m) : undefined;
      const { fixed, dust } = locks.control.publication(owners, {
        published: !!counts, pinned: allPins.size > 0, spill: internalSpills.has(m), port: positive != null,
        plus: positive == null ? NaN : values[positive], minus: positive == null ? NaN : values[lp.extN.get(m)!] ?? NaN,
      });
      // A rounded sum can land on a limit even if the exact dot product
      // is on the wrong side (e.g. ten copies of binary64 0.3). Use this
      // sign only to request full source replay, never to reject a plan.
      function referenceSignedBalance(limit?: number) {
        let sum = rationalFromNumber(0);
        const term = (j: number, amount: number) => {
          const coefficient = rationalFromNumber(row[j]), value = rationalFromNumber(amount);
          const product = coefficient && value && multiplyRational(coefficient, value);
          sum = sum && product && addRational(sum, product);
        };
        for (let k = 0; k < nScale; k++) if (row[k]) {
          const amount = counts ? counts[k].value : values[k];
          if (amount !== 0) term(k, amount);
        }
        if (limit != null && positive != null) term(positive, limit);
        if (!sum) return;
        return sum.numerator === '0' ? 0 : sum.numerator.startsWith('-') ? -1 : 1;
      }
      const signedBalance = rattleOnly
        ? (limit?: number) => locks.control.exactBalance(terms, positive == null ? undefined : row[positive], limit)
        : referenceSignedBalance;
      checked = locks.control.checkRow(terms, {
        rhs: lp.b[i], material, cap, rate: positive == null ? undefined : row[positive],
        constrained, fixed, dust, last: i + 1 === originalRows,
        exportOnly: material && exportOnly.has(m), importOnly: material && importOnly.has(m),
      }, checked, signedBalance);
      if (checked.replay) return true;
    }
    return false;
  };
  let unsafeStage = false;
  if (options.inspectActivityDomain) {
    // Inspecting diagnostics returns before the ordinary publication gate.
    // A proof about a selected branch or a rounded surrogate is insufficient.
    const inspect = rattleOnly ? sourceDomain(requireExactVerification, lp.candidateOnlyRows.size > 0,
      lp.unresolvedBalanceVariables.size > 0, lp.unresolvedCounts.size > 0,
      [...bExact.keys()].some(material => !sourceLimits.has(material)),
      breakpointSupplies.some(s => !!s.exactTarget && !breakpointBudgetSources.has(s.id)),
      lp.minUtilization != null && [...breakpointTargets].some(([m, t]) =>
        t.certain && !!t.exactTarget && !breakpointFairSources.has(m))) : !lp.unresolvedBalanceVariables.size;
    if (inspect) {
      options.inspectActivityDomain({ A: lp.A, b: lp.b, n: lp.N, indices: scaleIdx, externalInputs: lp.extP, externalOutputs: lp.extN });
    }
    return { status: 'determined', edges: [], scales: [], externals: [] };
  }
  // Keep the original constraint domain separate from numerical locks of preceding objectives.
  // A failed certificate must not turn its chosen numerical vertex into a proof of uniqueness.
  // Drop unsupported source surrogates and solver-selected branch/count/cap
  // rows. If verification fails, none of these candidate assumptions proves a
  // source quantity or downstream zero. The remaining domain is a relaxation,
  // so zeros implied by its original constraints remain safe.
  const hardRows = lp.A.flatMap((_, row) => lp.candidateOnlyRows.has(row) ? [] : [row]);
  const hardA = hardRows.map((row) => lp.A[row]), hardb = hardRows.map((row) => lp.b[row]);
  const unverifiedVariables = new Set<number>();
  const certificateIssues: Array<{ reason: string; variables: number[] }> = [];
  let hardZeros: Set<number> | undefined;
  let compiledDependencies: ReturnType<typeof locks.dependencyGraph> | null = null;
  let hardRowVariables: number[][] | undefined;
  let hardRowsByVariable: number[][] | undefined;
  const verificationDependencies = (variables: readonly number[]): number[] => {
    // A tentative integer zero can disappear during LP presolve and separate
    // a failed block from its consumers. Reconnect in the original hard domain;
    // only zeros proved there may separate genuinely independent blocks.
    hardZeros ??= new Set(lpForcedZeroIndices(hardA, hardb, lp.N));
    if (compiledDependencies === null) compiledDependencies = locks.dependencyGraph(hardA, lp.N, hardZeros);
    const compiled = compiledDependencies?.(variables);
    if (compiled !== undefined) return compiled;
    return legacyCalculation('locks.verificationDependencies', () => {
      if (!hardRowVariables || !hardRowsByVariable) {
        hardRowVariables = hardA.map((row) => row.flatMap((value, variable) => (
          value !== 0 && !hardZeros!.has(variable) ? [variable] : []
        )));
        hardRowsByVariable = Array.from({ length: lp.N }, () => [] as number[]);
        hardRowVariables.forEach((members, row) => members.forEach((variable) => hardRowsByVariable![variable].push(row)));
      }
      const affected = new Set(variables);
      const pending = variables.filter((variable) => !hardZeros!.has(variable));
      const seenRows = new Set<number>();
      for (let index = 0; index < pending.length; index++) for (const row of hardRowsByVariable[pending[index]]) {
        if (seenRows.has(row)) continue;
        seenRows.add(row);
        for (const variable of hardRowVariables[row]) if (!affected.has(variable)) {
          affected.add(variable);
          pending.push(variable);
        }
      }
      return [...affected];
    });
  };
  // A new pin's retained input is a hard fact. If its source cannot be compiled
  // within the exact-arithmetic budget, the rounded fallback is only a candidate.
  // In particular, distinct display inputs can encode the same g/s double; do
  // not silently certify the less precise one or reuse its cached result.
  // A source rational that exceeds the exact compiler's budget is a test-time
  // verification concern, not a reason to suppress an otherwise usable numeric
  // result in the product. Numeric mode keeps the already assembled number row.
  const unsupportedLimits = requireExactVerification
    ? [...bExact.keys()].filter((material) => !sourceLimits.has(material))
    : [];
  const unsupportedSource = unsupportedLimits.length > 0 || lp.unresolvedCounts.size > 0 || lp.unresolvedBalanceVariables.size > 0;
  if (isCanvasTrial() && (unsupportedSource || [...bExact.keys()].some(m => !sourceLimits.has(m)))) {
    throw new Error('Unsupported source constraint');
  }
  if (lp.unresolvedBalanceVariables.size) {
    const affected = verificationDependencies([...lp.unresolvedBalanceVariables]);
    affected.forEach(variable => unverifiedVariables.add(variable));
    certificateIssues.push({ reason: 'source-balance-unverified', variables: affected });
  }
  if (requireExactVerification && lp.unresolvedCounts.size) {
    const affected = verificationDependencies([...lp.unresolvedCounts].flatMap(id =>
      driverById.get(id)!.recipes.map((_, index) => scaleIdx.get(`${id}#${index}`)!)));
    affected.forEach(variable => unverifiedVariables.add(variable));
    certificateIssues.push({ reason: 'source-boundary-unverified', variables: affected });
  }
  if (unsupportedLimits.length > 0) {
    const affected = verificationDependencies(unsupportedLimits.flatMap((material) => (
      [lp.extP.get(material), lp.extN.get(material)].filter((index): index is number => index != null)
    )));
    affected.forEach((variable) => unverifiedVariables.add(variable));
    certificateIssues.push({ reason: 'source-boundary-unverified', variables: affected });
  }
  const unsupportedBreakpointSources = requireExactVerification
    ? breakpointSupplies.filter((supply) => supply.exactTarget && !breakpointBudgetSources.has(supply.id))
    : [];
  const unsupportedBreakpointFairness = requireExactVerification && lp.minUtilization != null
    ? [...breakpointTargets].filter(([material, target]) => target.certain && target.exactTarget && !breakpointFairSources.has(material))
    : [];
  if (unsupportedBreakpointSources.length || unsupportedBreakpointFairness.length) {
    const materials = new Set([
      ...unsupportedBreakpointSources.map((supply) => supply.material),
      ...unsupportedBreakpointFairness.map(([material]) => material),
    ]);
    const affected = verificationDependencies(lp.breakpointAllocations
      .filter((allocation) => materials.has(allocation.supply.material)).map((allocation) => allocation.index));
    affected.forEach((variable) => unverifiedVariables.add(variable));
    certificateIssues.push({ reason: 'breakpoint-source-unverified', variables: affected });
  }
  const recordVerification = (result: ReturnType<typeof lpMin>) => {
    // Preserve partial display, but retain the independent infeasibility
    // certificate for choosing legal outlets on an ordinary demand graph.
    if (result.partialDomainInfeasible && locks.control.authority(certifyOptimalFace, lp.candidateOnlyRows.size > 0,
      unsupportedSource, unsupportedBreakpointSources.length > 0 || unsupportedBreakpointFairness.length > 0,
      lp.A.length === originalRows)) {
      options.onStrictInfeasible?.();
    }
    const plan = locks.verificationPlan(result) ?? legacyCalculation('locks.verificationPlan', () => ({
      skip: result.optimalFaceCertificateComplete !== false,
      all: result.unverifiedVariableIndices == null,
      generic: !result.certificateIssues?.length,
    }));
    if (plan.skip) return;
    const variables = plan.all
      ? Array.from({ length: lp.N }, (_, index) => index)
      : result.unverifiedVariableIndices!;
    const affected = verificationDependencies(variables);
    affected.forEach(variable => unverifiedVariables.add(variable));
    if (plan.generic) {
      certificateIssues.push({ reason: 'verification-incomplete', variables: affected });
      return;
    }
    for (const issue of result.certificateIssues!) {
      certificateIssues.push({ ...issue, variables: verificationDependencies(issue.variables) });
    }
  };
  let breakpointImportObjective: number[] | undefined;
  let fairObjective: number[] | undefined;
  let demandExcessObjective: number[] | undefined;
  let materialEntitiesObjective: number[] | undefined;
  let materialActivityObjective: number[] | undefined;
  let supplyObjective: number[] | undefined;
  let residualExportObjective: number[] | undefined;
  let referenceObjective: number[] | undefined;
  let sourcePriorityObjective: number[] | undefined;
  let sinkPriorityObjective: number[] | undefined;
  const preliminaryZeroPins = new Set<number>();
  const coordinateRow = (column: number) => {
    const compiled = locks.unitRow(lp.N, column);
    if (compiled) return compiled;
    return legacyCalculation('locks.unitRow', () => {
      const row = new Array<number>(lp.N).fill(0);
      row[column] = 1;
      return row;
    });
  };
  const appendPinRows = (pins: { variable: number; row: number[] }[]) => {
    for (const { variable, row } of pins) {
      preliminaryZeroPins.add(variable);
      lp.A.push(row);
      lp.b.push(0);
    }
  };
  const appendCertifiedZeroPins = (result: ReturnType<typeof lpMin>) => {
    recordVerification(result);
    // 对前序词典序目标，必须固定 exact rc>0 的完整集合；面向最终 UI 的
    // 1e-7 certifiedZeroIndices 会遗漏微正 rc，不能等价替代 c·x=V*。
    // 局部失败时仍使用已验证独立块的安全 pins，避免后面的数值 fallback
    // 把无关块一起耦合成未验证；失败块本身不会导出任何 reduced-cost pin。
    const pins = locks.certifiedPins(lp.N, preliminaryZeroPins, result);
    if (pins) return appendPinRows(pins);
    return legacyCalculation('locks.certifiedPins', () => {
      for (const variable of result.allPositiveReducedCostIndices ?? []) {
        if (preliminaryZeroPins.has(variable)) continue;
        preliminaryZeroPins.add(variable);
        lp.A.push(coordinateRow(variable));
        lp.b.push(0);
      }
    });
  };
  const appendObjectiveLock = (objective: number[], solution: number[]) => {
    const lock = locks.objectiveLock(objective, solution, STRICT_LEX_SCALE);
    if (lock !== undefined) {
      if (lock) {
        lp.A.push(lock.row);
        lp.b.push(lock.rhs);
      }
      return;
    }
    return legacyCalculation('locks.objectiveLock', () => {
      const scale = Math.max(...objective.map(Math.abs));
      if (!(scale > 0) || !Number.isFinite(scale)) return;
      // Equality feasibility is measured in equation units. Normalize every
      // numeric objective lock to the same deliberate lexicographic scale so a
      // small cost vector (for example 1e-6 per process) cannot turn the 1e-6
      // equation tolerance into visible machine movement on a later range solve.
      const row = objective.map((coefficient) => coefficient / scale * STRICT_LEX_SCALE);
      const rhs = dot(row, solution);
      if (row.every(Number.isFinite) && Number.isFinite(rhs)) {
        lp.A.push(row);
        lp.b.push(rhs);
        return;
      }
      // Normalization itself must not turn a finite objective value into an
      // infinite equality. At the representational ceiling, retain the original
      // objective scale; this may be less well conditioned, but it preserves the
      // solved lexicographic value instead of manufacturing a conflict.
      const originalRhs = dot(objective, solution);
      if (objective.every(Number.isFinite) && Number.isFinite(originalRhs)) {
        lp.A.push([...objective]);
        lp.b.push(originalRhs);
      }
    });
  };
  // Only the original, supported hard rows can establish a user conflict.
  // Later objective locks and integer proposals must not supply that proof.
  const checkLockedEquations = locks.control.authority(certifyOptimalFace, lp.candidateOnlyRows.size > 0,
    unsupportedSource, unsupportedBreakpointSources.length > 0 || unsupportedBreakpointFairness.length > 0,
    lp.A.length === originalRows) && hasMixedLock(lp.A);
  // Explicit output quantities win over all surplus preferences. Each integer
  // candidate solves this objective again in its own feasible domain; no rounded
  // process is required to preserve an unattainable continuous optimum.
  let failedOnBase = false;
  let excluded: ReturnType<typeof lpMin> | undefined;
  let originalTrial: ReturnType<typeof lpMin> | undefined;
  let fastFailures = 0;
  // Two failures on an unpinned relaxation can advance the zero-cost
  // check already required by the branch. Only the failure count travels
  // to the exact solve. In particular no rows, values, dual or certificate
  // may be borrowed from the numeric probe.
  const checkOriginal = (failed: boolean, prior: boolean): boolean => {
    const decide = (proof: boolean) => rejectStage(certifyOptimalFace && !options.fastProbe,
      lp.A.length === originalRows, !unsupportedSource && !unsupportedBreakpointSources.length
        && !unsupportedBreakpointFairness.length, !!options.verifyProbe, !!options.driverBounds?.size,
      failed, prior, !!originalTrial, proof);
    const instruction = decide(false);
    failedOnBase = instruction === 3;
    if (instruction !== 1) return false;
    originalTrial = lpMin(lp.A.slice(0, originalRows), lp.b.slice(0, originalRows), lp.c.map(() => 0), {
      certifyInfeasible: true, certifyEquationConflict: true,
    });
    const proven = originalTrial.status === 'infeasible'
      && !!(originalTrial.infeasibleCertificateComplete || originalTrial.equationConflict);
    if (decide(proven) !== 2) return false;
    excluded = originalTrial;
    return true;
  };
  // A mixed source can invalidate an apparently optimal numeric point.
  // At most one zero-cost check, using original hard rows (identity carries
  // their exact sources). A partial signal is never itself an IIS proof.
  const reviewPartial = (result: ReturnType<typeof lpMin>, failed: boolean, prior = false) =>
    !result.partialDomainInfeasible ? result : locks.control.reviewPartial(result, {
      source: checkLockedEquations, original: lp.A.length === originalRows && hardRows.length === originalRows,
      probe: !!options.fastProbe || !!options.verifyProbe, unsafe: unsafeStage,
      failed, tried: prior || !!originalTrial, rows: originalRows, columns: lp.N,
      retained: g.drivers.some(d => d.fixedCount != null && d.fixedCountOrigin !== 'solver'
        && d.exactFixedCount != null),
    }, () => {
      originalTrial = lpMin(hardA, hardb, lp.c.map(() => 0), {
        certifyInfeasible: true, certifyEquationConflict: true,
      });
      return originalTrial;
    });
  let priorObjective = false;
  // A fresh certified x_j = 0 can prove the very next objective
  // constant. Never use the numeric probe, a mixed RHS or a remembered
  // integer proposal for this. Phase dispatch and main still run.
  let certifiedPin: { variable: number; row: number[] } | undefined;
  const pinPolicy = (store: boolean, tail: boolean, unique: boolean, current = false, fair = false, mixed = false) =>
    locks.control.reuseLock(store,certifyOptimalFace,!!options.inspectActivityDomain,
      session === 'plain' || session === 'certified',
      !unverifiedVariables.size && !unsupportedSource && !unsupportedBreakpointSources.length
        && !unsupportedBreakpointFairness.length,tail,unique,current,fair,mixed);
  const runObjective = (stageMin: typeof lpMin, objective: number[], utilization?: number): boolean => {
    // The hint is single-use. A failed check continues with the full plan.
    if (rattleOnly && previousFailures) {
      const count = previousFailures;
      previousFailures = 0;
      if (checkOriginal(count > 1, count > 0)) return false;
    }
    const pin = certifiedPin;
    certifiedPin = undefined;
    if (pin && pinPolicy(false,false,false,lp.A.at(-1) === pin.row,utilization != null,hasMixedLock([pin.row])) === 2
      && locks.control.pinned(objective, pin.row, lp.b[lp.b.length - 1], pin.variable)) return true;
    const optimized = stageMin(lp.A, lp.b, objective, {
      proposalLockOnly: true,
      certifyOptimalFace, retainPartialBlocks:certifyOptimalFace,
      certifyEquationConflict: checkLockedEquations && lp.A.length === originalRows,
    });
    // A first required objective can expose the same partial signal
    // before its own lock is appended. Keep every later lock out of scope.
    const checked = reviewPartial(optimized, failedOnBase, priorObjective);
    priorObjective = true;
    if (checked !== optimized) {
      excluded = checked;
      return false;
    }
    // The same hard LP serves all required objectives until a lock is
    // appended. A contradiction on that LP rules out every later objective.
    // Keep partial components and candidate-only restrictions on the full
    // path. The final plan still owns retries, conflict diagnosis and IIS.
    const closed = rattleOnly && optimized.status === 'infeasible' && closeDomain(
      certifyOptimalFace && !options.fastProbe && !auditFloating,
      lp.A.length === originalRows && lp.candidateOnlyRows.size === 0,
      !unsupportedSource && !unsupportedBreakpointSources.length && !unsupportedBreakpointFairness.length,
      true, optimized.infeasibleCertificateComplete === true || !!optimized.equationConflict,
      !!optimized.partialDomainInfeasible || unverifiedVariables.size > 0,
    );
    const hard = locks.control.hardStage(closed,!!options.fastProbe,lp.A.length === originalRows,
      optimized.status === 'infeasible',!!originalTrial,failedOnBase);
    if (hard === 1) {
      excluded = optimized;
      return false;
    }
    if (hard === 2) {
      fastFailures++;
    } else if (hard === 3
      && checkOriginal(optimized.status === 'infeasible' && !optimized.infeasibleCertificateComplete
        && !optimized.equationConflict, failedOnBase)) return false;
    // Batch the ordered list of equalities only when there is no floating
    // audit, partial-domain notification or verification report to record.
    // Outside the batch limits use the individual Rattle operations on
    // this same LP result. A trapped module cannot supply those either.
    const mixed = !!optimized.x && hasMixedOptimum(optimized.x);
    const command = locks.control.stage(auditFloating, !!optimized.partialDomainInfeasible, objective.length === lp.N,
      optimized.status === 'optimal', !!optimized.x, optimized.optimalFaceCertificateComplete, utilization != null, mixed);
    if (command.batch) {
      const commit = locks.stageCommit(
        objective, optimized, preliminaryZeroPins, utilization, mixed, STRICT_LEX_SCALE,
      );
      if (commit === null) return false;
      if (commit && optimized.x && mixed === commit.mixed) {
        appendPinRows(commit.pins);
        if (pinPolicy(true,command.tail === 'pins',commit.pins.length === 1) === 1) {
          certifiedPin = commit.pins[0];
        }
        // Keep the identity of an exact lock, even on a fully certified
        // face or when this stage has a single utilization coordinate.
        const lock = command.tail === 'mixed' ? mixedObjectiveLock(objective, optimized.x) : commit.lock;
        if (lock) {
          lp.A.push(lock.row);
          lp.b.push(lock.rhs);
        }
        return true;
      }
    }
    const action = locks.stageAction(optimized, utilization != null)
      ?? legacyCalculation('locks.action', () => optimized.status !== 'optimal' || !optimized.x ? 'failed'
        : optimized.optimalFaceCertificateComplete === true ? 'pins'
        : utilization != null ? 'utilization' : 'objective');
    if (action === 'failed' || command.tail === 'failed' || !optimized.x) return false;
    unsafeStage = locks.control.recheck(auditFloating, unsafeStage, !unsafeStage && needsRowVerification(optimized.x));
    appendCertifiedZeroPins(optimized);
    if (command.tail === 'mixed') {
      const exactLock = mixedObjectiveLock(objective, optimized.x)!;
      lp.A.push(exactLock.row);
      lp.b.push(exactLock.rhs);
      return true;
    }
    if (command.tail === 'objective') appendObjectiveLock(objective, optimized.x);
    if (command.tail === 'utilization' && utilization != null) {
      lp.A.push(coordinateRow(utilization));
      lp.b.push(optimized.x[utilization]);
    }
    return true;
  };
  // These costs read only the assembled columns and graph. Prepare the
  // enabled stages before running them against the evolving locked LP.
  // 剪开的两侧始终可以结算真实缺口，但不能为了利用余量而创造外补。
  // 原始数量、需求、供给上限及全部处理仍是硬约束；先在这些条件下最小化
  // 断点净进口，再继承有限供给。整数候选及其松弛界使用同一词典序。
  const importCost = new Array<number>(lp.N).fill(0);
  for (const boundary of g.boundaries) if (boundary.minimizeImport && !boundary.exportOnly) {
    const index = lp.extP.get(boundary.material);
    if (index != null) importCost[index] = STRICT_LEX_SCALE;
  }
  if (locks.requiredStageActive({ key: 'breakpointImport', cost: importCost })) {
    breakpointImportObjective = importCost;
  }
  const hasHeldStock = [...surplusPolicies.values()].includes('hold');
  if (hasHeldStock) {
    const demandCost = new Array<number>(lp.N).fill(0);
    for (const material of demandedOutputMats) {
      // A pool with an explicit stock policy already separates its reserved
      // delivery from leftover stock. Minimizing its total external flow would
      // force "deliver 20, hold the remaining 80" to process those 80 instead.
      if (surplusPolicies.has(material)) continue;
      const amount = -(bMat.get(material) ?? 0);
      demandCost[lp.extN.get(material)!] = postCost(posting.deliver, 0, amount);
      demandCost[lp.extP.get(material)!] = postCost(posting.offset, 0, amount);
    }
    if (locks.requiredStageActive({ key: 'demandExcess', cost: demandCost, held: hasHeldStock })) {
      demandExcessObjective = demandCost;
    }
  }
  // 整数刚需已经认证后，有限来源被固定在原整数值；余量收尾只推动所选
  // 路径的末端断点输出。直接优化末端而非首跳消费，避免把资源搬到中间
  // 材料后就算作“已利用”。当前规划只允许一个末端，故无需跨量纲公平化。
  const residualActive = locks.requiredStageActive({ key: 'residualExport', selected: !!options.residualExportTargets?.size });
  if (options.residualExportTargets && residualActive) {
    const cResidualExport = residualObjective(
      lp.N, lp.extP, lp.extN, options.residualExportTargets, STRICT_LEX_SCALE,
    );
    residualExportObjective = cResidualExport;
  }
  // ── 固定输入利用(严格词典序，在断点外补最小化之后)──────────────────────
  // 单供给直接最大化 actual/max；多供给先最大化最低利用率，再最大化归一化利用率总和。
  // 每个输入仍受 ext≤maxImport 的硬上限约束，因此该阶段绝不会凭空增加可用资源。
  if (locks.requiredStageActive({ key: 'fairSupply', selected: lp.minUtilization != null })) {
    const cFair = new Array<number>(lp.N).fill(0);
    cFair[lp.minUtilization!] = -STRICT_LEX_SCALE;
    fairObjective = cFair;
  }
  if (lp.supplyCost) {
    supplyObjective = lp.supplyCost.display;
  } else if (locks.requiredStageActive({ key: 'totalSupply', selected: maximizeImports.size > 0, breakpoints: breakpointTargets.size > 0 })) {
    const cSupply = new Array<number>(lp.N).fill(0);
    for (const [m, target] of maximizeImports) {
      if (supplyFace?.omitted.has(m)) continue;
      const pi = lp.extP.get(m), ni = lp.extN.get(m);
      // maximizeImports contains only targets admitted by supplyClass.
      if (pi == null || ni == null) continue;
      cSupply[pi] = postCost(posting.take, cSupply[pi], target);
      cSupply[ni] = postCost(posting.release, cSupply[ni], target);
    }
    for (const allocation of lp.breakpointAllocations) {
      cSupply[allocation.index] = postCost(posting.take, cSupply[allocation.index],
        breakpointTargets.get(allocation.supply.material)!.target);
    }
    for (const supply of breakpointSupplies) if (!supply.certain) {
      // 多配方的可能产出不是几份独立固定供给。只减少当前方案实际产生但未被承接
      // 的量：AB联产与等量C若都被用完应同优，不能因两个range.max而奖励AB配方。
      const target = breakpointTargets.get(supply.material)!.target;
      for (const driverId of supply.producerDriverIds) driverById.get(driverId)?.recipes.forEach((recipe, ri) => {
        const column = scaleIdx.get(`${driverId}#${ri}`)!;
        cSupply[column] = postCost(posting.unassigned, cSupply[column], target, grossMaterialRate(recipe, supply.material, 'output'));
      });
    }
    supplyObjective = cSupply;
  }
  // ── 严格优先级：来源必须先于去处；整数分支会在两者之间插入连续计划参考 ────────
  //  软惩罚 PRI(=0.02)太小,会被「每台离散=1」压过 → 高效低优先源把高优先挤掉(用户觉得「设了没用、奇怪」)。
  //  来源优先级先于去处：宁可把整数过产作为低优先盈余输出，也不能留下本可由图内来源消除的外补。
  const priorityCosts = (internal: Map<string, PriorityCost>, external: Map<Mat, PriorityCost>, ports: Map<Mat, number>) => {
    const main = new Array<number>(lp.N).fill(0);
    const stage = new Array<number>(lp.N).fill(0);
    const add = (index: number | undefined, price: PriorityCost) => {
      if (index == null) return;
      main[index] = postCost(posting.sum, main[index], price.main);
      stage[index] = postCost(posting.sum, stage[index], lp.stageTerms.get(price) ?? price.stage);
    };
    for (const [key, price] of internal) add(scaleIdx.get(key), price);
    for (const [m, price] of external) add(ports.get(m), price);
    for (const copy of lp.copies) stage[copy.id] = copy.fees.get(internal) ?? 0;
    // At the representation limit fall back for the entire objective.
    return { main, stage: locks.control.prices(strictPrice, stage, main) };
  };
  const { main: cSourcePriority, stage: sourceStage } = priorityCosts(sourceScalePen, importPen, lp.extP);
  const { main: cSinkPriority, stage: sinkStage } = priorityCosts(sinkScalePen, exportPen, lp.extN);
  sourcePriorityObjective = locks.requiredStageActive({ key: 'sourcePriority', cost: cSourcePriority }) ? cSourcePriority : undefined;
  sinkPriorityObjective = locks.requiredStageActive({ key: 'sinkPriority', cost: cSinkPriority }) ? cSinkPriority : undefined;
  // Allowing stock must not trade hundreds of physical entities for a small
  // reduction in optional processing. Keep the existing preference for fewer
  // integer entities ahead of the stock-processing objective.
  const hasDiscrete = hasHeldStock && g.drivers.some(driver => driver.discrete);
  if (locks.requiredStageActive({ key: 'materialEntities', held: hasHeldStock, selected: hasDiscrete })) {
    const entities = new Array<number>(lp.N).fill(0);
    for (const driver of g.drivers) if (driver.discrete) driver.recipes.forEach((_, index) => {
      entities[scaleIdx.get(`${driver.id}#${index}`)!] = 1;
    });
    materialEntitiesObjective = entities;
  }
  // Merely allowing stock must not open an optional recycler just because its
  // g/s input savings outweigh the old epsilon-per-machine cost. Minimize the
  // selected pools' processing first; required downstream demands and all-stock
  // equations remain hard. This does not add a separate utilization pass.
  if (hasHeldStock) {
    const activity = new Array<number>(lp.N).fill(0);
    for (const driver of g.drivers) {
      driver.recipes.forEach((recipe, index) => {
        if ([...surplusPolicies].some(([material, policy]) => policy !== 'all'
          && objectiveSignal('heldInput',grossMaterialRate(recipe, material, 'input')))) {
          activity[scaleIdx.get(`${driver.id}#${index}`)!] = 1;
        }
      });
    }
    if (locks.requiredStageActive({ key: 'materialActivity', held: hasHeldStock, cost: activity })) {
      materialActivityObjective = activity;
    }
  }
  if (options.driverReference) {
    // 下游取整会改变上游需求，整数候选必须先重新遵守来源优先级；否则“贴近连续理想台数”
    // 会把上游停在 floor，再从低优先边界补缺口。reference 随后保护连续生产计划，最后才在
    // 同一整数计划内按去处优先级把余量推向真实消费者。
    const cReference = new Array<number>(lp.N).fill(0);
    for (const index of lp.referencePositive.values()) cReference[index] = 1;
    for (const index of lp.referenceNegative.values()) cReference[index] = 1;
    if (locks.requiredStageActive({ key: 'reference', selected: !!options.driverReference, cost: cReference })) {
      referenceObjective = cReference;
    }
  }
  const probeSerial = (stageMin: typeof lpMin) => {
    // Advance surplus through unambiguous serial converters after honoring the
    // supply and priority objectives. Keep every legal outlet; zero is an explicit
    // preference on this optimal face, never a remembered integer-plan value.
    // Probe all targets together so graph order cannot choose a winner when two
    // otherwise local preferences conflict.
    const targets = new Set<number>();
    for (const candidate of serialSpillObjectives(g)) {
      const scale = scaleIdx.get(`${candidate.driverId}#0`);
      const upstream = lp.extN.get(candidate.upstream), downstream = lp.extN.get(candidate.downstream);
      const present = scale != null && upstream != null && downstream != null;
      let neutral = false, raises = false;
      if (present) {
        const advance = new Array<number>(lp.N).fill(0);
        advance[scale] = 1;
        for (const copy of lp.copies) advance[copy.id] = locks.control.serialCopy(scale, copy.from, copy.scale);
        const [debit, fee] = locks.control.serialDebits(candidate.inputRate, bPen.get(candidate.upstream) ?? EPS);
        advance[upstream] = debit;
        advance[downstream] = candidate.outputRate;
        // Reaching zero must not undo an earlier priority. Leave
        // ambiguous numerical cancellation alone.
        neutral = !lp.A.some(row => locks.control.serialStop(false, dot(row, advance)));
        raises = neutral && locks.control.serialStop(true, dot(
          [fee, bPen.get(candidate.downstream) ?? EPS],
          [candidate.inputRate, candidate.outputRate],
        ));
      }
      if (locks.control.serial(present, neutral, raises)) targets.add(upstream!);
    }
    if (targets.size > 0) {
      const rows = [...targets].map(coordinateRow);
      const trial = stageMin([...lp.A, ...rows], [...lp.b, ...rows.map(() => 0)],
        new Array<number>(lp.N).fill(0), { certifyOptimalFace });
      if (locks.serialAccepted(trial, certifyOptimalFace)
        ?? legacyCalculation('locks.serial', () =>
          trial.status === 'optimal' && (!certifyOptimalFace || trial.optimalFaceCertificateComplete === true))) {
        lp.A.push(...rows);
        lp.b.push(...rows.map(() => 0));
      }
    }
  };
  const runOrdered = (stageMin: typeof lpMin) => runPhasePlan({
    breakpointImport: breakpointImportObjective,
    demandExcess: demandExcessObjective,
    residualExport: residualExportObjective,
    fairSupply: fairObjective,
    totalSupply: lp.supplyCost?.stage ?? supplyObjective,
    sourcePriority: sourcePriorityObjective && sourceStage,
    materialEntities: materialEntitiesObjective,
    materialActivity: materialActivityObjective,
    reference: referenceObjective,
    sinkPriority: sinkPriorityObjective && sinkStage,
  }, {
    required: (cost, stage) => runObjective(stageMin, cost, stage === 'fairSupply' ? lp.minUtilization : undefined),
    settled: settledBreakpointMats.size > 0,
    verified: () => unverifiedVariables.size === 0,
    excluded: () => excluded,
    serial: () => probeSerial(stageMin),
    main: () => stageMin(lp.A, lp.b, lp.c, {
      certifyOptimalFace,
      certifyEquationConflict: checkLockedEquations && lp.A.length === originalRows,
      retainPartialBlocks:certifyOptimalFace,
      retainExactPrimal: certifyOptimalFace,
    }),
  });
  const session = locks.control.session(options.exactVerification === true, options.exactVerification === false,
    options.fastProbe === true, !!options.inspectActivityDomain, certifyOptimalFace);
  const { result: staged, failed: requiredNumericStageFailed } =
    session === 'numeric' ? withNumericStages(runOrdered)
      : session === 'certified' ? withCertifiedStages(runOrdered)
      : runOrdered(session === 'probe'
        ? createNumericProbeSession(createLpStageSession(), g.drivers.filter(driver => driver.discrete && driver.fixedCount == null)
          .map(driver => driver.recipes.map((_, index) => scaleIdx.get(`${driver.id}#${index}`)!))) : createLpStageSession());
  const r = reviewPartial(staged, requiredNumericStageFailed);
  if (unsafeStage) return solveMinMaxCore(g, { ...options, exactVerification:true }, recipeIndex);
  recordVerification(r);

  const action = locks.finalPlan({
    exact: requireExactVerification, fast: !!options.fastProbe, failed: requiredNumericStageFailed,
    ok: r.status === 'optimal' && !!r.x, verify: !!options.verifyProbe,
    incomplete: r.optimalFaceCertificateComplete !== true || unverifiedVariables.size > 0,
    unsupported: unsupportedSource,
    breakpoint: unsupportedBreakpointSources.length > 0 || unsupportedBreakpointFairness.length > 0,
    direct: lp.A.length === originalRows && !!(r.infeasibleCertificateComplete || r.equationConflict),
    balance: lp.unresolvedBalanceVariables.size > 0,
  }, () => {
    // A proof relying on an optional lock cannot close the original branch.
    const feasibility = originalTrial ?? lpMin(lp.A.slice(0, originalRows), lp.b.slice(0, originalRows), lp.c.map(() => 0), {
      certifyInfeasible: true, certifyEquationConflict: true,
    });
    return !!(feasibility.infeasibleCertificateComplete || feasibility.equationConflict);
  });
  if (action === 'retry-fast' || action === 'retry-numeric') {
    // Replay the original bounds and references without a new search node.
    return solveMinMaxCore(g, {
      ...options, fastProbe: false, verifyProbe: action === 'retry-fast',
      exactVerification: true, disableFixedCountConditioning: true,
    }, recipeIndex, action === 'retry-fast' && requiredNumericStageFailed && r.status === 'infeasible'
      && lp.A.length === originalRows ? fastFailures : 0);
  }
  if (action !== 'success' || !r.x) {
    // 分支定界节点只关心“该分支是否可行”；临时上下界不应触发昂贵的用户约束 IIS 删除过滤。
    if (action === 'conflict') {
      return { status: 'conflict', edges: [], scales: [], externals: [] };
    }
    // Only the original hard domain can support a user diagnosis.
    // In particular, no proposed integer count, temporary search bound,
    // import cap or objective lock may contribute to this proof.
    const claims = action === 'iis' ? lp.conflictRows() : undefined;
    const contradiction = (result: ReturnType<typeof lpMin>) => result.status === 'infeasible'
      && (result.infeasibleCertificateComplete === true || !!result.equationConflict);
    const prove = (A: number[][], b: number[]) => contradiction(lpMin(A, b, lp.c.map(() => 0), {
      certifyInfeasible: true, certifyEquationConflict: true,
    }));
    // The auxiliary fair face includes provisional integer pins. Its
    // exact rejection can exclude just that face for this fixed node.
    // The unrestricted subset still has to solve the original domain.
    if (supplyFace?.fair && claims && certifyOptimalFace && !unsupportedSource
        && !unsupportedBreakpointSources.length && !unsupportedBreakpointFairness.length
        && ((lp.A.length === originalRows && contradiction(r))
          || prove(lp.A.slice(0, originalRows), lp.b.slice(0, originalRows)))) {
      return { status: 'conflict', edges: [], scales: [], externals: [] };
    }
    const order = claims && locks.conflictPlan({
      eligible: certifyOptimalFace && !unsupportedSource &&
        !unsupportedBreakpointSources.length && !unsupportedBreakpointFairness.length,
      original: lp.A.length === originalRows && !lp.candidateOnlyRows.size,
      certified: contradiction(r),
    }, claims.map(group => group.size), () => prove(hardA, hardb));
    if (!order || !claims) {
      // The rounded surrogate cannot prove the original source constraints
      // infeasible. In particular, it must not authorize the import fallback.
      return unverifiedRows(g, bMat, mats,
        action === 'success' || action === 'iis' ? 'verification-incomplete' : action);
    }
    // The original hard conflict is now certified. Only computing its
    // user-facing subset may wait until the root replay decision.
    const diagnose = (): SolveResult => {
      // Try each control in its original order, including direction
      // constraints. A failed certificate leaves the control in the core.
      // We promise a conflicting subset, not that every member is necessary.
      const removed = new Set<number>();
      const entries = claims.map(group => group.entries());
      for (const group of order) {
        const [key, rows] = entries[group].next().value!;
        for (const row of rows) removed.add(row);
        const trial = hardRows.filter(i => !removed.has(i));
        // Keep the original row objects: exact source locks use their identity.
        if (prove(trial.map(i => lp.A[i]), trial.map(i => lp.b[i]))) claims[group].delete(key);
        else for (const row of rows) removed.delete(row);
      }
      const [pins, counts, caps, exports, imports] = claims.map(group => new Set(group.keys()));
      const constraints: SolverConstraintRef[] = [
        ...[...counts].map((id): SolverConstraintRef => {
          const driver = driverById.get(id)!;
          return {
            id: `driver:${id}:fixed-count`,
            kind: 'fixed-process-count',
            driverId: id,
            value: driver.fixedCount!,
            origin: 'user',
          };
        }),
        ...[...caps].map((id): SolverConstraintRef => ({
          id: `driver:${id}:capacity`,
          kind: 'process-capacity',
          driverId: id,
          value: driverById.get(id)!.capCount!,
          origin: 'user',
        })),
        ...[...pins].map((material): SolverConstraintRef => ({
          id: `boundary:${material}:fixed`,
          kind: 'fixed-boundary',
          material,
          value: bMat.get(material)!,
          origin: 'user',
        })),
        ...[...exports].map((material): SolverConstraintRef => ({
          id: `boundary:${material}:export-only`,
          kind: 'boundary-direction',
          material,
          direction: 'export-only',
          origin: exportOnlyOrigin.get(material) ?? 'user',
        })),
        ...[...imports].map((material): SolverConstraintRef => ({
          id: `boundary:${material}:import-only`,
          kind: 'boundary-direction',
          material,
          direction: 'import-only',
          origin: importOnlyOrigin.get(material) ?? 'user',
        })),
      ];
      return {
        status: 'conflict',
        edges: [],
        scales: [],
        externals: [],
        conflict: {
          driverIds: [...counts, ...caps],
          materialIds: Array.from(new Set([...pins, ...exports, ...imports])),
          phase: 'continuous',
          constraints,
        },
      };
    };
    const pending = Object.hasOwn(options, ROOT_IIS) && options[ROOT_IIS];
    if (!pending) return diagnose();
    pending.finish = diagnose;
    return { status: 'conflict', edges: [], scales: [], externals: [] };
  }

  const x = r.x, { N, extP, extN } = lp;
  // Use the same primal witness for reported quantities and all candidate
  // scores. Rounding each coordinate first can change a tied comparison.
  const faceValues = supplyFace ? new Map<number[], SourceRational>() : undefined;
  const exactCost = (cost: number[] | undefined) => {
    if (!cost || !r.exactValues) return;
    const total = exactQuantity(cost, r.exactValues, cost === supplyObjective ? lp.supplyCost?.terms : undefined);
    if (total) faceValues?.set(cost, total);
    return total;
  };
  const score = (cost: number[] | undefined, total = exactCost(cost)) =>
    cost ? (total && mixedApproximation(total)) ?? dot(cost, x) : 0;
  const sourceTotal = exactCost(sourcePriorityObjective);
  const sourceDisplay = sourceTotal && mixedApproximation(sourceTotal);
  const sourcePriority = sourceDisplay ?? (sourcePriorityObjective ? dot(sourcePriorityObjective, x) : 0);
  const sinkPriority = score(sinkPriorityObjective);
  const main = score(lp.c);
  const objective: LexicographicObjective = {
    breakpointImport: score(breakpointImportObjective),
    demandExcess: score(demandExcessObjective),
    materialEntities: score(materialEntitiesObjective),
    materialActivity: score(materialActivityObjective),
    residualExport: score(residualExportObjective),
    fairSupply: score(fairObjective),
    totalSupply: score(supplyObjective),
    reference: score(referenceObjective),
    sourcePriority,
    sinkPriority,
    main,
  };
  if (supplyFace) {
    const zero = rationalFromNumber(0);
    const exact = (cost: number[] | undefined) => cost ? faceValues?.get(cost) : zero;
    supplyFace.values = !r.exactValues ? undefined : {
      breakpointImport: exact(breakpointImportObjective),
      demandExcess: exact(demandExcessObjective),
      residualExport: exact(residualExportObjective),
      fairSupply: exact(fairObjective),
      totalSupply: exact(supplyObjective),
      sourcePriority: sourcePriorityObjective ? exactCost(sourceStage) : zero,
      materialEntities: exact(materialEntitiesObjective),
      materialActivity: exact(materialActivityObjective),
      reference: exact(referenceObjective),
      sinkPriority: sinkPriorityObjective ? exactCost(sinkStage) : zero,
      main: exact(lp.c),
    };
  }
  const attachObjective = <T extends SolveResult>(result: T): T => {
    Object.defineProperty(result, LEXICOGRAPHIC_OBJECTIVE, { value: objective });
    // Keep this witness local to the active integer search. The rounded
    // source price alone cannot distinguish zero from underflow.
    const receipts = Object.hasOwn(options, LEAF_RECEIPTS) && options[LEAF_RECEIPTS];
    const values = r.exactValues;
    if (rattleOnly && options.displaySpills && options.exactVerification === false && auditFloating
        && !requested && !certifyOptimalFace && !requireExactVerification && !requiredNumericStageFailed
        && !options.fastProbe && !options.verifyProbe && !options.residualExportTargets
        && !options.externalImportCaps && !options.driverBounds && !unsupportedSource
        && values === undefined && r.optimalFaceCertificateComplete === undefined && result.status === 'determined'
        && g.drivers.length <= 32 && g.boundaries.length <= 16 && breakpointImportObjective) {
      numericLeaves.set(result.scales, { drivers: g.drivers, score: objective.breakpointImport });
    }
    if (receipts && Object.hasOwn(result, 'verification') && result.verification?.complete === true
      && Object.hasOwn(r, 'optimalFaceCertificateComplete') && r.optimalFaceCertificateComplete === true
      && Object.hasOwn(r, 'exactValues') && values) {
      const sources = Object.hasOwn(options, SOURCE_RECEIPTS) && options[SOURCE_RECEIPTS];
      const witness = issueSourceReceipt(g.drivers, scaleIdx, result.scales, cSourcePriority, values,
        !!sources && !!sourceTotal && !result.verification.issues.length, sourceDisplay);
      if (witness & 1) receipts.set(result, objective);
      if ((witness & 2) && sources && sourceTotal) {
        sources.set(result, { objective, total: sourceTotal, drivers: g.drivers, fees: cSourcePriority });
      }
    }
    return result;
  };
  // The exact path describes the final optimal face by pinning every variable
  // with a positive reduced cost. Production deliberately skips that certificate,
  // so retain the ordinary numerical LP contract by locking the final objective
  // value before computing display ranges. Otherwise the range pass would inspect
  // the whole feasible domain and turn an already solved optimum into a false
  // "multiple solutions" result.
  const beforeMainLock = lp.A.length;
  if (locks.requiredStageActive({ key: 'main', cost: lp.c, certify: certifyOptimalFace })) {
    // If c is an exact multiple of a homogeneous unit row, c·x is
    // identically zero. Locking a rounded evaluation of c·x can introduce
    // an inconsistent equation. Arbitrary near multiples do not qualify.
    if (!locks.control.redundant(lp.c, lp.A, lp.b, hasMixedLock(lp.A))) appendObjectiveLock(lp.c, x);
  }
  // Stock handling changes net disposal, never the real input/output sides of
  // a recipe. Keep both sides even when they cancel to zero in conservation.
  const reportedGrossMats = new Set(settledBreakpointMats);
  for (const driver of g.drivers) for (const recipe of driver.recipes) {
    for (const material of Object.keys(recipe.materialFlows ?? {})) {
      if (surplusPolicies.has(material)) reportedGrossMats.add(material);
    }
  }
  const sourceQueries = new WeakMap<number[], Map<number, SourceRational>>();
  const keepSource = (q: number[], index: number, value: SourceRational | undefined, required = false) => {
    if (!certifyOptimalFace || (!required && !value)) return;
    let terms = sourceQueries.get(q);
    if (!terms) sourceQueries.set(q, terms = new Map());
    if (value) terms.set(index, value);
  };
  const edgeCoefficients = (driver: DriverNode) => {
    const byMaterial = new Map<Mat, {
      net: number[];
      netRate: number;
      materialFlow?: { input: number[]; output: number[] };
    }>();
    const coefficientsFor = (material: Mat) => {
      let coefficients = byMaterial.get(material);
      if (!coefficients) {
        coefficients = { net: new Array<number>(N).fill(0), netRate: 0 };
        byMaterial.set(material, coefficients);
      }
      return coefficients;
    };
    driver.recipes.forEach((recipe, recipeIndex) => {
      const index = scaleIdx.get(`${driver.id}#${recipeIndex}`)!;
      for (const [material, rate] of Object.entries(recipe.rates)) {
        if (!rate) continue;
        const coefficients = coefficientsFor(material);
        coefficients.net[index] = postCost(posting.sum, coefficients.net[index], rate);
        coefficients.netRate = postCost(posting.sum, coefficients.netRate, rate);
        if (recipe.phaseOutputs?.includes(material) || !legacyFlowMaterials.has(material) || (recipe.requiresExactRates && !recipe.exactRates?.[material])) {
          keepSource(coefficients.net, index, recipe.exactRates?.[material], recipe.requiresExactRates);
        }
      }
      for (const material of reportedGrossMats) {
        const input = materialFlowRate(recipe, material, 'input');
        const output = materialFlowRate(recipe, material, 'output');
        if (!(input > 0 || output > 0)) continue;
        // 同一配方等量产耗时净系数为零，仍须保留这一条原 driver/material 边发布两侧。
        const coefficients = coefficientsFor(material);
        const flow = coefficients.materialFlow ??= {
          input: new Array<number>(N).fill(0),
          output: new Array<number>(N).fill(0),
        };
        flow.input[index] = postCost(posting.sum, flow.input[index], input);
        flow.output[index] = postCost(posting.sum, flow.output[index], output);
        // Match the signed balance for one-sided ports, including those
        // explicitly attached by the breakpoint compiler.
        const rate = recipe.exactRates?.[material];
        if (netIdentifiesPort(recipe, material) && (recipe.phaseOutputs?.includes(material)
            || !legacyFlowMaterials.has(material) || (recipe.requiresExactRates && !rate))) {
          if (input > 0) keepSource(flow.input, index, rate && negateRational(rate), recipe.requiresExactRates);
          if (output > 0) keepSource(flow.output, index, rate, recipe.requiresExactRates);
        }
      }
    });
    return byMaterial;
  };
  const exchange = (positive: number, negative: number) => {
    // A dot starts at +0. Subtracting +0 must preserve the sign of -0.
    if (negative === 0) return positive === 0 && Object.is(negative, -0) ? 0 : positive;
    if (positive === 0) return -negative;
    return dot([1, -1], [positive, negative]);
  };
  if (options.fastProbe || options.verifyProbe) {
    const scales: ScaleResult[] = [];
    for (const d of g.drivers) d.recipes.forEach((recipe, recipeIndex) => {
      const i = scaleIdx.get(`${d.id}#${recipeIndex}`)!;
      const value = d.discrete && d.recipes.length === 1 ? snapAmount(x[i]) : x[i];
      if (rattleOnly && !Object.is(value, x[i])) {
        let raw = probeFractions.get(scales);
        if (!raw) probeFractions.set(scales, raw = new Map());
        raw.set(d.id, x[i]);
      }
      scales.push({ driver: d.id, recipe: recipe.id, value, determined: false });
    });
    const externals: ExternalResult[] = [];
    for (const [material, positiveIndex] of extP) {
      externals.push({
        material,
        value: exchange(x[positiveIndex], x[extN.get(material)!]),
        determined: false,
        fixed: bMat.get(material) != null,
      });
    }
    const edges: EdgeResult[] = [];
    for (const d of g.drivers) {
      for (const [material, coefficients] of edgeCoefficients(d)) {
        edges.push({
          driver: d.id,
          material,
          dir: coefficients.netRate >= 0 ? 'out' : 'in',
          value: Math.abs(dot(coefficients.net, x)),
          determined: false,
          ...(coefficients.materialFlow ? {
            materialFlow: {
              input: { value: Math.max(0, dot(coefficients.materialFlow.input, x)), determined: false },
              output: { value: Math.max(0, dot(coefficients.materialFlow.output, x)), determined: false },
            },
          } : {}),
        });
      }
    }
    const probe = attachObjective({ status: 'underdetermined', edges, scales, externals });
    // Only a complete optimum of the same node can discharge an apparent
    // fraction. Compare exact recipe sums before projecting them to f64.
    const replay = options[INTEGER_REPLAY];
    if (replay) {
      const values = r.exactValues;
      let accepted = nearGate(!!options.verifyProbe, requireExactVerification, certifyOptimalFace,
        !!r.optimalFaceCertificateComplete, !!values, requiredNumericStageFailed,
        unverifiedVariables.size, unsupportedLimits.length, lp.unresolvedCounts.size,
        lp.unresolvedBalanceVariables.size, unsupportedBreakpointSources.length, unsupportedBreakpointFairness.length)
        ?? refuseLegacy('integer.nearGate');
      for (const [id, count] of replay.counts) {
        if (!accepted) break;
        const d = g.drivers.find(driver => driver.id === id);
        const parts = d?.recipes.map((_, index) => values?.[scaleIdx.get(`${id}#${index}`)!]);
        const sum = parts && exactQuantity(parts.map(() => 1), parts);
        const target = rationalFromNumber(count);
        const comparison = sum && target ? compareRational(sum, target) : undefined;
        accepted = nearAxis(accepted, !!d, !!d?.discrete, d?.fixedCount != null, d?.recipes.length ?? 0,
          !!sum, !!target, comparison) ?? refuseLegacy('integer.nearAxis');
      }
      if (accepted) replay.proved = probe;
    }
    // Every reference equation has its own pair of deviation columns.
    // Dropping those columns cannot change the projected driver totals.
    // Withhold the hint if any other row was candidate-only.
    if (rattleOnly && options.fastProbe && isCanvasTrial() && hasMixedOptimum(x)
      && !unsupportedSource && lp.candidateOnlyRows.size === lp.referencePositive.size && !unverifiedVariables.size) {
      options[PROPOSAL_PROBE]?.add(probe);
    }
    return probe;
  }
  // Temporary outlets are measured in material units. Report their original
  // export columns separately so rescaling cannot erase a strict cost pin.
  const temporaryExports: number[] = [];
  for (const material of options.displaySpills ?? []) {
    const j = extN.get(material);
    if (j != null) temporaryExports.push(j);
  }
  const { certifiedZero, extraZero } = locks.ranges.facePins(N, certifyOptimalFace,
    preliminaryZeroPins, r.forcedZeroIndices ?? [], r.certifiedZeroIndices ?? [],
    temporaryExports, r.allPositiveReducedCostIndices ?? []);
  const rangeMode = locks.ranges.strategy(certifyOptimalFace, requireExactVerification,
    !requireExactVerification && !!options.displaySpills?.size);
  // Keep presentation work out of the proposal. Only the reference
  // totals of free discrete drivers enter the integer objective. A declined
  // proposal resumes the same LP witness with all original scale metadata.
  const finishReport = (): SolveResult => {
    let verifySpillFace = false;
    const makeFace = (zeroVariables: ReadonlySet<number>) => {
      const variables = Array.from({ length: N }, (_, variable) => variable)
        .filter((variable) => !zeroVariables.has(variable));
      const A: number[][] = [], b: number[] = [];
      for (let row = 0; row < lp.A.length; row++) {
        const projected = variables.map((variable) => lp.A[row][variable]);
        if (projected.every((value) => value === 0) && lp.b[row] === 0) continue;
        A.push(projected); b.push(lp.b[row]);
      }
      const nullspace = solveLinear(A, b, variables.length).nullspace.map((direction) => {
        const expanded = new Array<number>(N).fill(0);
        variables.forEach((variable, index) => { expanded[variable] = direction[index]; });
        return expanded;
      });
      // Every range uses this same projected domain. Each objective starts from
      // its own copy of the prepared feasible basis, including min/max pairs.
      const n = variables.length;
      const numeric = rangeMode === 1
        ? spillRangeQuery(A, b, n, n - nullspace.length) : undefined;
      const query = numeric === undefined ? createLpQuerySession(A, b, n) : numeric;
      if (!query) verifySpillFace = true;
      const range = (q: number[]) => {
        let objective: number[];
        const pair = locks.ranges.endpoints(!!query, verifySpillFace, upper => {
          if (!upper) objective = variables.map(variable => q[variable]);
          return query!(upper ? objective.map(value => -value) : objective);
        });
        if (!pair) {
          // A floating projection can reject a face that contains the
          // primary witness. Rebuild the same continuous problem once.
          const retry = rattleOnly ? locks.ranges.rangeResult(!requireExactVerification, false, undefined)
            === locks.ranges.RangeResult.Retry : pair === null;
          if (retry) verifySpillFace = true;
          return;
        }
        const [lo, hi] = pair;
        const min = lo.status === 'unbounded' ? -Infinity : lo.value;
        const max = hi.status === 'unbounded' ? Infinity : -hi.value;
        const state = rtRangeState(min, max, DET) ?? (rattleOnly ? undefined
          : legacyCalculation('linsolve.rangeState', () =>
            Number.isNaN(min) || Number.isNaN(max) || min > max + DET ? 0 : max - min < DET ? 1 : 2));
        if (rattleOnly) {
          const action = locks.ranges.rangeResult(!requireExactVerification, true, state);
          if (action === locks.ranges.RangeResult.Retry) verifySpillFace = true;
          if (action === locks.ranges.RangeResult.Fixed || action === locks.ranges.RangeResult.Varying) {
            return { rng: { min, max }, fixed: action === locks.ranges.RangeResult.Fixed };
          }
          return;
        }
        if (!state) return undefined;
        return { rng: { min, max }, fixed: state === 1 };
      };
      return { nullspace, range };
    };
    // An unrelated failed component cannot justify applying a floating
    // uniqueness tolerance to a certified interval, however narrow.
    const face = rangeMode === 2 ? undefined : makeFace(certifiedZero);
    const faceEpoch = kernelFailureEpoch();
    const audited = rangeMode === 2 ? certifiedBlocks(lp.A, lp.b, N, certifiedZero, r) : undefined;
    let strict: ReturnType<typeof certifiedFace>;
    // A rejected count row is only a numeric hint, including for a single recipe.
    const fixedGroups = g.drivers.filter((driver) => driver.fixedCountOrigin !== 'solver' && driver.fixedCount != null
      && (!rattleOnly || !lp.unresolvedCounts.has(driver.id))
      && Number.isFinite(driver.fixedCount) && driver.fixedCount >= 0).map((driver) => ({
      indices: driver.recipes.map((_, index) => scaleIdx.get(`${driver.id}#${index}`)!),
      value: driver.fixedCount!,
    }));
    let hardQuery: ReturnType<typeof locks.hardQueries> | null = null;
    let sourceQuery: ReturnType<typeof locks.hardQueries> | null = null;
    const knownHardQuantity = (q: number[]): number | undefined => {
      hardZeros ??= new Set(lpForcedZeroIndices(hardA, hardb, N));
      const covered = new Set<number>();
      let value = 0;
      for (const group of fixedGroups) {
        const coefficient = q[group.indices[0]];
        // A multi-recipe pin fixes only the total. It cannot certify any one
        // recipe unless this quantity assigns the same coefficient to all of them.
        if (coefficient == null || coefficient === 0
          || !group.indices.every((index) => q[index] === coefficient)) continue;
        group.indices.forEach((index) => covered.add(index));
        value += coefficient * group.value;
      }
      if (!Number.isFinite(value) || q.some((coefficient, index) => coefficient !== 0
        && !covered.has(index) && !hardZeros!.has(index))) return undefined;
      return value;
    };
    type Determination = { determined: boolean; value?: number; precise?: SourceRational; rng?: FlowRange; indeterminateReason?: IndeterminateReason };
    const determinationCache = new Map<string, Determination>();
    const det = (q: number[]): Determination => {
      const source = sourceQueries.get(q);
      const key = source ? q.join(',') + '|' + JSON.stringify([...source]) : q.join(',');
      const previous = determinationCache.get(key);
      const result = locks.ranges.determine({
        cached: previous, source: !!source, certified: rangeMode === 2,
        exact: requireExactVerification, extra: extraZero.length > 0,
        classify(sourced) {
          // A declared total beats a rounded vertex. Different source fractions
          // can share that same rounded coefficient, so a sourced query checks
          // only unresolved support, without count pins or hard zeros.
          if (sourced) {
            if (sourceQuery === null) sourceQuery = locks.hardQueries(N, [], new Set(), unverifiedVariables);
          } else if (hardQuery === null) {
            hardZeros ??= new Set(lpForcedZeroIndices(hardA, hardb, N));
            hardQuery = locks.hardQueries(N, fixedGroups, hardZeros, unverifiedVariables);
          }
          return (sourced ? sourceQuery : hardQuery)?.(q)
            ?? legacyCalculation('locks.hardQuantity', () => ({
              value: sourced ? undefined : knownHardQuantity(q),
              unverified: [...unverifiedVariables].some(variable => q[variable] !== 0),
            }));
        },
        project(narrow) {
          // Preserve the public near-tie interval. Apply all strict reduced
          // cost pins only when the larger face actually varies.
          if (!narrow) return audited?.(q, source);
          strict ??= certifiedBlocks(lp.A, lp.b, N, new Set([...certifiedZero, ...extraZero]), r);
          return strict?.(q, source);
        },
        // An arbitrarily small nonzero derivative can span a large interval.
        structural: () => locks.ranges.structural(face!.nullspace, direction => dot(q, direction)),
        range: () => face!.range(q),
      });
      if (previous) return result;
      const value = locks.ranges.refine(result, certifyOptimalFace, !!r.exactValues,
        !!r.optimalFaceCertificateComplete, () => {
          // Round once, after summing exact products. Rounding each coordinate
          // can cancel the entire signal, even for a unit flow.
          const total = exactQuantity(q, r.exactValues!, source);
          const rounded = total && mixedApproximation(total);
          return total && rounded != null ? { total, value: rounded } : undefined;
        });
      determinationCache.set(key, value);
      return value;
    };
    const unit = (i: number) => { const e = new Array<number>(N).fill(0); e[i] = 1; return e; };
    const magRange = supplyKernel.magnitudeRange;

    const scales: ScaleResult[] = [];
    for (const d of g.drivers) d.recipes.forEach((rc, ri) => {
      const i = scaleIdx.get(`${d.id}#${ri}`)!;
      // 单配方离散驱动的求解值本应为整数；吸附单纯形留下的机器精度尾差，避免节点显示 2.0000000000000004。
      const dd = det(unit(i));
      const rawValue = dd.value ?? x[i];
      const value = !certifyOptimalFace && d.discrete && d.recipes.length === 1 ? snapAmount(rawValue) : rawValue;
      const scale: ScaleResult = { driver: d.id, recipe: rc.id, value, determined: dd.determined,
        ...(dd.indeterminateReason ? { indeterminateReason: dd.indeterminateReason } : {}),
        ...(!dd.determined && dd.rng ? { range: dd.rng } : {}) };
      if (dd.precise) recordAmount(scale,dd.precise);
      scales.push(scale);
    });
    const externals: ExternalResult[] = [];
    for (const [m, pi] of extP) {
      const ni = extN.get(m)!;
      const q = unit(pi);
      q[ni] = -1;
      const dd = det(q);
      // A representable surplus may be lost in a subtraction of rounded
      // rates. For a certified one-way outlet, round the exact export once.
      const exportValue = options.displaySpills?.has(m) && dd.determined && r.optimalFaceCertificateComplete
        && r.exactValues?.[pi]?.numerator === '0' ? r.exactValues[ni] : undefined;
      const excess = exportValue && mixedApproximation(exportValue);
      const value = excess == null ? dd.value ?? exchange(x[pi], x[ni]) : exchange(0, excess);
      // When an optional interval accompanies a confirmed singleton, it
      // describes the displayed coordinate. Do not expose a pair of stale
      // floating endpoints that can be reversed or exclude the value.
      // Already equal endpoints keep their original signed zero bits.
      // A private integer-order witness binds those bits exactly.
      const range = rattleOnly && dd.determined && dd.rng
        && (dd.rng.min !== value || dd.rng.max !== value) ? { min:value, max:value } : dd.rng;
      const external = {
        material: m,
        value,
        determined: dd.determined,
        fixed: bMat.get(m) != null,
        ...(dd.indeterminateReason ? { indeterminateReason: dd.indeterminateReason } : {}),
        ...(range ? { range } : {}),
      };
      if (dd.precise && external.value === dd.value) {
        recordExchange(external,dd.precise,bMat.get(m) ?? 0,sourceLimits.has(m) ? bExact.get(m) : undefined);
      }
      externals.push(external);
    }
    // A floating Phase I can accept a residual larger than a small user's
    // request. Recheck the same continuous problem before a candidate can
    // be published. Do not restart the enclosing integer search or count a
    // second node. This retry cannot call itself with verification enabled.
    // Each net exchange equals the negative sum of the incident recipe
    // rates. A varying net alongside entirely fixed scales warrants a
    // fresh range check, even if the proposed point balances perfectly.
    const retryRange = locks.ranges.review(requireExactVerification,
      externals.some(e => !e.determined && e.indeterminateReason === 'multiple-solutions'),
      scales.every(s => s.determined), externals.some(e => e.fixed),
      () => needsRowVerification(x, scales),
      () => locks.ranges.missedCap(externals, bMat),
      () => locks.ranges.tinyScale(scales, EPS));
    if (retryRange) return solveMinMaxCore(g, { ...options, exactVerification:true }, recipeIndex);
    const materialFlowResult = (coefficients: number[]): NonNullable<EdgeResult['materialFlow']>['input'] => {
      const result = det(coefficients);
      const flow = {
        value: supplyKernel.positivePart(result.value ?? dot(coefficients, x)),
        determined: result.determined,
        ...(result.indeterminateReason ? { indeterminateReason: result.indeterminateReason } : {}),
        ...(!result.determined && result.rng ? {
          range: {
            min: supplyKernel.positivePart(result.rng.min), max: supplyKernel.positivePart(result.rng.max),
            ...(result.rng.optimal ? { optimal: {
              min: supplyKernel.positivePart(result.rng.optimal.min), max: supplyKernel.positivePart(result.rng.optimal.max),
            } } : {}),
          },
        } : {}),
      };
      if (result.precise) recordAmount(flow,result.precise);
      return flow;
    };
    // A numeric solve may have rounded its last objective lock. Recompute a
    // separately displayed range on the same integer assignment and previous
    // locks. The probe never changes the chosen plan or its search budget.
    const publishedRange = locks.ranges.publisher(requireExactVerification, !!options.fastProbe,
      requiredNumericStageFailed, () => {
        const rows = lp.A.slice(0, beforeMainLock), rhs = lp.b.slice(0, beforeMainLock);
        const best = lpMin(rows, rhs, lp.c, { certifyOptimalFace: true, retainExactPrimal: true });
        return best.status === 'optimal' && best.optimalFaceCertificateComplete
          ? certifiedFace(rows, rhs, N, new Set([...(best.forcedZeroIndices ?? []),
            ...(best.allPositiveReducedCostIndices ?? [])]), best.exactValues) : undefined;
      });
    const edges: EdgeResult[] = [];
    for (const d of g.drivers) {
      for (const [material, coefficients] of edgeCoefficients(d)) {
        const dd = det(coefficients.net);
        const direction = certifyOptimalFace && dd.determined && dd.value ? dd.value : coefficients.netRate;
        const e: EdgeResult = {
          driver: d.id,
          material,
          dir: direction >= 0 ? 'out' : 'in',
          value: Math.abs(dd.value ?? dot(coefficients.net, x)),
          determined: dd.determined,
          ...(dd.indeterminateReason ? { indeterminateReason: dd.indeterminateReason } : {}),
        };
        if (!dd.determined && dd.rng) {
          const range = d.reportRangeFor === material && dd.indeterminateReason === 'multiple-solutions'
            ? publishedRange(coefficients.net, dd.rng) : dd.rng;
          e.range = magRange(range.min, range.max);
          if (dd.rng.optimal) e.range.optimal = magRange(dd.rng.optimal.min, dd.rng.optimal.max);
        }
        if (coefficients.materialFlow) e.materialFlow = {
          input: materialFlowResult(coefficients.materialFlow.input),
          output: materialFlowResult(coefficients.materialFlow.output),
        };
        if (dd.precise) recordAmount(e,dd.precise);
        edges.push(e);
      }
    }
    const breakpointSupplyFlows = g.breakpointSupplyQueries?.map((group) => {
      const fromKernel = supplyKernel.projection(N, driverById, scaleIdx, group, lp.breakpointAllocations);
      const coefficients = fromKernel ?? legacyCalculation('supply.project', () => {
        const coefficients = new Array<number>(N).fill(0);
        for (const driverId of group.regionDriverIds) driverById.get(driverId)?.recipes.forEach((recipe, ri) => {
          coefficients[scaleIdx.get(`${driverId}#${ri}`)!] += recipe.rates[group.material] ?? 0;
        });
        // 先扣掉本区已经消耗的份额；上一层实际送入本区的量可继续加工后送出。
        // 9入10出的自循环只有净1可供别区，不能把同一份内部周转量再次算作供给10。
        for (const allocation of lp.breakpointAllocations) if (allocation.supply.material === group.material
          && allocation.regionId === group.regionId) coefficients[allocation.index] += 1;
        return coefficients;
      });
      if (certifyOptimalFace) {
        for (const id of group.regionDriverIds) driverById.get(id)?.recipes.forEach((recipe, ri) => {
          if (!recipe.rates[group.material]) return;
          const rate = recipe.exactRates?.[group.material];
          if (recipe.phaseOutputs?.includes(group.material) || !legacyFlowMaterials.has(group.material) || (recipe.requiresExactRates && !rate)) {
            keepSource(coefficients, scaleIdx.get(`${id}#${ri}`)!, rate, recipe.requiresExactRates);
          }
        });
      }
      const flow = materialFlowResult(coefficients);
      if (flow.range?.optimal) flow.range = flow.range.optimal;
      // 只有总量已被最优面证明唯一，才把认证代表点的精确 q·x 作为派生来源。
      // 例如 2×(13/3) 必须继续保留为 26/3，不能把舍入后的8.666…再写成硬等式。
      const exactValue = flow.determined && r.exactValues
        ? exactQuantity(coefficients, r.exactValues, sourceQueries.get(coefficients)) : undefined;
      return { id: group.id, ...flow, ...(exactValue ? { exactValue } : {}) };
    });
    // A rejected basis or projected endpoint invalidates the numerical
    // face. Certify this same fixed integer assignment once, before any
    // range can be published. The exact pass never calls spillRangeQuery.
    if (verifySpillFace) return solveMinMaxCore(g, { ...options, exactVerification:true }, recipeIndex);
    // Ordinary floating elimination is a proposal. It may miss a whole
    // direction even if every rounded residual is zero. Rebuild from the
    // original graph, before floating objective locks and row reduction.
    // Only this continuous problem is checked. Neither the integer tree
    // nor its budget is restarted. A matching check owns no public receipt.
    if (rattleOnly && auditFloating) {
      const replacement = rtReviewPublication(auditFloating,
        { scales, edges, externals, breakpointSupplyFlows },
        () => solveMinMaxCore(g, { ...options, exactVerification:true, [ROOT_REPORT]:undefined }, recipeIndex));
      if (replacement) return replacement;
    }
    const allDet = scales.every((s) => s.determined)
      && edges.every((e) => e.determined && (!e.materialFlow || (e.materialFlow.input.determined && e.materialFlow.output.determined)))
      && externals.every((e) => e.determined);
    const verificationIssues = certificateIssues.map((issue) => {
      const variables = new Set(issue.variables);
      const affectedRecipes = g.drivers.flatMap((driver) => driver.recipes
        .filter((_, index) => variables.has(scaleIdx.get(`${driver.id}#${index}`)!)));
      return {
        reason: issue.reason,
        driverIds: g.drivers.filter((driver) => driver.recipes.some((_, index) => variables.has(scaleIdx.get(`${driver.id}#${index}`)!))).map((driver) => driver.id),
        // Closed materials have no external variable, but their conservation row
        // can still fail verification even when every incident scale is a source pin.
        materialIds: [...mats].filter((material) => variables.has(extP.get(material)!)
          || variables.has(extN.get(material)!) || affectedRecipes.some((recipe) => !!recipe.rates[material])),
      };
    });
    const pendingRange = [...determinationCache.values()].some((value) => value.indeterminateReason === 'verification-incomplete');
    const { complete: verificationComplete, determined, rangeIssue } =
      locks.verificationReport(allDet, verificationIssues.length > 0, pendingRange)
      ?? legacyCalculation('locks.verificationReport', () => {
        const complete = verificationIssues.length === 0 && !pendingRange;
        return { complete, determined: allDet && complete, rangeIssue: verificationIssues.length === 0 && pendingRange };
      });
    // A zero at the selected vertex says nothing about the rest of the
    // optimal face. Never close an outlet to calculate a display range.
    // The preliminary locks are already in lp.A. Positive reduced costs
    // from the last objective supply the remaining exact zero pins.
    let displayed = externals;
    const temporary = options.displaySpills;
    if (temporary && locks.ranges.eligible(temporary.size > 0, certifyOptimalFace, verificationComplete,
      !!r.optimalFaceCertificateComplete)) {
      const finalPins = r.allPositiveReducedCostIndices ?? [];
      const pinned = new Set([...certifiedZero, ...finalPins]);
      const pending = new Map<Mat, number>();
      const zero = new Set<Mat>();
      for (const e of externals) {
        const column = extN.get(e.material)!;
        const action = locks.ranges.outlet(temporary.has(e.material), e.determined, e.value === 0,
          pinned.has(extP.get(e.material)!), pinned.has(column));
        if (action === 1) zero.add(e.material);
        if (action === 2) pending.set(e.material, column);
      }
      const columns = [...pending.values()];
      const proven = locks.ranges.prove(columns, () => {
        // Maximise the sum of the remaining nonnegative exports. Only
        // a certified maximum of zero proves every one vanishes. Leave
        // them visible if the auxiliary proof exceeds its own limits.
        // The auxiliary domain keeps every earlier pin and appends the
        // final ones. If it enforces every zero of a full-rank face,
        // it contains at most one point. The exact witness must still
        // satisfy every appended pin. Then it maximizes any objective.
        const point = r.exactValues;
        if (rattleOnly && locks.ranges.pointReuse({
          exact: requireExactVerification, pointFace: isPointFace(audited), columns: N,
          rows: lp.A.length, mainLock: beforeMainLock, epoch: kernelFailureEpoch(), faceEpoch,
          point, certified: certifiedZero, preliminary: preliminaryZeroPins,
          forced: r.forcedZeroIndices ?? [], final: finalPins,
        })) {
          return { status: r.status, optimalFaceCertificateComplete: r.optimalFaceCertificateComplete, exactValues: point };
        }
        const extra = finalPins.filter(j => !preliminaryZeroPins.has(j)).map(coordinateRow);
        const cost = new Array<number>(N).fill(0);
        for (const j of columns) cost[j] = -1;
        return lpMin([...lp.A, ...extra], [...lp.b, ...extra.map(() => 0)], cost,
          { certifyOptimalFace: true, retainExactPrimal: true });
      });
      if (proven) for (const m of pending.keys()) zero.add(m);
      if (zero.size) displayed = externals.filter(e => {
        const outlet = temporary.has(e.material), certified = zero.has(e.material);
        return spillKernel.spillVisible(outlet, certified, e.determined, e.value === 0)
          ?? legacyCalculation('integer.spillVisible', () => !(outlet && certified && e.determined && e.value === 0));
      });
    }
    return attachObjective({
      status: determined ? 'determined' : 'underdetermined', edges, scales, externals: displayed,
      ...(displayed !== externals && temporary
        ? { activitySpills: externals.filter(e => temporary.has(e.material)).map(e => e.material) }
        : {}),
      ...(breakpointSupplyFlows ? { breakpointSupplyFlows } : {}),
      verification: {
        complete: verificationComplete,
        issues: rangeIssue
          ? [{ reason: 'range-verification', driverIds: [], materialIds: [] }]
          : verificationIssues,
      },
    });
  };
  const report = options[ROOT_REPORT];
  if (report && deferRootReport(
    report.ordinary, report.shared, report.discrete, report.provider,
    requireExactVerification && certifyOptimalFace && rangeMode === 2 && r.optimalFaceCertificateComplete === true,
    !!r.exactValues,
    !unverifiedVariables.size && !certificateIssues.length && !r.partialDomainInfeasible
      && !unsupportedSource && !unsupportedBreakpointSources.length && !unsupportedBreakpointFairness.length,
    report.retry,
  )) {
    // A unit query has no authored coefficient. Its certified answer is
    // this exact coordinate rounded once. An unresolved range would keep
    // x[i] instead. Require both possibilities to agree bit for bit.
    if (new Set(g.drivers.map(d => d.id)).size !== g.drivers.length) return finishReport();
    const scales: ScaleResult[] = [];
    for (const driver of g.drivers) {
      if (!driver.discrete || driver.fixedCount != null) continue;
      for (const [index, recipe] of driver.recipes.entries()) {
        const i = scaleIdx.get(`${driver.id}#${index}`)!;
        const source = r.exactValues?.[i];
        const value = source && mixedApproximation(source);
        if (value == null || !Number.isFinite(value) || !Object.is(value, x[i])) return finishReport();
        scales.push({ driver: driver.id, recipe: recipe.id, value, determined: false });
      }
    }
    const provisional: SolveResult = { status: 'underdetermined', scales, edges: [], externals: [] };
    report.continuations.set(provisional, finishReport);
    return provisional;
  }
  return finishReport();
}

// ============================================================================
// 整数版 min/max:离散驱动=整数台数。先求严格连续理想点，再以每个离散驱动
// 全部 recipe scale 之和为整数变量做 branch-and-bound：v≤floor(v*) / v≥ceil(v*)。
// 搜索词典序为固定供给利用 → 来源优先级 → 距连续理想点的 L1 距离 → 去处优先级 → 原 main；
// 分支产生的临时只出余量口因此只能吸收取整残余，不能反向截短原生产链。
// 节点预算耗尽返回显式 incomplete/underdetermined；只有穷尽整数树无叶子才报 integer-rounding 冲突。
// ============================================================================
export interface SolveIntMinMaxOptions {
  /** 分支节点上限；用于同步求解的确定性运算预算，而非依赖机器速度的墙钟超时。 */
  maxSearchNodes?: number;
  /**
   * 仅用于内部探测与对照测试。公开图和分量的最终结果均要求认证。
   */
  exactVerification?: boolean;
}

export interface SolveIntCoreOptions extends SolveIntMinMaxOptions {
  /** Private observation for component reuse. Never changes a solver decision. */
  onReplayConstraint?: (rule: 'reserve' | 'same-budget' | 'wide-budget') => void;
  /** 第二轮局部加工只允许使用基准解已经使用的图外输入。 */
  residualImportCaps?: ReadonlyMap<Mat, number>;
  /** 第二轮局部加工严格最大化的末端断点；首版只允许一个，避免跨量纲合并。 */
  residualExportTargets?: ReadonlySet<Mat>;
  /** 第二轮保持已认证来源整数不变，同时让它继续参与候选的精确物化。 */
  residualDriverBounds?: ReadonlyMap<string, DriverSearchBound>;
  /** 防止认证后的收尾再次递归生成同一批余量预算。 */
  skipResidualFinish?: boolean;
}

export function solveIntMinMax(g: Graph, options: SolveIntMinMaxOptions = {}): SolveResult {
  return solveIntegerGraph(g, options, false);
}

/** @internal The repair planner observes only successful, checked candidates.
 * A rejected trial never supplies constraints for the original explanation. */
export function solveRepairCandidate(g: Graph, options: SolveIntMinMaxOptions): SolveResult | undefined {
  const result = solveIntegerGraph(g, rattleOnly ? { ...options, exactVerification: true } : options,
    false, rattleOnly);
  if (result.status === 'conflict' || result.integerSearch?.complete === false
      || result.verification?.complete === false || (rattleOnly && !result.verification?.complete)) return;
  return result;
}

/** @internal Only for the records assembled by the store, never arbitrary caller objects. */
export function solveProjectedIntMinMax(
  g: Graph, options: SolveIntMinMaxOptions = {}, onReplayConstraint?: SolveIntCoreOptions['onReplayConstraint'],
): SolveResult {
  const epoch = kernelFailureEpoch();
  const result = solveIntegerGraph(g, { ...options, onReplayConstraint }, true);
  if (rattleOnly && options.exactVerification === false && epoch === kernelFailureEpoch()) {
    const leaf = numericLeaves.get(result.scales);
    if (leaf) {
      numericLeaves.delete(result.scales);
      const key = rememberNumericLeaf(g, result, leaf.drivers, leaf.score);
      if (key) orderOwners.set(result,key);
    }
  }
  return result;
}

function solveIntegerGraph(g: Graph, options: SolveIntCoreOptions, projected: boolean, repairTrial = false): SolveResult {
  const missing = missingSource(g, graph => solveIntegerGraph(graph, options, projected));
  if (missing) return missing;
  const prepared = prepareBreakpointSupplies(g, (graph) => solveIntMinMaxCore(graph, options, true, projected));
  const base = withBreakpointSupplyVerification(prepared,
    solveIntMinMaxCore(prepared, options, false, projected, repairTrial));
  return withMaterialSurplusBalances(prepared, base);
}

import * as tree from './rt/treecontrol';
import * as outer from './rt/outer';

function solveIntMinMaxCore(
  g: Graph, options: SolveIntCoreOptions = {}, continuousOnly = false, projected = false, repairTrial = false,
): SolveResult {
  assertStrictClosedMaterials(g);
  // A reversed breakpoint trial or a residual graph builds its own schedule.
  const recipeIndex = projected ? indexRecipes(g) : undefined;
  const withConflictPhase = (result: SolveResult, phase: SolverConflictPhase): SolveResult => (
    result.status === 'conflict'
      ? { ...result, conflict: { driverIds: [], materialIds: [], ...result.conflict, phase } }
      : result
  );
  const explicitSupplyMats = new Set<Mat>();
  const outputDemandMats = new Set<Mat>();
  const importableBoundaryMaterials = new Set<Mat>();
  const existB = new Set<Mat>();
  const supplyTargets: { material: Mat; target: number; maximize: true }[] = [];
  for (const boundary of g.boundaries) {
    const target = boundaryLimit(boundary);
    // 输出需求取所有同名界。同物料的首个原图界允许进口时，关口试算才限制其新增外补。
    const role = tree.boundaryRoles(!existB.has(boundary.material), !!boundary.exportOnly, target);
    if (role.demand) outputDemandMats.add(boundary.material);
    if (role.importable) importableBoundaryMaterials.add(boundary.material);
    existB.add(boundary.material);
    const kind = supplyKernel.supplyClass(boundary.surplusPolicy === 'hold', !!boundary.maximizeImport,
      boundary.penaltyIn ?? 0, target, TOL);
    if (kind !== 0) explicitSupplyMats.add(boundary.material);
    if (kind === 2) supplyTargets.push({ material: boundary.material, target: target!, maximize: true });
  }
  // 只有普通需求图可以把全部内部产物视为共同的取整余量域。固定供给图必须先验证唯一
  // 供给断点；否则任何“全开”回退都会把本应闲置的供给拉进歧义出口。
  const mayOpenAllSearchSpills = supplyTargets.length === 0;
  const supplyMetric = (result: SolveResult): [number, number] => {
    if (result.status === 'conflict' || supplyTargets.length === 0) return [-Infinity, -Infinity];
    const metric = supplyAmounts(result.externals, supplyTargets);
    if (metric !== undefined) return metric;
    return legacyCalculation('integer.supplyMetric', () => {
      const ratios = supplyTargets.map(({ material, target }) => {
        const actual = result.externals.find((external) => external.material === material)?.value ?? 0;
        return Math.max(0, Math.min(1, actual / target));
      });
      return [Math.min(...ratios), ratios.reduce((sum, ratio) => sum + ratio, 0)];
    });
  };
  const betterSupply = (left: SolveResult, right: SolveResult): boolean => {
    const leftMetric = supplyMetric(left), rightMetric = supplyMetric(right);
    const better = spillKernel.spillBetter(leftMetric, rightMetric);
    if (better !== undefined) return better;
    return legacyCalculation('integer.supplyOrder', () => leftMetric[0] > rightMetric[0] + 1e-7
      || (Math.abs(leftMetric[0] - rightMetric[0]) <= 1e-7 && leftMetric[1] > rightMetric[1] + 1e-7));
  };
  const supplySatisfied = (result: SolveResult): boolean =>
    spillKernel.spillSatisfied(result.externals, supplyTargets)
    ?? legacyCalculation('integer.supplySatisfied', () => supplyTargets.every(({ material, target }) => {
      const actual = result.externals.find((external) => external.material === material)?.value ?? 0;
      return actual >= target - Math.max(TOL, Math.abs(target) * 1e-6);
    }));
  // 取整(向上)会让上游离散/转化器**过产**:蛋→孵化屠宰→肉、麦粒→烤炉→面包、藤→生长度… 整数台数产出 > 下游能吃 → 盈余。
  // 给每个「无显式边界、被某驱动净产出」的中间物准备**软惩罚单向排放口**(penalty=SOFT ≫ 内部走线的 ε):
  //  · LP 优先把盈余顺转化器流到**叶子输出口**(蛋→屠宰→肉→烤→烤肉串叶子)→ 蛋被吃光、不错排成 I/O;
  //  · 只有结构上无处可去(配比瓶颈/困住生长度)才从中间口排盈余;
  //  · 中间物是结构上闭合的物质,**绝不允许从这个临时口进口**。缺口应推动上游取整、落到真实外部口或报告冲突。
  //  软惩罚 ≪ 一台离散(=1)→ 钉死/取整不受干扰;但 ≫ 叶子口/走线的 ε → 能内部消化就不从中间排。
  //  ⚠️ 分数理想解必须先在**原始闭合图**上求。只有原图不可行(已有固定整数余量),或逐个定整后确实不可行时,
  //     才打开这些单向排放口。否则临时口会改变理想规模(潮汐泉硫→棕榈循环会从 23.076 株被缩成 0.395 株)。
  const SOFT = 1e-2;
  const strictClosedMaterials = new Set(g.strictClosedMaterials ?? []);
  const ventCand = new Set<Mat>(); // 被任一驱动净产出、无显式边界的中间物(取整后可能盈余)
  for (const d of g.drivers) {
    // 多 recipe 是可独立分配规模的替代路线，不能把它们的 rate 直接相加后再判符号；
    // 只要任一路线会产出该物质，整数分支就可能留下需要吸收的余量。
    for (const recipe of d.recipes) for (const [material, rate] of Object.entries(recipe.rates)) {
      const boundary = existB.has(material), closed = strictClosedMaterials.has(material);
      if (spillKernel.spillVent(boundary, closed, rate)
        ?? legacyCalculation('integer.spillVent', () => rate > 1e-9 && !boundary && !closed)) {
        ventCand.add(material);
      }
    }
  }
  // 排放口=**只出不进**。理想解先尝试真实闭合图;一旦开始钉整数,每轮都带着排放口重解,
  // 否则上游向上取整的盈余会反过来逼下游也放大(测试 ⑫:植物 2 会把动物从 1 逼成 1.25→2)。
  // 真实的外部输入、balance、叶子 auto 仍已存在于 gg.boundaries,不受此限制。
  // 同一求解中，普通整数树的每次松弛通常都用同一组临时口。只在集合变化时
  // 重新取得 UTF-16 顺序，避免反复排序，仍按原图边界在前的顺序生成 LP。
  let priorSpillOrder: Mat[] | undefined;
  const graphWithSpillsOpen = (gg: Graph, mats: Mat[]): Graph => {
    if (mats.length === 0) return gg;
    const open = new Set(mats);
    for (const material of gg.strictClosedMaterials ?? []) open.delete(material);
    if (open.size === 0) return gg;
    if (priorSpillOrder?.length !== open.size || !priorSpillOrder.every(material => open.has(material))) {
      const names = [...open];
      priorSpillOrder = rattleOnly
        ? branchIdOrder(names) ?? refuseLegacy('integer.spillBoundaryOrder')
        : names.sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
    }
    return {
      ...gg,
      boundaries: [
        ...gg.boundaries,
        ...priorSpillOrder.map((m) => ({
          material: m,
          penalty: SOFT,
          exportPriority: 1,
          exportOnly: true,
          directionOrigin: 'solver' as const,
        })),
      ],
    };
  };
  const solveWithSpillsOpen = (
    gg: Graph,
    mats: Mat[],
    localOptions: SolveMinMaxCoreOptions = {},
  ): SolveResult => {
    const externalImportCaps = new Map(options.residualImportCaps ?? []);
    for (const [material, cap] of localOptions.externalImportCaps ?? []) {
      externalImportCaps.set(material, intersectBound(false, externalImportCaps.get(material) ?? Infinity, cap));
    }
    const driverBounds = new Map(options.residualDriverBounds ?? []);
    for (const [driverId, bound] of localOptions.driverBounds ?? []) {
      const inherited = driverBounds.get(driverId);
      driverBounds.set(driverId, {
        ...(inherited?.min != null || bound.min != null
          ? { min: intersectBound(true, inherited?.min ?? -Infinity, bound.min ?? -Infinity) }
          : {}),
        ...(inherited?.max != null || bound.max != null
          ? { max: intersectBound(false, inherited?.max ?? Infinity, bound.max ?? Infinity) }
          : {}),
      });
    }
    return solveMinMaxCore(graphWithSpillsOpen(gg, mats), {
      exactVerification: options.exactVerification,
      ...localOptions,
      // Defer just the user-facing conflict subset, after conflictPlan has
      // certified the original hard domain. A fresh sink can never replace a
      // retained root report. The planner discards every failed trial, so it
      // never has to evaluate this continuation. Keep full candidate checks.
      ...(repairTrial ? { [ROOT_IIS]: { finish: undefined } } : {}),
      ...(options.residualExportTargets ? { residualExportTargets: options.residualExportTargets } : {}),
      ...(driverBounds.size ? { driverBounds } : {}),
      ...(externalImportCaps.size ? { externalImportCaps } : {}),
    }, recipeIndex);
  };

  const scalarOrder = (left: number, right: number) =>
    compareAmounts([left], [right]) ?? legacyCalculation('integer.scalarOrder', () => left - right);
  const materialDepth = (downstream: Map<Mat, Set<Mat>>, roots: Set<Mat>) => {
    const measured = spillKernel.spillDepth(downstream, roots);
    if (measured !== undefined) return measured;
    return legacyCalculation('integer.spillDepth', () => {
      const depth = new Map<Mat, number>();
      const queue: Mat[] = [];
      for (const material of roots) {
        depth.set(material, 0);
        queue.push(material);
      }
      for (let index = 0; index < queue.length; index++) {
        const material = queue[index];
        const nextDepth = (depth.get(material) ?? 0) + 1;
        for (const next of downstream.get(material) ?? []) {
          if (depth.has(next)) continue;
          depth.set(next, nextDepth);
          queue.push(next);
        }
      }
      return depth;
    });
  };

  // 两轮共用同一份配方流向，但试开口和关口各自从原来的供给集合计算深度。
  let cachedIncidence: ReturnType<typeof spillKernel.spillIncidence> | undefined;
  const incidence = () => cachedIncidence ??= spillKernel.spillIncidence(g.drivers);

  // A probe may finish without a report, or explicitly decline a proof.
  // In the latter case retry this very domain before using its price or
  // import caps. Never convert an inconclusive trial to an exclusion.
  const supplyProbe = (graph: Graph, spills: Mat[], externalImportCaps?: ReadonlyMap<Mat, number>) => {
    const trial = solveWithSpillsOpen(graph, spills, { fastProbe: true, externalImportCaps });
    if (trial.verification?.complete !== false) return trial;
    return solveWithSpillsOpen(graph, spills, {
      exactVerification: true, disableFixedCountConditioning: true, externalImportCaps,
    });
  };
  const pendingSupply = () => pendingSources(g, ['supply-optimization-incomplete']);

  // 固定输入若在严格连续图中未用满，只探测同一供给链上的中间物“仅输出”余量。
  // 探测本身不跑整数取整/区间判定；候选必须在供给利用、末端产出、链路深度上唯一占优，
  // 否则保持严格图并交给可见诊断，绝不静默猜测或开放隐式进口。
  const chooseSupplySpill = (strict: SolveResult): Mat | SolveResult | undefined => {
    if (supplyTargets.length === 0) return undefined;
    const unresolved = strict.verification?.complete === false;
    const conflict = strict.status === 'conflict';
    if (!unresolved && spillKernel.spillProbe(0, supplyTargets.length, 0, conflict, !conflict && supplySatisfied(strict)) !== 1) {
      return undefined;
    }

    const { produced, consumed, downstream } = incidence();
    // 最短加工层数用于“尽量走完整条已连接生产链”：同等产出时，越晚产生的余量越合理。
    const depth = materialDepth(downstream, explicitSupplyMats);
    const eligible = spillKernel.spillScreen(ventCand, consumed, depth, false);
    // Never rank a prefix of a chain beyond the probe cap.
    let cursor = 0;
    let command = spillKernel.spillProbe(1, eligible.length, cursor, false, false);
    if (command !== 2) return undefined;
    // No reachable optional outlet means no price comparison. The integer
    // tree may still prove infeasibility on the original domain.
    if (unresolved) return strict;

    const candidates = spillKernel.spillSchedule(eligible, depth);
    type SpillProbe = { material: Mat; depth: number; result: SolveResult };
    const probes: SpillProbe[] = [];
    while (command === 2) {
      const material = candidates[cursor];
      const result = supplyProbe(g, [material]);
      if (result.verification?.complete === false) return pendingSupply();
      const spill = -(result.externals.find((external) => external.material === material)?.value ?? 0);
      const failed = result.status === 'conflict';
      const positive = !failed && scalarOrder(spill, TOL) > 0;
      if (spillKernel.spillProbe(2, candidates.length, cursor, failed, positive) === 3 &&
          spillKernel.spillProbe(3, candidates.length, cursor, failed, betterSupply(result, strict)) === 4) {
        probes.push({ material, depth: depth.get(material) ?? 0, result });
      }
      command = spillKernel.spillProbe(1, candidates.length, ++cursor, false, probes.length !== 0);
    }
    if (command !== 5) return undefined;

    const leafOutputs = spillKernel.spillScreen(produced, consumed, existB, true);
    const selected = spillKernel.spillChoice(probes, leafOutputs, supplyMetric);
    if (selected !== undefined) return selected < 0 ? undefined : probes[selected].material;

    return legacyCalculation('integer.supplySpill', () => {
      // 先保留供给利用率的词典序最优候选。
      let frontier = probes.filter((candidate) => !probes.some((other) => betterSupply(other.result, candidate.result)));
      // 再做逐末端物质的 Pareto 比较，不把 kg、kcal、个数等不同量纲直接相加。
      const leafFlow = (result: SolveResult, material: Mat) => Math.max(0,
        -(result.externals.find((external) => external.material === material)?.value ?? 0));
      const dominatesLeaves = (left: SpillProbe, right: SpillProbe): boolean => {
        if (leafOutputs.length === 0) return false;
        let strictlyBetter = false;
        for (const material of leafOutputs) {
          const leftValue = leafFlow(left.result, material);
          const rightValue = leafFlow(right.result, material);
          const tolerance = Math.max(TOL, Math.max(leftValue, rightValue) * 1e-6);
          if (leftValue < rightValue - tolerance) return false;
          if (leftValue > rightValue + tolerance) strictlyBetter = true;
        }
        return strictlyBetter;
      };
      frontier = frontier.filter((candidate) => !frontier.some((other) => (
        other.material !== candidate.material && dominatesLeaves(other, candidate)
      )));
      const deepest = Math.max(...frontier.map((candidate) => candidate.depth));
      frontier = frontier.filter((candidate) => candidate.depth === deepest);
      return frontier.length === 1 ? frontier[0].material : undefined;
    });
  };

  let strictInfeasible = false;
  // Without supply targets no probe can consume the first root's conflict.
  // Keep the continuation local to this solve, never the opened replay.
  const pending: RootDiagnosis | undefined = mayOpenAllSearchSpills && ventCand.size > 0
    ? { finish: undefined } : undefined;
  // A proposal is a private search strategy. It cannot choose the
  // certification policy of the root, fixed integer leaf or residual.
  const allowProposal = rattleOnly && projected
    ? !continuousOnly && outer.preferMixed(g.drivers.filter(d => d.discrete && d.fixedCount == null).length,
      mayOpenAllSearchSpills, nativeProposalGeneration() !== undefined, g.boundaries.some(b => b.balanceBreakpoint === true))
    : options.exactVerification === false;
  const report: RootReport | undefined = rattleOnly && allowProposal
    && nativeProposalGeneration() !== undefined && !continuousOnly && mayOpenAllSearchSpills
    ? { ordinary: true, shared: true, discrete: g.drivers.some(d => d.discrete && d.fixedCount == null),
        provider: true, retry: false, continuations: new WeakMap() }
    : undefined;
  const strictIdeal = solveWithSpillsOpen(g, [], {
    [ROOT_REPORT]: report,
    [ROOT_IIS]: pending,
    onStrictInfeasible: () => { strictInfeasible = true; },
  });
  const supplySpill = chooseSupplySpill(strictIdeal);
  if (typeof supplySpill === 'object') return supplySpill;
  // 标记固定供给可达的内部材料。整数候选固定全部离散台数后，会逐一尝试关闭这些临时口：
  // 能关闭则让未消耗的供给保持闲置；若上游由用户固定台数强制生产、关闭即冲突，则保留真实余量。
  const supplyTargetMaterials = new Set<Mat>(supplyTargets.map(({ material }) => material));
  const supplyDepth = supplyTargetMaterials.size
    ? materialDepth(incidence().downstream, supplyTargetMaterials) : new Map<Mat, number>();
  const cleanIdeal = supplySpill == null ? strictIdeal : solveWithSpillsOpen(g, [supplySpill]);
  // 普通需求图若因既有固定整数/裸叶子不可行，保留旧兼容并开放全部潜在余量点；固定供给图
  // 若没有已验证断点则保留原冲突，避免借无关冲突把歧义供给拉满。正常可行图从已验证的
  // 供给余量口开始，后续只在「本次取整直接制造余量」的位置逐个开放。
  const root = rootPlan(strictInfeasible, cleanIdeal.status === 'conflict', mayOpenAllSearchSpills,
    ventCand.size > 0, supplySpill != null);
  const activeSpills = new Set<Mat>(root.domain === 'all' ? ventCand : root.domain === 'selected' ? [supplySpill!] : []);
  let a = cleanIdeal;
  if (root.replay !== 'keep') {
    const certified = root.replay === 'certified';
    const opened = solveWithSpillsOpen(g, [...activeSpills], certified
      ? { exactVerification: true } : { [ROOT_REPORT]: report });
    // An inconclusive certified retry cannot disprove the original root.
    if (rootResume(certified, opened.verification?.complete === true)) a = opened;
  }
  // Only an adopted replacement may discard the deferred diagnosis.
  if (pending?.finish) {
    if (a === strictIdeal) a = pending.finish();
    pending.finish = undefined;
  }
  const entry = tree.gate(a.status === 'conflict', !!a.verification?.issues.some(issue =>
    issue.reason === 'source-boundary-unverified' || issue.reason === 'source-balance-unverified'),
    continuousOnly, g.drivers.some(d => d.discrete && d.fixedCount == null));
  const finishRoot = () => {
    const finish = report?.continuations.get(a);
    if (finish) {
      report!.continuations.delete(a);
      a = finish();
    }
    return a;
  };
  if (entry === tree.Gate.Conflict) return withConflictPhase(finishRoot(), 'continuous');
  if (entry === tree.Gate.Preserve) return finishRoot();
  // ── 整数 branch-and-bound ──────────────────────────────────────────────
  //  对离散驱动 d 的**全部配方规模之和** v 分支为 v≤floor(v*) / v≥ceil(v*)。
  //  不能把两边直接钉成 floor/ceil：例如 10X+6Y=18 的连续点 X=1.8，真正整数解是 X=0,Y=3，
  //  “只试 X=1/2”会把可行图误报冲突。上下界分支才覆盖完整整数域，并允许后续 LP 跳到更远整数。
  const originalSum = (r: SolveResult, id: string) =>
    r.scales.filter((s) => s.driver === id).reduce((acc, s) => acc + s.value, 0);
  const compareId = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;
  const ids = g.drivers.filter(d => d.discrete && d.fixedCount == null).map(d => d.id);
  // One verified order drives split ties, exclusion cuts and the final
  // count comparison after the eleven conditional priorities.
  const roundable = rattleOnly ? branchIdOrder(ids) ?? refuseLegacy('integer.driverOrder') : ids.sort(compareId);
  // 取整方向:**供给驱动**的离散(消耗某个 maximizeImport 输入)→ 优先 **向下 floor**(消耗 ≤ 供给上限、不超额,
  //  吃不满的零头不用);其余(需求驱动:产出≥min)→ **向上 ceil**(达标)。这样「供 1000 藻 → 鱼 floor(1000/单耗) 只」。
  // 仅在分支触及驱动时读取其端口。取整方向和两侧的临时出口只取决于本次原图。
  const plans = new Map<string, { supply: boolean; lower: Mat[]; upper: Mat[] }>();
  // 首次分支再按物料收集固定台数和上限驱动的端口。不同配方可以共用同一驱动 ID。
  // 每种物料只提交一次，各分支按原驱动身份取回相应的标志。
  const fixedIds = new Map<string, number>();
  const portMasks = new Map<Mat, ReturnType<typeof tree.branchPorts>>();
  const indexFixedPorts = () => {
    type Port = { rates: Recipe['rates']; owner: number };
    const all: Port[] = [], grouped = new Map<Mat, Port[]>();
    let direct = false;
    for (const driver of g.drivers) {
      if (driver.fixedCount == null && driver.capCount == null) continue;
      if (!fixedIds.has(driver.id)) fixedIds.set(driver.id, fixedIds.size);
      const owner = fixedIds.get(driver.id)!;
      for (const { rates } of driver.recipes) {
        const port = { rates, owner };
        all.push(port);
        // 原判定按物料名读取速率，包含不可枚举字段。自定义原型保留逐配方查找。
        const prototype = Object.getPrototypeOf(rates);
        direct ||= prototype !== null && prototype !== Object.prototype;
        if (direct) continue;
        for (const name of Object.getOwnPropertyNames(rates)) {
          const ports = grouped.get(name);
          if (ports) ports.push(port);
          else grouped.set(name, [port]);
        }
      }
    }
    return (material: Mat) => {
      const rows: [number, number][] = [];
      const ports = direct || material in Object.prototype ? all : grouped.get(material) ?? [];
      for (const { rates, owner } of ports) {
        const rate = rates[material];
        if (typeof rate === 'number') rows.push([rate, owner]);
      }
      return rows;
    };
  };
  let fixedPorts: ReturnType<typeof indexFixedPorts> | undefined;
  const branchMask = (id: string, material: Mat) => {
    let masks = portMasks.get(material);
    if (!masks) {
      fixedPorts ??= indexFixedPorts();
      masks = tree.branchPorts(explicitSupplyMats.has(material), ventCand.has(material),
        outputDemandMats.has(material), fixedPorts(material));
      portMasks.set(material, masks);
    }
    return fixedIds.get(id) === masks.owner ? masks.own : masks.other;
  };
  const branchPlan = (id: string) => {
    const saved = plans.get(id);
    if (saved) return saved;
    const driver = g.drivers.find(d => d.id === id);
    if (!driver) return;
    const materials: Mat[] = [], rows: [number, number][] = [];
    for (const recipe of driver.recipes) for (const [material, rate] of Object.entries(recipe.rates)) {
      materials.push(material);
      rows.push([rate, branchMask(id, material)]);
    }
    const breakpoint = g.breakpointSupplies?.some(supply =>
      supply.recipients.some(recipient => recipient.consumerDriverIds.includes(id))) ?? false;
    const result = spillKernel.spillDirections(rows, breakpoint);
    if (!result) return;
    // lower(≥ceil) 只开放该驱动过量的产物，upper(≤floor) 只开放少吃的内部输入。
    const lower: Mat[] = [], upper: Mat[] = [];
    for (let i = 0; i < materials.length; i++) {
      if (result.masks[i] === 1) lower.push(materials[i]);
      if (result.masks[i] === 2) upper.push(materials[i]);
    }
    const plan = { supply: result.supply, lower, upper };
    plans.set(id, plan);
    return plan;
  };
  const isSupplyDriven = (id: string) => branchPlan(id)?.supply ?? false;
  const addBranchSpills = (spills: Set<Mat>, id: string, direction: 'lower' | 'upper') => {
    const plan = branchPlan(id);
    if (plan) for (const material of plan[direction]) spills.add(material);
  };
  // 输入上限是用户保留的硬事实，整数搜索不能另加供给容差。修改 maxImport 不仅会
  // 允许超用，也会使它与 exactLimit 的原单位来源不一致，阻止原本可行候选的完整认证。
  // 分支界的浮点噪音由 snapSearchBoundNoise 单独处理，不改变原图的物料约束。
  const integerBaseGraph = g;

  // 每次求解内的候选规模保持不变。沿用原配方顺序，先求同一驱动的总规模，再取整一次。
  const rootAmounts = driverAmounts(a.scales, roundable);
  const driverReference = rootAmounts?.totals ?? legacyCalculation('integer.driverAmount', () =>
    new Map(roundable.map(id => [id, originalSum(a, id)] as const)));
  const amountCache = new WeakMap<SolveResult, ReturnType<typeof driverAmounts>>();
  amountCache.set(a, rootAmounts);
  const amountsOf = (result: SolveResult) => {
    if (!amountCache.has(result)) amountCache.set(result, driverAmounts(result.scales, roundable, driverReference));
    return amountCache.get(result);
  };
  const sumOf = (result: SolveResult, id: string) =>
    amountsOf(result)?.totals.get(id) ?? legacyCalculation('integer.driverAmount', () => originalSum(result, id));
  const referenceDistance = (result: SolveResult) => amountsOf(result)?.reference
    ?? legacyCalculation('integer.driverAmount', () => roundable.reduce((sum, id) => (
      sum + Math.abs(originalSum(result, id) - driverReference.get(id)!)
    ), 0));
  const objectiveOf = (result: SolveResult): LexicographicObjective => {
    const attached = (result as SolveResultWithObjective)[LEXICOGRAPHIC_OBJECTIVE];
    const metric = supplyTargets.length > 0 ? supplyMetric(result) : [0, 0];
    // Keep the 11 public keys. The comparison consumes the normalized
    // supply scores, and always uses distance to the continuous root.
    if (attached) return {
      ...attached,
      ...tree.objective(attached, !!g.breakpointSupplies?.length, metric, 0),
      reference: referenceDistance(result),
    };
    return {
      breakpointImport: 0,
      demandExcess: 0,
      materialEntities: 0,
      materialActivity: 0,
      residualExport: 0,
      reference: referenceDistance(result),
      sourcePriority: 0,
      sinkPriority: 0,
      ...tree.objective(undefined, false, metric, amountsOf(result)?.main
        ?? legacyCalculation('integer.driverAmount', () =>
          roundable.reduce((sum, id) => sum + originalSum(result, id), 0))),
    };
  };
  const objectiveKeys: (keyof LexicographicObjective)[] = [
    'breakpointImport', 'demandExcess', 'residualExport', 'fairSupply', 'totalSupply', 'sourcePriority', 'materialEntities', 'materialActivity', 'reference', 'sinkPriority', 'main',
  ];
  const objectiveTolerance = (
    key: keyof LexicographicObjective,
    left: number,
    right: number,
    supplyTolerance: number,
  ) => key === 'fairSupply' || key === 'totalSupply'
    ? supplyTolerance
    : Math.max(1e-8, Math.max(Math.abs(left), Math.abs(right)) * 1e-9);
  const compareObjective = (left: LexicographicObjective, right: LexicographicObjective): number => {
    const priority = priorityOrder(left, right, false);
    if (priority !== undefined) return priority;
    // flowOrder still classifies each floating-point comparison on the host.
    return legacyCalculation('integer.objectiveOrder', () => {
      const order = flowOrder(left, right, objectiveKeys, objectiveTolerance, false);
      if (order !== undefined) return order;
      for (const key of objectiveKeys) {
        const l = left[key], r = right[key];
        // 供给利用是最前置的严格目标；1e-7 是 UI/松弛剪枝容差，不能吞掉两个
        // 已验证整数候选之间真实的供给差。候选本身按 1e-9 精度比较。
        const tolerance = objectiveTolerance(key, l, r, 1e-9);
        if (l < r - tolerance) return -1;
        if (l > r + tolerance) return 1;
      }
      return 0;
    });
  };
  const boundIsStrictlyWorse = (bound: LexicographicObjective, incumbentObjective: LexicographicObjective): boolean => {
    const priority = priorityOrder(bound, incumbentObjective, true);
    if (priority !== undefined) return priority > 0;
    return legacyCalculation('integer.boundOrder', () => {
      const order = flowOrder(bound, incumbentObjective, objectiveKeys, objectiveTolerance, true);
      if (order !== undefined) return order > 0;
      for (const key of objectiveKeys) {
        const left = bound[key], right = incumbentObjective[key];
        if (left === right) continue;
        // 松弛点来自容差单纯形，只在某一前序目标明确差于 incumbent 时剪枝。
        // 若差落在求解容差内，不能跳到后序目标作比较，否则可能剪掉供给略优的整数叶。
        const tolerance = Math.max(
          1e-7,
          objectiveTolerance(key, left, right, 1e-7),
        );
        if (left > right + tolerance) return true;
        if (left < right - tolerance) return false;
        return false;
      }
      return false;
    });
  };
  const countVector = (result: SolveResult) =>
    amountsOf(result)?.counts ?? legacyCalculation('integer.driverAmount', () =>
      roundable.map(id => Math.round(originalSum(result, id))));
  const countMap = (result: SolveResult) => {
    const vector = countVector(result);
    return new Map(roundable.map((id, index) => [id, vector[index]] as const));
  };
  const compareCountVector = (left: number[], right: number[]): number => {
    const difference = compareAmounts(left, right);
    if (difference !== undefined) return difference;
    return legacyCalculation('integer.countOrder', () => {
      for (let index = 0; index < left.length; index++) {
        if (left[index] !== right[index]) return left[index] - right[index];
      }
      return 0;
    });
  };
  const withIntegerCounts = (counts: ReadonlyMap<string, number>): Graph => ({
    ...integerBaseGraph,
    drivers: integerBaseGraph.drivers.map((driver) => counts.has(driver.id)
      ? { ...driver, fixedCount: counts.get(driver.id), exactFixedCount: undefined, fixedCountOrigin: 'solver' as const }
      : driver),
  });
  const violatesFixedMaterialBalance = (graph: Graph, spills: ReadonlySet<Mat>): boolean => {
    // A failed basis certificate alone does not prove this integer vector
    // infeasible. Reject it only when a material's complete fixed production
    // and consumption give an exact contradiction with its real boundary.
    // This deliberately narrow proof does not guess multi-recipe allocations,
    // reconstruct source rate equations, or use rounded candidate LP flows.
    const materials = new Set(graph.drivers.flatMap((driver) => driver.recipes.flatMap((recipe) => Object.keys(recipe.rates))));
    for (const material of materials) {
      const fixed = fixedMaterialNet(graph.drivers, material);
      const net = fixed === undefined ? legacyCalculation('integer.fixedNet', () => {
        let sum = rationalFromNumber(0)!;
        for (const driver of graph.drivers) {
          if (driver.recipes.some((recipe) => recipe.exactRates?.[material] != null
            || (recipe.requiresExactRates && (recipe.rates[material] ?? 0) !== 0))) return;
          const rates = driver.recipes.map((recipe) => recipe.rates[material] ?? 0);
          if (rates.every((rate) => rate === 0)) continue;
          if (driver.fixedCount == null || driver.fixedCount < 0
            || rates.some((rate) => rate !== rates[0])) return;
          const count = fixedCountSource(driver.fixedCount,
            driver.fixedCountOrigin === 'solver' ? undefined : driver.exactFixedCount);
          const rate = rationalFromNumber(rates[0]);
          const contribution = count && rate && multiplyRational(count, rate);
          const total = contribution && addRational(sum, contribution);
          if (!total) return;
          sum = total;
        }
        return sum;
      }) : fixed;
      if (!net) continue;
      const boundary = graph.boundaries.find((entry) => entry.material === material);
      const closed = boundary == null && !spills.has(material);
      const limit = boundary == null ? 0 : boundaryLimit(boundary);
      let deficit = false;
      if (limit != null) {
        // Direction and user limits are simultaneous constraints: exportOnly
        // cannot replace a stricter negative minExport limit with zero.
        // Only the actual user limit can use its validated source provenance.
        const maximumExternal = boundary?.exactLimit != null
          ? (compileSourceBoundary(limit, boundary.exactLimit)
            || canReplayLimit(limit,boundary.exactLimit,!!boundary.authoredLimit))
            ? boundary.exactLimit : undefined
          : rationalFromNumber(limit);
        if (maximumExternal) {
          const checked = fixedMaterialDeficit(net, maximumExternal);
          deficit = checked ?? legacyCalculation('integer.fixedDeficit', () => {
            const available = addRational(net, maximumExternal);
            return !!available && BigInt(available.numerator) < 0n;
          });
        }
      }
      // This structural zero cap remains valid even when a positive user
      // limit is weaker, or its source provenance cannot be certified.
      const sign = BigInt(net.numerator);
      const exportOnly = !!boundary?.exportOnly, importOnly = !!boundary?.importOnly;
      if (spillKernel.spillContradicts(deficit, sign, exportOnly, importOnly, closed)
        ?? legacyCalculation('integer.contradicts', () =>
          deficit || (exportOnly && sign < 0n) || ((closed || importOnly) && sign > 0n))) return true;
    }
    return false;
  };
  // A rounded point can violate the source rows even when its numeric
  // relaxation looked integral. Recheck only this vector in a superset
  // of its possible domains: every permitted export is open, no branch
  // reference, cleanup cap, or residual preference is carried over.
  // verifyProbe returns conflict only on a separation of the original
  // rows. An inconclusive replay must keep the candidate unverified.
  const replaySourceVector = (graph: Graph) => {
    const probe = solveMinMaxCore(graphWithSpillsOpen(graph, [...ventCand]), {
      exactVerification: true, verifyProbe: true, disableFixedCountConditioning: true,
    }, recipeIndex);
    return probe.status === 'conflict';
  };
  const residualBox = options.residualExportTargets && options.residualDriverBounds
    ? prepareResidualCut(g, options.residualExportTargets, options.residualDriverBounds, roundable) : undefined;
  const leafReceipts = (options.exactVerification !== false || residualBox) && roundable.length <= 32 && g.boundaries.length
    ? new WeakMap<SolveResult, LexicographicObjective>() : undefined;
  const sourceReceipts = leafReceipts && g.strictClosedMaterials?.length
    ? new WeakMap<SolveResult, SourceReceipt>() : undefined;
  const exactCandidate = (
    probe: SolveResult,
    spills: Set<Mat>,
    fastProbe: boolean,
    inheritedImportCaps?: ReadonlyMap<Mat, number>,
    submitted?: WeakSet<SolveResult>,
  ): { result: SolveResult; spills: Set<Mat>; externalImportCaps?: ReadonlyMap<Mat, number> } | undefined => {
    const counts = countMap(probe);
    const graph = withIntegerCounts(counts);
    let active = new Set(spills);
    let cleanupImportCaps = inheritedImportCaps;
    // 所有离散总数已成为 fixedCount，L1 reference 在这个候选域上是常数；不把恒定的
    // deviation 辅助行带入最终展示 LP，避免无意义的退化基污染 optimal-face 认证。
    // 固定供给关口只做轻量可行性探测。最终在保留全部有效出口的域上求解，
    // 保证整数候选比较与展示区间使用同一个最优面。
    // The preliminary solve supplies only status when all outlets are
    // already open. A private mixed proposal on this same graph supplies
    // that status. Rebuild and verify the fixed LP before any publication.
    const useSubmitted = rattleOnly && submitted && reuseProbe(submitted.has(probe), mayOpenAllSearchSpills,
      spills === sharedSearchSpills && active.size === ventCand.size && [...active].every(m => ventCand.has(m)),
      !!cleanupImportCaps || !!options.residualImportCaps || !!options.residualDriverBounds, fastProbe);
    let result = useSubmitted ? probe : supplyProbe(graph, [...active], cleanupImportCaps);
    const failedProbe = result.status === 'conflict';
    const reopen = spillKernel.spillReopen(failedProbe, mayOpenAllSearchSpills, active.size, ventCand.size)
      ?? legacyCalculation('integer.candidateReopen', () =>
        failedProbe && mayOpenAllSearchSpills && active.size < ventCand.size);
    let phase = candidateStep(Candidate.Probe, {
      conflict: failedProbe, gate: reopen, restrict: !mayOpenAllSearchSpills && active.size > 0, fast: fastProbe,
    });
    if (phase === Candidate.Reopen) {
      active = new Set(ventCand);
      result = supplyProbe(graph, [...active], cleanupImportCaps);
      phase = candidateStep(phase, { conflict: result.status === 'conflict', fast: fastProbe });
    }
    if (phase === Candidate.Reject) return undefined;
    if (phase === Candidate.Restrict) {
      if (result.verification?.complete === false) return { result: pendingSupply(), spills: active };
      // branch spill 只负责让整数候选显式可行，不应反过来创造“必须用满固定供给”的去处。
      // 固定台数后逐口关闭：可行且不增加任何其他外部输入就接受；否则它是无法消除的真实余量。
      // 先关更靠近供给源的口，真实余量尽量保留在下游。
      const removable = spillKernel.spillOrder(active, supplyDepth, supplySpill);
      for (const material of removable) {
        const trialActive = new Set(active);
        trialActive.delete(material);
        const externalImportCaps = spillKernel.spillLimits(
          result.externals, importableBoundaryMaterials, supplyTargetMaterials,
        );
        // 不能先让无约束目标选出“外补以继续用满固定供给”的点，再据此
        // 判断关口不可行。先硬封顶所有非供给目标外补，求解器才能找到“少用供给、
        // 不新增外补、同时关闭临时余量口”的反事实解。
        const trial = supplyProbe(graph, [...trialActive], externalImportCaps);
        if (trial.verification?.complete === false) return { result: pendingSupply(), spills: active };
        if (candidateStep(Candidate.Trial, { conflict: trial.status === 'conflict' }) !== Candidate.TakeTrial) continue;
        active = trialActive;
        result = trial;
        cleanupImportCaps = externalImportCaps;
      }
      phase = candidateStep(phase, { fast: fastProbe });
    }
    if (phase === Candidate.Cleanup) {
      // The fixed-supply trials above are semantic restrictions. Deciding
      // what to display must never add a second set of restrictions.
      phase = candidateStep(phase, {});
      if (phase !== Candidate.Verify) return undefined;
      result = solveWithSpillsOpen(graph, [...active], {
        fastProbe: false,
        displaySpills: active,
        // An ordinary request can use the resource bound only with the
        // same private exact incumbent receipt as an exact request.
        ...(residualBox ? { exactVerification: true } : {}),
        [LEAF_RECEIPTS]: leafReceipts,
        [SOURCE_RECEIPTS]: sourceReceipts,
        externalImportCaps: cleanupImportCaps,
      });
      phase = candidateStep(phase, { conflict: result.status === 'conflict' });
    }
    // Return 只移交原 LP 结果；未认证的候选仍须由整数主循环复核。
    return phase === Candidate.Return
      ? { result, spills: active, externalImportCaps: cleanupImportCaps }
      : undefined;
  };
  const incomplete = (result: SolveResult, exploredNodes: number, nodeBudget: number, budgetHit = true): SolveResult => ({
    ...result,
    status: 'underdetermined',
    conflict: undefined,
    verification: undefined,
    scales: result.scales.map((scale) => ({ ...scale, determined: false, range: undefined, indeterminateReason: undefined })),
    edges: result.edges.map((edge) => {
      const copy = { ...edge, determined: false, indeterminateReason: undefined };
      delete copy.range;
      if (copy.materialFlow) copy.materialFlow = {
        input: { value: copy.materialFlow.input.value, determined: false },
        output: { value: copy.materialFlow.output.value, determined: false },
      };
      return copy;
    }),
    externals: result.externals.map((external) => ({
      ...external, determined: false, range: undefined, indeterminateReason: undefined,
    })),
    integerSearch: { complete: false, exploredNodes, nodeBudget, ...(budgetHit ? { reason: 'node-budget' as const } : {}) },
  });

  type SearchNode = {
    bounds: Map<string, DriverSearchBound>;
    spills: Set<Mat>;
    result?: SolveResult;
    serial: number;
  };
  type Incumbent = {
    result: SolveResult;
    objective: LexicographicObjective;
    counts: number[];
    spills: Set<Mat>;
    externalImportCaps?: ReadonlyMap<Mat, number>;
  };
  const INTEGER_TOL = 1e-8;
  // lpMin 的 Phase 1 在 1e-6 内视作可行；分支不等式因此可能返回略越过已有整数界的点
  // （例如 max=1 却得到 1.00000008）。仅把这种“落在界外”的噪音钳回界，界内的真实微小
  // 分数仍继续分支，避免吞掉固定供给相差 1e-7 量级的更优整数候选。
  const SEARCH_BOUND_FEASIBILITY_TOL = 1e-6;
  const nodeBudget = tree.nodeLimit(options.maxSearchNodes ?? 512);
  const initial = tree.admit(tree.Visit.Root, 0, nodeBudget || 0, chargeBranch(0, nodeBudget || 0));
  let exploredNodes = initial.used;
  let incumbent: Incumbent | undefined;
  // An uncertified candidate cannot bound the search or prove integer
  // infeasibility. Keep it separately so an unresolved optimality question is
  // not hidden by a different, verified feasible vector.
  let unverifiedCandidate: ReturnType<typeof exactCandidate>;
  let rootWasPartitioned = false;
  let exhausted = initial.action === tree.Admission.Stop;
  // 普通需求图的所有分支在同一个合法余量域中比较；否则不同局部 spill 集不是同一个
  // 优化问题，会让可行但次优的轨道路由混入 incumbent，也无法形成可剪枝的共同下界。
  // 固定供给图则只保留 chooseSupplySpill 选出的唯一最深余量点，避免重新开放上游截流口；
  // 若没有唯一候选，必须维持严格闭合图，不能把“未选中”误当成普通需求图。后续分支仍只按
  // 本次取整直接影响的材料增补余量口。
  const allowance = nativeAllowance(nodeBudget, allowProposal, mayOpenAllSearchSpills);
  const start = outer.searchStart(allowance !== undefined,
    allowance !== undefined && nativeProposalGeneration() !== undefined, mayOpenAllSearchSpills);
  const sharedSearchSpills = new Set(start.shared ? ventCand : activeSpills);
  const frontier: SearchNode[] = [{ bounds: new Map(), spills: sharedSearchSpills, serial: initial.serial }];
  const popBest = (): SearchNode | undefined => {
    const path = outer.frontier(frontier.length);
    if (path === 0) return undefined;
    const orderNodes = (left: SearchNode, right: SearchNode) => {
      const a = left.result && objectiveOf(left.result), b = right.result && objectiveOf(right.result);
      const order = priorityQueue(a, b, left.serial, right.serial);
      if (order !== undefined) return order;
      if (a && b) {
        const objectiveOrder = compareObjective(a, b);
        if (objectiveOrder !== 0) return objectiveOrder;
      }
      return legacyCalculation('integer.queueOrder', () => {
        if (left.result && !right.result) return -1;
        if (!left.result && right.result) return 1;
        return left.serial - right.serial;
      });
    };
    if (path === 1) return tree.popShort(frontier, orderNodes);
    const head = popPriorityQueue(frontier, objectiveOf);
    return head ?? legacyCalculation('integer.queueOrder', () => {
      if (!sortPriorityQueue(frontier, objectiveOf)) frontier.sort(orderNodes);
      return frontier.shift();
    });
  };
  let unresolvedNode: SolveResult | undefined;
  const solveNode = (node: SearchNode): SearchNode | undefined => {
    let route = outer.nodeRoute(false, !!node.result, false);
    if (route === outer.NodeRoute.Reuse) return node;
    const probe = () => solveWithSpillsOpen(integerBaseGraph, [...node.spills], {
      fastProbe: true,
      driverBounds: node.bounds,
      driverReference,
    });
    let result = probe();
    const reopen = spillKernel.spillReopen(result.status === 'conflict', mayOpenAllSearchSpills, node.spills.size, ventCand.size)
      ?? legacyCalculation('integer.nodeReopen', () =>
        result.status === 'conflict' && mayOpenAllSearchSpills && node.spills.size < ventCand.size);
    const disposition = () => nodeDisposition(result.status === 'conflict', result.verification?.complete === false);
    route = outer.nodeRoute(true, false, reopen, reopen ? undefined : disposition());
    if (route === outer.NodeRoute.Reopen) {
      node.spills = new Set(ventCand);
      result = probe();
      route = outer.nodeRoute(true, false, false, disposition());
    }
    if (route === outer.NodeRoute.Defer) unresolvedNode ??= result;
    if (route !== outer.NodeRoute.Keep) return;
    node.result = result;
    return node;
  };
  const boundsFor = (
    source: ReadonlyMap<string, DriverSearchBound>,
    id: string,
    direction: 'lower' | 'upper',
    value: number,
  ): Map<string, DriverSearchBound> | undefined => {
    const old = source.get(id) ?? {};
    const admitted = flowBranch(old, direction, value) ?? frontierBound(old, direction, value);
    if (admitted !== undefined) {
      if (!admitted) return undefined;
      return new Map(source).set(id, direction === 'lower' ? { ...old, min: value } : { ...old, max: value });
    }
    return legacyCalculation('integer.admit', () => {
      const next = direction === 'lower'
        ? { ...old, min: Math.max(old.min ?? -Infinity, value) }
        : { ...old, max: Math.min(old.max ?? Infinity, value) };
      if ((next.min ?? -Infinity) > (next.max ?? Infinity) + 1e-9) return undefined;
      // 同一个整数界重复入队不会缩小搜索域，且会在容差 LP 返回界外点时形成无限链。
      if (next.min === old.min && next.max === old.max) return undefined;
      return new Map(source).set(id, next);
    });
  };
  const snapSearchBoundNoise = (
    node: SearchNode,
    id: string,
    value: number,
  ): number => {
    const bound = node.bounds.get(id);
    if (bound?.max != null && value > bound.max
      && value - bound.max <= SEARCH_BOUND_FEASIBILITY_TOL) return bound.max;
    if (bound?.min != null && value < bound.min
      && bound.min - value <= SEARCH_BOUND_FEASIBILITY_TOL) return bound.min;
    return value;
  };
  const domainWillNotExpand = (node: SearchNode): boolean => {
    const stable = spillKernel.spillDomain(roundable, g.drivers, node.bounds, ventCand, node.spills);
    if (stable !== undefined) return stable;
    return legacyCalculation('integer.stableDomain', () => {
      for (const id of roundable) {
        const bound = node.bounds.get(id);
        if (bound?.min != null && bound.max != null && Math.abs(bound.min - bound.max) <= 1e-9) continue;
        const driver = g.drivers.find((candidate) => candidate.id === id);
        for (const recipe of driver?.recipes ?? []) for (const [material, rate] of Object.entries(recipe.rates)) {
          if (Math.abs(rate) > 1e-9 && ventCand.has(material) && !node.spills.has(material)) return false;
        }
      }
      return true;
    });
  };
  const enqueueBranch = (
    node: SearchNode,
    sourceBounds: ReadonlyMap<string, DriverSearchBound>,
    id: string,
    direction: 'lower' | 'upper',
    value: number,
  ) => {
    if (!tree.branchSide(direction === 'lower', value)) return;
    const bounds = boundsFor(sourceBounds, id, direction, value);
    if (!bounds) return;
    const visit = tree.admit(tree.Visit.Child, exploredNodes, nodeBudget, chargeBranch(exploredNodes, nodeBudget));
    if (visit.action === tree.Admission.Stop) { exhausted = true; return; }
    const spills = new Set(node.spills);
    addBranchSpills(spills, id, direction);
    exploredNodes = visit.used;
    const child = solveNode({ bounds, spills, serial: visit.serial });
    if (child) frontier.push(child);
  };
  const excludeIntegerVector = (node: SearchNode) => {
    if (excludeFrontier(roundable, node.bounds, id => sumOf(node.result!, id), isSupplyDriven,
      (prefix, id, direction, value) => {
        enqueueBranch(node, prefix, id, direction, value);
        return !exhausted;
      })) return;
    return legacyCalculation('integer.exclude', () => {
      // A near-integer relaxation may already have been rounded by the numeric
      // LP. Rejecting that vector is not a proof against the rest of this node.
      // Partition its complement by the first differing integer: each prefix
      // is fixed, then the next count is <= k-1 or >= k+1. These disjoint domains
      // cover every other integer vector and use the ordinary node budget.
      const prefix = new Map(node.bounds);
      const vector = countVector(node.result!);
      for (const [index, id] of roundable.entries()) {
        const count = vector[index];
        if (!Number.isSafeInteger(count)) break;
        const directions: ('lower' | 'upper')[] = isSupplyDriven(id) ? ['upper', 'lower'] : ['lower', 'upper'];
        for (const direction of directions) {
          enqueueBranch(node, prefix, id, direction, count + (direction === 'lower' ? 1 : -1));
          if (exhausted) return;
        }
        const bound = prefix.get(id);
        if (count < Math.max(0, bound?.min ?? 0) || count > (bound?.max ?? Infinity)) return;
        prefix.set(id, { min: count, max: count });
      }
    });
  };

  const finishPlan = (base: SolveResult): SolveResult => {
    const residual = finishIntegerBreakpointResidual(g, base, options,
      (graph, retry) => solveIntMinMaxCore(graph, retry, false, projected), TOL);
    switch (outer.finishSearch(!!residual?.pending, !!residual?.result)) {
      case outer.Finish.PartialBase: return incomplete(base, residual!.exploredNodes, nodeBudget);
      case outer.Finish.PartialRefined:
        return incomplete(residual!.result!, residual!.exploredNodes, nodeBudget, residual!.reason === 'node-budget');
      case outer.Finish.Refined: return residual!.result!;
      case outer.Finish.Base: return base;
    }
  };
  // Native MIP proposes an optimum in exactly the common search domain. Keep
  // dynamic fixed-supply domains on their existing search, and never accept a
  // negative native status or an unverified integer point as a conclusion.
  const tryNative = (allowance: number): SolveResult | undefined => {
    const submitted = new WeakSet<SolveResult>();
    const native = nativeIntegerProposal(() => solveWithSpillsOpen(integerBaseGraph, [...sharedSearchSpills], {
      fastProbe: true, exactVerification: false, driverReference, [PROPOSAL_PROBE]: submitted,
    }), allowance, true);
    let phase = publicationStep(Publication.Ordinary, !!native, native?.result.status !== 'conflict');
    // An internal LP retry, a skipped stage or a non-native supply face
    // must never turn a feasible vector into a proof for the whole tree.
    const covered = phase === Publication.Verify && !!native
      && (!rattleOnly || (native.spent > 0 && submitted.has(native.result)))
      && coversFrontier(roundable, new Map(), countVector(native.result));
    if (outer.proposalRoute(0, phase, covered) !== outer.Proposal.Fix || !native) return;
    const candidate = exactCandidate(native.result, sharedSearchSpills, false, undefined, submitted);
    phase = publicationStep(phase, !!candidate, candidate?.result.verification?.complete === true);
    // The reported native spend never debits the ordinary queue.
    const visit = phase === Publication.Finish && candidate
      ? tree.admit(tree.Visit.Native, native.spent, nodeBudget, chargeBranch(native.spent, nodeBudget)) : undefined;
    if (outer.proposalRoute(1, phase, visit?.action === tree.Admission.Native) !== outer.Proposal.Residual
      || !candidate || !visit) return;
    const plan = finishPlan({
      ...candidate.result,
      integerSearch: { complete: true, exploredNodes: visit.used, nodeBudget },
    });
    phase = publicationStep(phase, !!plan.integerSearch?.complete, !!plan.verification?.complete);
    if (outer.proposalRoute(2, phase, true) === outer.Proposal.Accept) {
      recordNativeAcceptance();
      if (native.wide && plan.integerSearch?.exploredNodes === native.spent + 1) {
        options.onReplayConstraint?.('wide-budget');
      }
    }
    return plan;
  };
  if (start.mode !== 0 && allowance !== undefined) {
    // A declined proposal can leave an ordinary plan whose charge alone
    // does not say which search a larger allowance would have selected.
    if (start.mode === 2) options.onReplayConstraint?.('same-budget');
    try {
      const plan = tryNative(allowance);
      if (plan) return plan;
    } catch (error) {
      if (isLegacySolveBlocked(error)) throw error;
      // An unproved proposal must not consume the ordinary search's budget.
    }
  }
  // Ordinary search, including any budget-limited result, always receives
  // the complete report, with the same discrete totals as the proposal.
  if (report?.continuations.has(a)) amountCache.set(finishRoot(), rootAmounts);
  const nearLeaves = new WeakMap<SearchNode, NearAction>();
  const rejectVector = (graph: Graph, spills: ReadonlySet<Mat>) => {
    const fixed = violatesFixedMaterialBalance(graph, spills);
    const counts = graph.drivers.filter(d => d.fixedCountOrigin === 'solver').map(d => d.fixedCount);
    return tree.vectorAudit(fixed, mayOpenAllSearchSpills, !!graph.breakpointSupplies?.length,
      counts, () => replaySourceVector(graph));
  };
  const chooseSplit = (node: SearchNode) => {
    const raw = probeFractions.get(node.result!.scales);
    let near = false;
    const selected = chooseFrontier(roundable, node.bounds, id => raw?.get(id) ?? sumOf(node.result!, id),
      rattleOnly, () => { near = true; });
    if (near && selected) {
      const covered = coversFrontier(roundable, node.bounds, countVector(node.result!));
      const start = nearAction(covered) ?? refuseLegacy('integer.nearAction');
      if (start === NearAction.Split) return selected;
      if (start !== NearAction.Replay) return refuseLegacy('integer.nearAction');
      // Replay the original box without acquiring a child. Only the same
      // result object may carry this private optimum-face witness.
      const counts = countMap(node.result!);
      const replay: IntegerReplay = { counts };
      const result = solveWithSpillsOpen(integerBaseGraph, [...node.spills], {
        driverBounds: node.bounds, driverReference,
        exactVerification: true, verifyProbe: true, disableFixedCountConditioning: true,
        [INTEGER_REPLAY]: replay,
      });
      const proof = result === replay.proved;
      let next = nearAction(covered, proof) ?? refuseLegacy('integer.nearAction');
      if (next === NearAction.Audit) {
        const rejected = rejectVector(withIntegerCounts(counts), ventCand);
        next = nearAction(covered, proof, rejected) ?? refuseLegacy('integer.nearAction');
        if (next === NearAction.Split) return selected;
        if (next !== NearAction.Exclude) return refuseLegacy('integer.nearAction');
      } else if (next !== NearAction.Certify) return refuseLegacy('integer.nearAction');
      nearLeaves.set(node, next);
      return null;
    }
    // null 是整数叶，只有 undefined 表示需要沿用原分支规则。
    if (selected !== undefined) return selected;
    return legacyCalculation('integer.split', () => {
      const branch = roundable
        .map((id) => {
          const value = snapSearchBoundNoise(node, id, sumOf(node.result!, id));
          return { id, value, fractionality: Math.abs(value - Math.round(value)) };
        })
        // 1e-6 会把“为了多利用 5e-7 输入而产生的微小分数规模”误当成整数叶，
        // 从而永远看不到另一支真正用满供给的整数解。
        .filter((candidate) => candidate.fractionality > INTEGER_TOL)
        .sort((left, right) => right.fractionality - left.fractionality || compareId(left.id, right.id))[0];
      return branch ? {
        id: branch.id,
        lowerValue: Math.ceil(branch.value - 1e-9),
        upperValue: Math.floor(branch.value + 1e-9),
      } : null;
    });
  };
  const improves = (candidate: Incumbent, previous: Incumbent): boolean => {
    const order = priorityCandidate(candidate.objective, previous.objective, candidate.counts, previous.counts);
    if (order !== undefined) return order < 0;
    const objective = compareObjective(candidate.objective, previous.objective);
    return objective < 0 || (objective === 0 && compareCountVector(candidate.counts, previous.counts) < 0);
  };

  // Rattle 调度每次 LP、认证和入队动作。对象和回调留在当前求解中，某一步回退时
  // 直接沿用该步已有的观测值，不重复求解、不重复扣预算。
  let action: Branch = Branch.Queue;
  let node!: SearchNode;
  let split: ReturnType<typeof chooseSplit>;
  let exact: ReturnType<typeof exactCandidate>;
  let proposal!: Incumbent;
  for (;;) {
    switch (action) {
      case Branch.Queue:
        action = scheduleBranch(exhausted, frontier.length > 0, !!unverifiedCandidate, !!incumbent,
          a.verification?.complete === false, rootWasPartitioned, !!unresolvedNode);
        break;
      case Branch.Solve:
        node = popBest()!;
        action = advanceBranch(action, !!solveNode(node)?.result);
        break;
      case Branch.Bound: {
        const stable = !!incumbent && domainWillNotExpand(node);
        // Keep the priority receipt checked even for an uncertain comparison.
        // solveNode supplies a probe, never a certified lower bound for all
        // descendants. A certificate for a single fixed leaf cannot replace it.
        const worse = stable && boundIsStrictlyWorse(objectiveOf(node.result!), incumbent!.objective);
        // Resolve the private witness identities on this search only.
        // The route can request a proof, but can never supply one.
        let lower = false;
        if (worse && incumbent) {
          const { result, objective: price, counts } = incumbent;
          const attached = Object.hasOwn(result, LEXICOGRAPHIC_OBJECTIVE)
            && (result as SolveResultWithObjective)[LEXICOGRAPHIC_OBJECTIVE];
          const proof = sourceReceipts?.get(result);
          const certified = !!attached && leafReceipts?.has(result) === true && leafReceipts.get(result) === attached;
          const route = cutRoute(options.exactVerification !== false,
            !!(options.residualImportCaps || options.residualExportTargets
              || options.residualDriverBounds || incumbent.externalImportCaps),
            !!(node.spills.size || incumbent.spills.size), !!attached && proof?.objective === attached,
            certified, price);
          if (route) {
            const lattice = () => latticeCut(g, roundable, driverReference, node.bounds, result, counts, price.reference);
            const hit = route === 1 ? !!proof && sourceCut(g, node.bounds, proof, price.sourcePriority)
              : route === 4 ? lattice()
              : distanceCut(g, roundable, driverReference, node.bounds, result, counts, price.fairSupply);
            const next = cutAfter(route, hit);
            lower = next === 1 || (next === 2 && lattice());
          } else if (residualBox && requestResidual(certified, true, price.breakpointImport, price.demandExcess)) {
            lower = residualBox(node.bounds, result, counts, price.residualExport);
          }
        }
        const allowed = !!incumbent && pruneGate(stable, lower);
        action = advanceBranch(action, !!incumbent, stable, allowed && worse);
        break;
      }
      case Branch.Select: {
        split = chooseSplit(node);
        // Both Certify and Exclude consume this same rounded vector.
        // A gap in coverage is neither an empty domain nor a budget hit.
        const covered = coversFrontier(roundable, node.bounds, split ?? countVector(node.result!));
        const selection = tree.select(covered, !!incumbent, !!split);
        if (selection === tree.Selection.RootGap) return incomplete(a, exploredNodes, nodeBudget, false);
        if (selection === tree.Selection.BestGap) return incomplete(incumbent!.result, exploredNodes, nodeBudget, false);
        const divide = selection === tree.Selection.Split;
        if (divide) rootWasPartitioned = rootPartition(rootWasPartitioned, node.bounds.size === 0,
          split!.lowerValue, split!.upperValue);
        action = advanceBranch(action, divide, divide && isSupplyDriven(split!.id));
        break;
      }
      case Branch.LowerFirst:
      case Branch.LowerLast:
      case Branch.UpperFirst:
      case Branch.UpperLast: {
        const lower = action === Branch.LowerFirst || action === Branch.LowerLast;
        enqueueBranch(node, node.bounds, split!.id, lower ? 'lower' : 'upper',
          lower ? split!.lowerValue : split!.upperValue);
        action = advanceBranch(action, exhausted);
        break;
      }
      case Branch.Certify:
        // 数值松弛可能掩盖微小缺口。只有完整认证的整数叶可以成为剪枝依据。
        exact = nearLeaves.get(node) === NearAction.Exclude
          ? undefined : exactCandidate(node.result!, node.spills, false);
        action = advanceBranch(action, !!exact, exact?.result.verification?.complete === true);
        break;
      case Branch.Audit: {
        const graph = withIntegerCounts(countMap(node.result!));
        const excluded = rejectVector(graph, exact!.spills);
        action = advanceBranch(action, excluded);
        break;
      }
      case Branch.Remember:
        unverifiedCandidate ??= exact;
        action = advanceBranch(action);
        break;
      case Branch.Exclude:
        excludeIntegerVector(node);
        action = advanceBranch(action);
        break;
      case Branch.Compare:
        proposal = { ...exact!, objective: objectiveOf(exact!.result), counts: countVector(exact!.result) };
        action = advanceBranch(action, !!incumbent, !!incumbent && improves(proposal, incumbent));
        break;
      case Branch.Commit:
        incumbent = proposal;
        action = advanceBranch(action);
        break;
      case Branch.PartialBest:
      case Branch.PartialUnknown:
      case Branch.PartialRoot:
      case Branch.Unknown:
      case Branch.UncertainRoot:
      case Branch.Unresolved:
      case Branch.Finish:
      case Branch.Conflict: {
        const [exit, slot] = tree.finish(action);
        if (exit !== tree.Exit.Conflict) {
          const result = [a, unverifiedCandidate?.result, incumbent?.result, unresolvedNode][slot]!;
          if (exit === tree.Exit.Partial) return incomplete(result, exploredNodes, nodeBudget);
          const plan = { ...result, integerSearch: { complete: true, exploredNodes, nodeBudget } };
          return exit === tree.Exit.Finalize ? finishPlan(plan) : plan;
        }
        // 整棵树搜索完毕才报告冲突。临时分支界不是用户钉值，不能复用分支 IIS。
        return {
          status: 'conflict',
          edges: [],
          scales: [],
          externals: [],
          integerSearch: { complete: true, exploredNodes, nodeBudget },
          conflict: {
            driverIds: roundable,
            materialIds: Array.from(new Set(g.boundaries
              .filter((boundary) => boundaryLimit(boundary) != null || boundary.exportOnly || boundary.importOnly)
              .map((boundary) => boundary.material))),
            phase: 'integer-rounding',
          },
        };
      }
    }
  }
}
