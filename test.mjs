import assert from 'node:assert/strict';
import { solve as solveGraph, solveProperties, runPropertyModel, propertyPlan,
  advanceFeedback, solveComponent, solveFlowGraph, createFlowRuntime, prepareFlowEngine } from 'rattle-flow-engine';

const driver = (id, rates, more = {}) => ({ id, recipes: [{ id, rates }], ...more });
const demand = (material, minExport) => ({ material, minExport, exportOnly: true });
const request = (graph, options = {}) => ({ version: 1, graph, maxSearchNodes: 512, exactVerification: true, ...options });

function solve(input) {
  const before = structuredClone(input);
  const result = solveComponent(input);
  assert.deepEqual(input, before);
  assert.deepEqual(structuredClone(result), result);
  assert.equal(result.version, 1);
  if (result.state !== 'budget') assert.equal(result.remaining + result.used, input.maxSearchNodes);
  return result;
}

const linear = request({ drivers: [driver('source', { A: 3 })], boundaries: [demand('A', 1)] });
const continuous = solve(linear);
assert.equal(continuous.state, 'result');
assert.equal(continuous.result.status, 'determined');
assert.equal(continuous.result.verification?.complete, true);
assert.equal(continuous.result.scales[0].value, 1/3);
assert.deepEqual(continuous.receipts.find(r => r.field === 'scales' && r.index === 0)?.receipt.quantity,
  { numerator: '1', denominator: '3' });

const integral = request({
  drivers: [driver('machine', { A: 2 }, { discrete: true })],
  boundaries: [{ ...demand('A', 3), surplusPolicy: 'hold' }],
});
const result = solve(integral);
assert.equal(result.state, 'result');
assert.equal(result.result.scales[0].value, 2);
assert.equal(result.result.integerSearch.complete, true);
assert.equal(solve({ ...integral, maxSearchNodes: 0 }).state, 'budget');
assert.deepEqual(solve(integral), result);

// The same public request must work with implicit or explicit empty
// material lists. Do not give the residual search a second budget.
const residual = request({
  drivers: [
    driver('source', { stock:100, product:-1 }, { discrete:true }),
    driver('order', { stock:-150.5, delivery:1 }, { fixedCount:1 }),
    ...[[14,3],[6,21],[6,21],[33,2],[16,10],[39,25],[40,10],[8,25],[23,20],[30,4]]
      .map(([use, make], i) => driver('route'+i, { stock:-use, product:make }, { discrete:true })),
  ],
  boundaries: [
    { material:'delivery', exportOnly:true },
    { material:'product', exportOnly:true, balanceBreakpoint:true, directionOrigin:'user' },
  ],
});
for (const exactVerification of [true,false]) {
  const job = structuredClone(residual);
  job.exactVerification = exactVerification;
  if (!exactVerification) {
    job.graph.strictClosedMaterials = [];
    job.graph.mustProcessMaterials = [];
  }
  const plan = solve(job);
  assert.equal(plan.state, 'result');
  assert.equal(plan.result.status, 'determined');
  assert.equal(plan.result.verification.complete, true);
  assert.equal(plan.result.integerSearch.complete, true);
  assert.equal(plan.result.integerSearch.exploredNodes, plan.used);
  const quantity = id => plan.result.scales.find(s => s.driver === id).value;
  assert.deepEqual([quantity('source'),quantity('route1'),quantity('route2')], [2,8,0]);
  assert.equal(plan.result.externals.find(e => e.material === 'product').value, -166);
  assert.equal(plan.result.externals.find(e => e.material === 'stock').value, -1.5);
  const limited = solve({ ...job, maxSearchNodes:8 });
  assert.equal(limited.state, 'budget');
  assert.equal(limited.search.reason, 'node-budget');
  assert.equal(limited.search.complete, false);
  assert.ok(limited.search.exploredNodes <= 8);
}

