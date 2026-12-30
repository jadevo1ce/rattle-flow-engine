import type { ComponentResult, ComputationGraph, DriverNode, FlowRange } from '../contract';
import { readReceipt, type FlowReceipt, type Measurement } from '../flowReceipt';
import { rattleOnly, scopeToken, withSolverScope } from './execution';
import { IncompleteOrderLedger, type LedgerPort, orderEdge, Purpose, reviewOrderLedger, Role } from './orderLedger';
import { kernelDomain, kernelFailureEpoch, withOrderKernels } from './runtime';
import { orderLeafKey } from '../linsolve';

// Private to a successful numeric leaf. Neither a quantity receipt nor a
// client-provided count can authorize the additional publication check.
type Leaf = {
  owner: symbol;
  epoch: number;
  graph: ComputationGraph;
  result: ComponentResult;
  counts: Map<DriverNode, number>;
  score: number;
  intact: () => boolean;
};
export type OrderWitness = Readonly<{ readonly proof: unique symbol }>;
type Ledger = { leaf: Leaf; values: Map<Measurement, bigint> };
const leaves = new WeakMap<object, Leaf>();
const witnesses = new WeakMap<OrderWitness, Ledger>();

// The graph and result are ordinary internal data. Check nested identity,
// key order and each value, including signed zero. Never invoke accessors.
function snapshot(graph: ComputationGraph, result: ComponentResult, receipts?: readonly object[]) {
  type Item = { target: object; proto: object | null; keys: string[]; values: unknown[]; flags: number[] };
  const flagsOf = (d: PropertyDescriptor) => (d.enumerable ? 1 : 0) | (d.writable ? 2 : 0) | (d.configurable ? 4 : 0);
  const items: Item[] = [];
  const seen = new Set<object>();
  function visit(target: object, depth: number): boolean {
    if (seen.has(target)) return true;
    if (depth > 8 || seen.size > (receipts ? 65536 : 2048)) return false;
    const proto = Object.getPrototypeOf(target);
    if (Array.isArray(target) ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) return false;
    const keys = Object.getOwnPropertyNames(target);
    if (keys.length > (receipts ? 4096 : 512) || Object.getOwnPropertySymbols(target).length) return false;
    const values: unknown[] = [], flags: number[] = [];
    seen.add(target);
    for (const key of keys) {
      const d = Object.getOwnPropertyDescriptor(target, key);
      if (!d || !('value' in d) || (!d.enumerable && !(Array.isArray(target) && key === 'length'))) return false;
      values.push(d.value);
      flags.push(flagsOf(d));
      if (d.value && typeof d.value === 'object' && !visit(d.value, depth + 1)) return false;
    }
    items.push({ target, proto, keys, values, flags });
    return true;
  }
  if (!visit(graph, 0) || !visit(result, 0) || receipts?.some(r => !visit(r,0))) return;
  return () => {
    for (const { target, proto, keys, values, flags } of items) {
      const current = Reflect.ownKeys(target);
      if (Object.getPrototypeOf(target) !== proto || keys.length !== current.length) return false;
      for (let i = 0; i < keys.length; i++) {
        const d = Object.getOwnPropertyDescriptor(target, keys[i]);
        if (current[i] !== keys[i] || !d || !('value' in d)
            || flagsOf(d) !== flags[i] || !Object.is(values[i],d.value)) return false;
      }
    }
    return true;
  };
}

// A projection can use more than 512 edges. Bind the original selected
// quantities, including private receipt identity and signed source fields.
export function projectionSource(graph: ComputationGraph, result: ComponentResult) {
  const all: Measurement[] = [...result.scales, ...result.externals, ...result.edges];
  for (const edge of result.edges) if (edge.materialFlow) all.push(edge.materialFlow.input, edge.materialFlow.output);
  const receipts: FlowReceipt[] = [];
  for (const item of all) {
    const receipt = readReceipt(item);
    if (!receipt) return;
    receipts.push(receipt);
  }
  const intact = snapshot(graph,result,receipts);
  if (intact) return () => intact() && all.every((item,i) => readReceipt(item) === receipts[i]);
}

