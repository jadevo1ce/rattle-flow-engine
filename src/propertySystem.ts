import { solveDenseLinear } from './linsolve';
import { propertyEquation } from './flowProperty';
import { heatConstant } from './propertyPlan';
import { isLegacySolveBlocked, withSolverScope } from './rt/execution';
import { coordinateMask, floorInput } from './rt/coordinates';
import { Floor, Meter, PropertyRoute, Round, floorLeader, floorRound, floorRow, meterRoute, propertyGroup } from './rt/outer';
import { heatTerm, thermalFloor } from './rt/thermal';

function attemptSolve<T>(work: () => T): T | undefined {
  try { return withSolverScope(work); }
  catch (error) { if (!isLegacySolveBlocked(error)) throw error; }
}

export type PropertyEquation = Readonly<{
  constant: number;
  coeffs: ReadonlyMap<string, number>;
}>;

export type PropertyGroup = Readonly<{
  equationIds: readonly string[];
  variableKeys: readonly string[];
}>;

/**
 * Solve independent equation/unknown components separately so an inconsistent
 * measurement does not suppress valid values on an independent subgraph.
 * Equations use `constant + Σ(coefficient × unknown) = 0`.
 */
function solveGroups(
  equations: ReadonlyMap<string, PropertyEquation>,
  activeEquationIds: ReadonlySet<string>,
  observations?: {
    ids: ReadonlySet<string>;
    review: (id: string, fixed: ReadonlyMap<string, number>) => Meter | undefined;
  },
): { solved: Map<string, number>; conflicts: PropertyGroup[]; unavailable: PropertyGroup[] } {
  const active = new Map([...equations].filter(([equationId]) => activeEquationIds.has(equationId)));
  const equationIdsByVariable = new Map<string, Set<string>>();
  for (const [equationId, equation] of active) {
    for (const variableKey of equation.coeffs.keys()) {
      const ids = equationIdsByVariable.get(variableKey) ?? new Set<string>();
      ids.add(equationId);
      equationIdsByVariable.set(variableKey, ids);
    }
  }

  const solved = new Map<string, number>();
  const conflicts: PropertyGroup[] = [];
  const unavailable: PropertyGroup[] = [];
  const visitedEquationIds = new Set<string>();
  for (const startEquationId of active.keys()) {
    if (visitedEquationIds.has(startEquationId)) continue;
    const componentEquationIds = new Set<string>();
    const componentVariableKeys = new Set<string>();
    const queue = [startEquationId];
    visitedEquationIds.add(startEquationId);
    for (let index = 0; index < queue.length; index++) {
      const equationId = queue[index];
      componentEquationIds.add(equationId);
      const equation = active.get(equationId);
      if (!equation) continue;
      for (const variableKey of equation.coeffs.keys()) {
        componentVariableKeys.add(variableKey);
        for (const linkedEquationId of equationIdsByVariable.get(variableKey) ?? []) {
          if (visitedEquationIds.has(linkedEquationId)) continue;
          visitedEquationIds.add(linkedEquationId);
          queue.push(linkedEquationId);
        }
      }
    }

    const equationIds = [...componentEquationIds];
    const variableKeys = [...componentVariableKeys];
    let rows = equationIds;
    if (observations) {
      // A mixture can determine an outlet before its measured heat
      // constraint is applied. Classify only from independent sources.
      // Keep the original component intact for refusal and diagnostics.
      const observed = equationIds.filter(id => observations.ids.has(id));
      if (observed.length && observed.length < equationIds.length) {
        const inputs = new Set(equationIds.filter(id => !observations.ids.has(id)));
        const source = solveGroups(active, inputs);
        if (source.unavailable.length || source.conflicts.length) {
          (source.unavailable.length ? unavailable : conflicts).push({ equationIds, variableKeys });
          continue;
        }
        const decisions = new Map(observed.map(id => [id, observations.review(id, source.solved)]));
        const actions = [...decisions.values()];
        const route = attemptSolve(() => propertyGroup(
          actions.some(action => action == null || action === Meter.Measure),
          actions.includes(Meter.Conflict), actions.includes(Meter.Joint)));
        if (route == null || route === PropertyRoute.Missing) {
          unavailable.push({ equationIds, variableKeys });
          continue;
        }
        if (route === PropertyRoute.Conflict) {
          conflicts.push({ equationIds, variableKeys });
          continue;
        }
        if (route === PropertyRoute.Accepted) {
          for (const [key, value] of source.solved) solved.set(key, value);
          continue;
        }
        rows = equationIds.filter(id => decisions.get(id) !== Meter.Accepted);
      }
    }
    const A = rows.map((equationId) => {
      const equation = active.get(equationId)!;
      return variableKeys.map((variableKey) => equation.coeffs.get(variableKey) ?? 0);
    });
    const b = rows.map((equationId) => -active.get(equationId)!.constant);
    // nVars=0 is intentional: solveDenseLinear then detects native 0 = nonzero
    // contradictions instead of silently discarding constant-only heat rows.
    const solution = attemptSolve(() => solveDenseLinear(A, b, variableKeys.length, true));
    if (!solution) {
      unavailable.push({ equationIds, variableKeys });
      continue;
    }
    if (!solution.consistent) {
      conflicts.push({ equationIds, variableKeys });
      continue;
    }
    // Even a tiny nonzero free direction can vary an outlet arbitrarily.
    const mask = attemptSolve(() => coordinateMask(solution.particular, solution.nullspace));
    if (!mask) {
      unavailable.push({ equationIds, variableKeys });
      continue;
    }
    for (let i = 0; i < variableKeys.length; i++) {
      const value = solution.particular[i];
      if (mask.fixed[i] && Number.isFinite(value)) solved.set(variableKeys[i], value);
    }
  }
  return { solved, conflicts, unavailable };
}

