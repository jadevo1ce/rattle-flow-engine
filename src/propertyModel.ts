import { nextFeedback } from './feedbackPlan';
import { isLegacySolveBlocked, withSolverScope } from './rt/execution';
import { Account, Heat, Overlay, demand, ledgerValues, overlay, supply } from './rt/outer';
import { heatChanged, heatNet } from './rt/thermal';

/** One signed contribution, in common units. Several terms can belong to the
 * same edge. Coverage counts edges, whereas settlement counts every term. */
export type PropertyTerm = Readonly<{
  account: string; edge: string;
  eligible: boolean; complete: boolean; unknowns: number; base: number; measured?: number;
}>;

type Edges = ReadonlyMap<string, ReadonlySet<string>>;
type Ids = ReadonlySet<string>;

export interface PropertyObservations {
  /** Identifiers whose newly derived properties require a change of ports. */
  readonly changedPorts: readonly string[];
  readonly demandIds: Ids;
  readonly supplyIds: Ids;
  readonly terms: readonly PropertyTerm[];
  readonly expectedEdges: Edges;
  /** Candidates for initial external supply, frozen across subsequent passes. */
  readonly sourceEdges: Edges;
  readonly conflictVariables: ReadonlyMap<string, number>;
  /** Publication dependencies. Include both directions of shared accounts. */
  readonly adjacent: Edges;
  readonly held: Ids;
  readonly unavailable: Ids;
  readonly earlierRefusals?: Ids;
  readonly tolerance: number;
}

export type PropertyIssue = Readonly<{
  ids: readonly string[];
  reason: 'ports' | 'partial-demand' | 'replay-demand' | 'lost-demand'
    | 'partial-supply' | 'lost-supply' | 'iteration-limit';
}>;

export interface PropertyFeedback {
  readonly demands: ReadonlyMap<string, number>;
  readonly supplies: ReadonlyMap<string, number>;
  readonly supplyTermEdgeIds: Edges;
}

export interface PropertyDecision {
  readonly action: 'finish' | 'repeat' | 'rebuild';
  readonly held: Ids;
  readonly unavailable: Ids;
  readonly deferred: readonly PropertyIssue[];
}

export interface PropertyPass {
  readonly rebuilt: boolean;
  readonly iteration: number;
  readonly feedback?: PropertyFeedback;
  /** May be called once while projecting the current pass. */
  settle(input: PropertyObservations): PropertyDecision;
}

interface Pending extends PropertyFeedback {
  iteration: number;
  deferred: PropertyIssue[];
}
interface Decision extends PropertyDecision {
  next?: Pending;
}

function optional<T>(work: () => T, refused: () => void): T | undefined {
  try { return withSolverScope(work); }
  catch (error) {
    if (!isLegacySolveBlocked(error)) throw error;
    refused();
  }
}

type Ledger = { kind: 'complete'; amount: number; active: boolean }
  | { kind: 'incomplete'; eligible: boolean };

function validateObservations(input: PropertyObservations) {
  const id = (key: string) => {
    if (typeof key !== 'string') throw new TypeError('Invalid property account');
  };
  const count = (size: number) => {
    if (!Number.isInteger(size) || size < 0 || size > 0xffff_ffff) throw new TypeError('Invalid property count');
  };
  function ids(set: Ids) {
    if (!(set instanceof Set)) throw new TypeError('Invalid property set');
    for (const key of set) id(key);
  }
  if (!Array.isArray(input.changedPorts) || !Array.isArray(input.terms) || !(input.conflictVariables instanceof Map))
    throw new TypeError('Invalid property evidence');
  for (const key of input.changedPorts) id(key);
  ids(input.held);
  ids(input.unavailable);
  ids(input.demandIds);
  ids(input.supplyIds);
  if (input.earlierRefusals !== undefined) ids(input.earlierRefusals);
  for (const map of [input.expectedEdges, input.sourceEdges, input.adjacent]) {
    if (!(map instanceof Map)) throw new TypeError('Invalid property edges');
    for (const [key, set] of map) { id(key); ids(set); }
  }
  for (const [key, n] of input.conflictVariables) { id(key); count(n); }
  for (const term of input.terms) {
    id(term.account); id(term.edge); count(term.unknowns);
    if (typeof term.eligible !== 'boolean' || typeof term.complete !== 'boolean'
        || !Number.isFinite(term.base) || (term.measured !== undefined &&
        (!term.complete || !Number.isFinite(term.measured)))) throw new TypeError('Invalid property measurement');
  }
}

/** Settle only the data supplied for this pass. No runtime callbacks from a
 * model are required to select sources, retry a group or charge an iteration. */
