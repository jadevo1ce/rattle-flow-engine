import { legacyCalculation, refuseLegacy } from './execution';
import { runtime } from './runtime';
import { wasm } from './outer.generated';

// The host owns object identities and callbacks. A reviewer observes the
// same scalar arguments and cannot see the first answer. Keep each heat
// export on its own lease so a failed heat pass cannot latch the LP path.
const rt = runtime('outer', wasm, 65536,
  'inverse_flow', 'inverse_rate', 'inverse_total', 'review_inverse_flow', 'review_inverse_rate', 'review_inverse_total',
  'inverse_duty', 'review_inverse_duty',
  'property_group', 'review_property_group', 'floor_leader', 'review_floor_leader',
  'overlay', 'demand', 'supply', 'flow_eligible', 'term_source', 'ledger_gate', 'meter_route', 'feedback', 'floor_row', 'floor_round', 'relay', 'propagate', 'rescan',
  'review_overlay', 'review_demand', 'review_supply', 'review_flow_eligible', 'review_term_source', 'review_ledger_gate', 'review_meter_route', 'review_feedback',
  'review_floor_row', 'review_floor_round', 'review_relay', 'review_propagate', 'review_rescan');
// Keep each isolated endpoint lazy, including its failure latch. The
// two lookups share a single reentrancy check on the parent instance.
function pairedThermal<T>(key: string, compare: (value: unknown, review: () => unknown) => T | undefined) {
  let writer: ReturnType<typeof rt.isolated>, reviewer: ReturnType<typeof rt.isolated>;
  type Call = Parameters<NonNullable<typeof writer>['call']>[0];
  return (issue: Call, review: Call) => {
    const mode = rt.failed ? 'recovery' : 'dedicated';
    if (mode === 'dedicated' && !rt.enabled) return;
    writer ??= rt.isolated(mode,key);
    reviewer ??= rt.isolated(mode,'review_' + key);
    return compare(writer?.call(issue), () => reviewer?.call(review));
  };
}
function thermal(key: string, max: number, name = key) {
  return pairedThermal(key, (value, review) => receipt(name,value,review(),max));
}
type InverseAmount = readonly [action: number, value: number];
const ownPair = (value: unknown): value is unknown[] =>
  Array.isArray(value) && value.length === 2 && Object.hasOwn(value, 0) && Object.hasOwn(value, 1);
function thermalAmount(key: string, max: number, name: string) {
  return pairedThermal<InverseAmount>(key, (answer, review) => {
    if (answer === undefined) return;
    if (!ownPair(answer)) return refuseLegacy('outer.' + name);
    // Snapshot before invoking the other endpoint. Object.is distinguishes
    // the two zeros and also preserves IEEE unordered arithmetic results.
    const action = answer[0], value = answer[1];
    const check = review();
    if (check === undefined) return;
    if (!word(action,max) || typeof value !== 'number' || !ownPair(check)
        || check[0] !== 8 + action || !Object.is(check[1],value) || !ownPair(answer)
        || !Object.is(answer[0],action) || !Object.is(answer[1],value))
      return refuseLegacy('outer.' + name);
    return [action,value];
  });
}
const onInverseFlow = thermal('inverse_flow',2,'inverseFlow');
const onInverseRate = thermalAmount('inverse_rate',3,'inverseRate');
const onInverseTotal = thermalAmount('inverse_total',1,'inverseTotal');
const onInverseDuty = thermalAmount('inverse_duty',3,'inverseDuty');
const onOverlay = thermal('overlay',3), onDemand = thermal('demand',4), onSupply = thermal('supply',3);
const onFlow = thermal('flow_eligible',2,'flowEligible');
const onTerm = thermal('term_source',2,'termSource'), onLedger = thermal('ledger_gate',1,'ledgerGate');
const onMeter = thermal('meter_route',3,'meterRoute');
const onGroup = thermal('property_group',3,'propertyGroup'), onLeader = thermal('floor_leader',1,'floorLeader');
const onFeedback = thermal('feedback',3), onFloorRow = thermal('floor_row',2,'floorRow');
const onFloorRound = thermal('floor_round',3,'floorRound'), onRelay = thermal('relay',1);
const onPropagate = thermal('propagate',2), onRescan = thermal('rescan',2);
const u32 = (x: number) => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff;
const word = (v: unknown, max: number): v is number =>
  typeof v === 'number' && Object.is(v, v | 0) && v >= 0 && v <= max;

