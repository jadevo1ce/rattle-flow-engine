import { compileSourceBoundary } from '../exact/sourceBoundary';
import { compileSourceBalance } from '../exact/sourceRational';
import {
  diagnosticAdd as addRational, compareRational, multiplyRational, negateRational, rationalFromIntegers,
  rationalFromNumber, rationalParts, diagnosticSubtract as subtractRational, type SourceRational,
} from '../rt/sourceArithmetic';
import { flowKernelEnabled } from '../flow-kernel';
import type { Boundary, DriverNode, Graph, Recipe } from '../linsolve';
import { isLegacySolveBlocked, legacyCalculation, rattleOnly } from '../rt/execution';
import { exactFixedFlow, fixedFlow } from '../rt/fixedflow';
import { matchesSourceRhs, mixedApproximation } from '../rt/mixedLocks';
import { legacyBoundaryFlowMaterials } from '../source-encoding';
import { recipeFields } from './countGap';

export type FixedFlowOptions = {
  canvasMaterialIds: ReadonlySet<string>;
  canvasProcessIds: ReadonlySet<string>;
  excludedMaterials?: ReadonlySet<string>;
  exactVerification?: boolean;
};
type Total = { materialNodeId: string; net: number; exact: SourceRational; shortfall?: number; excess?: number };
export type FixedFlows = {
  ports: Array<{ processNodeId: string; materialNodeId: string; net: number; exact: SourceRational }>;
  totals: Total[];
};

const zero = rationalFromIntegers(0n)!;
type Rate = { raw: number; value: SourceRational; scaled: boolean };
type Port = {
  driver: DriverNode; status: number; count?: SourceRational;
  rates: (Rate | undefined)[]; classes: SourceRational[];
};
type Material = { id: string; ports: Port[] };

function verified(input: number, source: SourceRational) {
  const parts = rationalParts(source);
  const value = parts && rationalFromIntegers(parts.numerator,parts.denominator);
  if (value && matchesSourceRhs(input,value)) return value;
}

function countOf(d: DriverNode): SourceRational | undefined {
  if (rattleOnly && d.sourceCountUnavailable && d.fixedCountOrigin !== 'solver') return;
  const n = d.fixedCount;
  if (n == null || !Number.isFinite(n) || n < 0 || (d.capCount != null &&
      (!Number.isFinite(d.capCount) || d.capCount < n))) return;
  if (d.exactFixedCount === undefined) return rationalFromNumber(n);
  const count = verified(n,d.exactFixedCount);
  if (count && d.capCount != null && compareRational(count,rationalFromNumber(d.capCount)!) === 1) return;
  return count;
}

function coefficient(r: Recipe, id: string, exact: boolean, legacy: boolean): Rate | undefined {
  if ((rattleOnly && r.sourceRateUnavailable) || !Object.hasOwn(r.rates,id)) return;
  const raw = r.rates[id];
  if (!Number.isFinite(raw)) return;
  if (r.materialFlows && Object.hasOwn(r.materialFlows,id)) {
    const pair = r.materialFlows[id];
    if (!pair || !Number.isFinite(pair.input) || !Number.isFinite(pair.output) ||
        pair.input < 0 || pair.output < 0 || (pair.input && pair.output) || pair.output-pair.input !== raw) return;
  }
  const binary = rationalFromNumber(raw);
  if (!binary) return;
  const sourced = r.exactRates && Object.hasOwn(r.exactRates,id);
  if (raw && r.requiresExactRates && !sourced) return;
  const value = sourced ? verified(raw,r.exactRates![id]) : binary;
  if (!value) return;
  if (!exact && r.requiresExactRates && raw && r.projectionRates && !Object.hasOwn(r.projectionRates,id)) return;
  const scaled = compareRational(value,binary) !== 0;
  if (!exact) {
    // A numeric solve may use the projection, an unscaled tableau or an
    // exact trial. Publish only a coefficient shared by all three.
    if (scaled && !legacy) return;
    if (r.projectionRates && Object.hasOwn(r.projectionRates,id)) {
      const projected = verified(raw,r.projectionRates[id]);
      if (!projected || (!legacy && compareRational(projected,binary) !== 0)) return;
    }
  }
  return legacy ? { raw, value:binary, scaled:false } : { raw, value, scaled };
}

