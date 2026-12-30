import { wasm } from './activity.generated';
import { legacyCalculation, rattleOnly, refuseLegacy, scopeToken } from './execution';
import { kernelFailureEpoch, runtime } from './runtime';

const rt = runtime('activity', wasm, 65536, 'count_window', 'review_window',
  'count_rejection', 'review_count_rejection', 'order_policy', 'review_order_policy',
  'window_verdict', 'review_window_verdict', 'count_source', 'review_count_source',
  'count_endpoint', 'review_count_endpoint');
function invalid(): never { throw new Error('Invalid cycle activity receipt'); }

// A zero command has an unsigned encoding. Negative zero is valid only
// in the binary64 fields, where matching signs are part of the receipt.
function bit(raw: unknown, checked: unknown): boolean {
  if (raw === 1 && checked === 1) return true;
  if (Object.is(raw, 0) && Object.is(checked, 0)) return false;
  return invalid();
}

function tag(raw: unknown, checked: unknown, last: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > last ||
      Object.is(raw, -0) || !Object.is(raw, checked)) invalid();
  return raw;
}

// Snapshot each field once and check it at the point of use. A hole
// filled by an inherited value is not a valid Wasm multi-value return.
function packet(raw: unknown, length: 2 | 3): asserts raw is unknown[] {
  if (!Array.isArray(raw) || raw.length !== length || !Object.hasOwn(raw, 0) ||
      !Object.hasOwn(raw, 1) || (length === 3 && !Object.hasOwn(raw, 2))) invalid();
}

export const Probe = {
  Unknown: 0, Zero: 1, Positive: 2, Groups: 3, Integer: 4, Locked: 5,
} as const;
type Step = 0 | 1 | 2 | 3;
type Evidence = {
  ready: boolean; zero?: boolean; groups?: boolean; integral?: boolean; selected?: boolean;
  budget?: number; value?: number;
};

// A checked command owns every transition. In particular, the integer
// optimizer may request a further LP but can never assert zero activity.
export function activityProbe(step: Step, evidence: Evidence) {
  const { ready, zero = false, groups = false, integral = false,
    selected = false, budget = 0, value = 0 } = evidence;
  return rt.call(({ fn }) => tag(
    fn.activity_probe(step, +ready, +zero, +groups, +integral, +selected, budget, value),
    fn.review_activity_probe(step, +ready, +zero, +groups, +integral, +selected, budget, value),
    Probe.Locked,
  )) ?? legacyCalculation('activity.probe', () =>
    referenceProbe(step, ready, zero, groups, integral, selected, budget, value));
}

export const Mark = { Fixed: 0, Import: 1, Output: 2, Illicit: 3, Idle: 4 } as const;
type Mark = typeof Mark[keyof typeof Mark];

export function activityMark(kind: Mark, enabled: boolean, x: number, y = 0): boolean {
  return rt.call(({ fn }) => bit(fn.activity_mark(kind, +enabled, x, y),
    fn.review_activity_mark(kind, +enabled, x, y)))
    ?? legacyCalculation('activity.mark', () => referenceMark(kind, enabled, x, y));
}

type Admission = {
  multi: boolean; reached: boolean; populated: boolean; blocked: boolean; visible: boolean;
};
type Ticket = readonly [action: number, local: number, pool: number];

// Snapshot all fields before replay. Neither balance is committed until
// the independent decision agrees on all three words.
export function activityTicket(candidate: Admission, local: number, pool?: number): Ticket {
  const { multi, reached, populated, blocked, visible } = candidate;
  const shared = pool !== undefined;
  const balance = pool ?? 0;
  return rt.call<Ticket>(({ fn }) => {
    const raw = fn.activity_ticket(+multi, +reached, +populated, +blocked, +visible, +shared, local, balance);
    packet(raw, 3);
    const action = raw[0], remaining = raw[1], next = raw[2];
    const review = fn.review_activity_ticket(+multi, +reached, +populated, +blocked, +visible, +shared, local, balance);
    packet(review, 3);
    if (typeof remaining !== 'number' || typeof next !== 'number' ||
        !Object.is(remaining, review[1]) || !Object.is(next, review[2])) invalid();
    return [tag(action, review[0], 2), remaining, next];
  }) ?? legacyCalculation('activity.ticket', () =>
    referenceTicket(multi, reached, populated, blocked, visible, shared, local, balance));
}

