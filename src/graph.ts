import type { ComponentResult as SolveResult, ComputationGraph as Graph, KernelRequest } from './contract';
import type { FlowDiagnostic } from './diagnostics/contract';
import { evaluateComponent } from './component';
import { compileSourceBoundary } from './exact/sourceBoundary';
import { boundaryLimit, canReplayLimit } from './linsolve';
import type { Measurement, FlowReceipt } from './flowReceipt';
import { isLegacySolveBlocked, rattleOnly, withSolverScope } from './rt/execution';
import { withThermalKernels } from './rt/runtime';
import { nativeIntegerGeneration, nativeProposalGeneration } from './nativeIntegerBackend';
import { analyzeZeroCycles } from './diagnostics/analyzeZeroCycles';
import { analyzeSolverConflict } from './diagnostics/analyzeSolverConflict';
import {
  createLinearComponentSolveCache,
  linearComponentSolveCacheKey,
  partitionLinearGraph,
  type LinearComponentSolveCache,
} from './component-solve';
import {
  componentAccount, componentAction, componentEntry, componentFinish, componentLimits, componentPolicy,
  componentPosting, componentProof, componentRoute, componentShape, componentStatus, componentStore, componentSummary, wideReplay,
  diagnosisPlan, groupBlocked, groupDetail, groupEvent, groupFold, groupOverlay, groupRelease, groupSource, proofShape,
} from './rt/componentplan';

/** A material link couples publication without introducing an LP coefficient.
 * A peer link couples drivers that must be published together. */
export interface FlowRequest extends KernelRequest {
  sideLinks?: { driverId: string; material: string }[];
  links?: { driverId: string; peerDriverId: string }[];
  visibleDrivers?: string[];
  visibleMaterials?: string[];
  /** Driver with an invalid configuration represented by a zero capacity.
   * Suppress numerical repair advice for that conflict, never its constraints. */
  configurationErrors?: string[];
  /** Refusals carried across property iterations of this same calculation. */
  deferred?: string[];
}

export interface FlowTrace {
  componentKey: string;
  driverIds: string[];
  materialIds: string[];
  cache: 'hit' | 'miss';
  /** 本轮真正送入线性/整数核心的 Driver 数；命中时为 0。 */
  solvedDriverCount: number;
  /** 本轮直接复用已完成结果的 Driver 数；未命中时为 0。 */
  reusedDriverCount: number;
  /** 为保持冷热求解预算语义一致，本分量实际消耗或命中后回放的节点数。 */
  integerBudgetCost: number;
  fallbackBudgetCost: number;
}

interface Group { key: string; driverIds: string[]; materials: string[] }
export interface FlowComponent extends Group {
  publicationKey: string;
  activeGraph: Graph;
  result: SolveResult;
  diagnostics: FlowDiagnostic[];
}

export type FlowResponse = { version: 1; trace: FlowTrace[] } & (
  | { state: 'budget'; search: NonNullable<SolveResult['integerSearch']>;
      interruptedDrivers: string[]; interruptedMaterials: string[] }
  | { state: 'unavailable' }
  | { state: 'result'; result: SolveResult; used: number; remaining: number;
      solved: FlowComponent[]; conflicts: FlowComponent[]; groups: Group[];
      failedPublicationKeys: Set<string>; failedLinearDriverIds: Set<string>;
      failedLinearMaterialIds: Set<string>; unavailable: Set<string>;
      /** Diagnostic labels only. No values or receipts from a withheld group. */
      verificationIncompleteDrivers?: Set<string>;
      ambiguousDrivers: Set<string>; ambiguousMaterials: Set<string>;
      receipts: Map<Measurement, FlowReceipt> }
);

type Caches = {
  componentCache: LinearComponentSolveCache<unknown>;
  conflictDiagnosticCache: LinearComponentSolveCache<{ diagnostics: FlowDiagnostic[]; probeCost: number }>;
};
type CacheView = Pick<LinearComponentSolveCache<unknown>, 'size' | 'stats' | 'clear'>;
export interface FlowRuntime {
  readonly componentCache: CacheView;
  readonly conflictDiagnosticCache: CacheView;
}
const sessions = new WeakMap<FlowRuntime, Caches>();
/** @internal Source-only instrumentation; never exported by the installed package. */
export function inspectFlowCaches(runtime: FlowRuntime) { return sessions.get(runtime); }