// Check source compilation once per material. Unsupported formulas do
// not invalidate a different driver's unchanged IEEE coefficient.
export function encodable(ports: Port[], open: boolean) {
  const row: number[] = [], sources = new Map<number,SourceRational>();
  for (const port of ports) for (const rate of port.rates) {
    if (!rate?.raw) continue;
    if (rate.scaled) sources.set(row.length,rate.value);
    row.push(rate.raw);
  }
  if (!sources.size) return true;
  if (open) row.push(1,-1);
  return !!compileSourceBalance(row,sources);
}

export function limitOf(b: Boundary, exact: boolean): SourceRational | undefined {
  if ([b.maxImport,b.minExport,b.fixedValue].filter(x => x !== undefined).length !== 1 ||
      (b.maxImport !== undefined && (!Number.isFinite(b.maxImport) || b.maxImport < 0)) ||
      (b.minExport !== undefined && (!Number.isFinite(b.minExport) || b.minExport < 0))) return;
  const limit = b.maxImport ?? (b.minExport !== undefined ? -b.minExport : b.fixedValue);
  if (limit == null || !Number.isFinite(limit)) return;
  if (b.exactLimit === undefined) return b.authoredLimit ? undefined : rationalFromNumber(limit);
  const value = verified(limit,b.exactLimit);
  if (value && (compileSourceBoundary(limit,value) || (b.authoredLimit && (flowKernelEnabled || exact)))) return value;
}

// net + external = 0. A signed upper bound on external flow becomes
// a lower bound on net. Unused import capacity is never an excess.
export function differences(total: Total, b: Boundary | undefined, exact: boolean, strict: boolean, all: boolean) {
  let lower: SourceRational | undefined, upper: SourceRational | undefined;
  if (!b) {
    lower = zero;
    // An ordinary intermediate surplus may acquire a spill path.
    if (strict || all) upper = zero;
  } else {
    if (strict || b.directionOrigin === 'solver' ||
        (b.directionOrigin !== undefined && b.directionOrigin !== 'model' && b.directionOrigin !== 'user') ||
        (b.surplusPolicy !== undefined && b.surplusPolicy !== 'all' && b.surplusPolicy !== 'hold') ||
        [b.exportOnly,b.importOnly,b.balanceBreakpoint,b.authoredLimit].some(x => x !== undefined && typeof x !== 'boolean')) return;
    const pin = limitOf(b,exact);
    if (!pin && [b.fixedValue,b.maxImport,b.minExport,b.exactLimit,b.authoredLimit].some(x => x !== undefined)) return;
    if (pin) lower = negateRational(pin);
    if (b.exportOnly && (!lower || compareRational(lower,zero) === -1)) lower = zero;
    if (b.surplusPolicy === 'all') {
      upper = lower && compareRational(lower,zero) === 1 ? lower : zero;
    }
    if (b.importOnly && b.surplusPolicy !== 'hold') upper = zero;
  }
  if (lower && upper && compareRational(lower,upper) === 1) return;
  const gap = lower && subtractRational(lower,total.exact);
  const spare = upper && subtractRational(total.exact,upper);
  const shortfall = gap && mixedApproximation(gap), excess = spare && mixedApproximation(spare);
  if (shortfall != null && shortfall > 0) total.shortfall = shortfall;
  if (excess != null && excess > 0) total.excess = excess;
}