const all = structuredClone(integral);
all.graph.boundaries[0].surplusPolicy = 'all';
assert.equal(solve(all).result.status, 'conflict');
assert.throws(() => solveComponent({ ...integral, version: 2 }), TypeError);
assert.throws(() => solveComponent({ ...integral, maxSearchNodes: -1 }), TypeError);
assert.throws(() => solveComponent({ ...integral, graph: { ...integral.graph, breakpointSupplies: [] } }), TypeError);
// Each loop must supply 100 units back to the fixed driver. A capacity
// of one prevents another outlet. Surplus cannot seed the two loops again.
const seed = {};
const loops = { drivers: [driver('fixed', seed, { fixedCount: 1 })], boundaries: [] };
for (const side of ['left', 'right']) {
  const id = name => name + '/' + side;
  seed[id('raw')] = 1000;
  seed[id('product')] = -100;
  seed[id('support')] = -0.05;
  loops.drivers.push(
    driver(id('converter'), { [id('raw')]: -100, [id('feed')]: 400, [id('support')]: 0.01 }),
    driver(id('grow'), { [id('feed')]: -600, [id('crop')]: 100 }, { discrete: true }),
    driver(id('press'), { [id('crop')]: -100, [id('product')]: 100 }, { capCount: 1 }),
  );
  loops.boundaries.push({
    material: id('feed'), exportOnly: true, balanceBreakpoint: true, exportPriority: 1, directionOrigin: 'user',
  });
}
const coupled = solve(request(loops));
assert.equal(coupled.state, 'result');
assert.equal(coupled.result.status, 'determined');
for (const side of ['left', 'right']) {
  const amount = key => coupled.result.scales.find(row => row.driver === key + '/' + side).value;
  assert.equal(amount('grow'), 1);
  assert.equal(amount('converter'), 10);
  assert.equal(coupled.result.externals.find(row => row.material === 'feed/' + side).value, -3400);
}

// Two fractional product orders force the two discrete totals to 2.
// X and Y remain real breakpoints. Neither has been fixed or removed.
const fraction = (n,d) => ({numerator:String(n),denominator:String(d)});
const order = (material,n,d) => ({
  ...demand(material,n/d), surplusPolicy:'hold', authoredLimit:true, exactLimit:fraction(-n,d),
});
const returns = {
  drivers: [
    driver('first',{X:-3,stock:5,A:1/3},{discrete:true,capCount:2}),
    driver('mill',{stock:-4,Y:2}),
    driver('second',{Y:-4,fuel:7,B:2/7},{discrete:true,capCount:2}),
    driver('burn',{fuel:-3,X:2,Z:1}), driver('recover',{Z:-5,Y:2,X:1}),
  ],
  strictClosedMaterials:['stock','fuel','Z'],
  boundaries: [
    {material:'X',balanceBreakpoint:true,minimizeImport:true},
    {material:'Y',balanceBreakpoint:true,minimizeImport:true},
    order('A',1,2),order('B',3,7),
  ],
};
returns.drivers[0].recipes[0].exactRates={A:fraction(1,3)};
returns.drivers[2].recipes[0].exactRates={B:fraction(2,7)};
const single = solve(request(returns));
assert.equal(single.result.status,'determined');
assert.equal(single.result.verification.complete,true);
for (const [index,n,d] of [[0,-64,15],[1,17,15]]) {
  const receipt=single.receipts.find(r=>r.field==='externals' && r.index===index)?.receipt;
  assert.deepEqual(receipt?.quantity, fraction(n,d));
}
// The same delivered product can instead be made on either of two
// identical integral lines. One representative cannot identify the inlet.
const alternatives=solve(request({
  drivers:[driver('left',{X:-1,P:1},{discrete:true,capCount:1}),
    driver('right',{Y:-1,P:1},{discrete:true,capCount:1}),
    driver('demand',{P:-1},{fixedCount:1})],
  strictClosedMaterials:['P'],boundaries:returns.boundaries.slice(0,2),
}));
assert.equal(alternatives.result.status,'underdetermined');
assert.equal(alternatives.result.verification.complete,true);
assert(alternatives.result.externals.every(x=>!x.determined));

const missing = structuredClone(linear);
missing.graph.drivers[0].recipes[0].sourceRateUnavailable = true;
const pending = solve(missing);
assert.equal(pending.state, 'result');
assert.equal(pending.result.verification.complete, false);
assert.notEqual(pending.result.status, 'conflict');
assert.deepEqual(pending.receipts, []);