/** A known input is substituted. A fixed output on a computed relationship
 * remains an independent observation of the same variable. */
export type PropertyPort = Readonly<{ key: string; known?: number; observation?: string }>;
export type PropertyRelation = Readonly<{
  output: string;
  sources: readonly { id: string; weight: number }[];
  offset?: number;
  minimum?: number;
}>;

/** A metered closure can only be checked after solving its other equations.
 * projected indicates an independently certified row of the flow model. */
export type PropertyMeter = Readonly<{
  terms: readonly (PropertyEquation & { complete: boolean })[];
  fixed: readonly number[];
  pin: number;
  projected: boolean;
}>;

export interface PropertySystem {
  equations?: ReadonlyMap<string, PropertyEquation>;
  ports?: ReadonlyMap<string, PropertyPort>;
  relations?: readonly PropertyRelation[];
  meters?: ReadonlyMap<string, PropertyMeter>;
  tolerance?: number;
}

export interface PropertySolution {
  solved: Map<string, number>;
  conflicts: PropertyGroup[];
  unavailable: PropertyGroup[];
  /** Formula admission or replay failed before the equation could be built. */
  refused: Set<string>;
}

function checkSystem(system: PropertySystem) {
  const { ports, equations, relations, meters } = system;
  if ((ports !== undefined && !(ports instanceof Map)) ||
      (equations !== undefined && !(equations instanceof Map)) ||
      (meters !== undefined && !(meters instanceof Map)) ||
      (relations !== undefined && !Array.isArray(relations))) throw new TypeError('Invalid property system');
  const id = (name: string) => {
    if (typeof name !== 'string') throw new TypeError('Invalid property identifier');
  };
  const scalar = (value: number) => {
    if (!Number.isFinite(value)) throw new TypeError('Invalid property scalar');
  };
  const row = (eq: PropertyEquation) => {
    scalar(eq.constant);
    if (!(eq.coeffs instanceof Map)) throw new TypeError('Invalid property coefficients');
    for (const [key, coefficient] of eq.coeffs) { id(key); scalar(coefficient); }
  };
  const names = new Set<string>();
  const claim = (name: string) => {
    id(name);
    if (names.has(name)) throw new TypeError('Duplicate property equation: ' + name);
    names.add(name);
  };
  for (const [name, eq] of equations ?? []) { claim(name); row(eq); }
  for (const [name, port] of ports ?? []) {
    id(name);
    id(port.key);
    if (port.known !== undefined) scalar(port.known);
    if (port.observation !== undefined) {
      if (port.known === undefined) throw new TypeError('Missing property observation');
      claim(port.observation);
    }
  }
  for (const relation of relations ?? []) {
    claim(relation.output);
    if (relation.minimum !== undefined) {
      scalar(relation.minimum);
      if (relation.offset !== undefined) throw new TypeError('Invalid property minimum');
    }
    if (relation.offset !== undefined) scalar(relation.offset);
    if (!Array.isArray(relation.sources)) throw new TypeError('Invalid property sources');
    for (const source of relation.sources) { id(source.id); scalar(source.weight); }
  }
  for (const [name, meter] of meters ?? []) {
    id(name);
    scalar(meter.pin);
    if (typeof meter.projected !== 'boolean' || !Array.isArray(meter.terms) || !Array.isArray(meter.fixed))
      throw new TypeError('Invalid property meter');
    for (const value of meter.fixed) scalar(value);
    for (const term of meter.terms) {
      if (typeof term.complete !== 'boolean') throw new TypeError('Invalid property term');
      row(term);
    }
  }
}