function plan(input: PropertyObservations, rebuilt: boolean, prior: Pending | undefined, limit: number): Decision {
  validateObservations(input);
  const { changedPorts, demandIds, supplyIds, conflictVariables, tolerance } = input;
  if (!Number.isFinite(tolerance) || tolerance < 0) throw new TypeError('Invalid property tolerance');
  const held = new Set(input.held), unavailable = new Set(input.unavailable);
  const deferred: PropertyIssue[] = [];
  const finish: Decision = { action: 'finish', held, unavailable, deferred };
  const expand = (ids: Set<string>) => {
    for (const id of ids) for (const other of input.adjacent.get(id) ?? []) ids.add(other);
    return ids;
  };
  const withhold = (ids: Iterable<string>) => {
    for (const id of expand(new Set(ids))) {
      held.add(id);
      unavailable.add(id);
    }
  };
  withhold(unavailable);
  expand(held);
  const defer = (ids: readonly string[], reason: PropertyIssue['reason']) => {
    const added = ids.filter(id => !held.has(id));
    if (!added.length) return;
    deferred.push({ ids: added, reason });
    for (const id of added) held.add(id);
    expand(held);
  };
  const scoped = <T>(id: string, work: () => T) => optional(work, () => withhold([id]));
  const missing = () => withhold([...changedPorts, ...demandIds, ...supplyIds,
    ...(prior?.demands.keys() ?? []), ...(prior?.supplies.keys() ?? [])]);
  let mode = optional(() => overlay(rebuilt, changedPorts.length > 0, !!prior), missing);
  if (mode === Overlay.Stop) {
    // A model may rebuild its ports once. A second request quarantines
    // its component only. Unrelated accounts still need their own check.
    deferred.push({ ids: [...changedPorts], reason: 'ports' });
    withhold(changedPorts);
    mode = optional(() => overlay(rebuilt, false, !!prior), missing);
  }
  if (mode === Overlay.Rebuild) return { ...finish, action: 'rebuild' };
  if (mode !== Overlay.Seed && mode !== Overlay.Replay) return finish;
  const previous = mode === Overlay.Replay ? prior : undefined;

  const termsById = new Map<string, PropertyTerm[]>();
  for (const term of input.terms) {
    const group = termsById.get(term.account);
    if (group) group.push(term);
    else termsById.set(term.account, [term]);
  }
  function ledger(id: string, selected?: Ids): Ledger {
    const terms = (termsById.get(id) ?? []).filter(t => !selected || selected.has(t.edge));
    const expected = selected ?? input.expectedEdges.get(id);
    const matched = new Set(terms.map(t => t.edge));
    const covered = expected ? [...expected].filter(edge => matched.has(edge)).length : 0;
    const net = scoped(id, () => {
      const values = ledgerValues(!!selected, !!previous, unavailable.has(id), conflictVariables.get(id),
        expected?.size ?? 0, covered, terms);
      return values && heatNet(values, !!selected, tolerance);
    });
    if (!net?.[0]) return { kind: 'incomplete', eligible: terms.some(t => t.eligible) };
    return { kind: 'complete', amount: net[1], active: net[0] === 2 };
  }
  const rows = new Map<string, Ledger>();
  for (const id of new Set([...demandIds, ...(previous?.demands.keys() ?? [])])) rows.set(id, ledger(id));
  const routes = new Map<string, Account>();
  for (const [id, row] of rows) {
    const route = scoped(id, () => demand(!!previous?.demands.has(id), demandIds.has(id),
      row.kind === 'incomplete' && row.eligible, row.kind === 'complete', row.kind === 'complete' && row.active));
    if (route !== undefined) routes.set(id, route);
  }

  const demands = new Map<string, number>(), supplies = new Map<string, number>();
  const selected = new Map<string, Ids>();
  const missingSupplies: string[] = [];
  function readSupplies() {
    const sources = previous?.supplyTermEdgeIds ?? new Map([...supplyIds].flatMap(id => {
      const edges = input.sourceEdges.get(id);
      return edges?.size ? [[id, new Set(edges)] as const] : [];
    }));
    for (const [id, edges] of sources) {
      const covered = routes.get(id) === Account.Active;
      // A replayed demand for this whole account supersedes the old supply.
      const row = previous && covered ? undefined : ledger(id, edges);
      const route = scoped(id, () => supply(!!previous, covered, row?.kind === 'complete',
        row?.kind === 'complete' && row.active, conflictVariables.has(id), row?.kind === 'incomplete' && row.eligible));
      if (route === Account.Partial) missingSupplies.push(id);
      if (previous || route === Account.Active) selected.set(id, edges);
      if ((route === Account.Active || route === Account.Zero) && row?.kind === 'complete') supplies.set(id, row.amount);
    }
  }
  if (!previous) readSupplies();
  for (const entry of previous?.deferred ?? []) {
    if (entry.ids.every(id => input.earlierRefusals?.has(id))) deferred.push(entry);
    else defer(entry.ids, entry.reason);
  }
  defer([...demandIds].filter(id => routes.get(id) === Account.Partial), previous ? 'replay-demand' : 'partial-demand');
  const order = new Set([...(previous?.demands.keys() ?? []), ...demandIds]);
  defer([...order].filter(id => routes.get(id) === Account.Lost), 'lost-demand');
  for (const id of order) {
    const route = routes.get(id), row = rows.get(id);
    if ((route === Account.Active || route === Account.Zero) && row?.kind === 'complete') demands.set(id, row.amount);
  }
  if (previous) readSupplies();
  defer(missingSupplies, previous ? 'lost-supply' : 'partial-supply');

  const changed = new Set<string>();
  const prune = () => {
    for (const id of held) {
      demands.delete(id);
      supplies.delete(id);
      selected.delete(id);
      changed.delete(id);
    }
  };
  prune();
  if (previous) {
    const compare = (old: ReadonlyMap<string, number>, updated: ReadonlyMap<string, number>) => {
      for (const id of new Set([...old.keys(), ...updated.keys()])) {
        if (!held.has(id) && scoped(id, () => heatChanged(old.get(id) ?? 0, updated.get(id) ?? 0, tolerance))) changed.add(id);
      }
    };
    compare(previous.demands, demands);
    compare(previous.supplies, supplies);
    // A refused later comparison can invalidate a previously visited row.
    prune();
  } else {
    for (const id of demands.keys()) changed.add(id);
    for (const id of supplies.keys()) changed.add(id);
    if (!changed.size) return finish;
  }
  const command = optional(() => nextFeedback(changed.size > 0, previous?.iteration ?? 0, limit),
    () => withhold([...(previous?.demands.keys() ?? []), ...demands.keys(),
      ...(previous?.supplies.keys() ?? []), ...supplies.keys()]));
  if (command?.[0] === Heat.Hold) defer([...changed], 'iteration-limit');
  if (command?.[0] !== Heat.Repeat) return finish;
  return { ...finish, action: 'repeat',
    next: { iteration: command[1], demands, supplies, supplyTermEdgeIds: selected, deferred } };
}