export function createFlowRuntime(maxCachedComponents = 64): FlowRuntime {
  const caches: Caches = {
    componentCache: createLinearComponentSolveCache(maxCachedComponents),
    conflictDiagnosticCache: createLinearComponentSolveCache(maxCachedComponents),
  };
  function view(cache: CacheView): CacheView {
    return Object.freeze({ get size() { return cache.size; }, stats: cache.stats, clear: cache.clear });
  }
  const handle = Object.freeze({
    componentCache: view(caches.componentCache), conflictDiagnosticCache: view(caches.conflictDiagnosticCache),
  });
  sessions.set(handle, caches);
  return handle;
}

function attemptSolve<T>(work: () => T): T | undefined {
  if (!rattleOnly) return work();
  try { return withSolverScope(work); }
  catch (error) {
    if (!isLegacySolveBlocked(error)) throw error;
    return undefined;
  }
}

function identifiers(values?: readonly string[]) {
  if (values === undefined) return;
  if (!Array.isArray(values)) throw new TypeError('Expected flow identifiers');
  // for...of observes holes as undefined, unlike Array.prototype.some.
  for (const id of values) if (typeof id !== 'string') throw new TypeError('Expected flow identifiers');
}

// The package also accepts plain JavaScript callers. Invalid coefficients
// must fail before partitioning, cache lookup or any native solver call. In
// particular NaN must never turn into an absent edge via a truthiness check.
function numberField(value: unknown, name: string) {
  if (value !== undefined && !Number.isFinite(value)) throw new TypeError('Invalid flow number: ' + name);
}

function flag(value: unknown, name: string) {
  if (value !== undefined && typeof value !== 'boolean') throw new TypeError('Invalid flow flag: ' + name);
}

// After structuredClone even null-prototype wire records are plain
// objects. Arrays can retain named properties, but cache keys for arrays
// encode only indexed entries. Do not accept them in record positions.
function record(value: unknown, name: string) {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError('Invalid flow record: ' + name);
  }
}

function coefficients(values: Readonly<Record<string, number>>, name: string) {
  record(values, name);
  for (const value of Object.values(values)) {
    if (!Number.isFinite(value)) throw new TypeError('Invalid coefficient: ' + name);
  }
}

function source(value: { numerator: string; denominator: string }) {
  // Only check the wire type. The exact verifier owns replay, sign and
  // width checks, including the decision to withhold an affected group.
  record(value, 'rational source');
  if (typeof value.numerator !== 'string' || typeof value.denominator !== 'string') {
    throw new TypeError('Invalid rational source');
  }
}

export function validateRequest({ version, maxSearchNodes, exactVerification, graph }: KernelRequest) {
  if (version !== 1 || typeof exactVerification !== 'boolean' ||
      !Number.isSafeInteger(maxSearchNodes) || maxSearchNodes < 0) {
    throw new TypeError('Invalid kernel version, verification mode or node budget');
  }
  record(graph, 'graph');
  const { drivers, boundaries } = graph;
  if (!Array.isArray(drivers) || !Array.isArray(boundaries) ||
      Object.keys(graph).some(key => !['drivers', 'boundaries', 'strictClosedMaterials', 'mustProcessMaterials'].includes(key))) {
    throw new TypeError('Expected a modelled graph without internal search state');
  }
  identifiers(graph.strictClosedMaterials);
  identifiers(graph.mustProcessMaterials);
  const seen = new Set<string>();
  for (const driver of drivers) {
    record(driver, 'driver');
    if (typeof driver.id !== 'string' || seen.has(driver.id) || !Array.isArray(driver.recipes)) {
      throw new TypeError('Expected distinct drivers with recipes');
    }
    seen.add(driver.id);
    numberField(driver.fixedCount, 'fixedCount');
    numberField(driver.capCount, 'capCount');
    flag(driver.discrete, 'discrete');
    flag(driver.sourceCountUnavailable, 'sourceCountUnavailable');
    if (driver.fixedCountOrigin !== undefined && !['user', 'solver'].includes(driver.fixedCountOrigin)) {
      throw new TypeError('Invalid fixed count origin');
    }
    if (driver.reportRangeFor !== undefined && typeof driver.reportRangeFor !== 'string') {
      throw new TypeError('Invalid transfer material');
    }
    if (driver.edgePriority !== undefined) coefficients(driver.edgePriority, 'edgePriority');
    if (driver.exactFixedCount !== undefined) source(driver.exactFixedCount);
    for (const recipe of driver.recipes) {
      record(recipe, 'recipe');
      if (typeof recipe.id !== 'string') throw new TypeError('Invalid recipe');
      coefficients(recipe.rates, 'rates');
      numberField(recipe.priority, 'priority');
      flag(recipe.requiresExactRates, 'requiresExactRates');
      flag(recipe.sourceRateUnavailable, 'sourceRateUnavailable');
      identifiers(recipe.phaseOutputs);
      for (const name of ['exactRates', 'projectionRates'] as const) {
        const values = recipe[name];
        if (values === undefined) continue;
        record(values, name);
        for (const value of Object.values(values)) source(value);
      }
      if (recipe.materialFlows !== undefined) {
        record(recipe.materialFlows, 'materialFlows');
        for (const flow of Object.values(recipe.materialFlows)) {
          record(flow, 'gross material flow');
          if (!Number.isFinite(flow.input) || !Number.isFinite(flow.output) || flow.input < 0 || flow.output < 0) {
            throw new TypeError('Invalid gross material flow');
          }
        }
      }
    }
  }
  for (const boundary of boundaries) {
    record(boundary, 'boundary');
    if (typeof boundary.material !== 'string') throw new TypeError('Invalid material boundary');
    for (const name of ['maxImport', 'minExport', 'fixedValue', 'penalty', 'penaltyIn', 'priority',
      'importPriority', 'exportPriority'] as const) numberField(boundary[name], name);
    for (const name of ['balanceBreakpoint', 'minimizeImport', 'maximizeImport', 'authoredLimit',
      'exportOnly', 'importOnly'] as const) flag(boundary[name], name);
    if (boundary.exactLimit !== undefined) source(boundary.exactLimit);
    if (boundary.surplusPolicy !== undefined && !['hold', 'all'].includes(boundary.surplusPolicy)) {
      throw new TypeError('Invalid surplus policy');
    }
    if (boundary.directionOrigin !== undefined && !['user', 'model', 'solver'].includes(boundary.directionOrigin)) {
      throw new TypeError('Invalid boundary direction origin');
    }
  }
}