// The public graph scheduler owns partitioning, conflict trials and a
// single node allowance. Neither a cache hit nor a transport clone grants
// another allowance or loses the object identity used by exact receipts.
prepareFlowEngine();

// The graph scheduler partitions before calling a component. A rounded
// zero or absent coefficient with a nonzero or invalid exact source still
// connects its producer to every process that depends on that material.
for (const exactVerification of [false, true]) {
  const q = (numerator, denominator = '1') => ({ numerator, denominator });
  const base = request({
    drivers: [
      driver('fixed', { D: 2 }, { fixedCount: 3 }),
      driver('relay', { D: -1, X: 1 }, { fixedCount: 1 }),
      driver('independent', { E: 4 }, { fixedCount: 1 }),
      driver('signal', { D: -0, E: 0 }, { fixedCount: 1 }),
    ],
    boundaries: ['D', 'X', 'E'].map(material => ({ material, exportOnly: true, penalty: 0 })),
  }, { exactVerification });
  const recipe = base.graph.drivers.at(-1).recipes[0];
  recipe.exactRates = { D: q('-0', '7'), E: q('0') };
  const cache = createFlowRuntime();
  const pristine = solveFlowGraph(base, cache);
  assert.equal(pristine.state, 'result');
  assert.equal(pristine.groups.length, 3);
  assert(pristine.result.scales.every(x => x.determined));
  const zero = solveFlowGraph(base, cache);
  assert(zero.trace.every(x => x.cache === 'hit'));
  for (const [rate, source] of [
    [0, q('1')], [-0, q('-1', '1' + '0'.repeat(330))],
    [undefined, q('1')], [undefined, q('0', '0')], [-0, q('0', '-1')],
    [0, q('nan')], [0, q('0', String(2n ** 4096n))],
  ]) {
    const job = structuredClone(base);
    const edited = job.graph.drivers.at(-1).recipes[0];
    if (rate === undefined) delete edited.rates.D;
    else edited.rates.D = rate;
    edited.exactRates.D = source;
    const affected = ['fixed', 'relay', 'signal'];
    const direct = solveComponent(job);
    assert.equal(direct.state, 'result');
    for (const [session, unaffected] of [[createFlowRuntime(), 'miss'], [cache, 'hit']]) {
      const answer = structuredClone(solveFlowGraph(job, session));
      assert.equal(answer.state, 'result');
      assert.deepEqual(answer.groups.find(g => g.driverIds.includes('signal')).driverIds, affected);
      const group = answer.trace.find(t => t.driverIds.includes('fixed'));
      assert.deepEqual(group.driverIds, affected);
      assert.equal(group.cache, 'miss');
      assert.equal(answer.trace.find(t => t.driverIds.includes('independent')).cache, unaffected);
      for (const result of [direct.result, answer.result]) {
        assert.equal(result.verification.complete, false);
        assert(result.verification.issues.some(i => i.reason === 'source-balance-unverified'
          && affected.every(id => i.driverIds.includes(id)) && i.materialIds.includes('D')));
        assert.equal(result.scales.find(s => s.driver === 'independent').value, 1);
        assert.equal(result.scales.find(s => s.driver === 'independent').determined, true);
        for (const id of affected) assert.equal(result.scales.find(s => s.driver === id).determined, false);
        for (const m of ['D', 'X']) assert.equal(result.externals.find(e => e.material === m).determined, false);
      }
      for (const item of answer.receipts.keys()) {
        assert(!affected.includes(item.driver) && !['D', 'X'].includes(item.material));
      }
    }
    assert.equal(cache.componentCache.size, 3);
  }
  assert.deepEqual(solveFlowGraph(base, cache), zero);
}