// Strict optional probes have no host fallback. An absent or inconsistent
// receipt leaves the diagnosis unknown and the import candidate visible.
export function sourceDomain(original: boolean, chosen: boolean, balance: boolean, count: boolean,
  limit: boolean, supply: boolean, fair: boolean): boolean {
  return rt.call(({ fn }) => bit(
    fn.source_domain(+original, +chosen, +balance, +count, +limit, +supply, +fair),
    fn.review_source_domain(+original, +chosen, +balance, +count, +limit, +supply, +fair),
  )) === true;
}

export function importBound(optimal: boolean, certified: boolean, exactLe: boolean, projectedLe: boolean): boolean {
  return rt.call(({ fn }) => bit(fn.import_bound(+optimal, +certified, +exactLe, +projectedLe),
    fn.review_import_bound(+optimal, +certified, +exactLe, +projectedLe))) === true;
}

// A display cap can be installed in one step. A net cap first requests
// the original mixed RHS and can be installed only after that attachment.
// Order 0 is unavailable, not equality. The comparison codes 1,2,3 mean
// less, equal and greater respectively.
export const ImportBudget = { Open: 0, Display: 1, Bind: 2, Exact: 3 } as const;
function importOrder(comparison: CountComparison | undefined): number {
  if (comparison === undefined) return 0;
  if (comparison !== -1 && !Object.is(comparison, 0) && comparison !== 1) invalid();
  return comparison + 2;
}

export function importBudget(net: boolean, exact: boolean, projected: boolean, attached: boolean,
    comparison: CountComparison | undefined): number | undefined {
  return rt.call(({ fn }) => {
    if (fn.import_budget === fn.review_import_budget ||
        ![net, exact, projected, attached].every(v => typeof v === 'boolean')) invalid();
    const args = [+net, +exact, +projected, +attached, importOrder(comparison)] as const;
    return tag(fn.import_budget(...args), fn.review_import_budget(...args), ImportBudget.Exact);
  });
}

// Do not round the exact upper bound before deciding that a port cannot
// import. A missing projection carries NaN so it cannot authorize a zero.
export function importMaximum(optimal: boolean, certified: boolean,
    comparison: CountComparison | undefined, delta: number | undefined): boolean | undefined {
  return rt.call(({ fn }) => {
    if (fn.import_maximum === fn.review_import_maximum ||
        typeof optimal !== 'boolean' || typeof certified !== 'boolean' ||
        (delta !== undefined && typeof delta !== 'number')) invalid();
    const args = [+optimal, +certified, importOrder(comparison), delta ?? NaN] as const;
    return bit(fn.import_maximum(...args), fn.review_import_maximum(...args));
  });
}

const MAX_U32 = 0xffff_ffff;
const word = (x: number) => Number.isInteger(x) && x >= 0 && x <= MAX_U32;

// Graph and cycle sizes are checked before assembling a large relaxation.
// A missing receipt inside a diagnostic scope must not cache a negative.
export function activitySize(kind: 0 | 1, rows: number, columns: number): boolean {
  if ((kind !== 0 && kind !== 1) || !word(rows) || !word(columns)) return false;
  const granted = rt.call(({ fn }) => bit(fn.activity_size(kind, rows, columns),
    fn.review_activity_size(kind, rows, columns)));
  if (granted !== undefined) return granted;
  if (rattleOnly && !scopeToken()) return false;
  return legacyCalculation('activity.size', () => referenceSize(kind, rows, columns));
}

type Query = readonly [prefix: number, action: number];

