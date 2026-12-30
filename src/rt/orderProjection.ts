import type { ComponentResult, ComputationGraph, SourceRational } from '../contract';
import { readReceipt, type Measurement } from '../flowReceipt';
import type { Constraint, GlobalModel, Term } from '../globalTypes';
import { type OrderWitness, projectionSource, verifyOrderWitness, witnessAmount } from './orderWitness';
import { IncompleteOrderLedger, type LedgerPort, orderEdge, Purpose, reviewOrderLedger, Role } from './orderLedger';
import { rattleOnly } from './execution';
import { add, mul, sub } from './replayInteger';

export type OrderBasis = {
  counts: readonly bigint[];
  delivery: readonly bigint[];
  order: bigint;
  blocked: readonly (readonly bigint[])[];
  inputs: readonly (readonly bigint[])[];
  cost: bigint;
};

type Projection = {
  basis: OrderBasis;
  models: GlobalModel[];
  ranks: number;
  dims: number;
  rows: number;
  cap: number;
  masks: number;
  cost: number;
};

const sources = new WeakMap<Projection, () => boolean>();
export function orderProjectionIntact(projection: Projection) {
  return sources.get(projection)?.() === true;
}

// Accept only known data properties. In particular, an implicit outlet, a
// search pin, or a second coefficient table must not alter the projection.
function record(value: object, ...fields: string[]) {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Reflect.ownKeys(value).every(key => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === 'string' && (!fields.length || fields.includes(key))
      && d?.enumerable && 'value' in d;
  });
}

function list(value: readonly unknown[]) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype
      || Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, i);
    if (!d?.enumerable || !('value' in d)) return false;
  }
  return true;
}

const name = (s: string) => typeof s === 'string' && !!s && !(s in Object.prototype);
const matches = (q: SourceRational, x: bigint) =>
  record(q, 'numerator', 'denominator') && q.denominator === '1' && q.numerator === String(x);

function certifiedAmount(item?: Measurement) {
  const q = readReceipt(item)?.quantity;
  if (!q || item?.determined !== true || !Number.isSafeInteger(item.value)) return;
  const x = BigInt(item.value);
  if (matches(q, x)) return x;
}

// The first entry is the constant. Other entries follow the original
// driver order, skipping user-fixed counts. No dependent axis is dropped.
function linear(row: readonly bigint[], op: Constraint['op']): Constraint {
  const terms: Term[] = [];
  row.forEach((c, j) => { if (c) terms.push([c, j - 1, -1]); });
  return { terms, op };
}

/** Build absence queries for a fully receipted single-recipe component.
 * All shifts, products and sums use the strict integer replay kernels.
 * This function neither searches a box nor decides whether to publish.
 */