const runtime = createFlowRuntime(8);
const paired = request({
  drivers: [driver('maker', { B:3 }), ...integral.graph.drivers],
  boundaries: [demand('B', 1), ...integral.graph.boundaries],
});
const original = structuredClone(paired);
const cold = structuredClone(solveFlowGraph(paired, runtime));
assert.deepEqual(paired, original);
assert.equal(cold.state, 'result');
assert.equal(cold.solved.length, 2);
assert.equal(cold.groups.length, 2);
assert(cold.trace.every(t => t.cache === 'miss'));
assert(cold.used > 0 && cold.used + cold.remaining === 512);
const measure = cold.result.scales.find(s => s.driver === 'maker');
assert.deepEqual(cold.receipts.get(measure).quantity, {numerator:'1', denominator:'3'});
assert.equal(runtime.componentCache.size, 2);
assert(!('set' in runtime.componentCache));
assert.throws(() => solveFlowGraph(paired, {...runtime}), TypeError);
// Neither entry point may silently omit a non-finite rate, or let an
// invalid request change the session that serves later valid calculations.
const cacheStats = () => [runtime.componentCache.stats(), runtime.conflictDiagnosticCache.stats()];
const beforeInvalid = cacheStats();
for (const change of [
  (d, r, b, graph) => { graph.drivers[0] = Object.assign([], d); },
  (d, r) => { d.recipes[0] = Object.assign([], r); },
  (d, r, b, graph) => { graph.boundaries[0] = Object.assign([], b); },
  (d, r) => { r.materialFlows = { B: Object.assign([], { input: 0, output: 3 }) }; },
  (d, r) => { r.exactRates = { B: Object.assign([], { numerator: '3', denominator: '1' }) }; },
  (d, r) => { r.projectionRates = { B: Object.assign([], { numerator: '3', denominator: '1' }) }; },
  (d, r) => { r.rates.B = NaN; },
  (d, r) => { r.rates.B = '3'; },
  (d, r) => { r.rates.B = undefined; },
  (d, r) => { r.rates = []; },
  (d, r) => { r.priority = Infinity; },
  (d, r) => { r.materialFlows = { B: { input: 0, output: NaN } }; },
  (d, r) => { r.materialFlows = { B: { input: -1, output: 2 } }; },
  (d, r) => { r.phaseOutputs = Array(1); },
  (d, r) => { r.exactRates = { B: { numerator: 3, denominator: '1' } }; },
  (d, r) => { r.projectionRates = { B: null }; },
  d => { d.discrete = 'false'; },
  d => { d.edgePriority = { B: NaN }; },
  d => { d.fixedCount = Infinity; },
  d => { d.capCount = null; },
  d => { d.exactFixedCount = {}; },
  d => { d.fixedCountOrigin = 'auto'; },
  (d, r, b) => { b.maxImport = NaN; },
  (d, r, b) => { b.fixedValue = -Infinity; },
  (d, r, b) => { b.penaltyIn = '0'; },
  (d, r, b) => { b.exportOnly = 1; },
  (d, r, b) => { b.exactLimit = null; },
  (d, r, b) => { b.surplusPolicy = 'none'; },
]) {
  const invalid = structuredClone(linear);
  const producer = invalid.graph.drivers[0];
  producer.recipes[0].rates = { B:3 };
  invalid.graph.boundaries[0].material = 'B';
  change(producer, producer.recipes[0], invalid.graph.boundaries[0], invalid.graph);
  assert.throws(() => solveFlowGraph(invalid), TypeError);
  assert.throws(() => solveFlowGraph(invalid, runtime), TypeError);
  assert.throws(() => solveComponent(invalid), TypeError);
}
const arrayGraph = { ...linear, graph: Object.assign([], linear.graph) };
assert.throws(() => solveFlowGraph(arrayGraph, runtime), TypeError);
assert.throws(() => solveComponent(arrayGraph), TypeError);
assert.deepEqual(cacheStats(), beforeInvalid);
assert.deepEqual(solveComponent(linear), continuous);

// Null-prototype dictionaries are valid wire data. The snapshot taken
// before validation preserves every field as an ordinary own property.
const dictionaries = structuredClone(paired);
const first = dictionaries.graph.drivers[0].recipes[0];
first.exactRates = { B: { numerator: '3', denominator: '1' } };
first.projectionRates = structuredClone(first.exactRates);
first.materialFlows = { B: { input: 0, output: 3 } };
const plain = solveFlowGraph(dictionaries, runtime);
function stripPrototypes(value) {
  if (!value || typeof value !== 'object') return;
  if (!Array.isArray(value)) Object.setPrototypeOf(value, null);
  for (const child of Object.values(value)) stripPrototypes(child);
}
stripPrototypes(dictionaries);
const normalized = solveFlowGraph(dictionaries, runtime);
assert(normalized.trace.every(t => t.cache === 'hit'));
assert.deepEqual(normalized.result, plain.result);
assert.deepEqual(solveComponent(dictionaries), solveComponent(structuredClone(dictionaries)));