// Both exports see the unmodified binary64 limit. Only a checked direction
// and unsigned magnitude can be used to address the sorted material list.
export function activityQuery(count: number, maximum: number, position: number, port: boolean): Query | undefined {
  if (!word(count) || !word(position) || typeof maximum !== 'number' || typeof port !== 'boolean') return;
  const ticket = rt.call<Query>(({ fn }) => {
    const limit = fn.activity_limit(maximum);
    packet(limit, 2);
    const magnitude = limit[0], direction = limit[1];
    const audit = fn.review_activity_limit(maximum);
    packet(audit, 2);
    if (typeof magnitude !== 'number' || !word(magnitude) || Object.is(magnitude, -0) || !Object.is(magnitude, audit[0])) invalid();
    const back = bit(direction, audit[1]);
    const raw = fn.activity_query(count, magnitude, +back, position, +port);
    packet(raw, 2);
    const prefix = raw[0], action = raw[1];
    const review = fn.review_activity_query(count, magnitude, +back, position, +port);
    packet(review, 2);
    // Returned i32s carry unsigned prefixes, including 0xffff_ffff.
    if (typeof prefix !== 'number' || !Object.is(prefix, prefix | 0) || !Object.is(prefix, review[0])) invalid();
    return [prefix >>> 0, tag(action, review[1], 2)];
  });
  return ticket ?? (rattleOnly ? undefined : legacyCalculation('activity.query', () =>
    referenceQuery(count, maximum, position, port)));
}

// The graph validator supplies finite coefficients. This decision is
// independent of the threshold for displaying external quantities.
export function importDirection(rate: number): 0 | 1 | 2 {
  if (!Number.isFinite(rate)) invalid();
  return rt.call<0 | 1 | 2>(({ fn }) => {
    const code = fn.import_arc(rate);
    if ((code !== 0 && code !== 1 && code !== 2) || Object.is(code, -0) ||
        fn.review_import_arc === fn.import_arc || fn.review_import_arc(rate, code) !== 1) invalid();
    return code;
  }) ?? legacyCalculation('activity.importDirection', () => rate < 0 ? 1 : rate > 0 ? 2 : 0);
}

// A missing range does not make an undetermined input a zero. A supplied
// upper bound, even zero, takes precedence over the representative value.
export function visibleImport(upper: number | undefined, fixed: boolean, value: number, tolerance: number): boolean {
  const ranged = upper != null;
  return rt.call(({ fn }) => bit(fn.import_visible(+ranged, +fixed, upper ?? 0, value, tolerance),
    fn.review_import_visible(+ranged, +fixed, upper ?? 0, value, tolerance)))
    ?? legacyCalculation('activity.importVisible', () => referenceVisible(upper, fixed, value, tolerance));
}

type ImportStep = readonly [kind: number, state: number];
// Bits correspond to presence of a direct input and an unresolved
// alternative. Repeated inputs of the same kind cannot set the other bit.
export function importMask(state: number, active: boolean, discrete: boolean, reachable: boolean,
    direct: boolean, excluded: boolean): ImportStep {
  if (!Number.isInteger(state) || state < 0 || state > 3) invalid();
  return rt.call<ImportStep>(({ fn }) => {
    const raw = fn.import_mask(state, +active, +discrete, +reachable, +direct, +excluded);
    packet(raw, 2);
    const kind = raw[0], next = raw[1];
    const review = fn.review_import_mask(state, +active, +discrete, +reachable, +direct, +excluded);
    packet(review, 2);
    return [tag(kind, review[0], 2), tag(next, review[1], 3)];
  }) ?? legacyCalculation('activity.importMask', () =>
    referenceMask(state, active, discrete, reachable, direct, excluded));
}

