import { activation, commit } from './rt/cutcontrol';
import {
  causalAllowance, causalDispatch, causalOutcome, causalPermits, causalRevise, causalSnapshot,
} from './rt/causal';
import { legacyCalculation } from './rt/execution';

/** A planning edge does not replace the original material conservation graph. */
export interface BreakpointPlanningGroup {
  id: string;
  regionId: string;
  recipients: readonly { regionId: string }[];
}

export interface BreakpointSupplyPlanningOptions<
  G extends BreakpointPlanningGroup,
  T extends G & { target: number },
> {
  groups: readonly G[];
  rootRegionIds: ReadonlySet<string>;
  probe: (groups: readonly G[], activeTargets: readonly T[]) => {
    targets: readonly T[];
    failedGroupIds?: readonly string[];
  };
  /** Fixed consumption still counts in allocations, but cannot grow a return loop. */
  isVariableRecipient?: (group: G, recipient: G['recipients'][number]) => boolean;
  /** Only certified constant caps may keep earlier evidence after an identical probe. */
  isCertainTarget?: (target: T) => boolean;
  /** Include every objective field; certified exact amounts may replace their display double, never approximate equality. */
  targetSignature?: (target: T) => string;
  /** Bounds solver calls, including reprobes after a later independent input. */
  maxProbeCalls?: number;
}

export interface BreakpointSupplyPlanningResult<T> {
  targets: T[];
  failedGroupIds: string[];
  pendingGroupIds: string[];
  probeCalls: number;
  complete: boolean;
  /** Monotone group ancestry, including the group itself; never persisted to the canvas. */
  provenance: ReadonlyMap<string, ReadonlySet<string>>;
}

const compareId = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

/**
 * Discover supply caps from original roots and already certified incoming caps.
 * A changed independent input revisits its recipients, so a short path cannot
 * freeze a join before a longer path arrives. Each probe sees only its incoming
 * causal cone, not unrelated targets elsewhere in the shared physical graph.
 * Return targets cannot activate an ancestor's variable consumption. Merely
 * excluding them during a re-probe would still let the final joint optimization
 * amplify that ancestor using its own earlier output.
 */
export function planBreakpointSupplies<
  G extends BreakpointPlanningGroup,
  T extends G & { target: number },