measure.value = -1;
cold.receipts.clear();
const warm = solveFlowGraph(paired, runtime);
assert(warm.trace.every(t => t.cache === 'hit'));
const recovered = warm.result.scales.find(s => s.driver === 'maker');
assert.equal(recovered.value, 1/3);
assert.equal(warm.receipts.get(recovered).quantity.denominator, '3');
assert.equal(warm.used, cold.used);
const short = solveFlowGraph({...paired, maxSearchNodes: 0}, runtime);
assert.equal(short.state, 'budget');
assert.deepEqual(short.interruptedDrivers, ['machine']);
assert.equal(short.search.complete, false);
assert(!('result' in short));
const double = structuredClone(paired);
double.graph.drivers[0] = driver('maker', { B:2 }, { discrete:true });
double.graph.boundaries[0] = { ...demand('B',3), surplusPolicy:'hold' };
double.maxSearchNodes = cold.used;
const limited = solveFlowGraph(double, runtime);
assert.equal(limited.state, 'budget');
assert.equal(limited.search.exploredNodes, double.maxSearchNodes);
assert.equal(limited.search.nodeBudget, double.maxSearchNodes);
const broken = structuredClone(paired);
broken.graph.drivers[1] = driver('machine', { A:2 }, {capCount:0});
const partial = solveFlowGraph(broken, runtime);
assert.equal(partial.state, 'result');
assert.deepEqual(partial.solved.map(c => c.driverIds), [['maker']]);
assert.equal(partial.conflicts[0].diagnostics[0].code, 'solver.capacity-insufficient');
const linked = solveFlowGraph({...broken, links:[{driverId:'maker', peerDriverId:'machine'}]}, runtime);
assert.equal(linked.state, 'result');
assert.equal(linked.groups.length, 1);
assert.equal(linked.solved.length, 0);
assert.equal(linked.result.status, 'conflict');
assert.equal(linked.receipts.size, 0);
const unstuck = solveFlowGraph(broken, runtime);
const restoredScale = unstuck.result.scales.find(s => s.driver === 'maker');
assert.equal(unstuck.receipts.get(restoredScale).quantity.denominator,'3');
const incompleteSupply = structuredClone(paired);
incompleteSupply.graph.drivers[1].recipes[0].sourceRateUnavailable = true;
const withheld = solveFlowGraph({ ...incompleteSupply, sideLinks:[{driverId:'machine',material:'B'}] }, runtime);
assert.equal(withheld.state, 'result');
assert.equal(withheld.solved.length, 0);
assert.equal(withheld.receipts.size, 0);
assert.deepEqual(withheld.unavailable, new Set(['maker','machine','A','B']));
assert.equal(withheld.conflicts.length, 0);
runtime.componentCache.clear();
assert.equal(runtime.componentCache.size, 0);
for (const patch of [{ version:2 }, { maxSearchNodes:-1 }, { exactVerification:0 },
  { graph:{...paired.graph, resumeAt:1} }, { graph:{...paired.graph, drivers:paired.graph.drivers.concat(paired.graph.drivers)} },
  { visibleDrivers:Array(1) }, { sideLinks:[null] }, { links:[{driverId:'maker',peerDriverId:'machine',material:'A'}] }]) {
  assert.throws(() => solveFlowGraph({...paired, ...patch}), TypeError);
}

// For two allowed feedback iterations, a single topology rebuild can
// cause at most five restarts, even if the old counter was exhausted.
const state = { version: 1, iteration: 0, maxIterations: 2, changed: true, rebuilt: false, portsChanged: false };
for (const action of ['repeat','repeat','rebuild','repeat','repeat','hold']) {
  state.portsChanged = action === 'rebuild';
  const next = advanceFeedback(state);
  assert.equal(next.action, action);
  assert.equal(next.iteration, state.portsChanged ? 0 : state.iteration + Number(action === 'repeat'));
  state.iteration = next.iteration;
  state.rebuilt = next.rebuilt;
}
assert.equal(advanceFeedback({...state, changed:false}).action, 'settled');
assert.equal(advanceFeedback({...state, portsChanged:true}).action, 'hold');
assert.throws(() => advanceFeedback({...state, iteration:3}), TypeError);
assert.throws(() => advanceFeedback({...state, iteration:-1}), TypeError);
assert.throws(() => advanceFeedback({...state, maxIterations:2 ** 32}), TypeError);

