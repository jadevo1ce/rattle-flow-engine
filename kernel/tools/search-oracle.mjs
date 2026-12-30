// Node 24. Compare the isolated package with exhaustive enumeration, and
// optionally compare its complete non-budget payload with the 0.3.0 bundle.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const bundle = directory => import(pathToFileURL(resolve(directory, 'dist/engine.js')));
const { solveComponent } = await bundle(process.argv[2]);
const prior = process.argv[3] && await bundle(process.argv[3]);

function fixture(k) {
  const cap = k === 0 ? 100 : 17 + (k * 13) % 27;
  const need = k === 0 ? 150.5 : cap + 1.5 + k % 7;
  const routes = k === 0
    ? [[14,3],[6,21],[6,21],[33,2],[16,10],[39,25],[40,10],[8,25],[23,20],[30,4]]
    : Array.from({length: 2 + k % 3}, (_,i) => [2 + (k + 5*i) % 8, 3 + (k*7 + i*9) % 16]);
  if (k && k % 4 === 0) routes[1] = [...routes[0]];
  if (k === 18) routes[0][0] = 3.141;
  const driver = (id, rates, opts = {discrete:true}) => ({id, ...opts, recipes:[{id, rates}]});
  const drivers = [
    driver('Source', {S:cap, R:-1}),
    driver('Need', {S:-need, Service:1}, {fixedCount:1}),
    ...routes.map(([use,make], i) => driver('D' + i, {S:-use, R:make})),
  ];
  const boundaries = [
    {material:'Service', exportOnly:true},
    {material:'R', exportOnly:true, balanceBreakpoint:true, directionOrigin:'user'},
  ];
  if (k === 20) drivers[2].recipes[0].exactRates = {R:{numerator:String(routes[0][1]), denominator:'1'}};
  if (k === 22) drivers[2].recipes.push({id:'alt', rates:{S:-7, R:8}});
  if (k % 2) { drivers.reverse(); boundaries.reverse(); }
  return {graph:{drivers, boundaries}, cap, need, routes};
}

// The order requires at least two sources. Each returns one unit to
// itself. Check feasibility at two by enumerating all route counts.
// Every input cost is >= 2, so 2^51 units also represent the *binary64*
// fixture 3.141 exactly. No price bound or LP is used in this oracle.
function enumerate({cap, need, routes}) {
  assert.ok(cap < need && need < 2 * cap);
  const ticks = x => BigInt(x * 2 ** 51);
  const rows = routes.map(([use, make]) => [ticks(use), make]);
  let best = -2;
  function visit(i, available, net) {
    if (i === rows.length) { best = Math.max(best, net); return; }
    const [cost, output] = rows[i];
    for (; available >= 0n; available -= cost, net += output) visit(i+1, available, net);
  }
  visit(0, 2n * ticks(cap) - ticks(need), -2);
  assert.ok(best > 0);
  return best;
}

function payload(answer) {
  const copy = structuredClone(answer);
  delete copy.used;
  delete copy.remaining;
  delete copy.result.integerSearch.exploredNodes;
  delete copy.result.integerSearch.nodeBudget;
  return copy;
}

function checked(solve, job, limit) {
  const request = {...job, maxSearchNodes:limit};
  const before = structuredClone(request);
  const out = solve(request);
  assert.deepEqual(request, before);
  assert.equal(out.state, 'result');
  assert.equal(out.result.status, 'determined');
  assert.equal(out.result.integerSearch.complete, true);
  assert.equal(out.result.integerSearch.exploredNodes, out.used);
  assert.equal(out.used + out.remaining, limit);
  if (job.exactVerification) assert.equal(out.result.verification.complete, true);
  return out;
}

let enumerated = 0, protectedCases = 0, compared = 0, reduced = 0, saved = 0;
for (let k = 0; k <= 22; k++) {
  const data = fixture(k);
  // A multi-recipe direct consumer is protected. Its first recipe alone
  // cannot justify a residual replan. The certified base runs D2 once
  // for 15 return units, of which the two sources consume one each.
  const expected = k === 22 ? 13 : enumerate(data);
  for (const exactVerification of [true, false]) {
    const job = {version:1, graph:data.graph, exactVerification};
    const out = checked(solveComponent, job, 4096);
    const scale = out.result.scales.find(row => row.driver === 'Source');
    assert.equal(scale.value, 2);
    const external = out.result.externals.find(row => row.material === 'R');
    assert.equal(-external.value, expected, 'net return in fixture ' + k);
    if (k === 22) protectedCases++;
    else enumerated++;
    if (prior) {
      const old = checked(prior.solveComponent, job, 4096);
      assert.deepEqual(payload(out), payload(old), 'package payload in fixture ' + k);
      assert.ok(out.used <= old.used);
      compared++;
      reduced += Number(out.used < old.used);
      saved += old.used - out.used;
      if (!k) assert.equal(prior.solveComponent({...job, maxSearchNodes:512}).state, 'budget');
    }
    if (!k) {
      const plan = checked(solveComponent, job, 512);
      assert.deepEqual(payload(plan), payload(out));
      // A speculative ordinary proposal can use more than the minimum
      // successful allowance. Always test both sides of the exact boundary.
      const limit = checked(solveComponent, {...job, exactVerification:true}, 512).used;
      const blocked = solveComponent({...job, maxSearchNodes:limit - 1});
      assert.equal(blocked.state, 'budget');
      assert.equal(blocked.search.complete, false);
      assert.equal(blocked.search.reason, 'node-budget');
      assert.ok(blocked.search.exploredNodes <= limit - 1);
      assert.deepEqual(payload(checked(solveComponent, job, limit)), payload(out));
      console.log('Residual search', {exactVerification, used:plan.used, limit});
    }
  }
}
console.log('Search oracle passed', {enumerated, protectedCases, compared, reduced, saved});