>(options: BreakpointSupplyPlanningOptions<G, T>): BreakpointSupplyPlanningResult<T> {
  const groups = [...options.groups].sort((left, right) => compareId(left.id, right.id));
  const groupById = new Map(groups.map((group) => [group.id, group]));
  if (groupById.size !== groups.length) throw new Error('Breakpoint planning group ids must be unique');
  const predicate = options.isVariableRecipient;
  const isVariable = predicate ?? (() => true);
  const signatureOf = options.targetSignature ?? ((target: T) => JSON.stringify(target));
  const requestedProbeCalls = options.maxProbeCalls ?? 64;
  const maxProbeCalls = Math.max(0, Math.floor(Number.isFinite(requestedProbeCalls) ? requestedProbeCalls : 64));
  type State = {
    target?: T;
    signature?: string;
    probeTarget?: T;
    probeSignature?: string;
    provenance: Set<string>;
    revision: number;
    inputSignature?: string;
    failed: boolean;
  };
  const state = new Map<string, State>(groups.map((group) => [group.id, {
    provenance: new Set([group.id]), revision: 0, failed: false,
  }]));
  type Context = { group: G; activeIds: string[]; signature: string; root: boolean; variable: boolean };
  let probeCalls = 0;
  let pendingGroupIds: string[] = [];

  // The return guard follows every ancestor, including a group that has
  // since lost its cap. The probe itself only follows live targets.
  const trace = (snapshot: ReadonlyMap<string, State>, seeds: Iterable<string>, targetsOnly: boolean) => {
    const seen = new Set<string>();
    const queue = [...seeds];
    for (let i = 0; i < queue.length; i++) {
      const id = queue[i];
      if (seen.has(id)) continue;
      const entry = snapshot.get(id);
      if (!entry || (targetsOnly && !entry.target)) continue;
      seen.add(id);
      for (const parent of entry.provenance) if (!seen.has(parent)) queue.push(parent);
    }
    return [...seen];
  };

  const groupBatches = (ready: Context[]) => {
    const batches = new Map<string, Context[]>();
    for (const context of ready) {
      const batch = batches.get(context.signature) ?? [];
      batch.push(context);
      batches.set(context.signature, batch);
    }
    return [...batches.values()];
  };

  // All groups without incoming rows share one of two immutable receipts
  // throughout this plan. Do not enter Wasm once per disconnected group.
  const emptyRole: (number | undefined)[] = [];
  const contextOf = (
    group: G, snapshot: ReadonlyMap<string, State>, causal: ReturnType<typeof causalSnapshot>,
    selected: readonly string[] | undefined,
  ): Context => {
    const incoming: string[] = [];
    const inputs: number[] = [];
    const sources = selected ?? legacyCalculation('causal.sources', () => snapshot.keys());
    for (const id of sources) {
      // The reviewed source picker has already established a live route
      // to this region outside the return cone. With the default predicate
      // every such route is variable, even if its destination occurs twice.
      if (selected && !predicate) {
        incoming.push(id);
        inputs.push(1);
        continue;
      }
      const entry = snapshot.get(id)!;
      if (!entry.target) continue;
      const recipients = entry.target.recipients.filter((recipient) => recipient.regionId === group.regionId);
      if (!recipients.length) continue;
      // Follow current ancestry as well as the saved transitive set: a changed
      // ancestor must not bypass the return guard while descendants await a turn.
      if (!selected && legacyCalculation('causal.ancestry', () => {
        const ancestry = causal?.ancestry(id) ?? trace(snapshot, entry.provenance, false);
        return ancestry.some((ancestor) => groupById.get(ancestor)?.regionId === group.regionId);
      })) continue;
      incoming.push(id);
      inputs.push(Number(recipients.some((recipient) => isVariable(entry.target!, recipient))));
    }
    const root = options.rootRegionIds.has(group.regionId);
    const role = inputs.length ? activation(inputs, root)
      : (emptyRole[+root] ??= activation(inputs, root));
    if (!role) {
      return { group, activeIds: [], signature: 'inactive', root, variable: false };
    }
    const sorted = causal?.activeIds(incoming)
      ?? legacyCalculation('causal.activeIds', () => trace(snapshot, incoming, true).sort(compareId));
    return {
      group, activeIds: sorted, root, variable: role === 2,
      signature: JSON.stringify(sorted.map((id) => [id, snapshot.get(id)!.revision])),
    };
  };

  while (true) {
    // All probes in this round use one snapshot. Updating an early group cannot
    // silently decide the inputs of a later group merely by node/id order.
    const snapshot = new Map([...state].map(([id, entry]) => [id, { ...entry, provenance: new Set(entry.provenance) }]));
    const causal = causalSnapshot(snapshot);
    const select = causal?.sourcePicker(groupById, snapshot);
    // Two materials from the same region see the same live cone within
    // this snapshot only. Custom predicates still run in their original
    // per-group and per-recipient order, including their short circuits.
    const byRegion = new Map<string, Context>();
    const contexts = groups.map((group) => {
      const selected = select?.(group.regionId);
      if (!selected?.length || predicate) return contextOf(group, snapshot, causal, selected);
      const prior = byRegion.get(group.regionId);
      if (prior) return { ...prior, group };
      const context = contextOf(group, snapshot, causal, selected);
      byRegion.set(group.regionId, context);
      return context;
    });
    const exhausted = probeCalls >= maxProbeCalls;
    const round = causalDispatch(contexts, state, exhausted);
    let withdrewTarget = false;
    const ready: Context[] = [];
    for (let i = 0; i < contexts.length; i++) {
      const context = contexts[i];
      const entry = state.get(context.group.id)!;
      const action = round?.actions[i]
        ?? legacyCalculation('causal.action', () => entry.inputSignature === context.signature ? 'keep'
          : context.root || context.variable ? 'probe' : entry.target ? 'withdraw' : entry.failed ? 'retry' : 'clear');
      if (action === 'keep') continue;
      if (action === 'probe') ready.push(context);
      else {
        // An old cap without any independent input is no longer a source.
        if (!round && (action === 'withdraw' || action === 'retry')) withdrewTarget = true;
        if (action === 'withdraw') entry.revision++;
        entry.target = undefined;
        entry.signature = undefined;
        entry.probeTarget = undefined;
        entry.probeSignature = undefined;
        entry.failed = false;
        entry.inputSignature = context.signature;
      }
    }
    const schedule = round?.schedule
      ?? legacyCalculation('causal.schedule', () =>
        ready.length ? exhausted ? 'pending' : 'run' : withdrewTarget ? 'refresh' : 'done');
    if (schedule === 'done') break;
    if (schedule === 'refresh') continue;
    if (schedule === 'pending') {
      pendingGroupIds = ready.map((context) => context.group.id);
      break;
    }

    const batches = causal?.batches(ready) ?? legacyCalculation('causal.batches', () => groupBatches(ready));
    const allowance = causalAllowance(batches.length, probeCalls, maxProbeCalls)
      ?? legacyCalculation('causal.allowance', () => Math.min(batches.length, maxProbeCalls - probeCalls));
    for (let i = 0; i < allowance; i++) {
      const batch = batches[i];
      const activeTargets = batch[0].activeIds.map((id) => snapshot.get(id)!.target!);
      const result = options.probe(batch.map((context) => context.group), activeTargets);
      probeCalls++;
      const requested = new Set(batch.map((context) => context.group.id));
      const returned = new Map<string, T>();
      for (const target of result.targets) {
        if (!requested.has(target.id) || returned.has(target.id)) throw new Error('Invalid breakpoint probe target id');
        returned.set(target.id, target);
      }
      const failed = new Set(result.failedGroupIds ?? []);
      for (const context of batch) {
        const entry = state.get(context.group.id)!;
        const rawTarget = returned.get(context.group.id);
        const reported = failed.has(context.group.id);
        const amount = rawTarget ? rawTarget.target : 0;
        const outcome = causalOutcome(reported, !!rawTarget, amount)
          ?? legacyCalculation('causal.outcome', () =>
            reported || !Number.isFinite(amount) ? 'failed' : amount > 0 ? 'cap' : 'empty');
        const probeTarget = outcome === 'cap' ? rawTarget : undefined;
        const probeSignature = probeTarget ? signatureOf(probeTarget) : undefined;
        // A constant cap already certified without this extra input remains an
        // independent source if the complete probe result is exactly unchanged.
        // Adding the new input as an ancestor anyway would falsely turn two
        // independent fixed producers into each other's self-supply. Uncertain
        // caps and changed targets always keep the new causal dependencies.
        const priorCertain = !!(entry.probeTarget && probeTarget && options.isCertainTarget?.(entry.probeTarget));
        const nextCertain = priorCertain && !!options.isCertainTarget!(probeTarget!);
        const sameProbe = entry.probeSignature === probeSignature;
        const provenance = causal?.dependencies(entry.provenance, context.activeIds, priorCertain, nextCertain, sameProbe)
          ?? legacyCalculation('causal.dependencies', () => {
            const prior = new Set(entry.provenance);
            if (!(priorCertain && nextCertain && sameProbe)) {
              for (const id of context.activeIds) {
                for (const ancestor of snapshot.get(id)!.provenance) prior.add(ancestor);
              }
            }
            return prior;
          });
        const ancestorRegions = new Set([...provenance].map((id) => groupById.get(id)!.regionId));
        const recipients = probeTarget?.recipients.filter((recipient) => {
          const ancestor = ancestorRegions.has(recipient.regionId);
          // Keep the callback's original short circuit, even on a Wasm trap.
          const variable = ancestor && isVariable(probeTarget, recipient);
          return causalPermits(ancestor, variable)
            ?? legacyCalculation('causal.permits', () => !ancestor || !variable);
        });
        // Fixed recipients share the allocation if a variable one survives.
        // An evidence-only cap can still establish equality at the next probe.
        const decision = commit(outcome, !!recipients?.some(recipient => isVariable(probeTarget!, recipient)));
        const target = decision === 'publish' ? { ...probeTarget!, recipients: recipients! } : undefined;
        const signature = target ? signatureOf(target) : undefined;
        const same = signature === entry.signature;
        if (causalRevise(same, entry.provenance.size, provenance.size)
          ?? legacyCalculation('causal.revise', () => !same || provenance.size !== entry.provenance.size)) {
          entry.revision++;
        }
        entry.target = target;
        entry.signature = signature;
        entry.probeTarget = decision === 'evidence' || decision === 'publish' ? probeTarget : undefined;
        entry.probeSignature = probeSignature;
        entry.provenance = provenance;
        entry.inputSignature = context.signature;
        entry.failed = decision === 'failed';
      }
    }
  }

  const failedGroupIds = groups.filter((group) => state.get(group.id)!.failed).map((group) => group.id);
  return {
    targets: groups.flatMap((group) => state.get(group.id)!.target ? [state.get(group.id)!.target!] : []),
    failedGroupIds,
    pendingGroupIds,
    probeCalls,
    complete: failedGroupIds.length === 0 && pendingGroupIds.length === 0,
    provenance: new Map([...state].map(([id, entry]) => [id, new Set(entry.provenance)])),
  };
}