// The visible threshold is independent of this second, signed check.
// Fold the distinct port count and original driver facts, not the
// representative integer plan's search-selected pins.
export function importMicro(ports: number, prior: boolean, discrete: boolean, fixed: boolean): boolean {
  if (!word(ports) || Object.is(ports, -0)) return refuseLegacy('activity.importMicro');
  const args = [ports, +prior, +discrete, +fixed] as const;
  return rt.call(({ fn }) => {
    if (fn.import_micro === fn.review_import_micro) invalid();
    return bit(fn.import_micro(...args), fn.review_import_micro(...args));
  }) ?? refuseLegacy('activity.importMicro');
}

// Sign 0 means unavailable, the three comparisons are encoded as 1..3.
// Codes 0/1 settle the observation, 2 requests the existing projection
// check and 3 declines a missing or inconsistent quantity.
export function importSample(present: boolean, sign: number, exact: boolean,
    determined: boolean, complete: boolean): number {
  if (!word(sign) || Object.is(sign, -0)) return refuseLegacy('activity.importSample');
  const args = [+present, sign, +exact, +determined, +complete] as const;
  return rt.call(({ fn }) => {
    if (fn.import_sample === fn.review_import_sample) invalid();
    return tag(fn.import_sample(...args), fn.review_import_sample(...args), 3);
  }) ?? refuseLegacy('activity.importSample');
}

// A single decision covers all scales and both sides of each driver
// edge. Ports use the final kind after any zero-bound certification.
export function importPublish(driver: boolean, fixed: boolean, kind: number, small: boolean): boolean {
  if (!word(kind) || Object.is(kind, -0)) return refuseLegacy('activity.importPublish');
  const args = [+driver, +fixed, kind, +small] as const;
  return rt.call(({ fn }) => {
    if (fn.import_publish === fn.review_import_publish) invalid();
    return bit(fn.import_publish(...args), fn.review_import_publish(...args));
  }) ?? refuseLegacy('activity.importPublish');
}

// One observation per distinct conditional port. Bit 0 marks an active
// group, bit 1 a second observed port, bit 2 any above-threshold port.
function observation(value: number): boolean {
  return Object.is(value, 0) || value === 1 || value === 3 || value === 5 || value === 7;
}

export function importObserve(state: number, visible: boolean, small: boolean): number {
  if (!observation(state)) return refuseLegacy('activity.importObserve');
  return rt.call(({ fn }) => {
    if (fn.import_observe === fn.review_import_observe) invalid();
    const code = fn.import_observe(state, +visible, +small);
    const checked = tag(code, fn.review_import_observe(state, +visible, +small), 7);
    if (!observation(checked)) invalid();
    return checked;
  }) ?? refuseLegacy('activity.importObserve');
}

export function importDirect(state: number, visible: boolean, small: boolean): boolean {
  if (!observation(state)) return refuseLegacy('activity.importDirect');
  return rt.call(({ fn }) => {
    if (fn.import_direct === fn.review_import_direct) invalid();
    return bit(fn.import_direct(state, +visible, +small), fn.review_import_direct(state, +visible, +small));
  }) ?? refuseLegacy('activity.importDirect');
}

type ImportColumn = readonly [first: number, sign: number];

// Sign 0 denotes no admitted column, 1/2 its direction and 3 a
// disagreement. The first column can occupy the entire u32 range.
export function importColumn(previous: ImportColumn | undefined, column: number, direction: 0 | 1 | 2,
    fixed: boolean, solver: boolean, recipes: number, observed: boolean, integer: boolean): ImportColumn {
  const [first, sign] = previous ?? [0, 0];
  if (!word(first) || !word(column) || !word(recipes) || !word(direction) || direction > 2
      || !word(sign) || sign > 3) return refuseLegacy('activity.importColumn');
  const args = [first, sign, column, direction, +fixed, +solver, recipes, +observed, +integer] as const;
  return rt.call<ImportColumn>(({ fn }) => {
    if (fn.import_column === fn.review_import_column) invalid();
    const raw = fn.import_column(...args);
    packet(raw, 2);
    const index = raw[0], next = raw[1];
    const checked = fn.review_import_column(...args);
    packet(checked, 2);
    if (raw === checked || typeof index !== 'number' || !Object.is(index, index | 0)
        || !Object.is(index, checked[0])) invalid();
    return [index >>> 0, tag(next, checked[1], 3)];
  }) ?? refuseLegacy('activity.importColumn');
}