// A failed formula is absent from the numerical matrix. Reconstruct only
// its dependency links, never its numbers. Otherwise a sibling equation
// could publish a unique value or a conflict by silently dropping that row.
function isolateMissing(result: PropertySolution, equations: ReadonlyMap<string, PropertyEquation>,
  relations: readonly PropertyRelation[], coordinate: (id: string) => string | number): PropertySolution {
  if (!result.refused.size) return result;
  const variables = new Map<string, Set<string>>();
  const incident = new Map<string, Set<string>>();
  function link(name: string, key: string | number) {
    if (typeof key !== 'string') return;
    const keys = variables.get(name) ?? new Set<string>();
    keys.add(key);
    variables.set(name, keys);
    const rows = incident.get(key) ?? new Set<string>();
    rows.add(name);
    incident.set(key, rows);
  }
  for (const [name, row] of equations) for (const key of row.coeffs.keys()) link(name, key);
  for (const { output, sources } of relations) {
    link(output, coordinate(output));
    for (const source of sources) link(output, coordinate(source.id));
  }
  const covered = new Set<string>();
  const missing: PropertyGroup[] = [];
  for (const id of result.refused) {
    if (covered.has(id)) continue;
    const rows = new Set([id]), keys = new Set<string>();
    for (const row of rows) {
      covered.add(row);
      for (const key of variables.get(row) ?? []) {
        if (keys.has(key)) continue;
        keys.add(key);
        result.solved.delete(key);
        for (const other of incident.get(key) ?? []) rows.add(other);
      }
    }
    missing.push({ equationIds: [...rows], variableKeys: [...keys] });
  }
  const intact = (group: PropertyGroup) => !group.equationIds.some(id => covered.has(id));
  result.conflicts = result.conflicts.filter(intact);
  result.unavailable = [...result.unavailable.filter(intact), ...missing];
  return result;
}

/** Solve affine relations and shared lower bounds on one metered flow graph.
 * Equation IDs are opaque to this module. All numeric values use caller units. */