export function solveFlowGraph(input: FlowRequest, session?: FlowRuntime): FlowResponse {
  const runtime = session && sessions.get(session);
  if (session !== undefined && !runtime) throw new TypeError('Unknown flow runtime');
  const request = structuredClone(input);
  validateRequest(request);
  // Keep the version 1 wire validation (including historical false).
  // All published results, diagnostics and cache entries use one policy.
  // Only the isolated comparison harness can select a reference path.
  if (rattleOnly) request.exactVerification = true;
  for (const ids of [request.visibleDrivers, request.visibleMaterials, request.configurationErrors, request.deferred]) {
    identifiers(ids);
  }
  const { sideLinks = [], links = [] } = request;
  if (!Array.isArray(sideLinks) || !Array.isArray(links)) throw new TypeError('Invalid flow dependencies');
  for (const link of sideLinks) {
    if (typeof link?.driverId !== 'string' || typeof link.material !== 'string' || 'peerDriverId' in link) {
      throw new TypeError('Invalid material link');
    }
  }
  for (const link of links) {
    if (typeof link?.driverId !== 'string' || typeof link.peerDriverId !== 'string' || 'material' in link) {
      throw new TypeError('Invalid peer link');
    }
  }
  const trace: FlowTrace[] = [];
  return attemptSolve(() => solvePass(request, trace, runtime)) ?? { version: 1, state: 'unavailable', trace };
}

