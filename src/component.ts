import type { ComponentResult, KernelRequest, KernelResponse, ResultReceipt } from './contract';
import { solveProjectedIntMinMax, certifyUniqueCounts, certifyZeroBreakpointImports } from './linsolve';
import { mergeIndeterminateReasons } from './determination';
import { readReceipt, type Measurement } from './flowReceipt';
import {
  visibleImport, importDirection, importMask, importCollision, reviewCountWindow,
  importColumn, importObserve, importDirect, importMicro, importSample, importPublish,
} from './rt/activity';
import { orderLedgerInterrupted, readOrderWitness, withOrderScope } from './rt/orderWitness';
import { certifyOrder } from './rt/orderCheck';
import { kernelFailureEpoch } from './rt/runtime';
import { compareRational } from './rt/sourceArithmetic';
import { componentFinish, componentResult, componentSearchStatus } from './rt/componentplan';
import { anchoredStarts } from './rt/regions';
import { connectedRegions } from './component-solve';
import { isLegacySolveBlocked, rattleOnly } from './rt/execution';

const VISIBLE_IMPORT_THRESHOLD = 1e-6;

function resultReceipts(result: ComponentResult): ResultReceipt[] {
  const list: ResultReceipt[] = [];
  function add(field: ResultReceipt['field'], index: number, value?: Measurement) {
    const receipt = readReceipt(value);
    if (receipt) list.push({ field, index, receipt });
  }
  result.scales.forEach((item, i) => add('scales', i, item));
  result.externals.forEach((item, i) => add('externals', i, item));
  result.edges.forEach((item, i) => {
    add('edges', i, item);
    if (item.materialFlow) {
      add('input', i, item.materialFlow.input);
      add('output', i, item.materialFlow.output);
    }
  });
  return list;
}

function attemptSolve<T>(graph: KernelRequest['graph'], lin: ComponentResult, work: () => T): T | undefined {
  if (!rattleOnly) return work();
  try { return withOrderScope(graph, lin, work); }
  catch (error) {
    if (!isLegacySolveBlocked(error)) throw error;
    return undefined;
  }
}