// Each distinct port has already been classified by importMask. Only
// Rattle may now join two observed inputs into an unresolved alternative.
export function importCollision(state: number, integer: boolean, shared: boolean, trade: boolean): number {
  const args = [state, +integer, +shared, +trade] as const;
  if (!word(state) || state > 3 || Object.is(state, -0)) invalid();
  return rt.call(({ fn }) => {
    if (fn.import_collision === fn.review_import_collision) invalid();
    return tag(fn.import_collision(...args), fn.review_import_collision(...args), 3);
  }) ?? refuseLegacy('activity.importCollision');
}

type CountComparison = -1 | 0 | 1;
type CountEvidence = readonly [center: CountComparison, edge: CountComparison];

// A checked rejection at a real LP endpoint is different from a lost
// endpoint or a damaged command. Only the former can request another
// certificate. Track exactly one window in this synchronous solve scope.
type WindowAudit = {
  scope: symbol; windows: number; complete: boolean; failed: boolean;
  outcome: 'declined' | 'unsupported' | 'unknown';
};
let audit: WindowAudit | undefined;

export function reviewCountWindow(probe: () => boolean): 'unique' | WindowAudit['outcome'] {
  const scope = scopeToken();
  if (!scope || !rattleOnly) return 'unknown';
  const prior = audit;
  const epoch = kernelFailureEpoch();
  const trial: WindowAudit = { scope, windows: 0, complete: false, failed: false, outcome: 'unknown' };
  audit = trial;
  try {
    const proven = probe();
    const status = ['unknown', 'unsupported', 'declined', 'unique'] as const;
    const clean = !trial.failed && epoch === kernelFailureEpoch() && scopeToken() === scope && trial.complete === proven;
    if (!word(trial.windows)) return 'unknown';
    const args = [trial.windows, +proven, status.indexOf(trial.outcome), +clean] as const;
    const main = rt.isolated('dedicated', 'window_verdict');
    const review = rt.isolated('dedicated', 'review_window_verdict');
    const code = main?.call(({ fn, memory }) => {
      const value = fn.window_verdict(...args);
      return review?.call(other => {
        if (memory === other.memory || fn.window_verdict === other.fn.review_window_verdict) return;
        const checked = other.fn.review_window_verdict(...args);
        if (typeof value === 'number' && word(value) && !Object.is(value, -0) && Object.is(value, checked)) return value;
      });
    });
    return code !== undefined && epoch === kernelFailureEpoch() ? status[code] ?? 'unknown' : 'unknown';
  } finally { audit = prior; }
}

// A complete original receipt, a private replay, and a hard-domain
// singleton have different authority. No loss of a selector, even before
// opening the first LP, may be cached as a checked unsupported domain.
export function countSource(present: boolean, complete: boolean, numeric: boolean,
    witness: boolean, verified: boolean, delivery: boolean, extra: boolean): number | undefined {
  if (!rattleOnly) return;
  const args = [+present, +complete, +numeric, +witness, +verified, +delivery, +extra] as const;
  const main = rt.isolated('dedicated', 'count_source');
  const review = rt.isolated('dedicated', 'review_count_source');
  const code = main?.call(({ fn, memory }) => {
    const value = fn.count_source(...args);
    return review?.call(other => {
      if (memory === other.memory || fn.count_source === other.fn.review_count_source) return;
      const checked = other.fn.review_count_source(...args);
      if (typeof value === 'number' && word(value) && value <= 3 && !Object.is(value, -0)
          && Object.is(value, checked)) return value;
    });
  });
  if (code === undefined && audit && audit.scope === scopeToken()) audit.failed = true;
  return code;
}