function plain(item: Measurement & { range?: FlowRange }) {
  if (item.determined !== true || readReceipt(item) || 'indeterminateReason' in item) return false;
  // The external interval bounds the same signed exchange at this count.
  // Never round a near-singleton or accept a contradictory display value.
  // A [0,-0] interval is exactly zero. The snapshot still binds each sign.
  if (!('range' in item)) return true;
  const range = item.range;
  return 'fixed' in item && !!range && fields(range,'min','max') && Number.isFinite(item.value)
    && range.min === item.value && range.max === item.value;
}
function numeric(result: ComponentResult) {
  return result.scales.every(plain) && result.externals.every(plain) && result.edges.every(e =>
    plain(e) && (!e.materialFlow || (plain(e.materialFlow.input) && plain(e.materialFlow.output))));
}

// Called by the private integer solver only for its actual returned leaf,
// never on a relaxed node, trial, certification retry or failed exact LP.
export function rememberNumericLeaf(graph: ComputationGraph, result: ComponentResult,
    fixed: readonly DriverNode[], score: number) {
  const owner = scopeToken();
  if (!owner || !rattleOnly || result.status !== 'determined' || result.integerSearch?.complete !== true
      || result.integerSearch.reason || result.verification?.complete !== true || result.verification.issues.length
      || result.conflict || result.activitySpills?.length || result.materialSurplusIssues?.length
      || graph.drivers.length !== fixed.length || fixed.length > 32 || result.scales.length !== fixed.length
      || graph.boundaries.length > 16 || !Number.isFinite(score) || Object.is(score,-0) || !numeric(result)) return;
  const counts = new Map<DriverNode, number>();
  let axes = 0;
  for (const [i,d] of graph.drivers.entries()) {
    const pin = fixed[i], s = result.scales[i], x = pin.fixedCount;
    if (pin.id !== d.id || pin.recipes !== d.recipes || d.recipes.length !== 1
        || d.sourceCountUnavailable || d.fixedCountOrigin === 'solver'
        || x === undefined || x < 0 || !Number.isSafeInteger(x)
        || s.driver !== d.id || s.recipe !== d.recipes[0].id || !Object.is(s.value,x)) return;
    if (d.fixedCount === undefined) {
      if (d.discrete !== true || pin.fixedCountOrigin !== 'solver' || ++axes > 4) return;
    } else if (pin !== d || !Object.is(d.fixedCount,x)) return;
    counts.set(d, x);
  }
  if (!axes || counts.size !== fixed.length) return;
  const intact = snapshot(graph,result);
  if (!intact) return;
  // Only linsolve's private map can associate this opaque key with its
  // winning result. A call with a copy or fabricated pins creates no grant.
  const key = Object.freeze({});
  leaves.set(key, { graph, result, owner, epoch: kernelFailureEpoch(), counts, score, intact });
  return key;
}

// An ordinary nested solve has its own token and receives no privilege
// from any ancestor. Delegate only to a single synchronous proof callback.
let active: { token: symbol; leaf: Leaf } | undefined;
function allowed(leaf: Leaf) {
  const token = scopeToken();
  return leaf.epoch === kernelFailureEpoch() && (leaf.owner === token
    || (active?.token === token && active?.leaf === leaf));
}
function current(graph: ComputationGraph, result: ComponentResult) {
  const key = orderLeafKey(result);
  const leaf = key && leaves.get(key);
  if (leaf && leaf.graph === graph && allowed(leaf) && leaf.intact() && numeric(result)) return leaf;
}
function delegate<T>(leaf: Leaf | undefined, work: () => T) {
  const prior = active;
  const token = scopeToken();
  active = leaf && token ? { leaf, token } : undefined;
  try { return work(); } finally { active = prior; }
}