// Codes 0..7 are decisions, 8..15 are their independent receipts.
// An unavailable endpoint can only use the comparison profile. An
// explicit disagreement is a protocol error in either profile.
function receipt(key: string, value: unknown, review: unknown, max: number) {
  if (value === undefined || review === undefined) return;
  if (!word(value, max) || review !== 8 + value) return refuseLegacy('outer.' + key);
  return value;
}

export function preferMixed(groups: number, shared: boolean, ready: boolean, cut: boolean) {
  if (!u32(groups)) return refuseLegacy('outer.groupCount');
  const args = [groups, +shared, +ready, +cut] as const;
  const decision = rt.call(({fn}) => receipt('preferMixed', fn.prefer_mixed(...args),
    fn.review_prefer_mixed(...args), 1));
  if (decision === undefined) return refuseLegacy('outer.preferMixed');
  return decision === 1;
}

export function searchStart(eligible: boolean, tracked: boolean, shared: boolean) {
  return rt.call(({fn}) => {
    const answer = fn.search_start(+eligible,+tracked,+shared);
    if (answer === undefined) return;
    if (!Array.isArray(answer) || answer.length !== 2) return refuseLegacy('outer.startReceipt');
    const mode = answer[0], copy = answer[1];
    const check = fn.review_search_start(+eligible,+tracked,+shared);
    if (check === undefined) return;
    if (!word(mode,2) || !word(copy,1) || copy !== +shared
        || !Array.isArray(check) || check.length !== 2 || check[0] !== 8 + mode || !Object.is(check[1],copy)
        || answer.length !== 2 || !Object.is(answer[0],mode) || !Object.is(answer[1],copy))
      return refuseLegacy('outer.startReceipt');
    return {mode, shared: copy === 1};
  }) ?? legacyCalculation('outer.searchStart', () => referenceStart(eligible,tracked,shared));
}

export enum Proposal { Ordinary = 1, Fix, Residual, Accept, Pending }
export function proposalRoute(stage: 0|1|2, phase: number, valid: boolean): Proposal {
  if (!u32(stage) || !u32(phase)) return refuseLegacy('outer.proposalPhase');
  const code = rt.call(({fn}) => receipt('proposalRoute',fn.proposal_route(stage,phase,+valid),
    fn.review_proposal_route(stage,phase,+valid),5))
    ?? legacyCalculation('outer.action', () => referenceProposal(stage,phase,valid));
  return code === 0 ? refuseLegacy('outer.proposalPhase') : code;
}

export function frontier(size: number) {
  if (!u32(size)) return refuseLegacy('outer.frontier');
  return rt.call(({fn}) => receipt('frontier',fn.frontier(size),fn.review_frontier(size),2))
    ?? legacyCalculation('outer.action', () => referenceFrontier(size));
}

export enum NodeRoute { Request = 1, Reuse, Reopen, Discard, Defer, Keep }
export function nodeRoute(sampled: boolean, cached: boolean, reopen: boolean,
  disposition?: 'discard'|'defer'|'retain'): NodeRoute {
  const conflict = disposition === 'discard', partial = disposition === 'defer';
  const present = !!disposition;
  const code = rt.call(({fn}) => receipt('nodeRoute',
    fn.node_route(+sampled,+cached,+reopen,+conflict,+partial,+present),
    fn.review_node_route(+sampled,+cached,+reopen,+conflict,+partial,+present),7))
    ?? legacyCalculation('outer.action', () => referenceNode(sampled,cached,reopen,disposition));
  return code === 7 ? refuseLegacy('outer.disposition') : code;
}

export enum Finish { Base, Refined, PartialBase, PartialRefined }
export function finishSearch(pending: boolean, refined: boolean): Finish {
  return rt.call(({fn}) => receipt('finishSearch',fn.finish_search(+pending,+refined),
    fn.review_finish_search(+pending,+refined),3))
    ?? legacyCalculation('outer.action', () => referenceFinish(pending,refined));
}

