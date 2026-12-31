# Rattle Flow Engine

[中文](README.zh-CN.md) · [Build and verify](BUILDING.md) · [API examples](API.zh-CN.md) · [Release 0.6.3](https://github.com/jadevo1ce/rattle-flow-engine/releases/tag/v0.6.3)

Turn recipes, fixed quantities and delivery constraints into a process plan. The engine handles continuous flows, whole-machine counts, surpluses, recirculation and properties that depend on flows. It runs in a browser, Web Worker or Node.js. Your application supplies the graph, units and domain data.

**Full application example** · [ONI Canvas](https://github.com/jadevo1ce/onicanvas) turns game recipes and user input into a flow graph, solves it in a Web Worker and shows the results on a canvas. Open the [sample canvas](https://github.com/jadevo1ce/onicanvas/blob/main/docs/examples/electrolyzer.canvas.json) using the [integration guide](https://github.com/jadevo1ce/onicanvas/blob/main/docs/flow-engine.md), or run the [example code](https://github.com/jadevo1ce/onicanvas/blob/main/src/examples/electrolyzer.check.ts). Halving the water supply from 1,000 to 500 g/s reduces oxygen output from 888 to 444 g/s. The example checks the exact quantities for all three materials. The application lives in its own AGPL-3.0-only repository.

## Try it

One machine produces two units per cycle. An order needs at least three. When a spare unit is acceptable, the smallest whole-machine plan uses two machines.

```sh
npm install https://github.com/jadevo1ce/rattle-flow-engine/releases/download/v0.6.3/rattle-flow-engine-0.6.3.tgz
```

```js
import { solve } from 'rattle-flow-engine';

const graph = {
  drivers: [{
    id: 'mill', discrete: true,
    recipes: [{ id: 'standard', rates: { product: 2 } }],
  }],
  boundaries: [{ material: 'product', minExport: 3, exportOnly: true, surplusPolicy: 'hold' }],
};
const answer = solve(graph);
if (answer.state === 'result' && answer.result.verification?.complete &&
    !answer.unavailable.size && !answer.conflicts.length) {
  console.log(answer.result.scales[0].value); // 2
}
```

Change `minExport` to 2 and run again. The answer drops to one machine. For a continuous example, remove `discrete` and ask for three units. The required scale is now 1.5.

The release includes the ES module, type declarations, runtime sources and notices. It has no runtime package dependencies. Use an ES2022 environment with WebAssembly, `structuredClone` and `atob`.

## Model and results

- Each process has one or more recipes. Positive rates produce material. Negative rates consume it. Use consistent units for each material and a common time interval. A process can have a fixed total scale or require a whole number of units.
- Boundaries express import limits, deliveries and surplus rules. A balance breakpoint changes how the engine settles the balance at a material. Requiring all incoming material to be processed is a separate constraint. See the [graph types](src/contract.ts) and [executable examples](test.mjs).
- `solveProperties` relates values at ports through mixing, offsets, lower bounds and other equations. `runPropertyModel` lets the host rebuild a model in response to measurements, with bounded retries.
- Search has a budget. A `budget` or `unavailable` reply leaves the question open. Check conflicts, unavailable components, verification and per-value determination before using a result. Independent parts of the graph may still have valid results.
- For exact inputs, carry the source rational alongside the numerical rate. The engine automatically checks quantities before publication. Inspect `verification`, each field’s `determined` status and its receipt. The version 1 flag `exactVerification` still accepts either boolean. Both use the same checks. The [tests](test.mjs) include a one-third example, integer search and property feedback.

## Source and verification

The repository contains the [Rattle programs and proofs](kernel/), [TypeScript host](src/) and reproducible build tools. The host handles graph organization, some solve scheduling, receipts and the public API. The Rattle programs implement numerical operations and decision procedures. The application and its game data live separately.

Generated modules travel in the [release archive](https://github.com/jadevo1ce/rattle-flow-engine/releases/download/v0.6.3/rattle-flow-engine-0.6.3.tgz). To work on the host with Node 24.12.0 and pnpm 11.5.3, run the following in a fresh checkout.

```sh
pnpm install --frozen-lockfile
node scripts/restore-wasm.mjs
pnpm build
pnpm test
```

The restore step checks the pinned archive and every installed module. To rebuild the modules directly from Rattle source or recheck the mathematical statements, follow [BUILDING.md](BUILDING.md). The formal results have specific hypotheses. Tests cover the WebAssembly backend, host integration and packaging.

## License

The original engine and proofs are available under [MIT](LICENSE). Generated modules include upstream runtime code. Keep [NOTICE.md](NOTICE.md) and the [third-party notices](notices/) with redistributions. A combined copy ships in `dist/NOTICE.txt`.