// Center and neighbor are the signs of exact rational differences, not
// the binary64 coordinates of a representative. Only an approved endpoint
// can be submitted to the two-sided window test or its rejection review.
export function countEndpoint(source: number, center: CountComparison, edge: CountComparison): number | undefined {
  if (!rattleOnly || !word(source) || Object.is(source, -0) || !word(center + 1) || !word(edge + 1)) return;
  const args = [source, center + 1, edge + 1] as const;
  const main = rt.isolated('dedicated', 'count_endpoint');
  const review = rt.isolated('dedicated', 'review_count_endpoint');
  return main?.call(({ fn, memory }) => {
    const value = fn.count_endpoint(...args);
    return review?.call(other => {
      if (memory === other.memory || fn.count_endpoint === other.fn.review_count_endpoint) return;
      const checked = other.fn.review_count_endpoint(...args);
      if ((value === 1 || Object.is(value, 0)) && Object.is(value, checked)) return value as number;
    });
  });
}

// A rejected LP endpoint can be wide, unsupported or contradictory.
// Only the two checked Rattle commands can request a different proof.
function rejection(step: number, center: number, edge: number): WindowAudit['outcome'] {
  const main = rt.isolated('dedicated', 'count_rejection');
  const review = rt.isolated('dedicated', 'review_count_rejection');
  const code = main?.call(({ fn, memory }) => {
    const decision = fn.count_rejection(step, center, edge);
    const checked = review?.call(other => {
      if (memory === other.memory || fn.count_rejection === other.fn.review_count_rejection) return;
      return other.fn.review_count_rejection(step, center, edge);
    });
    if (Object.is(decision, checked)) return decision;
  });
  if (code === 1) return 'unsupported';
  return code === 2 ? 'declined' : 'unknown';
}

// Optional proof with private failure latches. The previous command and
// both exact comparisons must be replayed before advancing a coordinate.
// Rejecting a query cannot change the underlying LP or spend search nodes.
export function countWindow(size: number, rows: number, cols: number,
    endpoint: (index: number, upper: boolean) => CountEvidence | undefined): boolean {
  if (!rattleOnly || !word(size) || !word(rows) || !word(cols)) return false;
  const trial = audit && audit.scope === scopeToken() ? audit : undefined;
  if (trial) trial.windows++;
  const main = rt.isolated('dedicated', 'count_window');
  const review = rt.isolated('dedicated', 'review_window');
  const epoch = kernelFailureEpoch();
  let index = 0, step = 0;
  let evidence: CountEvidence | undefined;
  for (;;) {
    const ready = step === 0 || !!evidence;
    const center = evidence ? evidence[0] + 1 : 3;
    const edge = evidence ? evidence[1] + 1 : 3;
    if (!word(center) || !word(edge)) return false;
    const args = [step, index, size, rows, cols, +ready, center, edge] as const;
    const code = main?.call(({ fn, memory }) => {
      const directive = fn.count_window(...args);
      const checked = review?.call(other => {
        if (memory === other.memory || fn.count_window === other.fn.review_window) return;
        return other.fn.review_window(...args);
      });
      if (Object.is(directive, checked)) return directive;
    });
    if (kernelFailureEpoch() !== epoch || !ready) return false;
    if (trial && Object.is(code, 0)) trial.outcome = rejection(step, center, edge);
    if (code === 1 && step === 0 && index < size) step = 1;
    else if (code === 2 && step === 1) step = 2;
    else if (code === 3 && step === 2 && index + 1 < size) { index++; step = 1; }
    else {
      const done = code === 4 && step === 2 && index + 1 === size;
      if (trial && done) trial.complete = true;
      return done;
    }
    evidence = endpoint(index, step === 2);
  }
}

type OrderPacket = { dims: number; rows: number; cap: number; masks: number; cost: number };

