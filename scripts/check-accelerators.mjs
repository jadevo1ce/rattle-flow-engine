import assert from 'node:assert/strict';
import { createServer } from 'vite';

// Exercise the private adapters without adding test hooks to the public module.
const server = await createServer({
  configFile: false, envFile: false, appType: 'custom', mode: 'production',
  logLevel: 'error', optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, watch: null, ws: false },
});
try {
  const load = name => server.ssrLoadModule('/src/rt/' + name + '.ts');
  const { withSolverScope, rattleOnly } = await load('execution');
  const { solveIntMinMax, solveRepairCandidate } = await server.ssrLoadModule('/src/linsolve.ts');
  const { runtimeStats } = await load('runtime');
  const { ordinaryBasis } = await load('ordinaryBasis');
  const { mixedCanvasSession } = await load('mixed');
  const { componentRoute, wideReplay } = await load('componentplan');
  const { mixedObjectiveLock } = await load('mixedLocks');
  assert.equal(rattleOnly, true);
  withSolverScope(() => {
    // An infeasible repair should pay for proving its original domain,
    // never for extracting a second user-facing conflict. Keep that work on
    // the original solve, and fully certify a candidate which actually helps.
    const graph = {
      drivers: [
        { id: 'source', fixedCount: 24, recipes: [{ id: 'source', rates: { service: 1 } }] },
        { id: 'sink', fixedCount: 25, recipes: [{ id: 'sink', rates: { service: -1 } }] },
      ],
      boundaries: [],
    };
    const checked = { exactVerification: true, maxSearchNodes: 512 };
    const calls = () => runtimeStats().lpcontrol?.calls ?? 0;
    const start = calls();
    const original = solveIntMinMax(graph, checked);
    assert.equal(original.status, 'conflict');
    assert.ok(original.conflict.constraints.length);
    const ordinary = calls() - start;
    const before = calls();
    assert.equal(solveRepairCandidate(graph, checked), undefined);
    const trial = calls() - before;
    assert.ok(trial > 0 && trial < ordinary, 'Only the conflict explanation may be skipped');
    assert.deepEqual(solveIntMinMax(graph, checked), original);
    const released = structuredClone(graph);
    delete released.drivers[0].fixedCount;
    const repaired = solveRepairCandidate(released, checked);
    assert.equal(repaired?.verification?.complete, true);
    assert.deepEqual(repaired, solveIntMinMax(released, checked));
    released.drivers[0].discrete = true;
    assert.equal(solveRepairCandidate(released, { ...checked, maxSearchNodes: 0 }), undefined);

    const A = [[1, -1, 1]], b = [0.5], c = [0, 1, 1], groups = [[0]];

    // Minimize |x - 1/2| with integer x. The two optimal counts cost 1/2.
    // An intermediate lock must preserve *both* on the same original domain.
    const stage = mixedCanvasSession();
    const first = stage(A, b, c, groups, 64, true);
    assert.equal(first?.value, 0.5);
    assert.equal(first.spent, 3);
    // The price is valid while the count tie remains unresolved. A public
    // proposal using this witness must defer to the ordered integer tree.
    assert.equal(first.tiedPrice, true);
    const lock = mixedObjectiveLock(c, first.x);
    assert.deepEqual(lock, { row: c, rhs: 0.5 });
    const other = first.x[0] === 0 ? 1 : 0;
    const next = stage([...A, lock.row], [...b, lock.rhs], [other ? -1 : 1, 0, 0], groups, 64);
    assert.equal(next?.x[0], other);
    assert.equal(next.x[1] + next.x[2], 0.5);
    // The final vector, an unresolved near tie and an unfinished search
    // must still go to the verified outer search.
    assert.equal(mixedCanvasSession()(A, b, c, groups, 64, false), undefined);
    assert.equal(mixedCanvasSession()(A, [0.5000000001], c, groups, 64, true), undefined);
    assert.equal(mixedCanvasSession()(A, b, c, groups, 2, true), undefined);
    assert.equal(mixedCanvasSession()(A, [0.6], c, groups, 64, false)?.x[0], 1);

    // Even an otherwise identical domain cannot change the public bill.
    const entry = { wide: true, policy: 3, allowance: 390, integerBudgetCost: 122, fallbackBudgetCost: 5 };
    assert.equal(wideReplay(390, 324, 122), true);
    assert.equal(wideReplay(324, 390, 122), true);
    for (const n of [0, 122, 323, 2 ** 32 + 1]) {
      assert.equal(wideReplay(390, n, 122), false);
      assert.equal(wideReplay(n, 390, 122), false);
      assert.deepEqual(componentRoute(false, n, 5, entry), [2, n, 5]);
    }
    assert.deepEqual(componentRoute(false, 324, 5, entry), [3, 202, 0]);
    assert.deepEqual(componentRoute(false, 324, 4, entry), [2, 324, 4]);
    assert.deepEqual(componentRoute(false, 324, 5, { ...entry, wide: false }), [2, 324, 5]);
    assert.deepEqual(componentRoute(true, 324, 5, entry), [1, 324, 5]);

    const diagonal = n => Array.from({ length: n }, (_, i) =>
      Array.from({ length: n }, (_, j) => i === j ? 2n : 0n));
    const run = (matrix, target, fee, audit, room = 1_000_000) => {
      const budget = { operations: 13, limits: { operations: 13 + room } };
      const result = ordinaryBasis(matrix, target, budget, audit);
      assert.equal(budget.operations, 13 + fee);
      assert.equal(Boolean(result), fee !== 0);
      return result;
    };
    for (const [n, fee] of [[24,4899], [64,89439], [65,93664], [69,111894],
      [79,167479], [80,173879], [96,299535]]) {
      const matrix = diagonal(n), target = Array(n).fill(1n);
      // The audit has a separate ledger. Reserve its room without billing it twice.
      const room = fee + n * n;
      assert.deepEqual(run(matrix, target, fee, true, room),
        { numerators: target, denominator: 2n });
      run(matrix, target, 0, true, room - 1);
      run(matrix, target, fee, false, fee);
      run(matrix, target, 0, false, fee - 1);
      const cap = 1n << (n <= 79 ? 96n : 78n);
      for (const sign of [-1n, 1n]) {
        matrix[0][0] = sign * cap;
        run(matrix, target, 0, true);
        matrix[0][0] = sign * (cap - 1n);
        const answer = run(matrix, target, fee, true);
        assert.equal(answer.numerators[0] * matrix[0][0], answer.denominator);
        matrix[0][0] = 2n;
        target[0] = sign * cap;
        run(matrix, target, 0, true);
        target[0] = 1n;
      }
      matrix[1] = matrix[0].slice();
      run(matrix, target, 0, true);
    }
    for (const n of [23, 97]) run(diagonal(n), Array(n).fill(1n), 0, false);
    const dense = diagonal(69);
    for (let i = 0; i < 69; i++) {
      for (let j = 1; j <= 6; j++) dense[i][(i + j) % 69] = 1n;
    }
    run(dense, Array(69).fill(1n), 0, false);
    console.log('Verified mixed price locks, competing optima, sparse size, width, rank and audit limits');
  });
} finally {
  await server.close();
}