// Public graph facade. No game definitions or solver-private imports.
{
  const before = structuredClone(paired.graph);
  const options = { exactVerification: true };
  const session = createFlowRuntime();
  assert.deepEqual(solveGraph(paired.graph), solveFlowGraph({ ...paired, exactVerification: false }));
  assert.deepEqual(solveGraph(paired.graph, options, session), solveFlowGraph(paired));
  const cached = solveGraph(paired.graph, options, session);
  assert(cached.trace.every(row => row.cache === 'hit'));
  assert.equal(solveGraph(paired.graph, { ...options, maxSearchNodes: 0 }, session).state, 'budget');
  assert.deepEqual(solveGraph(paired.graph, { ...options, version: 0, graph: null }), solveFlowGraph(paired));
  assert.deepEqual(paired.graph, before);
  assert.throws(() => solveGraph(paired.graph, { maxSearchNodes: -1 }), TypeError);
  assert.throws(() => solveGraph(paired.graph, { exactVerification: 1 }), TypeError);
  assert.throws(() => solveGraph(paired.graph, {}, {}), TypeError);
}

// Same material use and equipment cost. The public count order still
// decides ties, even when an intermediate mixed price was certified.
for (const reversed of [false, true]) {
  const ids = ['A', 'B', 'C'];
  const drivers = ids.flatMap(m => [
    driver('fixed' + m, { [m]: 1 }, { fixedCount: 1 }),
    driver('use' + m, { [m]: -1, stock: -1, ['product' + m]: 1 }, { discrete: true }),
  ]);
  const graph = {
    drivers: reversed ? drivers.reverse() : drivers,
    boundaries: [
      ...ids.map(material => ({ material, balanceBreakpoint: true, exportOnly: true })),
      { material: 'stock', maxImport: 1, importOnly: true },
      ...ids.map(m => ({ material: 'product' + m, exportOnly: true })),
    ],
  };
  const answer = solveGraph(graph);
  assert.equal(answer.state, 'result');
  assert.equal(answer.result.verification?.complete, true);
  const counts = ids.map(m => answer.result.scales.find(row => row.driver === 'use' + m).value);
  assert.deepEqual(counts, [0, 0, 1]);
  assert.deepEqual(solveGraph(graph, { exactVerification: false }), answer);
}

// One publication policy, including the version 1 boolean. A change smaller
// than a binary64 unit in the *authored* rate still costs a second machine.
{
  const original = request({
    drivers: [driver('unit', { A: 1 }, { discrete: true })],
    boundaries: [order('A', 1, 1)],
  });
  const rate = fraction(10n ** 20n - 1n, 10n ** 20n);
  const justShort = structuredClone(original);
  justShort.graph.drivers[0].recipes[0].exactRates = { A: rate };
  const session = createFlowRuntime();
  const first = solveGraph(justShort.graph, {}, session);
  assert.equal(first.state, 'result');
  assert.equal(first.result.verification?.complete, true);
  assert.equal(first.result.scales[0].value, 2);
  assert.deepEqual(first.receipts.get(first.result.externals[0]).quantity,
    fraction(1n - 10n ** 20n, 5n * 10n ** 19n));
  for (const exactVerification of [false, true]) {
    const flag = { exactVerification };
    assert.deepEqual(solveGraph(justShort.graph, flag), first);
    assert.deepEqual(solveFlowGraph({ ...justShort, ...flag }), first);
    const cached = solveGraph(justShort.graph, flag, session);
    assert.equal(cached.trace[0].cache, 'hit');
    assert.deepEqual(cached.result, first.result);
    assert.deepEqual(cached.receipts.get(cached.result.scales[0]).quantity, fraction(2, 1));
    assert.deepEqual(solve({ ...justShort, ...flag }), solve(justShort));
    assert.deepEqual(solve({ ...missing, ...flag }), pending);
    assert.equal(solveGraph(justShort.graph, { ...flag, maxSearchNodes: 0 }, session).state, 'budget');
  }
  const changed = solveGraph(original.graph, {}, session);
  assert.equal(changed.trace[0].cache, 'miss');
  assert.equal(changed.result.scales[0].value, 1);
  for (const invalid of [0, null, undefined, 'false']) {
    assert.throws(() => solveComponent({ ...original, exactVerification: invalid }), TypeError);
    assert.throws(() => solveFlowGraph({ ...original, exactVerification: invalid }, session), TypeError);
  }
}