function solvePass(request: FlowRequest, componentEvents: FlowTrace[], runtime?: Caches): FlowResponse {
  const { graph, links = [], sideLinks: requestedSides = [] } = request;
  // A deleted driver cannot own an overlay. Match the partitioner's graph
  // membership here so a stale link cannot hide an isolated hard boundary.
  // A driver excluded from the displayed projection still owns its links.
  const drivers = new Set(graph.drivers.map(driver => driver.id));
  const sideLinks = requestedSides.filter(link => drivers.has(link.driverId));
  const sideMaterials = new Set(sideLinks.map(link => link.material));
  const sideDrivers = new Set(sideLinks.map(link => link.driverId));
  const procIds = request.visibleDrivers ? new Set(request.visibleDrivers) : drivers;
  const matIds = new Set(request.visibleMaterials ?? [
    ...graph.boundaries.map(b => b.material),
    ...graph.drivers.flatMap(d => d.recipes.flatMap(recipe => Object.keys(recipe.rates))),
  ]);
  const graphNodeIds = new Set([...procIds, ...matIds]);
  const configurationErrors = new Set(request.configurationErrors);
  const earlierRefusals = request.deferred && new Set(request.deferred);
  // 平衡断点从建模起允许结算缺口；外补最小化严格先于继承供给的利用目标。
  // 只有真实需求会产生必要缺口，不再根据双锚点或锁环决定补入资格。
  const canvasConditionalInputMaterials = new Set(graph.boundaries
    .filter((boundary) => boundary.minimizeImport)
    .map((boundary) => boundary.material));
  // 拆分分量不能把一次 solveGraph 的整数节点上限复制 N 份。
  // 所有分量共享同一账本；任一分量未完成时仍整图待求。
  const integerSolveBudget = {
    nodeBudget: request.maxSearchNodes,
    remaining: request.maxSearchNodes,
  };
  // 保留增量统计字段的兼容结构；统一求解不再执行外补资格反事实，成本为零。
  const fallbackProbeBudget = {
    nodeBudget: request.maxSearchNodes,
    remaining: request.maxSearchNodes,
  };
  type ProjectedComponentSolve =
    | { incomplete: NonNullable<SolveResult['integerSearch']> }
    | {
        activeGraph: Graph;
        result: SolveResult;
        fallbackAmbiguousDrivers: Set<string>;
        fallbackAmbiguousBoundaries: Set<string>;
        zeroCycleDiagnostics?: FlowDiagnostic[];
        zeroCycleContextKey?: string;
        reserve: boolean;
        sameBudget: boolean;
        zeroCycleProbeCost?: number;
      };
  type Amounts = Map<Measurement, FlowReceipt>;
  const solveProjectedComponent = (
    graph: Graph, settle: (remaining: number, used: number) => void, cache: { skip: boolean },
    amounts: Amounts,
  ): ProjectedComponentSolve | null => {
    const allowance = integerSolveBudget.remaining;
    const reply = evaluateComponent({
      version: 1, graph, maxSearchNodes: allowance, exactVerification: request.exactVerification,
    }, cache);
    if (reply.state === 'budget') return { incomplete: reply.search };
    settle(...componentPosting(allowance, reply.remaining, reply.used));
    // null records an explicit, already charged refusal. undefined is
    // reserved for an interrupted call without a trusted usage count.
    if (reply.state === 'unavailable') return null;
    const { result, ambiguousDrivers, ambiguousMaterials, reserve, sameBudget } = reply;
    // Bind the packet once, inside this linear component. A rejected
    // binding withholds the component but retains its posted charge.
    if (!Array.isArray(reply.receipts)) return null;
    for (const binding of reply.receipts) {
      if (!binding) return null;
      const { field, index, receipt } = binding;
      if (!Number.isSafeInteger(index) || index < 0) return null;
      const item = field === 'input' || field === 'output'
        ? result.edges[index]?.materialFlow?.[field]
        : field === 'scales' || field === 'externals' || field === 'edges' ? result[field][index] : undefined;
      if (item?.determined !== true || !Number.isFinite(item.value) || !Object.is(item.value, receipt?.value)
        || typeof receipt.quantity?.numerator !== 'string' || typeof receipt.quantity?.denominator !== 'string'
        || (amounts.has(item) && amounts.get(item) !== receipt)) return null;
      amounts.set(item, receipt);
    }
    return {
      activeGraph: graph, result, reserve, sameBudget,
      fallbackAmbiguousDrivers: new Set(ambiguousDrivers),
      fallbackAmbiguousBoundaries: new Set(ambiguousMaterials),
    };
  };

  type CompletedProjectedComponentSolve = Exclude<ProjectedComponentSolve, { incomplete: NonNullable<SolveResult['integerSearch']> }>;
  type CachedProjectedComponentSolve = {
    outcome: CompletedProjectedComponentSolve;
    policy: number;
    wide?: boolean;
    allowance: number;
    amounts: Amounts;
    integerBudgetCost: number;
    fallbackBudgetCost: number;
  };
  const componentCache = runtime?.componentCache as LinearComponentSolveCache<CachedProjectedComponentSolve> | undefined;
  function cacheKeyFor(projected: Graph) {
    if (!componentCache) return;
    // Intersect from the small side. Include explicit zero-rate keys as
    // before, even if their material lives in a different linear region.
    const materials = new Set<string>();
    if (canvasConditionalInputMaterials.size) {
      for (const { material } of projected.boundaries) {
        if (canvasConditionalInputMaterials.has(material)) materials.add(material);
      }
      for (const driver of projected.drivers) for (const recipe of driver.recipes) {
        for (const material of Object.keys(recipe.rates)) {
          if (canvasConditionalInputMaterials.has(material)) materials.add(material);
        }
      }
    }
    const selected = [...materials];
    return linearComponentSolveCacheKey(projected, {
      proposalGeneration: nativeProposalGeneration(),
      conditionalInputMaterials: selected, canvasConditionalInputMaterials: selected,
      exactVerification: request.exactVerification,
    });
  }
  // structuredClone preserves the identities shared by the local result
  // and its private receipt map. A cache hit grants no publication rights.
  const componentSolutions: Array<ReturnType<typeof partitionLinearGraph>[number] &
    CompletedProjectedComponentSolve & { amounts: Amounts }> = [];
  const refused = new Set<string>();
  const [cycleLimit, conflictLimit, diagnosticBudget] = componentLimits(request.maxSearchNodes);
  const zeroCycleProofBudget = { remaining: cycleLimit };
  for (const component of partitionLinearGraph(graph)) {
    // Boundaries used exclusively by an overlay are solved by that overlay.
    const entry = componentEntry(component.driverIds.length,component.materials.length,
      !component.driverIds.length && component.materials.every(material => sideMaterials.has(material)));
    if (entry === componentAction.skip) continue;

    // A small allowance may reject an integer proposal and finish by a
    // cheaper search. Replaying that charge at a larger allowance can give
    // later components more nodes than a fresh solve would have left.
    const componentNodeBudget = integerSolveBudget.remaining;
    const cacheKey = cacheKeyFor(component.graph);
    // The full graph key ends with '}'. A budget suffix is disjoint from
    // all such keys. An independent entry may still require one free node
    // to open a residual pass which returned before searching.
    const budgetKey = cacheKey && `${cacheKey}:${componentNodeBudget}`;
    const cached = budgetKey ? componentCache?.get(budgetKey, cacheKey) : undefined;
    const skip = earlierRefusals && (component.driverIds.some(id => earlierRefusals.has(id))
      || component.materials.some(id => earlierRefusals.has(id)));
    const [route, nextNodes, nextProbes] = componentRoute(!!skip, componentNodeBudget, fallbackProbeBudget.remaining, cached);
    const canReplay = route === componentAction.replay;
    const amounts = cached && canReplay ? cached.amounts : new Map<Measurement, FlowReceipt>();
    const cache: { skip: boolean; wide?: boolean } = { skip: false };
    let outcome: ProjectedComponentSolve;
    let integerBudgetCost = 0;
    let fallbackBudgetCost = 0;
    if (cached && canReplay) {
      integerBudgetCost = cached.integerBudgetCost;
      fallbackBudgetCost = cached.fallbackBudgetCost;
      integerSolveBudget.remaining = nextNodes;
      fallbackProbeBudget.remaining = nextProbes;
      // 完整整数结果本身不随“剩余上限”变化，但公开的 nodeBudget 元数据应与
      // 当前冷求解一致，避免缓存把首次计算时的额度泄漏到本轮诊断/结果比较。
      outcome = cached.outcome.result.integerSearch ? {
        ...cached.outcome,
        result: {
          ...cached.outcome.result,
          integerSearch: {
            ...cached.outcome.result.integerSearch,
            nodeBudget: componentNodeBudget,
          },
        },
      } : cached.outcome;
    } else {
      const settle = (remaining: number, used: number) => {
        integerSolveBudget.remaining = remaining;
        integerBudgetCost = used;
      };
      const solved = route === componentAction.skip ? undefined
        : attemptSolve(() => solveProjectedComponent(component.graph, settle, cache, amounts));
      if (!solved) {
        // A thrown branch has no certified usage counter. Only a component
        // that can actually branch owns an integer-node allowance.
        if (route === componentAction.solve && solved === undefined) {
          const active = component.graph.drivers.some(d => d.discrete && d.fixedCount == null);
          const [, remaining, used] = componentFinish(componentStatus.unknown, active, componentNodeBudget, 0);
          settle(remaining, used);
        }
        refused.add(component.key);
      }
      outcome = solved ?? {
        activeGraph: component.graph, fallbackAmbiguousDrivers: new Set(), fallbackAmbiguousBoundaries: new Set(),
        reserve: false, sameBudget: false,
        result: { status: 'underdetermined', scales: [], edges: [], externals: [] },
      };
    }
    if (!('incomplete' in outcome) && !refused.has(component.key)) {
      // An unresolved overlay may change the domain later, even when absent from this
      // linear component. Include that context in the diagnostic cache.
      const hasOverlay = component.materials.some(material => sideMaterials.has(material))
        || component.driverIds.some(id => sideDrivers.has(id));
      const beforeProofs = zeroCycleProofBudget.remaining;
      // Zero-cycle activity can need an integer probe even when the main
      // answer was exact. A change of provider affects the diagnosis only.
      const contextKey = JSON.stringify([
        hasOverlay, diagnosticBudget, beforeProofs, nativeIntegerGeneration(),
        component.materials.filter(id => matIds.has(id)).sort(),
        component.driverIds.filter(id => procIds.has(id)).sort(),
      ]);
      const [proof, proofRemaining] = componentProof(outcome.zeroCycleContextKey === contextKey,
        hasOverlay, beforeProofs, outcome.zeroCycleProbeCost ?? 0);
      if (proof !== componentAction.replay) {
        const { activeGraph, result } = outcome;
        const proofBudget = { remaining: beforeProofs };
        const zeroCycleDiagnostics = proof === componentAction.skip ? [] : attemptSolve(() =>
          analyzeZeroCycles(activeGraph, result, {
            canvasMaterialIds: matIds, canvasProcessIds: procIds, integerBudget: diagnosticBudget, proofBudget,
          }));
        const [, zeroCycleProbeCost, left] = componentAccount(beforeProofs, proofBudget.remaining);
        zeroCycleProofBudget.remaining = left;
        outcome = { ...outcome, zeroCycleContextKey: contextKey, zeroCycleDiagnostics, zeroCycleProbeCost };
      } else zeroCycleProofBudget.remaining = proofRemaining;
      if (!cache.skip && componentCache && cacheKey && budgetKey) {
        const policy = componentStore(!!outcome.zeroCycleDiagnostics, outcome.result.verification?.complete !== false,
          outcome.reserve, outcome.sameBudget);
        if (policy !== componentPolicy.discard) {
          // Keep the original allowance as the reference, including on
          // successive hits. The current bill still pays both counters.
          const allowance = cached && canReplay ? cached.allowance : componentNodeBudget;
          const wide = cached && canReplay ? cached.wide : cache.wide && policy === componentPolicy.exact
            && wideReplay(allowance, allowance, integerBudgetCost);
          componentCache.set(policy === componentPolicy.exact && !wide ? budgetKey : cacheKey,
            { outcome, policy, wide, allowance, amounts, integerBudgetCost, fallbackBudgetCost });
        }
      }
    }
    componentEvents.push({
      componentKey: component.key,
      driverIds: [...component.driverIds].sort(),
      materialIds: [...component.materials].sort(),
      cache: canReplay ? 'hit' : 'miss',
      solvedDriverCount: canReplay ? 0 : component.driverIds.length,
      reusedDriverCount: canReplay ? component.driverIds.length : 0,
      integerBudgetCost,
      fallbackBudgetCost,
    });
    if ('incomplete' in outcome) {
      // Once a terminal search has interrupted the graph, even a damaged
      // count must not let a successor start. Check it in the graph scope.
      const [, exploredNodes] = componentAccount(integerSolveBudget.nodeBudget, componentNodeBudget,
        outcome.incomplete.exploredNodes);
      return {
        version: 1, state: 'budget',
        search: { ...outcome.incomplete, exploredNodes, nodeBudget: integerSolveBudget.nodeBudget }, trace: componentEvents,
        interruptedDrivers: component.driverIds, interruptedMaterials: component.materials,
      };
    }
    componentSolutions.push({ ...component, ...outcome, amounts });
  }

  const publicationComponents = partitionLinearGraph(graph, [
    ...sideLinks,
    ...links,
  ]);
  const publicationByDriver = new Map(publicationComponents.flatMap((component) => (
    component.driverIds.map((driverId) => [driverId, component] as const)
  )));
  const publicationByMaterial = new Map(publicationComponents.flatMap((component) => (
    component.materials.map((material) => [material, component] as const)
  )));
  // Every linear incidence is also present in the publication graph. Its
  // components can only be joined, never split. The first member suffices.
  const publicationOf = (component: (typeof componentSolutions)[number]) => (
    (component.driverIds.length ? publicationByDriver.get(component.driverIds[0]) : undefined)
      ?? (component.materials.length ? publicationByMaterial.get(component.materials[0]) : undefined)
      ?? component
  );
  const publicationKeyOf = (component: (typeof componentSolutions)[number]) => publicationOf(component).key;
  const conflictComponents = componentSolutions.filter((component) => component.result.status === 'conflict');
  const evidence = new Map<string, number[]>();
  function observe(key: string, event: number) {
    const facts = evidence.get(key);
    if (facts) facts.push(event);
    else evidence.set(key, [event]);
  }
  // A missing source or an explicit refusal has no verified per-driver
  // trace. A linked partial solve can still identify its pending drivers.
  for (const component of componentSolutions) {
    const group = publicationOf(component);
    const explicit = refused.has(component.key);
    const blocked = groupBlocked(explicit, component.result.verification?.complete === false,
      group.driverIds.length > component.driverIds.length, group.materials.length > component.materials.length);
    observe(group.key, groupFold(0, component.result.status === 'conflict', blocked));
    const issues = component.result.verification?.issues;
    if (groupSource(explicit, !!issues?.some(issue => issue.reason.startsWith('source-')),
      !!issues?.some(issue => issue.reason === 'breakpoint-source-unverified'))) observe(group.key, groupEvent.source);
  }
  // A side-only boundary can bypass the LP and every linear cache key.
  // Apply the same signed limit, exact row and wide-source replay here.
  // A missing arithmetic receipt belongs to this publication group.
  if (rattleOnly) for (const group of publicationComponents) {
    for (const b of group.graph.boundaries) {
      const linked = sideMaterials.has(b.material);
      const source = b.exactLimit;
      const limit = linked && source ? boundaryLimit(b) : undefined;
      const verified = source !== undefined && limit !== undefined && attemptSolve(() => withThermalKernels(() =>
        !!compileSourceBoundary(limit, source) || canReplayLimit(limit, source, !!b.authoredLimit))) === true;
      if (groupOverlay(!!b.authoredLimit || limit !== undefined, verified, linked)) {
        observe(group.key, groupEvent.overlay);
      }
    }
  }
  // A side material may have neither a linear solve nor a boundary.
  // Resolve its carried refusal on the current publication graph, without
  // changing linear cache keys or refunding a completed search.
  if (earlierRefusals) for (const id of earlierRefusals) {
    const group = publicationByMaterial.get(id);
    if (group) observe(group.key, groupEvent.deferred);
  }
  const publication = new Map<string, ReturnType<typeof groupRelease>>();
  const failedPublicationKeys = new Set<string>(), refusedKeys = new Set<string>();
  for (const [key, facts] of evidence) {
    const release = groupRelease(facts);
    publication.set(key, release);
    const [state] = release;
    if (state & 1) failedPublicationKeys.add(key);
    if (state & 2) refusedKeys.add(key);
  }
  const solvedComponents: typeof componentSolutions = [], withheldComponents: typeof componentSolutions = [];
  // Public receipts are enumerable. Only merge a member's private map
  // after the entire group clears, including every nested gross flow.
  const publishedReceipts = new Map<Measurement, FlowReceipt>();
  for (const component of componentSolutions) {
    if (publication.get(publicationKeyOf(component))![0] === 0) {
      solvedComponents.push(component);
      component.amounts.forEach((receipt, item) => publishedReceipts.set(item, receipt));
    } else withheldComponents.push(component);
  }
  const failedLinearDriverIds = new Set(withheldComponents.flatMap((component) => component.driverIds));
  const failedLinearMaterialIds = new Set(withheldComponents.flatMap((component) => component.materials));
  const unavailable = new Set<string>();
  for (const group of publicationComponents) if (refusedKeys.has(group.key)) {
    for (const id of [...group.driverIds, ...group.materials]) unavailable.add(id);
  }
  // Copy only the original reason's identifier, independently of the
  // private measurement objects.
  const verificationIncompleteDrivers = new Set<string>();
  for (const component of withheldComponents) {
    const key = publicationKeyOf(component);
    const [state, hidden] = publication.get(key)!;
    for (const scale of component.result.scales) {
      if (groupDetail(state, hidden === 1, component.result.verification?.complete === false,
        scale.determined, scale.indeterminateReason === 'verification-incomplete')) {
        verificationIncompleteDrivers.add(scale.driver);
      }
    }
  }
  const fallbackAmbiguousDrivers = new Set(solvedComponents
    .flatMap((component) => [...component.fallbackAmbiguousDrivers]));
  const fallbackAmbiguousBoundaries = new Set(solvedComponents
    .flatMap((component) => [...component.fallbackAmbiguousBoundaries]));
  const [report, used, remaining] = componentAccount(integerSolveBudget.nodeBudget, integerSolveBudget.remaining);
  const mergeSolvedComponents = (): SolveResult => {
    const [shape, proof] = componentSummary(componentSolutions.length, solvedComponents.length, conflictComponents.length,
      solvedComponents.some(({ result }) => result.status !== 'determined'),
      solvedComponents.some(({ result }) => !!result.verification),
      solvedComponents.some(({ result }) => result.verification?.complete === false));
    if (shape === componentShape.conflict) return conflictComponents[0].result;
    if (shape === componentShape.empty) return { status: 'determined', edges: [], scales: [], externals: [] };
    return {
      status: shape === componentShape.determined ? 'determined' : 'underdetermined',
      edges: solvedComponents.flatMap((component) => component.result.edges),
      scales: solvedComponents.flatMap((component) => component.result.scales),
      externals: solvedComponents.flatMap((component) => component.result.externals),
      materialSurplusIssues: componentSolutions.flatMap((component) => component.result.materialSurplusIssues ?? []),
      materialSurplusBalances: solvedComponents.flatMap((component) => component.result.materialSurplusBalances ?? []),
      ...(proof !== proofShape.absent ? {
        verification: {
          complete: proof === proofShape.complete,
          issues: solvedComponents.flatMap((component) => component.result.verification?.issues ?? []),
        },
      } : {}),
      ...(report ? {
        integerSearch: {
          complete: true,
          exploredNodes: used,
          nodeBudget: integerSolveBudget.nodeBudget,
        },
      } : {}),
    };
  };
  const conflictOptions = {
    canvasMaterialIds: matIds,
    canvasProcessIds: procIds,
    maxIntegerSearchNodes: request.maxSearchNodes,
    exactVerification: request.exactVerification,
    excludedMaterials: sideMaterials,
  };
  const conflictProbeBudget = { remaining: conflictLimit };

  function diagnose(component: (typeof conflictComponents)[number]): FlowDiagnostic[] {
    const blocked = component.activeGraph.drivers.some(driver => driver.capCount === 0 && configurationErrors.has(driver.id));
    const diagnosticKey = !blocked && runtime?.conflictDiagnosticCache ? linearComponentSolveCacheKey(component.activeGraph, {
      conditionalInputMaterials: component.materials.filter(material => sideMaterials.has(material)),
      canvasConditionalInputMaterials: [],
      exactVerification: request.exactVerification,
    }) + JSON.stringify({
      conflict: component.result.conflict, integerBudget: request.maxSearchNodes,
      proofBudget: conflictProbeBudget.remaining, integerGeneration: nativeIntegerGeneration(),
      materials: component.materials.filter(id => matIds.has(id)).sort(),
      processes: component.driverIds.filter(id => procIds.has(id)).sort(),
    }) : undefined;
    const cached = diagnosticKey ? runtime?.conflictDiagnosticCache?.get(diagnosticKey) : undefined;
    const [action, remaining] = diagnosisPlan(blocked,conflictProbeBudget.remaining,cached?.probeCost);
    if (action === componentAction.skip) return [];
    if (action === componentAction.replay && cached) {
      conflictProbeBudget.remaining = remaining;
      return cached.diagnostics;
    }
    const before = conflictProbeBudget.remaining;
    const probeBudget = { remaining: before };
    const diagnosed = attemptSolve(() => analyzeSolverConflict(component.activeGraph, component.result, {
      ...conflictOptions, probeBudget,
    }));
    // A refused counterfactual still costs the probes already visited.
    const [, probeCost, left] = componentAccount(before, probeBudget.remaining);
    conflictProbeBudget.remaining = left;
    // The original conflict was proved. Do not cache a partial diagnosis
    // or suggest a remedy whose own counterfactual was refused.
    if (!diagnosed) return [{
      id: 'solver.unknown-infeasible:' + component.key, code: 'solver.unknown-infeasible',
      source: 'solver', severity: 'error', blocking: true,
      subjects: [...component.driverIds, ...component.materials].filter(id => graphNodeIds.has(id))
        .map(nodeId => ({ nodeId, role: 'affected' })),
      evidence: [], remedies: [],
    }];
    if (diagnosticKey) runtime?.conflictDiagnosticCache?.set(diagnosticKey, {
      diagnostics: diagnosed, probeCost,
    });
    return diagnosed;
  }
  const project = (component: (typeof componentSolutions)[number]): FlowComponent => ({
    key: component.key, publicationKey: publicationKeyOf(component),
    driverIds: component.driverIds, materials: component.materials,
    activeGraph: component.activeGraph, result: component.result,
    diagnostics: component.result.status === 'conflict' ? diagnose(component) : component.zeroCycleDiagnostics ?? [],
  });
  return {
    version: 1, state: 'result', result: mergeSolvedComponents(), trace: componentEvents,
    used, remaining,
    solved: solvedComponents.map(project), conflicts: conflictComponents.map(project),
    groups: publicationComponents.map(({ key, driverIds, materials }) => ({ key, driverIds, materials })),
    failedPublicationKeys, failedLinearDriverIds, failedLinearMaterialIds, unavailable,
    ...(verificationIncompleteDrivers.size ? { verificationIncompleteDrivers } : {}),
    ambiguousDrivers: fallbackAmbiguousDrivers, ambiguousMaterials: fallbackAmbiguousBoundaries,
    receipts: publishedReceipts,
  };
}