// Both diagnostics must inspect the original graph. Substituting an inferred
// count into the graph could change the choice of legacy coefficients.
export function readFlowSources(graph: Graph, options: FixedFlowOptions) {
  if (!Array.isArray(graph?.drivers) || !Array.isArray(graph.boundaries) ||
      typeof options?.canvasMaterialIds?.has !== 'function' || typeof options.canvasProcessIds?.has !== 'function' ||
      (options.excludedMaterials !== undefined && typeof options.excludedMaterials?.has !== 'function') ||
      (options.exactVerification !== undefined && typeof options.exactVerification !== 'boolean')) return;
  const exact = rattleOnly || options.exactVerification !== false || (flowKernelEnabled &&
    (graph.boundaries.some(b => b?.authoredLimit === true) ||
      graph.drivers.some(d => d?.exactFixedCount != null && d.fixedCountOrigin !== 'solver')));
  const strict = new Set(Array.isArray(graph.strictClosedMaterials) ? graph.strictClosedMaterials : []);
  const all = new Set(Array.isArray(graph.mustProcessMaterials) ? graph.mustProcessMaterials : []);
  const bounds = new Map<string,Boundary>(), uncertain = new Set<string>(), raw = new Set<string>();
  for (const b of graph.boundaries) {
    if (!b || typeof b.material !== 'string') continue;
    const id = b.material;
    if (bounds.has(id)) { uncertain.add(id); continue; }
    bounds.set(id,b);
    if ((b.fixedValue != null || b.minExport != null || b.maxImport != null) && !b.exactLimit) raw.add(id);
  }
  for (const entries of [graph.breakpointSupplies,graph.breakpointSupplyQueries,graph.breakpointSupplyFailures,
    graph.breakpointSupplyNumericFallbacks]) {
    if (Array.isArray(entries)) for (const entry of entries) if (entry) uncertain.add(entry.material);
  }
  const ids = new Set<string>(), duplicate = new Set<string>();
  for (const d of graph.drivers) if (d) {
    if (ids.has(d.id)) duplicate.add(d.id);
    ids.add(d.id);
  }
  let legacy: Set<string> | undefined;
  try {
    legacy = legacyBoundaryFlowMaterials(graph,raw);
  } catch (error) {
    if (isLegacySolveBlocked(error)) throw error;
    // An unreadable incidence prevents distinguishing source and legacy
    // coefficients. Independent binary rates can still be reported.
  }
  const materials = new Map<string,Material>();
  const balanceRows = new Set(bounds.keys());
  let complete = true;
  for (const driver of graph.drivers) {
    if (!Array.isArray(driver?.recipes)) { complete = false; continue; }
    const local = new Map<string,Port>();
    const visible = typeof driver.id === 'string' && !!driver.id && !duplicate.has(driver.id)
      && options.canvasProcessIds.has(driver.id) && driver.reportRangeFor === undefined;
    const count = countOf(driver);
    // 0 free, 1 fixed to zero, 2 fixed positive, 3 unsupported.
    let status = !visible ? 3 : driver.fixedCountOrigin === 'solver' ? 0 :
      (driver.fixedCountOrigin !== undefined && driver.fixedCountOrigin !== 'user') ? 3 :
      count ? count.numerator === '0' ? 1 : 2 :
      driver.fixedCount === undefined && driver.exactFixedCount === undefined ? 0 : 3;
    for (const recipe of driver.recipes) {
      const fields = recipeFields(recipe);
      if (!fields) {
        complete = false;
        status = 3;
        continue;
      }
      for (const [id,valid] of fields) {
        if (Object.prototype.propertyIsEnumerable.call(recipe.rates,id)) balanceRows.add(id);
        if (!id || id === 'Heat' || id in Object.prototype || !options.canvasMaterialIds.has(id)
            || options.excludedMaterials?.has(id)) continue;
        let port = local.get(id);
        if (!port) {
          port = { driver, status, count, rates: [], classes: [] };
          local.set(id,port);
        }
        let rate: Rate | undefined;
        if (valid) {
          try {
            rate = coefficient(recipe,id,exact && !!legacy,!!legacy?.has(id) && !recipe.phaseOutputs?.includes(id));
          } catch (error) {
            if (isLegacySolveBlocked(error)) throw error;
            // A malformed field can invalidate only this contribution.
          }
        }
        port.rates.push(rate);
      }
    }
    for (const [id,port] of local) {
      port.status = status;
      let group = materials.get(id);
      if (!group) { group = { id, ports: [] }; materials.set(id,group); }
      group.ports.push(port);
    }
  }

  // A hidden coefficient can change an existing equation, but cannot create one.
  for (const id of materials.keys()) if (!balanceRows.has(id)) materials.delete(id);
  return { materials, bounds, uncertain, strict, all, exact, complete };
}