export function withOrderScope<T>(graph: ComputationGraph, result: ComponentResult, work: () => T): T {
  const key = orderLeafKey(result);
  const leaf = key && leaves.get(key);
  const owner = leaf && leaf.graph === graph && leaf.owner === scopeToken() ? leaf : undefined;
  return withSolverScope(() => delegate(owner, work));
}

export function hasNumericLeaf(graph: ComputationGraph, result: ComponentResult) {
  return !!current(graph, result);
}
export function numericLeafCount(graph: ComputationGraph, result: ComponentResult, d: DriverNode) {
  return current(graph, result)?.counts.get(d);
}

function fields(o: object, ...keys: string[]) {
  return Object.keys(o).every(key => keys.includes(key));
}
function replay(leaf: Leaf, zeroSpill = false): (Ledger & { cost: bigint }) | undefined {
  const { graph, result, counts, score } = leaf;
  if (!fields(graph, 'drivers','boundaries','strictClosedMaterials','mustProcessMaterials')
      || (!zeroSpill && result.externals.length !== graph.boundaries.length)) return;
  const closed = new Set(graph.strictClosedMaterials);
  const external = new Map(result.externals.map(e => [e.material,e]));
  const ports = new Map(graph.boundaries.map(b => [b.material,b]));
  if (closed.size !== (graph.strictClosedMaterials?.length ?? 0) || ports.size !== graph.boundaries.length
      || external.size !== result.externals.length || graph.mustProcessMaterials?.some(m =>
        !closed.has(m) && ports.get(m)?.surplusPolicy !== 'all')) return;
  const ledger = new Map<string,LedgerPort>();
  const values = new Map<Measurement,bigint>();
  function bind(item?: Measurement) {
    if (!item || values.has(item) || !Number.isSafeInteger(item.value)) return;
    const value = BigInt(item.value);
    values.set(item,value);
    return value;
  }
  for (const [m,b] of ports) {
    const row = external.get(m), actual = bind(row);
    if (!row || actual === undefined || b.directionOrigin === 'solver'
        || row.fixed !== (b.minExport !== undefined)
        || !fields(b,'material','minExport','surplusPolicy','balanceBreakpoint','minimizeImport',
          'exportOnly','importOnly','directionOrigin','importPriority','exportPriority')
        || b.importOnly || (b.importPriority !== undefined && b.importPriority !== 1)
        || (b.exportPriority !== undefined && b.exportPriority !== 1)) return;
    let role: number;
    if (b.surplusPolicy === 'all') {
      if (b.balanceBreakpoint || b.minimizeImport || b.minExport === undefined || !Number.isSafeInteger(b.minExport)) return;
      role = Role.Delivery;
    } else {
      if (b.surplusPolicy !== undefined || b.minExport !== undefined || b.balanceBreakpoint !== true) return;
      if (b.exportOnly === true && !b.minimizeImport) role = Role.Export;
      else if (b.minimizeImport === true && !b.exportOnly) role = Role.Import;
      else return;
    }
    ledger.set(m, { role, actual, delivery: BigInt(b.minExport ?? 0), edges: [] });
  }
  if (zeroSpill) {
    // A temporary outlet may supply a cost upper bound only. The kernel
    // checks both its observed zero and closure of the original equation.
    if (closed.size || graph.mustProcessMaterials?.length || external.size <= ports.size) return;
    for (const [m,row] of external) if (!ports.has(m)) {
      const actual = bind(row);
      if (row.fixed !== false || actual === undefined) return;
      ledger.set(m, { role: Role.Spill, actual, delivery: 0n, edges: [] });
    }
  } else for (const m of closed) {
    if (ports.has(m)) return;
    ledger.set(m, { role: Role.Closed, actual: 0n, delivery: 0n, edges: [] });
  }
  const ids = new Set<string>();
  let at = 0, axes = 0;
  for (const [i,d] of graph.drivers.entries()) {
    if (ids.has(d.id) || d.capCount !== undefined || d.edgePriority !== undefined
        || !fields(d,'id','recipes','discrete','fixedCount','fixedCountOrigin','capCount','edgePriority')) return;
    ids.add(d.id);
    if (d.fixedCount === undefined) axes++;
    const count = counts.get(d), r = d.recipes[0];
    if (count === undefined || bind(result.scales[i]) !== BigInt(count)
        || !fields(r,'id','rates','materialFlows') || Object.keys(r.materialFlows ?? {}).some(m =>
          !Object.hasOwn(r.rates,m) || !r.materialFlows![m])) return;
    for (const [m,raw] of Object.entries(r.rates)) {
      const port = ledger.get(m), gross = r.materialFlows?.[m];
      if (!m || m in Object.prototype || !port || !Number.isSafeInteger(raw)
          || (gross && (!raw || !fields(gross,'input','output')))) return;
      if (!raw) continue;
      const edge = result.edges[at++];
      if (edge?.driver !== d.id || edge.material !== m
          || !orderEdge(port, BigInt(raw), BigInt(count), edge, gross, bind)) return;
    }
  }
  if (at !== result.edges.length || !Number.isSafeInteger(score)) return;
  const purpose = zeroSpill ? Purpose.SpillLimit : Purpose.Witness;
  const cost = reviewOrderLedger([...ledger.values()], BigInt(score), purpose, axes);
  if (cost !== undefined) return { leaf, cost, values };
}