export function orderProjection(graph: ComputationGraph, result: ComponentResult, witness?: OrderWitness): Projection | undefined {
  if (witness && !verifyOrderWitness(witness,graph,result)) return;
  const amount = (item?: Measurement) => witness ? witnessAmount(witness,item) : certifiedAmount(item);
  if (!rattleOnly || result.status !== 'determined' || result.verification?.complete !== true
      || result.verification.issues.length || result.integerSearch?.complete !== true
      || result.integerSearch.reason !== undefined || result.conflict || result.materialSurplusIssues?.length
      || result.activitySpills?.length || !record(graph, 'drivers', 'boundaries', 'strictClosedMaterials', 'mustProcessMaterials')
      || !list(graph.drivers) || !list(graph.boundaries) || graph.drivers.length > 192
      || graph.boundaries.length > 15 || result.scales.length !== graph.drivers.length
      || result.externals.length !== graph.boundaries.length || result.edges.length > graph.drivers.length * 16) return;
  const intact = witness ? () => verifyOrderWitness(witness,graph,result) : projectionSource(graph,result);
  if (!intact) return;
  const closed = graph.strictClosedMaterials ?? [], processed = graph.mustProcessMaterials ?? [];
  if (!list(closed) || !list(processed) || closed.length > 1 || processed.length > 1
      || (closed.length && !name(closed[0]))) return;
  const scales = new Map(result.scales.map(s => [s.driver, s]));
  const externals = new Map(result.externals.map(e => [e.material, e]));
  if (scales.size !== result.scales.length || externals.size !== result.externals.length) return;

  // A real strict closure cannot acquire a rounding vent. With "all", the
  // signed minimum export is attained exactly because its slack is zero.
  let product = closed[0], order = 0n;
  const blocked = new Set<string>(), inputs = new Set<string>();
  const ports = new Set<string>();
  for (const b of graph.boundaries) {
    if (!record(b, 'material', 'balanceBreakpoint', 'minimizeImport', 'exportOnly', 'directionOrigin',
        'surplusPolicy', 'minExport', 'authoredLimit', 'exactLimit', 'importOnly', 'importPriority', 'exportPriority')
        || (b.importOnly !== undefined && b.importOnly !== false)
        || (b.importPriority !== undefined && b.importPriority !== 1)
        || (b.exportPriority !== undefined && b.exportPriority !== 1)
        || !name(b.material) || ports.has(b.material) || b.material === closed[0]
        || (b.directionOrigin !== undefined && b.directionOrigin !== 'user' && b.directionOrigin !== 'model')) return;
    ports.add(b.material);
    const external = externals.get(b.material);
    if (!external || external.fixed !== (b.minExport !== undefined)) return;
    if (b.minExport !== undefined) {
      if (product !== undefined || (b.exportOnly !== undefined && b.exportOnly !== true)
          || b.surplusPolicy !== 'all' || b.balanceBreakpoint || b.minimizeImport
          || b.importPriority !== undefined || b.exportPriority !== undefined || !Number.isSafeInteger(b.minExport)
          || b.minExport < 1 || b.minExport > 8 || (b.authoredLimit && !b.exactLimit)) return;
      product = b.material;
      order = BigInt(b.minExport);
      const signed = sub(0n, order);
      if (b.exactLimit !== undefined && !matches(b.exactLimit, signed)) return;
    } else {
      if (b.balanceBreakpoint !== true || b.surplusPolicy !== undefined || b.authoredLimit !== undefined
          || b.exactLimit !== undefined) return;
      if (b.exportOnly === true && !b.minimizeImport) blocked.add(b.material);
      else if (b.minimizeImport === true && !b.exportOnly && b.directionOrigin !== 'model') inputs.add(b.material);
      else return;
    }
  }
  if (!name(product) || inputs.size > 3 || processed.some(m => m !== product)) return;
  const rows = 2 + blocked.size + (1 << inputs.size);
  if (rows > 16) return;

  let dims = 0;
  for (const d of graph.drivers) {
    if (!record(d, 'id', 'recipes', 'discrete', 'fixedCount', 'fixedCountOrigin', 'exactFixedCount',
        'capCount', 'edgePriority') || d.capCount !== undefined || d.edgePriority !== undefined) return;
    if (d.fixedCount === undefined) dims++;
  }
  if (dims < 2 || dims > 4) return;
  const counts: bigint[] = [], ids = new Set<string>();
  const materials = new Set([...ports, product]);
  const zero = () => new Array<bigint>(dims + 1).fill(0n);
  const deficits = new Map<string,{ row: bigint[]; port: LedgerPort }>();
  for (const m of materials) {
    const role = m === product ? (order ? Role.Delivery : Role.Closed)
      : blocked.has(m) ? Role.Export : Role.Import;
    const actual = role === Role.Closed ? 0n : amount(externals.get(m));
    if (actual === undefined) return;
    deficits.set(m, { row: zero(), port: { role, actual, delivery: m === product ? order : 0n, edges: [] } });
  }
  const edgeMap = new Map<string, Map<string, ComponentResult['edges'][number]>>();
  for (const edge of result.edges) {
    let byMaterial = edgeMap.get(edge.driver);
    if (!byMaterial) edgeMap.set(edge.driver, byMaterial = new Map());
    if (byMaterial.has(edge.material)) return;
    byMaterial.set(edge.material, edge);
  }
  const constants: { row: bigint[]; rate: bigint; x: bigint }[] = [];
  let edges = 0;
  for (const d of graph.drivers) {
    if (!name(d.id) || ids.has(d.id) || !list(d.recipes) || d.recipes.length !== 1) return;
    ids.add(d.id);
    const r = d.recipes[0], scale = scales.get(d.id), x = amount(scale);
    if (!record(r, 'id', 'rates', 'exactRates', 'requiresExactRates', 'materialFlows') || !name(r.id)
        || scale?.recipe !== r.id || x === undefined || x < 0n || !record(r.rates)
        || (r.exactRates !== undefined && (!record(r.exactRates)
          || Object.keys(r.exactRates).some(m => !Object.hasOwn(r.rates, m) || !r.exactRates![m])))
        || (r.materialFlows !== undefined && (!record(r.materialFlows)
          || Object.keys(r.materialFlows).some(m => !Object.hasOwn(r.rates, m) || !r.materialFlows![m])))) return;
    const fixed = d.fixedCount !== undefined;
    if (fixed) {
      if ((d.fixedCountOrigin !== undefined && d.fixedCountOrigin !== 'user')
          || !Number.isSafeInteger(d.fixedCount) || BigInt(d.fixedCount!) !== x
          || (d.exactFixedCount !== undefined && !matches(d.exactFixedCount, x))
          || (r.rates[product] ?? 0) > 0) return;
    } else {
      if (d.discrete !== true || d.fixedCountOrigin !== undefined || d.exactFixedCount !== undefined
          || r.rates[product] !== 1) return;
      counts.push(x);
    }
    for (const [material, raw] of Object.entries(r.rates)) {
      const entry = deficits.get(material);
      if (!entry || !Number.isSafeInteger(raw)) return;
      const rate = BigInt(raw), q = r.exactRates?.[material];
      if (q !== undefined ? !matches(q, rate) : r.requiresExactRates && rate) return;
      const gross = r.materialFlows?.[material];
      if (gross && (!record(gross, 'input', 'output') || !rate)) return;
      if (!rate) continue;
      const edge = edgeMap.get(d.id)?.get(material);
      if (!edge || !orderEdge(entry.port, rate, x, edge, gross, amount)) return;
      if (fixed) constants.push({ row: entry.row, rate, x });
      else entry.row[counts.length] = sub(0n, rate);
      edges++;
    }
  }
  if (edges !== result.edges.length) return;
  const cost = reviewOrderLedger([...deficits.values()].map(e => e.port), 0n, Purpose.Projection, dims);
  if (!intact()) throw new IncompleteOrderLedger();
  if (cost === undefined) return;
  // Only the sparse model's affine coefficients are assembled here.
  // The selected products, net amounts and charges were checked above.
  for (const { row, rate, x } of constants) row[0] = sub(row[0], mul(rate,x));
  const delivery = deficits.get(product)!;
  const cap = add(order, delivery.row[0]);
  if (cap < 1n || cap > 8n) return;
  let ranks = 1n;
  for (const x of counts) {
    if (x > cap) return;
    ranks = mul(ranks, add(cap, 1n));
  }
  if (ranks > 1024n) return;

  // Preserve the checked, unsliced source rows for the independent
  // binding review. The delivery constant excludes the external order.
  const originals = (ports: ReadonlySet<string>) =>
    Object.freeze([...ports].map(m => Object.freeze(deficits.get(m)!.row)));
  const basis: OrderBasis = Object.freeze({
    counts: Object.freeze(counts), delivery: Object.freeze(delivery.row), order,
    blocked: originals(blocked), inputs: originals(inputs), cost,
  });
  const common = [linear([cap, ...basis.delivery.slice(1)], '=')];
  for (const row of basis.blocked) common.push(linear(row, '<='));

  // Sum of positive deficits <= cost iff every subset sum <= cost.
  // Double the row family once per import mouth, including the empty set.
  const empty = zero();
  empty[0] = sub(0n, cost);
  const sums = [empty];
  for (const row of basis.inputs) {
    sums.push(...sums.map(sum => sum.map((v, i) => add(v, row[i]))));
  }
  common.push(...sums.map(sum => linear(sum, '<=')));
  if (common.some(row => row.terms.some(([c]) => c < -32768n || c > 32767n))) return;

  const variables = counts.map(() => ({ lo: 0n, hi: cap, integer: true }));
  const models: GlobalModel[] = [];
  for (const [i, x] of counts.entries()) {
    // Each different integer vector lies in at least one of these slices.
    for (const direction of [1n, -1n]) {
      const cut = zero();
      cut[i + 1] = direction;
      cut[0] = sub(1n, mul(direction, x));
      models.push({ variables, constraints: [...common, linear(cut, '<=')] });
    }
  }
  const projection = { basis, models, ranks: Number(ranks), dims, rows, cap: Number(cap), masks: inputs.size, cost: Number(cost) };
  if (!intact()) throw new IncompleteOrderLedger();
  sources.set(projection, () => projection.basis === basis && projection.models === models
    && projection.ranks === Number(ranks) && projection.dims === dims && projection.rows === rows
    && projection.cap === Number(cap) && projection.masks === inputs.size && projection.cost === Number(cost)
    && intact());
  return projection;
}