// Simultaneous affine equations, lower bounds, observations, isolated conflict.
const eq = (constant, pairs = []) => ({ constant, coeffs: new Map(pairs) });
const measuredSystem = {
  equations: new Map([['bad', eq(1)], ['free', eq(0, [['u',1], ['v',-1]])]]),
  ports: new Map([['a', {key:'a', known:20}], ['b', {key:'b', known:80}]]),
  relations: [
    { output:'mix', sources:[{id:'a',weight:.25},{id:'b',weight:.75}] },
    { output:'first', sources:[{id:'mix',weight:1}], minimum:70 },
    { output:'second', sources:[{id:'mix',weight:1}], minimum:70 },
    { output:'signal', sources:[{id:'second',weight:2}], offset:-5 },
  ],
};
{
  const initial = structuredClone(measuredSystem);
  const answer = solveProperties(measuredSystem);
  assert.deepEqual(initial, measuredSystem);
  assert.deepEqual(answer.conflicts, [{equationIds:['bad'], variableKeys:[]}]);
  assert.deepEqual(answer.unavailable, []);
  assert.equal(answer.refused.size, 0);
  assert.deepEqual(answer.solved, new Map([['mix',65],['first',70],['second',70],['signal',135]]));
  const inverse = {
    ports: new Map([['out', {key:'q', known:21, observation:'sensor'}]]),
    relations:[{output:'out', sources:[{id:'unknown',weight:2}], offset:1}],
  };
  assert.equal(solveProperties(inverse).solved.get('unknown'), 10);
  const projection = {
    equations: new Map([['flow',eq(-2,[['x',1]])], ['observed',eq(-3,[['x',1]])]]),
    meters: new Map([['observed', {terms:[{...eq(0,[['x',1]]),complete:true}], fixed:[], pin:2, projected:false}]]),
  };
  assert.equal(solveProperties(projection).solved.get('x'), 2);
  projection.meters.get('observed').pin = 3;
  assert.equal(solveProperties(projection).conflicts.length, 1);
  const original = measuredSystem.relations[0];
  for (const invalid of [
    { relations:[original, original] }, { relations:[{...original, offset:NaN}] },
    { relations:[{...original, minimum:0, offset:1}] }, {equations:new Map([['f',eq(Infinity)]])},
    { ...inverse, equations:new Map([['sensor', eq(0)]]) },
    { ...inverse, equations:new Map([['out', eq(0)]]) },
    { ports:new Map([['x',{key:'x', known:NaN}]]) }, { tolerance:-1 },
  ]) assert.throws(() => solveProperties(invalid), TypeError);
  const relays = [
    {inputs:['a','b'],outputs:['c']}, {inputs:['c'],outputs:['d']}, {inputs:['d'],outputs:['a']},
  ];
  assert.deepEqual(propertyPlan.relayClosure(new Set(['b']), relays).values, new Set(['b']));
  assert.deepEqual(propertyPlan.relayClosure(new Set(['a','b']), [...relays].reverse()).values, new Set(['a','b','c','d']));
  const rows = [{producer:'b',consumer:'c',produced:1,consumed:3},{producer:'a',consumer:'b',produced:2,consumed:1}];
  assert.deepEqual(propertyPlan.transferClosure(new Map([['a',3]]),rows,1e-6).values,
    new Map([['a',3],['b',6],['c',2]]));
  assert.equal(propertyPlan.transferClosure(new Map([['c',2]]),rows,1e-6).values.get('a'),3);
  assert.equal(propertyPlan.meterConstant(true, false, [3], 4, null), -1);
  assert.equal(propertyPlan.meterConstant(true, false, [3], 4, undefined), undefined);
}