const interruptedLedgers = new WeakSet<ComponentResult>();
export function orderLedgerInterrupted(result: ComponentResult) { return interruptedLedgers.has(result); }

// Only an upper bound for the separate signed-import LP. No quantity
// receipt or order witness is issued for the temporary outlet domain.
export function replayZeroSpillCost(graph: ComputationGraph, result: ComponentResult) {
  const leaf = current(graph,result);
  if (!leaf) return;
  try {
    const record = withOrderKernels(() => replay(leaf,true));
    if (current(graph,result) !== leaf) throw new IncompleteOrderLedger();
    if (record) return { numerator: record.cost.toString(), denominator: '1' };
  } catch (error) {
    if (!(error instanceof IncompleteOrderLedger)) throw error;
    // Keep the hard relaxation, but never cache a failed optional proof.
    interruptedLedgers.add(result);
  }
}

export function readOrderWitness(graph: ComputationGraph, result: ComponentResult): OrderWitness | undefined {
  const leaf = current(graph,result);
  if (!leaf || leaf.owner !== scopeToken()) return;
  const record = withOrderKernels(() => replay(leaf));
  if (current(graph,result) !== leaf) throw new IncompleteOrderLedger();
  if (!record) return;
  const witness = Object.freeze({}) as OrderWitness;
  witnesses.set(witness, record);
  return witness;
}
export function verifyOrderWitness(w: OrderWitness, graph: ComputationGraph, result: ComponentResult) {
  const record = witnesses.get(w);
  return !!record && record.leaf === current(graph,result);
}
export function witnessCount(w: OrderWitness, driver: DriverNode) {
  const leaf = witnesses.get(w)?.leaf;
  if (leaf && current(leaf.graph,leaf.result) === leaf) return leaf.counts.get(driver);
}
export function witnessAmount(w: OrderWitness, item?: Measurement) {
  const record = witnesses.get(w);
  if (record && item && current(record.leaf.graph,record.leaf.result) === record.leaf) return record.values.get(item);
}
export function withWitnessKernels<T>(w: OrderWitness, work: () => T) {
  const leaf = witnesses.get(w)?.leaf;
  if (leaf && !kernelDomain() && current(leaf.graph,leaf.result) === leaf) {
    return withOrderKernels(() => delegate(leaf,work));
  }
}
