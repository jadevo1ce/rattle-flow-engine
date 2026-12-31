import { wasm } from './componentplan.generated';
import { legacyCalculation, rattleOnly, refuseLegacy } from './execution';
import { runtime } from './runtime';

const rt = runtime('componentplan', wasm);
const natural = (x: number) => Number.isSafeInteger(x) && x >= 0;
const word = (x: unknown): x is number => typeof x === 'number' && Object.is(x, x >>> 0);
const amount = (x: unknown): x is bigint => typeof x === 'bigint' && x >= 0n && x <= 9007199254740991n;
const budgetKind = { finish: 0, proof: 1, diagnosis: 2, limits: 3, account: 4 } as const;
const flagKind = { store: 0, entry: 1, group: 2, status: 3, blocked: 4 } as const;
type Action = 'route' | keyof typeof budgetKind;
type Flag = keyof typeof flagKind;
type Publication = 'source' | 'overlay' | 'detail';
type Decision = readonly [action: number, remaining: number, other: number];
type Entry = {
  policy: number;
  wide?: boolean;
  allowance: number;
  integerBudgetCost: number;
  fallbackBudgetCost: number;
};

function invalid(name: Action | Flag | Publication | 'summary' | 'release'): never {
  throw new Error('component_' + name);
}

// Compare the entire packet against an independent Rattle review of the
// original facts. Never round the u64 balances before checking equality.
function decision(name: Action, first: number, second: number, counts: number[]): Decision | undefined {
  if (!rt.enabled || !word(first) || !word(second) || !counts.every(natural)) return;
  return rt.call<Decision>(({ fn }) => {
    const [a, b = 0n, c = 0n, d, e] = counts.map(BigInt);
    const raw = name === 'route' ? fn.component_route(first, second, a, b, c, d, e)
      : name === 'finish' ? fn.component_finish(first, second, a, b)
      : name === 'diagnosis' ? fn.diagnosis(first, second, a, b)
      : name === 'proof' ? fn.component_proof(first, second, a, b)
      : name === 'limits' ? fn.component_limits(a)
      : fn.component_account(a, b, c);
    if (!Array.isArray(raw) || raw.length !== 3) invalid(name);
    const [action, balance, value] = raw;
    const review = name === 'route' ? fn.review_component_route(first, second, a, b, c, d, e)
      : fn.review_component_budget(budgetKind[name], first, second, a, b, c);
    if (!word(action) || !amount(balance) || !amount(value)
      || !Array.isArray(review) || review.length !== 3 || !Object.is(action, review[0])
      || balance !== review[1] || value !== review[2]) invalid(name);
    return [action, Number(balance), Number(value)];
  });
}

function flag(name: Flag, a: number, b: number, c: number, d = 0) {
  if (!rt.enabled || !word(a) || !word(b) || !word(c) || !word(d)) return;
  return rt.call(({ fn }) => {
    const raw = name === 'store' ? fn.component_store(a, b, c, d)
      : name === 'entry' ? fn.component_entry(a, b, c)
      : name === 'group' ? fn.group_fold(a, b, c)
      : name === 'blocked' ? fn.group_blocked(a, b, c, d)
      : fn.component_status(a, b, c);
    if (!word(raw) || !Object.is(raw, fn.review_component_flag(flagKind[name], a, b, c, d))) invalid(name);
    return raw;
  });
}

// Both budgets must leave every price reuse, branch history and scratch
// depth guard on the same side. A disagreement never grants a cache hit.
export function wideReplay(original: number, current: number, charge: number) {
  if (!rattleOnly || ![original, current, charge].every(natural)) return false;
  return rt.call(({ fn }) => {
    const args = [BigInt(original), BigInt(current), BigInt(charge)] as const;
    const ok = fn.wide_window(...args);
    if ((ok !== 0 && ok !== 1) || !Object.is(ok, fn.review_wide_window(...args))) return false;
    return ok === 1;
  }) === true;
}

export const componentAction = { skip: 1, solve: 2, replay: 3 } as const;
export function componentRoute(skip: boolean, nodes: number, probes: number, cached?: Entry): Decision {
  let policy = cached?.policy ?? 0;
  const cost = cached?.integerBudgetCost ?? 0;
  const extra = cached?.fallbackBudgetCost ?? 0;
  const allowance = cached?.allowance ?? 0;
  if (!skip && cached?.wide && policy === 3 && allowance !== nodes && wideReplay(allowance, nodes, cost)) {
    policy = 1;
  }
  return decision('route', +skip, policy, [nodes, probes, cost, extra, allowance])
    ?? legacyCalculation('component_route', (): Decision => {
      if (skip) return [1, nodes, probes];
      const allowed = policy === 1 || (policy === 2 && cost < nodes) || (policy === 3 && nodes === allowance);
      return allowed && cost <= nodes && extra <= probes
        ? [3, nodes - cost, probes - extra] : [2, nodes, probes];
    });
}