const inputLedger = (amount, edge = 'input') => ({
  demandIds:new Set(['load']), supplyIds:new Set(['pool']), changedPorts:[], tolerance:1e-6,
  expectedEdges:new Map([['load',new Set(['d'])]]), sourceEdges:new Map([['pool',new Set([edge])]]),
  held:new Set(), unavailable:new Set(), conflictVariables:new Map(), adjacent:new Map([['load',new Set(['linked'])]]),
  terms:[['load','d',-amount], ['pool','input',5], ['pool','other',100]].map(([account,edge,measured]) =>
    ({account,edge,measured,base:measured,eligible:true,complete:true,unknowns:0})),
});
{
  // Change the proposed source after the first result. A replay still
  // measures the frozen edge. Modifying caller-owned copies has no effect.
  let used;
  const stable = runPropertyModel(0, (n, pass) => {
    if (n) {
      assert.equal(pass.feedback.demands.get('load'), 3);
      assert.equal(pass.feedback.supplies.get('pool'), 5);
      pass.feedback.supplyTermEdgeIds.get('pool').clear();
      pass.feedback.demands.set('load', 50);
    }
    const input = inputLedger(3, n ? 'other' : 'input');
    const decision = pass.settle(input);
    used = pass;
    assert.throws(() => pass.settle(input), /already consumed/);
    return decision.action === 'finish' ? { value: { n, decision } } : { next:n+1 };
  });
  assert.throws(() => used.settle(inputLedger(3)), /already consumed/);
  assert.equal(stable.n, 1);
  assert.equal(stable.decision.held.size, 0);
  for (const limit of [0,1,2,5]) {
    const seen = [];
    const finish = runPropertyModel(1, (n, pass) => {
      seen.push([pass.rebuilt,pass.iteration]);
      assert.equal(pass.feedback === undefined, pass.iteration === 0);
      const obs = inputLedger(n);
      if (pass.iteration === limit) obs.changedPorts.push('port');
      const decision = pass.settle(obs);
      return decision.action === 'finish' ? {value:decision} : {next:n+1};
    }, limit);
    assert.equal(seen.length, 2*limit+2);
    assert.deepEqual(seen[limit+1], [true,0]);
    assert(finish.unavailable.has('port'));
    assert(finish.held.has('load') && finish.held.has('linked'));
    assert(finish.deferred.some(d => d.reason === 'iteration-limit'));
    assert(finish.deferred.some(d => d.reason === 'ports'));
  }
  assert.throws(() => runPropertyModel(0, () => ({next:1})), /Unexpected/);
  assert.throws(() => runPropertyModel(0, (_, pass) => ({value:pass.settle(inputLedger(3))})), /Unfinished/);
  assert.throws(() => runPropertyModel(0, (_, pass) => {
    assert.throws(() => pass.settle(inputLedger(NaN)), TypeError);
    return {value:1};
  }), /Failed property settlement/);
  assert.throws(() => runPropertyModel(0, () => ({value:0,next:1})), TypeError);
  assert.throws(() => runPropertyModel(0, () => ({value:0}), -1), TypeError);
}

// A fresh realm with no Wasm must refuse a numerical answer. Force the
// old environment flags off too, to check they cannot select a fallback.
const api = globalThis.WebAssembly;
try {
  globalThis.WebAssembly = undefined;
  const fresh = await import('./dist/engine.js?no-wasm');
  assert.deepEqual(fresh.advanceFeedback(state), {version:1,action:'unavailable'});
  assert.deepEqual(fresh.solveFlowGraph(paired), {version:1, state:'unavailable', trace:[]});
  assert.equal(fresh.solve(paired.graph).state, 'unavailable');
  const withheld = fresh.solveProperties(measuredSystem);
  assert.equal(withheld.solved.size, 0);
  assert.equal(withheld.conflicts.length, 0);
  assert(withheld.unavailable.length > 0 && withheld.refused.size > 0);
  const blocked = fresh.solveComponent(integral);
  assert.deepEqual(blocked, { version: 1, state: 'unavailable', used: 512, remaining: 0 });
} finally {
  globalThis.WebAssembly = api;
}
console.log('Standalone flow engine passed');