// Each policy has its own instance and failure latch. Commands address
// the ordered cuts, never the component's search node balance. A missing
// or contradictory receipt returns undefined, distinct from a checked 0.
export function orderWindow({ dims, rows, cap, masks, cost }: OrderPacket, complete: boolean, ready: boolean,
    certify: (index: number) => boolean | undefined): boolean | undefined {
  if (!rattleOnly) return false;
  if (![dims, rows, cap, masks, cost].every(x => word(x) && !Object.is(x, -0))) return;
  const main = rt.isolated('dedicated', 'order_policy');
  const review = rt.isolated('dedicated', 'review_order_policy');
  const epoch = kernelFailureEpoch();
  let tests = 0, accepted = 0;
  for (;;) {
    const args = [dims, rows, cap, masks, cost, +complete, +ready, tests, accepted] as const;
    const code = main?.call(({ fn, memory }) => {
      const value = fn.order_policy(...args);
      const checked = review?.call(other => {
        if (other.memory === memory || other.fn.review_order_policy === fn.order_policy) return;
        return other.fn.review_order_policy(...args);
      });
      if (Object.is(value, checked)) return value;
    });
    if (kernelFailureEpoch() !== epoch || !complete || !ready) return;
    if (Object.is(code, 0)) return false;
    if (tests !== accepted) return;
    if (code === 2 && tests === 2 * dims && tests > 0) return true;
    if (code !== 1 || tests >= 2 * dims) return;
    const empty = certify(tests);
    if (empty === undefined) return;
    if (empty === true) accepted++;
    tests++;
  }
}

// Isolated comparison build only. Strict bundles never evaluate these
// references, including after a malformed or missing receipt.
function referenceProbe(step: Step, ready: boolean, zero: boolean, groups: boolean,
    integral: boolean, selected: boolean, budget: number, value: number) {
  return !ready ? Probe.Unknown
    : step === 0 ? zero ? Probe.Zero : groups ? Probe.Groups : Probe.Positive
    : step === 1 ? integral ? Probe.Positive : selected && !(budget <= 0) ? Probe.Integer : Probe.Unknown
    : step === 2 ? value < -0.5 ? Probe.Positive : value === 0 ? Probe.Locked : Probe.Unknown
    : zero ? Probe.Zero : Probe.Unknown;
}

function referenceMark(kind: Mark, enabled: boolean, x: number, y: number) {
  return enabled && (kind === Mark.Fixed ? x > 1e-9 && y > 1e-9
    : kind === Mark.Import ? y > 1e-9 && Math.max(0, x) < y - 1e-9
    : kind === Mark.Output ? -x - y > 1e-9
    : kind === Mark.Illicit ? x > 1e-9 : x === 0);
}

function referenceTicket(multi: boolean, reached: boolean, populated: boolean, blocked: boolean,
    visible: boolean, shared: boolean, local: number, balance: number): Ticket {
  return !multi || !reached || !populated || blocked || !visible
    ? [0, local, balance] : local <= 0 ? [1, local - 1, balance]
    : shared && balance <= 0 ? [1, local - 1, 0]
    : [2, local - 1, shared ? balance - 1 : balance];
}

function referenceSize(kind: 0 | 1, rows: number, columns: number) {
  return kind === 0 ? rows <= 160 && columns <= 256 : rows <= 320 && columns <= 512;
}

function referenceQuery(count: number, maximum: number, position: number, port: boolean): Query {
  const offset = Math.trunc(maximum) || 0;
  const end = offset < 0 ? Math.max(0, count + offset) : Math.min(count, offset);
  return [end, position >= end ? 0 : port ? 2 : 1];
}

function referenceVisible(upper: number | undefined, fixed: boolean, value: number, tolerance: number) {
  return (upper ?? (fixed ? value : Infinity)) > tolerance;
}

function referenceMask(state: number, active: boolean, discrete: boolean, reachable: boolean,
    direct: boolean, excluded: boolean): ImportStep {
  const kind = !active ? 0 : direct ? 1 : discrete && reachable && !excluded ? 2 : 0;
  return [kind, state | kind];
}