export enum Overlay { Stop, Seed, Replay, Rebuild }
export function overlay(inverse: boolean, derived: boolean, replay: boolean): Overlay {
  return onOverlay(
    ({fn}) => fn.overlay(+inverse,+derived,+replay),
    ({fn}) => fn.review_overlay(+inverse,+derived,+replay))
    ?? legacyCalculation('outer.action', () => referenceOverlay(inverse,derived,replay));
}

// A measured zero remains part of the change test. A missing record
// suspends its component and must never be converted to a measured zero.
export enum Account { Omit, Active, Zero, Partial, Lost }
export function demand(prior: boolean, driven: boolean, eligible: boolean,
  complete: boolean, active: boolean): Account {
  return onDemand(
    ({fn}) => fn.demand(+prior,+driven,+eligible,+complete,+active),
    ({fn}) => fn.review_demand(+prior,+driven,+eligible,+complete,+active))
    ?? legacyCalculation('outer.action', () => referenceDemand(prior,driven,eligible,complete,active));
}

export function supply(replay: boolean, covered: boolean, complete: boolean,
  active: boolean, conflict: boolean, eligible: boolean): Account {
  return onSupply(
    ({fn}) => fn.supply(+replay,+covered,+complete,+active,+conflict,+eligible),
    ({fn}) => fn.review_supply(+replay,+covered,+complete,+active,+conflict,+eligible))
    ?? legacyCalculation('outer.action', () => referenceSupply(replay,covered,complete,active,conflict,eligible));
}

export enum FlowEligibility { Absent, Zero, Positive }
export function flowEligible(determined: boolean, anchored: boolean, streams: boolean, linked: boolean,
  driven: boolean, value: number, eps: number): FlowEligibility {
  return onFlow(
    ({fn}) => fn.flow_eligible(+determined,+anchored,+streams,+linked,+driven,value,eps),
    ({fn}) => fn.review_flow_eligible(+determined,+anchored,+streams,+linked,+driven,value,eps))
    ?? legacyCalculation('outer.action', () => referenceFlowEligible(determined,anchored,streams,linked,driven,value,eps));
}

export enum InverseFlow { Missing, Output, Input }
export function inverseFlow(outKnown: boolean, inKnown: boolean,
  outgoing: number, incoming: number, eps: number): InverseFlow {
  return onInverseFlow(
    ({fn}) => fn.inverse_flow(+outKnown,+inKnown,outgoing,incoming,eps),
    ({fn}) => fn.review_inverse_flow(+outKnown,+inKnown,outgoing,incoming,eps))
    ?? legacyCalculation('outer.action', () => referenceInverseFlow(outKnown,inKnown,outgoing,incoming,eps));
}

export enum InverseSide { Missing, Preserve, Input, Output }
export function inverseRate(signed: number, flow: number, eps: number): InverseAmount {
  return onInverseRate(
    ({fn}) => fn.inverse_rate(signed,flow,eps),
    ({fn}) => fn.review_inverse_rate(signed,flow,eps))
    ?? legacyCalculation('outer.action', () => referenceInverseRate(signed,flow,eps));
}

export function inverseTotal(rate: number, flow: number, eps: number): InverseAmount {
  return onInverseTotal(
    ({fn}) => fn.inverse_total(rate,flow,eps),
    ({fn}) => fn.review_inverse_total(rate,flow,eps))
    ?? legacyCalculation('outer.action', () => referenceInverseTotal(rate,flow,eps));
}

export enum Duty { Hold, Accept, Recover, Replay }
export function inverseDutyStep(stage: 0 | 1 | 2, prior: number, residual: number): InverseAmount {
  if (!u32(stage) || stage > 2 || typeof prior !== 'number' || typeof residual !== 'number')
    return refuseLegacy('outer.dutyShape');
  return onInverseDuty(
    ({fn}) => fn.inverse_duty(stage,prior,residual),
    ({fn}) => fn.review_inverse_duty(stage,prior,residual))
    ?? legacyCalculation('outer.inverseDuty', () => referenceInverseDuty(stage,prior,residual));
}

type LedgerTerm = Readonly<{
  eligible: boolean; complete: boolean; unknowns: number; base: number; measured?: number;
}>;

