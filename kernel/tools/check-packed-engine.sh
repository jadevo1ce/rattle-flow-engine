#!/usr/bin/env bash
# Check a trusted local tarball as a consumer. No registry or source aliases.
set -euo pipefail
archive=$(realpath "${1:?pass the local rattle-flow-engine npm archive}")
root=$(cd "$(dirname "$0")"/../.. && pwd)
work=$(realpath "$(mktemp -d)")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
unset NODE_PATH NODE_OPTIONS
export VITE_RATTLE_KERNEL=0 VITE_RATTLE_ONLY=0
echo '{"private":true,"type":"module"}' >package.json
npm install --offline --cache "$work/cache" --ignore-scripts --no-audit --no-fund --no-save "$archive"
cat > consumer.mts <<'TS'
import { advanceFeedback, solveComponent, createFlowRuntime, solveFlowGraph, solve as solveGraph,
  solveProperties, runPropertyModel, type PropertySolution, type ComputationGraph,
  type FlowRequest, type FlowResponse, type KernelRequest, type KernelResponse,
  type FeedbackRequest, type FeedbackResponse } from 'rattle-flow-engine';
const session = createFlowRuntime();
const whole: (input: ComputationGraph) => FlowResponse = input => solveGraph(input, {}, session);
const properties: PropertySolution = solveProperties({ relations: [] });
const value: number = runPropertyModel<number, number>(0, n => ({value:n}));
const graph: (input: FlowRequest) => FlowResponse = request => solveFlowGraph(request,session);
const solve: (input: KernelRequest) => KernelResponse = solveComponent;
const advance: (input: FeedbackRequest) => FeedbackResponse = advanceFeedback;
TS
"$root/node_modules/.bin/tsc" --noEmit --strict --target ES2022 --module NodeNext consumer.mts
cat > worker.mjs <<'JS'
import assert from 'node:assert/strict';
import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { readdirSync } from 'node:fs';
import { once } from 'node:events';

if (isMainThread) {
  assert.deepEqual(readdirSync('node_modules').filter(n => !n.startsWith('.')),['rattle-flow-engine']);
  const model = {
    version: 1, maxSearchNodes: 512, exactVerification: true, graph: {
      drivers: [{ id: 'machine', discrete: true, recipes: [{id:'p', rates:{A:2}}] }],
      boundaries: [{ material:'A', minExport:3, exportOnly:true, surplusPolicy:'hold' }],
    },
  };
  for (const disabled of [false,true]) {
    const worker = new Worker(new URL(import.meta.url), {workerData:{disabled,model}});
    const messages = [];
    worker.on('message', message => messages.push(message));
    const [exit] = await once(worker, 'exit');
    assert.equal(exit,0);
    assert.equal(messages.length,1);
    const [{first,again,interrupted,checked}] = messages;
    assert.equal(checked,208);
    assert.deepEqual(again,first);
    if (disabled) {
      assert.equal(first.state,'unavailable');
      assert.equal(first.used,512);
      assert.equal(first.remaining,0);
    } else {
      assert.equal(first.state,'result');
      assert.equal(first.result.scales[0].value,2);
      assert.equal(first.result.integerSearch.complete,true);
      assert.equal(first.result.verification.complete,true);
      assert.equal(interrupted.state,'budget');
    }
    console.log('Installed Worker passed', {disabled, checked, state:first.state});
  }
} else {
  const { disabled,model } = workerData;
  if (disabled) globalThis.WebAssembly = undefined;
  const { advanceFeedback,solveComponent,solve,solveFlowGraph,solveProperties } = await import('rattle-flow-engine');
  const whole = solve(model.graph, { exactVerification:true });
  assert.deepEqual(whole, solveFlowGraph(model));
  assert.equal(whole.state, disabled ? 'unavailable' : 'result');
  const properties = solveProperties({relations:[{output:'out', sources:[], offset:7}]});
  if (disabled) {
    assert(!properties.solved.size && !properties.conflicts.length && properties.refused.has('out'));
  } else assert.equal(properties.solved.get('out'),7);
  const first = solveComponent(model);
  const interrupted = solveComponent({...model,maxSearchNodes:0});
  let checked = 0;
  // Also exercise the signed Wasm boundary and the last legal counter.
  for (const maxIterations of [0,1,2,3,8,0x80000000,0xffffffff]) {
    const rounds = maxIterations <= 8 ? Array.from({length:maxIterations+1},(_,i)=>i)
      : [0,0x7fffffff,maxIterations-1,maxIterations];
    for (const iteration of new Set(rounds)) for (let mask = 0; mask < 8; mask++) {
      const changed = !!(mask&1), portsChanged = !!(mask&2), rebuilt = !!(mask&4);
      const input = {version:1,maxIterations,iteration,changed,portsChanged,rebuilt};
      const action = portsChanged ? rebuilt ? 'hold' : 'rebuild'
        : !changed ? 'settled' : iteration < maxIterations ? 'repeat' : 'hold';
      const next = advanceFeedback(Object.freeze(input));
      const expected = {version:1,action,rebuilt:rebuilt || action === 'rebuild',
        iteration:action === 'rebuild' ? 0 : iteration+Number(action === 'repeat')};
      assert.deepEqual(next, disabled ? {version:1,action:'unavailable'} : expected, JSON.stringify(input));
      checked++;
    }
  }
  assert.throws(() => advanceFeedback({version:1, iteration:0, maxIterations:2 ** 32,
    portsChanged:false, changed:true, rebuilt:false}),TypeError);
  parentPort.postMessage({first,interrupted,checked,again:solveComponent(model)});
}
JS
node worker.mjs