export const componentResult = { publish: 1, refuse: 2, interrupt: 3 } as const;
export const componentStatus = { complete: 0, refused: 1, budget: 2, unknown: 3 } as const;
export function componentSearchStatus(present: boolean, complete: boolean, limited: boolean): number {
  if (!rattleOnly) return !present || complete ? 0 : limited ? 2 : 1;
  return flag('status', +present, +complete, +limited) ?? refuseLegacy('component_status');
}

export function componentFinish(status: number, active: boolean, nodes: number, explored: number): Decision {
  return decision('finish', status, +active, [nodes, explored]) ?? legacyCalculation('component_finish', (): Decision => {
    const used = status < 2 ? Math.min(nodes, Math.max(0, explored)) : status === 2 || !active ? 0 : nodes;
    return [status === 0 ? 1 : status === 2 ? 3 : 2, nodes - used, used];
  });
}

// The standalone API must still return an unavailable envelope when the
// accounting module itself is unavailable. No result or new work may use it.
export function componentAbort(active: boolean, nodes: number): Decision {
  return decision('finish', componentStatus.unknown, +active, [nodes, 0])
    ?? (active ? [componentResult.refuse, 0, nodes] : [componentResult.refuse, nodes, 0]);
}

export function componentProof(matches: boolean, thermal: boolean, nodes: number, cost: number): Decision {
  return decision('proof', +matches, +thermal, [nodes, cost]) ?? legacyCalculation('component_proof', (): Decision => {
    if (matches && cost <= nodes) return [3, nodes - cost, cost];
    return [thermal || nodes === 0 ? 1 : 2, nodes, 0];
  });
}

export const componentPolicy = { discard: 0, ordinary: 1, reserve: 2, exact: 3 } as const;
export function componentStore(diagnostics: boolean, verified: boolean, reserve: boolean, same: boolean): number {
  return flag('store', +diagnostics, +verified, +reserve, +same)
    ?? legacyCalculation('component_store', () => !diagnostics || !verified ? 0 : same ? 3 : reserve ? 2 : 1);
}

// The overlay gets its own turn only if every material belongs to it.
export function componentEntry(drivers: number, materials: number, side: boolean) {
  if (!rattleOnly) return !drivers && !!materials && side ? 1 : 2;
  return flag('entry', drivers, materials, +side) ?? refuseLegacy('component_entry');
}

// A locally incomplete result can carry individually checked quantities.
// If its group acquired another member, those quantities cannot clear
// the independent obligations of that member.
export function groupBlocked(refused: boolean, partial: boolean, peer: boolean, side: boolean): boolean {
  if (!rattleOnly) return refused || (partial && (peer || side));
  const result = flag('blocked', +refused, +partial, +peer, +side);
  if (result === 0 || result === 1) return result === 1;
  return refuseLegacy('group_blocked');
}

// These gates use the original facts on both paths. In particular the
// reviewer never receives a masking decision made by the primary call.
type PublicationArgs =
  | [name: 'source', args: [number, number, number]]
  | [name: 'overlay', args: [number, number, number]]
  | [name: 'detail', args: [number, number, number, number, number]];

function publication(...[name, args]: PublicationArgs): boolean {
  if (!args.every(word)) return refuseLegacy('group_' + name);
  return rt.call(({ fn }) => {
    const raw = name === 'source' ? fn.group_source(...args)
      : name === 'overlay' ? fn.group_overlay(...args) : fn.group_detail(...args);
    const review = name === 'source' ? fn.review_group_source(...args)
      : name === 'overlay' ? fn.review_group_overlay(...args) : fn.review_group_detail(...args);
    if (!word(raw) || raw > 1 || !Object.is(raw, review)) invalid(name);
    return raw === 1;
  }) ?? refuseLegacy('group_' + name);
}

export function groupSource(refused: boolean, missing: boolean, breakpoint: boolean): boolean {
  if (!rattleOnly) return refused || missing || breakpoint;
  return publication('source', [+refused, +missing, +breakpoint]);
}

export function groupOverlay(required: boolean, verified: boolean, linked: boolean): boolean {
  if (!rattleOnly) return false;
  return publication('overlay', [+required, +verified, +linked]);
}

export function groupDetail(state: number, hidden: boolean, partial: boolean,
  determined: boolean, pending: boolean): boolean {
  if (!rattleOnly) return state === 2 && !hidden && partial && !determined && pending;
  if (!word(state) || state > 3) return refuseLegacy('group_detail');
  return publication('detail', [state, +hidden, +partial, +determined, +pending]);
}