export enum Meter { Joint, Accepted, Measure, Conflict }
export function meterRoute(fixed: boolean, projected: boolean, measured: boolean, balanced: boolean): Meter {
  if ([fixed, projected, measured, balanced].some(value => typeof value !== 'boolean'))
    return refuseLegacy('outer.meterShape');
  return onMeter(
    ({fn}) => fn.meter_route(+fixed,+projected,+measured,+balanced),
    ({fn}) => fn.review_meter_route(+fixed,+projected,+measured,+balanced))
    ?? legacyCalculation('outer.action', () => referenceMeterRoute(fixed, projected, measured, balanced));
}

export enum PropertyRoute { Joint, Accepted, Missing, Conflict }
export function propertyGroup(missing: boolean, conflict: boolean, joint: boolean): PropertyRoute {
  return onGroup(
    ({fn}) => fn.property_group(+missing,+conflict,+joint),
    ({fn}) => fn.review_property_group(+missing,+conflict,+joint))
    ?? legacyCalculation('outer.propertyGroup', () => missing ? PropertyRoute.Missing
      : conflict ? PropertyRoute.Conflict : joint ? PropertyRoute.Joint : PropertyRoute.Accepted);
}

export function floorLeader(present: boolean, fixed: boolean, candidateFixed: boolean): boolean {
  const choice = onLeader(
    ({fn}) => fn.floor_leader(+present,+fixed,+candidateFixed),
    ({fn}) => fn.review_floor_leader(+present,+fixed,+candidateFixed));
  return choice === undefined ? legacyCalculation('outer.floorLeader', () => !present || (fixed && !candidateFixed))
    : choice === 1;
}

// A phase change can contribute several terms to one physical heat edge.
// Check both the edge cover and every formula before solving an equation.
// A missing contribution is not a measured zero.
export function heatEquationReady(expectedEdges: ReadonlySet<string>, rows: readonly {
  edgeId: string; formulaComplete: boolean;
}[]) {
  const covered = new Set<string>();
  let accepted = 0;
  const expected = expectedEdges.size, count = rows.length;
  if (!u32(expected) || !u32(count)) return refuseLegacy('outer.heatRowShape');
  for (const {edgeId,formulaComplete} of rows) {
    if (formulaComplete && expectedEdges.has(edgeId)) {
      covered.add(edgeId);
      accepted++;
    }
  }
  return ledgerGate(false, false, false, false, 0, expected, covered.size, count, accepted) === 1;
}

function ledgerGate(supply: boolean, replay: boolean, unavailable: boolean, conflict: boolean,
    variables: number, expected: number, covered: number, count: number, accepted: number) {
  return onLedger(
    ({fn}) => fn.ledger_gate(+supply,+replay,+unavailable,+conflict,variables,expected,covered,count,accepted),
    ({fn}) => fn.review_ledger_gate(+supply,+replay,+unavailable,+conflict,variables,expected,covered,count,accepted))
    ?? legacyCalculation('outer.action', () =>
      referenceLedgerGate(supply,replay,unavailable,conflict,variables,expected,covered,count,accepted));
}

// Keep a snapshot across both independent channels. Distinct covered edges
// and individual terms have separate counts since one edge can contribute
// several terms. An absent ledger is different from a measured zero.
export function ledgerValues(supply: boolean, replay: boolean, unavailable: boolean,
  conflictVariables: number | undefined, expected: number, covered: number,
  terms: readonly LedgerTerm[]): number[] | undefined {
  const conflict = conflictVariables !== undefined, variables = conflictVariables ?? 0;
  if (!u32(variables) || !u32(expected) || !u32(covered) || !u32(terms.length))
    return refuseLegacy('outer.ledgerShape');
  const rows = terms.map(({eligible,complete,unknowns,base,measured}) =>
    ({eligible,complete,unknowns,base,measured}));
  const values: number[] = [];
  for (const {eligible,complete,unknowns,base,measured} of rows) {
    if (!u32(unknowns) || typeof base !== 'number' || (measured !== undefined && typeof measured !== 'number'))
      return refuseLegacy('outer.termShape');
    const present = measured !== undefined;
    const source = onTerm(
      ({fn}) => fn.term_source(+supply,+eligible,+complete,+present,unknowns,base),
      ({fn}) => fn.review_term_source(+supply,+eligible,+complete,+present,unknowns,base))
      ?? legacyCalculation('outer.action', () => referenceTermSource(supply,eligible,complete,present,unknowns,base));
    if (source === 1) {
      if (!present) return refuseLegacy('outer.termMissing');
      values.push(measured);
    } else if (source === 2) values.push(base);
  }
  const count = rows.length, accepted = values.length;
  const gate = ledgerGate(supply, replay, unavailable, conflict, variables, expected, covered, count, accepted);
  return gate === 1 ? values : undefined;
}