/** Local consequences of the written settings only. No solver scale,
 * provisional boundary allocation or inferred flow enters this report. */
export function fixedFlows(graph: Graph, options: FixedFlowOptions): FixedFlows {
  const result: FixedFlows = { ports: [], totals: [] };
  const data = readFlowSources(graph,options);
  if (!data) return result;
  const { materials, bounds, uncertain, strict, all, exact, complete } = data;
  let batch: Material[] = [], groups: number[] = [], drivers: number[] = [], tags: number[] = [];
  function flush() {
    if (!batch.length) return;
    const input = [Uint32Array.from(groups),Uint32Array.from(drivers),Uint32Array.from(tags)] as const;
    const plan = fixedFlow(...input) ?? (rattleOnly ? undefined
      : legacyCalculation('diagnostics.fixedFlows', () => exactFixedFlow(...input)));
    const pending = batch;
    batch = []; groups = []; drivers = []; tags = [];
    if (!plan) return;
    let d = 0;
    for (const [index,{id,ports}] of pending.entries()) {
      let sum: SourceRational | undefined = complete && plan.totals[index] ? zero : undefined;
      for (const port of ports) {
        const tag = plan.ports[d++];
        const value = tag === 1 ? zero : tag && port.count ? multiplyRational(port.count,port.classes[tag-2]) : undefined;
        const net = value && mixedApproximation(value);
        if (!value || net == null) { sum = undefined; continue; }
        result.ports.push({ processNodeId:port.driver.id, materialNodeId:id, net, exact:value });
        if (sum) sum = addRational(sum,value);
      }
      const net = sum && mixedApproximation(sum);
      if (sum && net != null) {
        const total = { materialNodeId:id, net, exact:sum };
        if (!uncertain.has(id)) differences(total,bounds.get(id),exact,strict.has(id),all.has(id));
        result.totals.push(total);
      }
    }
  }
  for (const group of materials.values()) {
    const { id, ports } = group;
    // Missing recipes all have the same zero rate. One representative
    // suffices even for a sparse family with many alternative recipes.
    const needed = ports.reduce((n,p) => n+p.rates.length+Number(p.rates.length < p.driver.recipes.length),0);
    if (needed > 1048576 || ports.length > 262144) continue;
    if (batch.length === 65536 || tags.length+needed > 1048576 || drivers.length/2+ports.length > 262144) flush();
    const supported = encodable(ports,bounds.has(id));
    for (const port of ports) {
      const labels = new Map<string,number>();
      for (const rate of port.rates) {
        if (!rate || (rate.scaled && !supported)) { tags.push(0); continue; }
        const value = rate.value;
        if (value.numerator === '0') { tags.push(1); continue; }
        const key = value.numerator + '/' + value.denominator;
        let label = labels.get(key);
        if (!label) {
          label = port.classes.push(value)+1;
          labels.set(key,label);
        }
        tags.push(label);
      }
      if (port.rates.length < port.driver.recipes.length) tags.push(1);
      drivers.push(tags.length,port.status);
    }
    batch.push(group);
    groups.push(drivers.length/2);
  }
  flush();
  return result;
}