/** Models translate the current solution into property observations and can
 * rebuild their own ports. Only the engine can authorize a further pass.
 * A new port layout discards all measurements from the previous layout. */
export function runPropertyModel<State, Result>(
  initial: State,
  evaluate: (state: State, pass: PropertyPass) => { value: Result } | { next: State },
  maxIterations = 2,
): Result {
  if (!Number.isInteger(maxIterations) || maxIterations < 0 || maxIterations > 0xffff_ffff)
    throw new TypeError('Invalid property iteration budget');
  let state = initial, rebuilt = false, prior: Pending | undefined;
  for (;;) {
    let decision: Decision | undefined;
    let active = true, consumed = false;
    const pass: PropertyPass = {
      rebuilt, iteration: prior?.iteration ?? 0,
      feedback: prior && {
        demands: new Map(prior.demands), supplies: new Map(prior.supplies),
        supplyTermEdgeIds: structuredClone(prior.supplyTermEdgeIds),
      },
      settle(observations) {
        if (!active || consumed) throw new Error('Property pass already consumed');
        consumed = true;
        decision = plan(structuredClone(observations), rebuilt, prior, maxIterations);
        const { action, held, unavailable, deferred } = decision;
        return { action, held, unavailable, deferred: structuredClone(deferred) };
      },
    };
    let reply;
    try { reply = evaluate(state, pass); }
    finally { active = false; }
    if (consumed && !decision) throw new Error('Failed property settlement');
    if (!reply || typeof reply !== 'object' || ('next' in reply) === ('value' in reply))
      throw new TypeError('Expected a single property response');
    if ('value' in reply) {
      if (decision && decision.action !== 'finish') throw new Error('Unfinished property pass');
      return reply.value;
    }
    if (!decision || decision.action === 'finish' || !('next' in reply)) throw new Error('Unexpected property retry');
    if (decision.action === 'rebuild') {
      if (rebuilt) throw new Error('Repeated property rebuild');
      rebuilt = true;
      prior = undefined;
    } else {
      if (!decision.next || decision.next.iteration <= (prior?.iteration ?? 0) || decision.next.iteration > maxIterations)
        throw new Error('Invalid property progress');
      prior = decision.next;
    }
    state = reply.next;
  }
}