// Both hosts use this decision path. The caller supplies the remaining
// allowance for this component, never callbacks or internal planning state.
export function evaluateComponent(request: KernelRequest, cache?: { skip: boolean; wide?: boolean }): KernelResponse {
  const { graph, maxSearchNodes: componentNodeBudget, exactVerification } = request;
  let reserve = false;
  let sameBudget = false;
  let attempts = 0, wide = false;
  const initialEpoch = kernelFailureEpoch();
  const strictClosedMaterials = new Set(graph.strictClosedMaterials ?? []);
  const conditionalInputMaterials = new Set(graph.boundaries
    .filter(b => b.minimizeImport && !strictClosedMaterials.has(b.material))
    .map(b => b.material));
  const graphDriverById = new Map(graph.drivers.map((driver) => [driver.id, driver] as const));
  // 这里只分析外补解的发布歧义，不授予或收回任何补入资格。
  const findBreakpointImportComponents = (observed: ReadonlySet<string>) => {
    const undirected = new Map<string, Set<string>>();
    const directed = new Map<string, Set<string>>();
    const hardAnchors = new Set<string>();
    const materialKey = (material: string) => `material\u0000${material}`;
    const driverKey = (driver: string) => `driver\u0000${driver}`;
    const addDirected = (from: string, to: string) => {
      (directed.get(from) ?? directed.set(from, new Set()).get(from)!).add(to);
      if (!directed.has(to)) directed.set(to, new Set());
      (undirected.get(from) ?? undirected.set(from, new Set()).get(from)!).add(to);
      (undirected.get(to) ?? undirected.set(to, new Set()).get(to)!).add(from);
    };
    // Match the equation graph, even when a change of units makes a
    // whole row very small. Reuse a checked direction only in this pass.
    const directions = new Map<number, 0 | 1 | 2>();
    for (const driver of graph.drivers) {
      const key = driverKey(driver.id);
      if (driver.fixedCount != null && driver.fixedCountOrigin !== 'solver') hardAnchors.add(key);
      for (const recipe of driver.recipes) for (const [material, rate] of Object.entries(recipe.rates)) {
        let direction = directions.get(rate);
        if (direction === undefined) {
          direction = importDirection(rate);
          directions.set(rate, direction);
        }
        if (direction === 1) addDirected(materialKey(material), key);
        if (direction === 2) addDirected(key, materialKey(material));
      }
    }
    for (const boundary of graph.boundaries) {
      if (boundary.fixedValue != null || boundary.maxImport != null || boundary.minExport != null) {
        hardAnchors.add(materialKey(boundary.material));
      }
    }
    const componentOf = new Map<string, string>();
    const componentMembers = new Map<string, Set<string>>();
    const integerChoiceComponents = new Set<string>();
    const inputCapableMaterials = new Set<string>();
    // Start each weak component at the first authored breakpoint so
    // member order agrees with the original graph, even on a cycle.
    const ordered = new Map<string,Set<string>>();
    for (const material of conditionalInputMaterials) {
      const key = materialKey(material);
      ordered.set(key,undirected.get(key) ?? new Set());
    }
    for (const [key,neighbors] of undirected) ordered.set(key,neighbors);
    const groups = connectedRegions(ordered);
    const reachable = anchoredStarts(directed,hardAnchors);
    for (const group of groups) {
      let component = group[0];
      for (const key of group) if (key < component) component = key;
      componentMembers.set(component,new Set(group));
      for (const member of group) {
        if (member.startsWith('driver\u0000')) {
          const driver = graphDriverById.get(member.slice('driver\u0000'.length));
          if (driver?.discrete && driver.fixedCount == null) integerChoiceComponents.add(component);
        } else {
          const material = member.slice('material\u0000'.length);
          if (!conditionalInputMaterials.has(material)) continue;
          componentOf.set(material,component);
          if (reachable.has(member)) inputCapableMaterials.add(material);
        }
      }
    }
    // Number every recipe occurrence, including user-fixed and repeated
    // names. Rattle decides which columns can vary and which signs differ.
    const columns = new Map<string, ReturnType<typeof importColumn>>();
    if (rattleOnly) {
      let index = 0;
      for (const driver of graph.drivers) for (const recipe of driver.recipes) {
        const column = index++;
        for (const [material, rate] of Object.entries(recipe.rates)) {
          const component = componentOf.get(material);
          if (component == null) continue;
          columns.set(component, importColumn(columns.get(component), column, directions.get(rate)!,
            driver.fixedCount != null, driver.fixedCountOrigin === 'solver', driver.recipes.length,
            observed.has(material), integerChoiceComponents.has(component)));
        }
      }
    }
    return { componentOf, componentMembers, integerChoiceComponents, inputCapableMaterials, columns };
  };
  let fallbackAmbiguousDrivers = new Set<string>();
  let fallbackAmbiguousBoundaries = new Set<string>();
  let lin = solveProjectedIntMinMax(graph, {
    maxSearchNodes: componentNodeBudget,
    // 探测仅参与搜索。发布和条件补入口判定共用同一份连续认证。
    exactVerification,
  }, rule => {
    if (rule === 'reserve') reserve = true;
    if (rule === 'same-budget') { sameBudget = true; attempts++; }
    if (rule === 'wide-budget') wide = true;
  });
  const search = lin.integerSearch;
  const status = componentSearchStatus(!!search, !!search?.complete, search?.reason === 'node-budget');
  const [action, remaining, used] = componentFinish(status, false, componentNodeBudget, search?.exploredNodes ?? 0);
  if (action === componentResult.refuse) return { version: 1, state: 'unavailable', remaining, used };
  if (action === componentResult.interrupt && search) return { version: 1, state: 'budget', search };
  // 缺口从同一套剪开模型中求得，不再根据硬锚点数量或冲突后的拓扑资格重解。
  // 连续模型认证完整最优面；若同一整数分量有多个可能外补口，仍保留原有的
  // 保守待求标记，不能把某个代表整数方案冒充所有等价方案。
  const probeEpoch = kernelFailureEpoch();
  const selection = attemptSolve(graph, lin, () => {
    if (lin.status === 'conflict' || !conditionalInputMaterials.size) return null;
    const directlyPossible = new Set<string>();
    const small = new Set<string>();
    let checkSmall = false;
    if (rattleOnly) for (const d of graph.drivers) {
      checkSmall = importMicro(conditionalInputMaterials.size, checkSmall, !!d.discrete, d.fixedCount != null);
    }
    for (const external of lin.externals) {
      const { material, range, determined, value } = external;
      if (!conditionalInputMaterials.has(material)) continue;
      if (visibleImport(range?.max, determined, value, VISIBLE_IMPORT_THRESHOLD)) {
        directlyPossible.add(material);
      } else if (checkSmall) {
        // A signed exact exchange can be positive even if the projection
        // rounds to zero. A positive numeric upper bound may also trigger
        // a warning, but can never certify the absence of another route.
        const amount = readReceipt(external)?.quantity;
        const sign = amount && compareRational(amount, { numerator: '0', denominator: '1' });
        const choice = importSample(!!amount, sign === undefined ? 0 : sign + 2,
          exactVerification, determined, lin.verification?.complete === true);
        if (choice === 3) return undefined;
        if (choice === 1 || (choice === 2 && visibleImport(range?.max, determined, value, 0))) small.add(material);
      }
    }
    if (!directlyPossible.size && !small.size) return null;
    const observed = new Set([...directlyPossible, ...small]);
    const topology = findBreakpointImportComponents(observed);
    // Retain first-observation order across components. Each material
    // contributes once, even if it has multiple incident recipe columns.
    const groups = new Map<string, number>();
    for (const material of new Set([...observed, ...conditionalInputMaterials])) {
      const component = topology.componentOf.get(material);
      if (component == null) continue;
      const prior = groups.get(component) ?? 0;
      const visible = directlyPossible.has(material);
      groups.set(component, rattleOnly ? importObserve(prior, visible, small.has(material))
        : visible ? 1 : prior);
    }
    const activeComponents = new Set<string>();
    for (const [component, flags] of groups) if (flags & 1) activeComponents.add(component);
    const direct = rattleOnly ? new Set<string>() : directlyPossible;
    if (rattleOnly) for (const material of conditionalInputMaterials) {
      const component = topology.componentOf.get(material);
      if (component == null) continue;
      if (importDirect(groups.get(component)!, directlyPossible.has(material), small.has(material))) {
        direct.add(material);
      }
    }
    // Classify each distinct port on the same topology before and after
    // the optional upper-bound proofs. Never use the representative integer
    // plan as evidence that an unseen import must be zero.
    const classify = (excluded?: ReadonlySet<string>) => {
      const states = new Map<string, number>();
      const kinds = new Map<string, number>();
      const queries: string[] = [];
      for (const material of conditionalInputMaterials) {
        const component = topology.componentOf.get(material);
        if (component == null) continue;
        const [kind, state] = importMask(states.get(component) ?? 0, activeComponents.has(component),
          topology.integerChoiceComponents.has(component), topology.inputCapableMaterials.has(material),
          direct.has(material), excluded?.has(material) ?? false);
        states.set(component, state);
        kinds.set(material, kind);
        if (kind === 2) queries.push(material);
      }
      return { states, kinds, queries };
    };
    const initial = classify();
    const excluded = certifyZeroBreakpointImports(graph, lin, initial.queries, undefined, rattleOnly ? 'zero' : 'visibility',
      () => { if (cache) cache.skip = true; });
    const { kinds, states } = excluded.size ? classify(excluded) : initial;
    const ambiguousComponents = new Set([...activeComponents].filter(component => {
      const state = states.get(component);
      if (!rattleOnly || state == null) return state === 3;
      return importCollision(state, topology.integerChoiceComponents.has(component),
        !!(groups.get(component)! & 2), topology.columns.get(component)?.[1] === 3) === 3;
    }));
    return { fallback: topology, kinds, small, ambiguousComponents };
  });
  if (selection === undefined) {
    // The search already finished. A missing publication receipt cannot
    // consume spare nodes reserved for unrelated components.
    return { version: 1, state: 'unavailable', remaining, used };
  }
  // Keep a declined auxiliary LP out of the completed solve's scope.
  // A missing bound can only retain the conservative import warning.
  if (orderLedgerInterrupted(lin)) {
    if (cache) cache.skip = true;
  } else if (rattleOnly && selection?.ambiguousComponents.size) {
    // Keep a transient failure out of the cache. A checked counterexample
    // is a normal result and can be replayed with its original charge.
    let unique: boolean | undefined;
    try {
      // Read the private leaf in its original scope. The two nested
      // checks may only see this same component's unmodified result.
      const witness = !exactVerification ? readOrderWitness(graph, lin) : undefined;
      if (kernelFailureEpoch() === probeEpoch) {
        const window = withOrderScope(graph, lin,
          () => reviewCountWindow(() => certifyUniqueCounts(graph, lin, witness)));
        if (window === 'unique') unique = true;
        else if (window !== 'unknown' && kernelFailureEpoch() === probeEpoch) {
          unique = window === 'declined' && withOrderScope(graph, lin, () => certifyOrder(graph, lin, witness));
        }
      }
    } catch {
      // The original selection still contains all unexcluded ports.
    }
    if (unique === true) selection.ambiguousComponents.clear();
    else if (unique === undefined && cache) cache.skip = true;
  }
  if (selection?.ambiguousComponents.size) {
    const { fallback, kinds, small, ambiguousComponents } = selection;
    // Retain the charge for the completed search if a final publication
    // receipt is missing. No partial set of masks may escape on failure.
    const masks = attemptSolve(graph, lin, () => {
      const drivers = new Set<string>(), boundaries = new Set<string>();
      for (const component of ambiguousComponents) {
        for (const member of fallback.componentMembers.get(component) ?? []) {
          if (!member.startsWith('driver\u0000')) continue;
          const id = member.slice('driver\u0000'.length);
          const fixed = graphDriverById.get(id)?.fixedCount != null;
          if (rattleOnly ? importPublish(true, fixed, 0, false) : !fixed) drivers.add(id);
        }
        for (const [material, kind] of kinds) {
          if (fallback.componentOf.get(material) !== component) continue;
          if (rattleOnly ? importPublish(false, false, kind, small.has(material)) : kind !== 0) {
            boundaries.add(material);
          }
        }
      }
      return { drivers, boundaries };
    });
    if (!masks) return { version: 1, state: 'unavailable', remaining, used };
    fallbackAmbiguousDrivers = masks.drivers;
    fallbackAmbiguousBoundaries = masks.boundaries;
    lin = {
      ...lin,
      status: 'underdetermined',
      scales: lin.scales.map((scale) => fallbackAmbiguousDrivers.has(scale.driver)
        ? { ...scale, determined: false, range: undefined,
            indeterminateReason: mergeIndeterminateReasons([scale.indeterminateReason, 'multiple-solutions']) }
        : scale),
      edges: lin.edges.map((edge) => (
        fallbackAmbiguousDrivers.has(edge.driver)
          ? {
              ...edge,
              determined: false,
              range: undefined,
              indeterminateReason: mergeIndeterminateReasons([edge.indeterminateReason, 'multiple-solutions']),
              // 两侧证书只属于代表整数方案，不能越过并列方案的待求状态。
              ...(edge.materialFlow ? {
                materialFlow: {
                  input: { value: edge.materialFlow.input.value, determined: false,
                    indeterminateReason: mergeIndeterminateReasons([edge.materialFlow.input.indeterminateReason, 'multiple-solutions']) },
                  output: { value: edge.materialFlow.output.value, determined: false,
                    indeterminateReason: mergeIndeterminateReasons([edge.materialFlow.output.indeterminateReason, 'multiple-solutions']) },
                },
              } : {}),
            }
          : edge
      )),
      externals: lin.externals.map((external) => fallbackAmbiguousBoundaries.has(external.material)
        ? { ...external, determined: false, range: undefined,
            indeterminateReason: mergeIndeterminateReasons([external.indeterminateReason, 'multiple-solutions']) }
        : external),
    };
  }
  // Never promote a declined proposal or a search with a residual pass.
  // This private cache hint does not change the public v1 budget contract.
  if (cache && wide && attempts === 1 && !reserve && initialEpoch === kernelFailureEpoch()
      && search?.complete && used === search.exploredNodes && lin.verification?.complete) {
    cache.wide = true;
  }
  return {
    version: 1, state: 'result', remaining, used, result: lin, reserve, sameBudget,
    ambiguousDrivers: [...fallbackAmbiguousDrivers], ambiguousMaterials: [...fallbackAmbiguousBoundaries],
    receipts: resultReceipts(lin),
  };
}