// Fold separately proved conflicts (bit 0) and missing receipts (bit 1)
// into a single publication decision. Neither fact cancels the other.
export function groupFold(state: number, conflict: boolean, refused: boolean) {
  if (!rattleOnly) return state | +conflict | (+refused << 1);
  if (!natural(state) || state > 3) return refuseLegacy('group_fold');
  const status = flag('group', state, +conflict, +refused);
  // A malformed status must not be interpreted as a source event.
  if (status === undefined || status > 3) return refuseLegacy('group_fold');
  return status;
}

// Each linear member contributes its own checked status (0..3). Other
// evidence is attached to the publication group, even without an LP row.
export const groupEvent = { source: 4, overlay: 5, deferred: 6 } as const;
type Release = readonly [state: number, hidden: number];

export function groupRelease(events: readonly number[]): Release {
  if (!rattleOnly) {
    let state = 0, hidden = 0;
    for (const event of events) {
      if (event < groupEvent.source) state |= event;
      else {
        hidden = 1;
        if (event !== groupEvent.source) state |= 2;
      }
    }
    return [state, hidden];
  }
  if (events.length > 0x0800_0000) return refuseLegacy('group_release');
  return rt.call<Release | undefined>(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(events.length * 4);
    const input = new Uint32Array(buffer, Number(ptr), events.length);
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (!word(event) || event > groupEvent.deferred) return;
      input[i] = event;
    }
    const intact = () => memory.buffer === buffer && input.every((event, i) => event === events[i]);
    const n = BigInt(input.length);
    const raw = fn.group_release(ptr, n);
    if (!Array.isArray(raw) || raw.length !== 2 || !intact()) invalid('release');
    const [state, hidden] = raw;
    if (!word(state) || state > 3 || !word(hidden) || hidden > 1) invalid('release');
    const review = fn.review_group_release(ptr, n);
    if (!Array.isArray(review) || review.length !== 2 || !intact()
      || !Object.is(state, review[0]) || !Object.is(hidden, review[1])) invalid('release');
    return [state, hidden];
  }) ?? refuseLegacy('group_release');
}

export function diagnosisPlan(blocked: boolean, nodes: number, cost?: number): Decision {
  const reply = decision('diagnosis', +blocked, +(cost !== undefined), [nodes, cost ?? 0]);
  if (reply) return reply;
  if (rattleOnly) return refuseLegacy('diagnosis');
  if (blocked) return [1, nodes, 0];
  if (cost !== undefined && cost <= nodes) return [3, nodes - cost, cost];
  return [2, nodes, 0];
}

export function componentLimits(nodes: number): readonly [cycle: number, conflict: number, integer: number] {
  if (!rattleOnly) return [3, 12, Math.min(16, nodes)];
  return decision('limits', 0, 0, [nodes]) ?? refuseLegacy('component_limits');
}

// Pending is zero for ordinary charges. A terminal partial search reports
// its cost on top of the settled prefix, without authorizing a successor.
export function componentAccount(total: number, left: number, pending = 0):
    readonly [report: number, used: number, remaining: number] {
  if (!rattleOnly) {
    const used = total - left + pending;
    return [+(used > 0), used, left - pending];
  }
  const reply = decision('account', 0, 0, [total, left, pending]);
  if (!reply || reply[0] === 2) return refuseLegacy('component_account');
  return reply;
}

// The component response may have crossed a structured-clone boundary.
// Accept a posted balance only when it recovers exactly the indicated cost.
export function componentPosting(allowance: number, remaining: number, used: number): readonly [number, number] {
  if (!rattleOnly) return [remaining, used];
  const [, posted, left] = componentAccount(allowance, remaining);
  if (!Object.is(used, posted)) return refuseLegacy('component_account');
  return [left, posted];
}

export const componentShape = { empty: 0, conflict: 1, determined: 2, partial: 3 } as const;
export const proofShape = { absent: 0, complete: 1, incomplete: 2 } as const;
type Summary = readonly [shape: number, verification: number];

export function componentSummary(total: number, solved: number, conflicts: number,
  ambiguous: boolean, checked: boolean, incomplete: boolean): Summary {
  if (!rattleOnly) return [
    !solved ? conflicts ? 1 : 0 : !conflicts && total === solved && !ambiguous ? 2 : 3,
    !solved || !checked ? 0 : incomplete ? 2 : 1,
  ];
  const args = [total, solved, conflicts, +ambiguous, +checked, +incomplete];
  if (!args.every(word)) return refuseLegacy('component_summary');
  return rt.call<Summary>(({ fn }) => {
    const raw = fn.component_summary(...args);
    if (!Array.isArray(raw) || raw.length !== 2) invalid('summary');
    const [shape, proof] = raw;
    const review = fn.review_component_summary(...args);
    if (!word(shape) || !word(proof) || !Array.isArray(review) || review.length !== 2
      || !Object.is(shape, review[0]) || !Object.is(proof, review[1])) invalid('summary');
    return [shape, proof];
  }) ?? refuseLegacy('component_summary');
}