export enum Heat { Stable, Repeat, Hold }
export function feedback(dirty: boolean, used: number, limit: number, command: readonly [number,number]): Heat {
  if (typeof dirty !== 'boolean' || !ownPair(command)) return refuseLegacy('outer.heatCommand');
  const action = command[0], next = command[1];
  if (!u32(used) || !u32(limit) || !u32(action) || !u32(next)) return refuseLegacy('outer.heatCommand');
  const code = onFeedback(
    ({fn}) => fn.feedback(+dirty,used,limit,action,next),
    ({fn}) => fn.review_feedback(+dirty,used,limit,action,next))
    ?? legacyCalculation('outer.action', () => referenceFeedback(dirty,used,limit,action,next));
  return code === 3 ? refuseLegacy('outer.heatCommand') : code;
}

export enum Floor { Wait, Equation, Minimum }
export function floorRow(mode: 'pending'|'capped'|'forward'|'inverse'|'conflict', above: boolean): Floor {
  const wait = mode === 'pending' || mode === 'capped', inverse = mode === 'inverse', forward = mode === 'forward';
  return onFloorRow(
    ({fn}) => fn.floor_row(+wait,+inverse,+forward,+above),
    ({fn}) => fn.review_floor_row(+wait,+inverse,+forward,+above))
    ?? legacyCalculation('outer.action', () => referenceFloorRow(wait,inverse,forward,above));
}

export enum Round { Stop, Rescan, Last }
export function floorRound(before: number, left: number, changed: boolean): Round {
  if (!u32(before) || !u32(left)) return refuseLegacy('outer.floorProgress');
  const code = onFloorRound(
    ({fn}) => fn.floor_round(before,left,+changed),
    ({fn}) => fn.review_floor_round(before,left,+changed))
    ?? legacyCalculation('outer.action', () => referenceFloorRound(before,left,changed));
  return code === 3 ? refuseLegacy('outer.floorProgress') : code;
}

export function relay(total: number, known: number) {
  if (!u32(total) || !u32(known)) return refuseLegacy('outer.relay');
  return (onRelay(
    ({fn}) => fn.relay(total,known),
    ({fn}) => fn.review_relay(total,known))
    ?? legacyCalculation('outer.action', () => referenceRelay(total,known))) === 1;
}

export function propagate(source: boolean, sink: boolean) {
  return onPropagate(
    ({fn}) => fn.propagate(+source,+sink),
    ({fn}) => fn.review_propagate(+source,+sink))
    ?? legacyCalculation('outer.action', () => referencePropagate(source,sink));
}

export function rescan(before: number, after: number) {
  if (!u32(before) || !u32(after)) return refuseLegacy('outer.shrank');
  const code = onRescan(
    ({fn}) => fn.rescan(before,after),
    ({fn}) => fn.review_rescan(before,after))
    ?? legacyCalculation('outer.action', () => referenceRescan(before,after));
  return code === 2 ? refuseLegacy('outer.shrank') : code === 1;
}