export function solveProperties(system: PropertySystem): PropertySolution {
  const snapshot = structuredClone(system);
  checkSystem(snapshot);
  const { equations: initial, ports = new Map<string, PropertyPort>(), relations = [], meters,
    tolerance = 1e-6 } = snapshot;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new TypeError('Invalid property tolerance');
  const equations = new Map(initial);
  const refused = new Set<string>();
  const scoped = <T>(id: string, work: () => T) => {
    const answer = attemptSolve(() => ({ value: work() }));
    if (!answer) refused.add(id);
    return answer?.value;
  };
  const keyOf = (id: string) => ports.get(id)?.key ?? id;
  const known = (id: string) => ports.get(id)?.known;
  const observed = new Set<string>();
  for (const { output } of relations) {
    const port = ports.get(output);
    if (port?.observation === undefined || observed.has(output)) continue;
    observed.add(output);
    equations.set(port.observation, { constant: -port.known!, coeffs: new Map([[port.key, 1]]) });
  }
  const coordinate = (id: string) => observed.has(id) ? keyOf(id) : known(id) ?? keyOf(id);
  const append = (output: string, sources: PropertyRelation['sources'], offset = 0) => {
    const row = scoped(output, () => propertyEquation(coordinate(output),
      sources.map(s => ({ value: coordinate(s.id), weight: s.weight })), offset));
    if (row) equations.set(output, row);
    else refused.add(output);
    return !!row;
  };

  // All outlets with the same inputs and lower bound share one unknown.
  // Retain a free leader when possible so a contradictory observation is
  // still connected to every sibling that depends on that leader.
  const leaders = new Map<string, PropertyRelation>();
  const groupKey = (r: PropertyRelation) => JSON.stringify([r.sources.map(s => [s.id, s.weight]), r.minimum]);
  for (const row of relations) {
    if (row.minimum == null) continue;
    const key = groupKey(row), prior = leaders.get(key);
    const replace = scoped(row.output, () => floorLeader(!!prior, !!prior && known(prior.output) != null,
      known(row.output) != null));
    if (replace) leaders.set(key, row);
  }
  for (const row of relations) {
    if (row.minimum == null) append(row.output, row.sources, row.offset);
    else {
      const leader = leaders.get(groupKey(row));
      if (leader && leader !== row) append(row.output, [{ id: leader.output, weight: 1 }]);
    }
  }

  const review = (id: string, values: ReadonlyMap<string, number>) => scoped(id, () => {
    const meter = meters!.get(id)!;
    const fixed = !!meter.terms.length && meter.terms.every(t => t.complete &&
      [...t.coeffs.keys()].every(key => values.has(key)));
    const route = meterRoute(fixed, meter.projected, false, false);
    if (route !== Meter.Measure) return route;
    const amounts = [...meter.fixed];
    for (const term of meter.terms) {
      const pairs = [...term.coeffs].flatMap(([key, c]) => [c, values.get(key)!]);
      const amount = heatTerm(pairs, term.constant, 0, false, 0, tolerance);
      if (amount[0] !== 1) return;
      amounts.push(amount[1]);
    }
    const difference = heatConstant(amounts, meter.pin, false);
    if (difference == null) return;
    return meterRoute(true, false, true, difference === 0);
  });
  const observations = meters?.size ? { ids: new Set(meters.keys()), review } : undefined;
  const solve = () => solveGroups(equations, new Set(equations.keys()), observations);
  let result = solve();
  const floors = [...leaders.values()];
  while (floors.length) {
    const before = floors.length;
    let changed = false;
    const value = (id: string) => known(id) ?? result.solved.get(keyOf(id));
    for (let i = floors.length - 1; i >= 0; --i) {
      const { output, sources, minimum } = floors[i];
      const values: number[] = [], weights: number[] = [];
      for (const source of sources) {
        const v = value(source.id);
        if (v == null) break;
        values.push(v);
        weights.push(source.weight);
      }
      const action = scoped(output, () => {
        const ready = values.length === sources.length;
        const inlet = ready ? floorInput(values, weights, minimum!) : undefined;
        if (ready && !inlet) return;
        return floorRow(thermalFloor(inlet?.value, value(output), minimum!, tolerance), inlet?.above ?? false);
      });
      // Waiting at the lower bound leaves the inverse undetermined.
      if (action === Floor.Wait) continue;
      floors.splice(i, 1);
      if (action == null) refused.add(output);
      else if (action === Floor.Equation ? append(output, sources) : append(output, [], minimum)) changed = true;
    }
    const round = attemptSolve(() => floorRound(before, floors.length, changed));
    if (round == null) for (const row of leaders.values()) refused.add(row.output);
    if (round == null || round === Round.Stop) break;
    result = solve();
    if (round === Round.Last) break;
  }
  return isolateMissing({ ...result, refused }, equations, relations, coordinate);
}