// Comparison profile only. Each call site passes its own reference
// through legacyCalculation, so strict bundles eliminate these rules.
function referenceStart(eligible: boolean, tracked: boolean, shared: boolean) {
  return {mode: eligible ? tracked ? 2 : 1 : 0, shared};
}
function referenceProposal(stage: number, phase: number, valid: boolean) {
  return stage === 0 ? phase === 1 && valid ? 2 : 1
    : stage === 1 ? phase === 2 && valid ? 3 : 1 : phase === 4 ? 4 : phase === 3 ? 5 : 0;
}
function referenceFrontier(size: number) {
  return size === 0 ? 0 : size <= 3 ? 1 : 2;
}
function referenceNode(sampled: boolean, cached: boolean, reopen: boolean, disposition?: string) {
  if (sampled && !reopen && !disposition) return 7;
  return sampled ? reopen ? 3 : disposition === 'discard' ? 4 : disposition === 'defer' ? 5 : 6 : cached ? 2 : 1;
}
function referenceFinish(pending: boolean, refined: boolean) {
  return 2 * +pending + +refined;
}
function referenceOverlay(inverse: boolean, derived: boolean, replay: boolean) {
  return derived ? inverse ? 0 : 3 : replay ? 2 : 1;
}
function referenceDemand(prior: boolean, driven: boolean, eligible: boolean, complete: boolean, active: boolean) {
  return complete ? active && (prior || driven) ? 1 : prior ? 2 : 0 : driven && eligible ? 3 : prior ? 4 : 0;
}
function referenceSupply(replay: boolean, covered: boolean, complete: boolean,
  active: boolean, conflict: boolean, eligible: boolean) {
  return covered && (replay || complete) ? 0 : complete ? active ? 1 : replay ? 2 : 0
    : replay || (!conflict && eligible) ? 3 : 0;
}
function referenceInverseFlow(outKnown: boolean, inKnown: boolean, outgoing: number, incoming: number, eps: number) {
  return outKnown && outgoing > eps ? 1 : inKnown && incoming > eps ? 2 : 0;
}
function referenceInverseRate(signed: number, flow: number, eps: number): InverseAmount {
  return flow <= eps ? [0,0] : [signed < -eps ? 2 : signed > eps ? 3 : 1, signed / flow];
}
function referenceInverseTotal(rate: number, flow: number, eps: number): InverseAmount {
  return flow > eps ? [1,rate * flow] : [0,0];
}
function referenceInverseDuty(stage: number, prior: number, residual: number): InverseAmount {
  if (!Number.isFinite(prior) || !Number.isFinite(residual)) return [Duty.Hold,0];
  if (stage === 1) return prior === 0 ? [Duty.Hold,0] : [Duty.Replay,-residual];
  if (residual === 0) return [Duty.Accept,prior];
  return stage === 0 ? [Duty.Recover,residual] : [Duty.Hold,0];
}
function referenceFlowEligible(determined: boolean, anchored: boolean, streams: boolean, linked: boolean,
  driven: boolean, value: number, eps: number) {
  if (!determined) return 0;
  return value > eps ? 2 : +(value >= -eps && (anchored || (streams && linked && driven)));
}
function referenceTermSource(supply: boolean, eligible: boolean, complete: boolean,
  measured: boolean, unknowns: number, base: number) {
  if (!eligible || !complete) return 0;
  return measured ? 1 : supply && unknowns === 0 && Number.isFinite(base) ? 2 : 0;
}
function referenceMeterRoute(fixed: boolean, projected: boolean, measured: boolean, balanced: boolean) {
  if (!fixed) return Meter.Joint;
  if (projected) return Meter.Accepted;
  return !measured ? Meter.Measure : balanced ? Meter.Accepted : Meter.Conflict;
}
function referenceLedgerGate(supply: boolean, replay: boolean, unavailable: boolean, conflict: boolean,
  variables: number, expected: number, covered: number, terms: number, accepted: number) {
  return +((!supply || !unavailable) && (!conflict || (supply && !replay && !variables))
    && expected > 0 && expected === covered && terms > 0 && terms === accepted);
}
function referenceFeedback(dirty: boolean, used: number, limit: number, action: number, next: number) {
  return next !== used + +(action === Heat.Repeat) || action !== (!dirty ? 0 : used < limit ? 1 : 2) ? 3 : action;
}
function referenceFloorRow(wait: boolean, inverse: boolean, forward: boolean, above: boolean) {
  return wait ? 0 : inverse || forward && above ? 1 : 2;
}
function referenceFloorRound(before: number, left: number, changed: boolean) {
  if (left > before || (changed && left === before)) return 3;
  return !changed ? 0 : left ? 1 : 2;
}
function referenceRelay(total: number, known: number) {
  return +(total > 0 && total === known);
}
function referencePropagate(source: boolean, sink: boolean) {
  return source === sink ? 0 : source ? 1 : 2;
}
function referenceRescan(before: number, after: number) {
  return after < before ? 2 : +(after > before);
}
