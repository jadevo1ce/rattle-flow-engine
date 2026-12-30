import { receiptWord, receiptWords } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';
import { rationalParts, type SourceRational } from '../exact/rational';
import { sourceApproximation } from './mixedLocks';
import { compareAmounts, normalizedShares } from './amounts';
import { rtDot } from './reduction';
import { legacyCalculation, rattleOnly } from './execution';
import { wasm } from './thermal.generated';

const rt = runtime('thermal', wasm, 65536, 'feedback_row', 'review_feedback_row');

type FeedbackColumn = Readonly<{ fixed: boolean; exact: SourceRational }>;

// A lane holds the nearest-even LP value and the tag of the original
// rational. A rounded zero must never be mistaken for exact cancellation.
function feedbackPacket(api: KernelApi, submitted: Uint8Array, review: boolean) {
  const { ptr, buffer } = api.workspace(submitted.byteLength);
  const length = BigInt(submitted.byteLength / 16);
  new Uint8Array(buffer, Number(ptr), submitted.byteLength).set(submitted);
  const raw = review ? api.fn.review_feedback_row(ptr, length) : api.fn.feedback_row(ptr, length);
  const after = new Uint8Array(api.memory.buffer, Number(ptr), submitted.byteLength);
  for (let i = 0; i < after.length; i++) {
    if (after[i] !== submitted[i]) return;
  }
  return raw;
}

/** All driver totals in insertion order, including any fixed unit column.
 * A declined projection leaves the original boundary and equation intact.
 * A missing decision blocks the strict solve before any row is installed. */
export function thermalFeedback(columns: readonly FeedbackColumn[]): number[] | undefined {
  if (!Array.isArray(columns) || !columns.length) return;
  const n = columns.length;
  if (n > 0x2000_0000 / 16) return legacyCalculation('thermal.feedback', () => undefined);
  const packet = new Uint8Array(16 * n), view = new DataView(packet.buffer);
  const values: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!Object.hasOwn(columns, i)) return;
    const column = columns[i], fixed = column?.fixed, exact = column?.exact;
    if (typeof fixed !== 'boolean' || !exact) return;
    // Bind both the sign and the rounded hint to one stable snapshot.
    const pair = { numerator: exact.numerator, denominator: exact.denominator };
    if (pair.numerator !== exact.numerator || pair.denominator !== exact.denominator) return;
    const q = rationalParts(pair);
    if (!q) return;
    const value = sourceApproximation(pair);
    if (value === undefined) return;
    const tag = !q.numerator ? 0n : q.numerator > 0n ? (fixed ? 1n : 3n) : (fixed ? 2n : 4n);
    view.setFloat64(i * 16, value, true);
    view.setBigUint64(i * 16 + 8, tag, true);
    values.push(value);
  }

  // Each reader gets its own copy and a private failure latch. No borrowed
  // memory or state passes from the producer to the independent reviewer.
  const mode = rt.failed ? 'recovery' : 'dedicated';
  const issue = rt.isolated(mode, 'feedback_row');
  const replay = rt.isolated(mode, 'review_feedback_row');
  const code = issue?.call(api => {
    const raw = feedbackPacket(api, packet, false);
    if (raw === undefined) return;
    const second = replay?.call(reader => feedbackPacket(reader, packet, true));
    // Refuse only this row for a mismatched receipt. A real Wasm trap
    // still disables the affected instance through the runtime.
    if (!Object.is(raw, second)) return;
    const decision = receiptWord('feedback_row', raw, second);
    if (decision > 2) throw new Error('Invalid thermal feedback row');
    return decision;
  }) ?? legacyCalculation('thermal.feedback', () => {
    let free = false;
    for (let i = 0; i < n; i++) {
      const tag = view.getBigUint64(i * 16 + 8, true);
      if (tag === 0n) continue;
      if (Math.abs(values[i]) <= 1e-9) return 0;
      if (tag > 2n) free = true;
    }
    return free ? 2 : 1;
  });
  return code === 2 ? values : undefined;
}

function checkedCode(code: unknown, expected: unknown): number {
  if (typeof code !== 'number' || !Object.is(code, expected)) throw new Error('Invalid thermal decision');
  return code;
}

type Inlet = { id: string; amount: number | undefined };
type Term = { id: string; fraction: number };

/** The caller has checked topology and removed zero-flow edges.
 * null leaves the mixture unresolved. undefined requests the JS fallback.
 */
export function thermalSources(
  sources: readonly Inlet[],
  known: (id: string) => number | undefined,
  keyOf: (id: string) => string,
): Term[] | null | undefined {
  const n = sources.length;
  if (!rt.enabled || !n || n > 0x2000_0000 / 16) return;
  let unknown = false;
  for (const { amount } of sources) {
    if (amount == null) unknown = true;
    else if (!Number.isFinite(amount) || amount <= 0) return;
  }

  if (!unknown) {
    return rt.call(api => {
      // Equal-length, aligned, non-overlapping binary64 slices.
      const { ptr, buffer } = api.workspace(16 * n);
      const input = new Float64Array(buffer, Number(ptr), n);
      for (let i = 0; i < n; i++) input[i] = sources[i].amount!;
      const length = BigInt(n);
      const out = ptr + 8n * length;
      const weights = () => new Float64Array(api.memory.buffer, Number(out), n);
      function checkSources() {
        const after = new Float64Array(api.memory.buffer, Number(ptr), n);
        for (let i = 0; i < n; i++) checkedCode(after[i], sources[i].amount);
      }
      weights().fill(NaN);
      const args = [ptr, length, out, length] as const;
      const raw = api.fn.weights(...args);
      checkSources();
      const fractions = weights().slice();
      weights().fill(NaN);
      const status = receiptWord('weights', raw, api.fn.review_weights(...args));
      checkSources();
      checkInputs(api.memory, out, fractions);
      if (!status || !fractions.some(fraction => fraction > 0)) return null;
      return sources.map(({ id }, i) => ({ id, fraction: fractions[i] }));
    });
  }

  // Load before the first lookup. Keep callbacks outside the runtime so
  // thrown lookup errors propagate and no workspace spans a callback.
  if (!rt.call(({ fn }) => typeof fn.probe === 'function' && typeof fn.same_temperature === 'function')) return;
  const first = sources[0].id;
  const temperature = known(first);
  for (const { id } of sources) {
    const sameKey = keyOf(id) === keyOf(first);
    const probe = [Number(sameKey), Number(temperature != null)] as const;
    const action = rt.call(({ fn }) => receiptWord('probe', fn.probe(...probe), fn.review_probe(...probe)));
    if (action === 0) return null;
    if (action === 1) continue;
    if (action !== 2 || temperature == null) return;
    const other = known(id);
    const args = [temperature, other ?? 0, Number(other != null)] as const;
    const match = rt.call(({ fn }) => receiptWord('same_temperature',
      fn.same_temperature(...args), fn.review_same_temperature(...args)));
    if (match === 0) return null;
    if (match !== 1) return;
  }
  return [{ id: first, fraction: 1 }];
}

// The generic amount kernels work on a different module and memory.
// A missing flow permits a shared expression only for the same unknown
// or for exactly equal measured temperatures. Keep lookups lazy.
function alternateSources(
  sources: readonly Inlet[],
  known: (id: string) => number | undefined,
  keyOf: (id: string) => string,
): Term[] | null | undefined {
  if (sources.every(s => s.amount != null)) {
    const shares = normalizedShares(sources.map(s => s.amount!));
    return shares && sources.map(({ id }, i) => ({ id, fraction: shares[i] }));
  }
  const first = sources[0].id;
  const t = known(first);
  for (const { id } of sources) {
    if (keyOf(id) === keyOf(first)) continue;
    if (t == null) return null;
    const other = known(id);
    if (other == null) return null;
    const difference = compareAmounts([t], [other]);
    if (difference === undefined) return;
    if (difference !== 0) return null;
  }
  return [{ id: first, fraction: 1 }];
}

/** Nonempty, zero-filtered inlets of a single material. A positive
 * withdrawal rounded to zero must not vanish from a certified equation. */
export function streamMixture(
  sources: readonly Inlet[],
  known: (id: string) => number | undefined,
  keyOf: (id: string) => string,
): Term[] | null {
  if (!sources.length) return null;
  const terms = thermalSources(sources, known, keyOf);
  if (terms !== undefined && (!rattleOnly || terms?.every(t => t.fraction > 0) ||
      (terms === null && sources.some(s => s.amount == null)))) return terms;
  if (rattleOnly) {
    const restored = alternateSources(sources, known, keyOf);
    if (restored !== undefined) return restored;
  }
  return legacyCalculation('thermal.mixture', () => {
    if (sources.some(s => s.amount == null)) {
      const first = sources[0].id;
      const t = known(first);
      return sources.every(s => keyOf(s.id) === keyOf(first) || (t != null && t === known(s.id)))
        ? [{ id: first, fraction: 1 }] : null;
    }
    const total = sources.reduce((sum, s) => sum + s.amount!, 0);
    return total > 0 && Number.isFinite(total)
      ? sources.map(s => ({ id: s.id, fraction: s.amount! / total })) : null;
  });
}

/** Actual inlet rates and specific heats in matching order. A failed
 * normalization leaves the temperature unknown, including when all flows stop.
 */
export function heatWeights(mass: number[], specificHeat: number[], required = false): number[] | undefined {
  const n = mass.length;
  if (!n || specificHeat.length !== n || n * 24 > 0x2000_0000) return;
  // A typed array would silently coerce missing/null rates and numeric strings.
  for (let i = 0; i < n; i++) {
    if (typeof mass[i] !== 'number' || typeof specificHeat[i] !== 'number') return;
  }
  const result = rt.call(api => {
    const { ptr, buffer } = api.workspace(24 * n);
    const length = BigInt(n);
    const specific = ptr + 8n * length;
    const out = specific + 8n * length;
    new Float64Array(buffer, Number(ptr), n).set(mass);
    new Float64Array(buffer, Number(specific), n).set(specificHeat);
    const args = [ptr, length, specific, length, out, length] as const;
    const weights = () => new Float64Array(api.memory.buffer, Number(out), n);
    weights().fill(NaN);
    const raw = api.fn.heat_weights(...args);
    checkInputs(api.memory, ptr, mass);
    checkInputs(api.memory, specific, specificHeat);
    const first = Array.from(weights());
    weights().fill(NaN);
    const status = receiptWord('heat_weights', raw, api.fn.review_heat_weights(...args));
    checkInputs(api.memory, ptr, mass);
    checkInputs(api.memory, specific, specificHeat);
    checkInputs(api.memory, out, first);
    return status ? first : null;
  });
  if (result) return result;
  if (rattleOnly) {
    if (result !== null) {
      const rates: number[] = [];
      for (let i = 0; i < n; i++) {
        const m = mass[i], c = specificHeat[i];
        if (!Number.isFinite(m) || m < 0 || !Number.isFinite(c) || c <= 0) break;
        const rate = rtDot([m], [c]);
        if (rate === undefined || !Number.isFinite(rate) || (m > 0 && rate === 0)) break;
        rates.push(rate);
      }
      if (rates.length === n) {
        const shares = normalizedShares(rates);
        if (shares) return shares;
      }
    }
    // The raw adapter may decline. A graph that already requires this
    // mixture must not quietly lose the entire temperature equation.
    if (!required) return;
  } else if (result === null) return;
  return legacyCalculation('thermal.capacity', () => capacityShares(mass, specificHeat));
}

// Host reference for the differential build only.
function capacityShares(mass: number[], specificHeat: number[]) {
  const n = mass.length;
  const weights: number[] = [];
  let total = 0;
  for (let i = 0; i < n; i++) {
    const m = mass[i], c = specificHeat[i];
    if (!Number.isFinite(m) || m < 0 || !Number.isFinite(c) || c <= 0) return;
    const term = m === 0 ? 0 : m * c;
    if (!Number.isFinite(term) || (m > 0 && term === 0)) return;
    total += term;
    weights.push(term);
  }
  if (!(total > 0) || !Number.isFinite(total)) return;
  for (let i = 0; i < n; i++) {
    weights[i] /= total;
    if (mass[i] > 0 && weights[i] === 0) return;
  }
  return weights;
}

const floorModes = ['pending', 'forward', 'inverse', 'capped', 'conflict'] as const;

/** Classify output = max(minimum, input). At the floor an observation
 * bounds the input from above but does not fix its temperature.
 */
export function thermalFloor(
  input: number | undefined,
  output: number | undefined,
  minimum: number,
  eps: number,
): typeof floorModes[number] {
  // A known inlet always takes precedence. Swapping forward and inverse
  // can bypass the process floor even when the returned code is in range.
  const expected = () => input != null ? 1 : output == null ? 0
    : output < minimum - eps ? 4 : output > minimum + eps ? 2 : 3;
  const args = [Number(input != null), Number(output != null), output ?? 0, minimum, eps] as const;
  const code = rt.call(({ fn }) => receiptWord('floor_mode', fn.floor_mode(...args), fn.review_floor_mode(...args)));
  if (code !== undefined) return floorModes[code];
  // Availability of a stream endpoint determines the equation shape.
  // Only an observed outlet without a known inlet needs a comparison.
  if (input != null) return 'forward';
  if (output == null) return 'pending';
  if (rattleOnly) {
    const lower = rtDot([minimum, eps], [1, -1]);
    const low = lower === undefined ? undefined : compareAmounts([output], [lower]);
    if (low !== undefined) {
      if (low < 0) return 'conflict';
      const upper = rtDot([minimum, eps], [1, 1]);
      const high = upper === undefined ? undefined : compareAmounts([output], [upper]);
      if (high !== undefined) return high > 0 ? 'inverse' : 'capped';
    }
  }
  return legacyCalculation('thermal.floor', () => floorModes[expected()]);
}

// heat_step requests one evaluation of the physical model at a time. No
// Wasm memory or borrowed state survives a call to the model. Validate the
// successor against its predecessor before accepting a new temperature.
const HeatStep = { Start: 0, Solved: 5, Outside: 6 } as const;

/** A checked null means the target is out of range. */
export function thermalInverse<T extends { totalHeatReleasedKDTUPerS: number }>(
  known: number, target: number, minimum: number, input: boolean, planAt: (c: number) => T,
): { solvedC: number; plan: T } | null | undefined {
  if (!rt.enabled || !Number.isFinite(known) || !Number.isFinite(target)
    || !Number.isFinite(minimum)) return;
  const state = new Float64Array(14);
  state.set([known, target, minimum]);
  let mode: number = HeatStep.Start, round = 0, best: T | undefined;
  // Start, known end, up to 64 expansions, lower end, up to 96 midpoints.
  for (let i = 0; i < 1 + 1 + 64 + 1 + 96; i++) {
    const trial = state[7];
    const current = mode === HeatStep.Start ? undefined : planAt(trial);
    const heat = current?.totalHeatReleasedKDTUPerS ?? 0;
    const command: { code: number; round: number; take: number } | undefined = rt.call(({ fn, workspace, memory }) => {
      if (!fn.heat_step) return;
      const { ptr, buffer } = workspace(state.byteLength);
      const args = [ptr, BigInt(state.length), mode, round, Number(input), heat] as const;
      new Float64Array(buffer, Number(ptr), state.length).set(state);
      const result = fn.heat_step(...args);
      if (result === 0) return;
      const next = new Float64Array(memory.buffer, Number(ptr), state.length);
      const first = next.slice();
      next.set(state);
      const code = receiptWord('heat_step', result, fn.review_heat_step(...args));
      checkInputs(memory, ptr, first);
      const cursor = [mode, round, code, heat, target, state[13]] as const;
      const [nextRound, take] = receiptWords('heat_cursor', 2,
        fn.heat_cursor(...cursor), fn.review_heat_cursor(...cursor));
      if (code > HeatStep.Outside || nextRound > 95 || take > 1) throw new Error('Invalid heat cursor');
      // A completion on the initial packet copies the known endpoint,
      // including its zero sign. No earlier callback can be selected.
      if (mode === HeatStep.Start && code === HeatStep.Solved
          && (!Object.is(first[12], known) || !Object.is(first[13], 0) || nextRound !== 0 || take !== 0))
        throw new Error('Invalid initial heat endpoint');
      state.set(first);
      return { code, round: nextRound, take };
    });
    if (command === undefined) return;
    if (command.code === HeatStep.Outside) return null;
    // Keep only the callback object selected by the Rattle transition.
    if (command.take) best = current;
    if (command.code === HeatStep.Solved) {
      // The initial transition can finish before requesting a single
      // sample. Build its plan once, outside both Wasm calls.
      if (mode === HeatStep.Start) best = planAt(state[12]);
      return best && { solvedC: state[12], plan: best };
    }
    round = command.round;
    mode = command.code;
  }
}

// The equation builder supplies complete terms only. A finite zero in
// the ledger is evidence, whereas a missing receipt is never a zero.
type HeatTerm = readonly [mode: 0 | 1 | 2 | 3, value: number, accumulated: number];
type HeatNet = readonly [mode: 0 | 1 | 2, value: number];
type HeatSchedule = readonly [mode: 0 | 1 | 2, iteration: number];

function checkHeat<T extends readonly number[]>(raw: unknown, replay: unknown, length: number): T {
  if (!Array.isArray(raw) || raw.length !== length || !Array.isArray(replay) || replay.length !== length) {
    throw new Error('Invalid thermal receipt');
  }
  const words: number[] = [];
  for (let i = 0; i < length; i++) {
    if (!Object.hasOwn(raw, i) || !Object.hasOwn(replay, i)) throw new Error('Missing thermal field');
    words.push(checkedCode(raw[i], replay[i]));
  }
  return words as unknown as T;
}

function checkInputs(memory: WebAssembly.Memory, ptr: bigint, submitted: ArrayLike<number>) {
  const after = new Float64Array(memory.buffer, Number(ptr), submitted.length);
  for (let i = 0; i < after.length; i++) checkedCode(after[i], submitted[i]);
}

/** Alternating coefficient and temperature. Never sum the products
 * separately before adding the affine constant. */
export function heatTerm(
  pairs: readonly number[], base: number, prior: number, relative: boolean, scale: number, eps: number,
): HeatTerm {
  const expected = (): HeatTerm => {
    let v = base;
    for (let j = 0; j < pairs.length; j += 2) v += pairs[j] * pairs[j + 1];
    if (!Number.isFinite(v)) return [0, v, prior];
    if (!relative) return [1, v, prior + v];
    return scale > eps ? [2, v, prior + v / scale] : [3, v, prior];
  };
  if (pairs.length % 2) throw new RangeError('Incomplete thermal pair');
  const result = rt.call(api => {
    const { ptr, buffer } = api.workspace(8 * pairs.length);
    new Float64Array(buffer, Number(ptr), pairs.length).set(pairs);
    const args = [ptr, BigInt(pairs.length / 2), base, prior, +relative, scale, eps] as const;
    const raw = api.fn.heat_term(...args);
    checkInputs(api.memory, ptr, pairs);
    const replay = api.fn.review_heat_term(...args);
    checkInputs(api.memory, ptr, pairs);
    return checkHeat<HeatTerm>(raw, replay, 3);
  });
  return result ?? legacyCalculation('thermal.term', () => expected());
}

/** 0 invalid sum, 1 valid (including zero), 2 valid and above eps. */
export function heatNet(values: readonly number[], supply: boolean, eps: number): HeatNet {
  const expected = (): HeatNet => {
    const sum = values.reduce((acc, value) => acc + value, 0);
    if (!Number.isFinite(sum)) return [0, sum];
    const value = Math.max(0, supply ? sum : -sum);
    return [value > eps ? 2 : 1, value];
  };
  const result = rt.call(api => {
    const { ptr, buffer } = api.workspace(8 * values.length);
    new Float64Array(buffer, Number(ptr), values.length).set(values);
    const args = [ptr, BigInt(values.length), +supply, eps] as const;
    const raw = api.fn.heat_net(...args);
    checkInputs(api.memory, ptr, values);
    const replay = api.fn.review_heat_net(...args);
    checkInputs(api.memory, ptr, values);
    return checkHeat<HeatNet>(raw, replay, 2);
  });
  return result ?? legacyCalculation('thermal.net', () => expected());
}

export function heatChanged(previous: number, next: number, eps: number): boolean {
  const expected = () => !(Math.abs(previous - next) <=
    Math.max(eps, Math.max(1, Math.abs(previous), Math.abs(next)) * 1e-6));
  const result = rt.call(({ fn }) => receiptWord('heat_changed',
    fn.heat_changed(previous, next, eps), fn.review_heat_changed(previous, next, eps)));
  return result !== undefined ? result === 1 : legacyCalculation('thermal.changed', () => expected());
}

/** 0 settle, 1 solve the returned iteration, 2 defer the affected ledgers. */
export function heatSchedule(changed: boolean, iteration: number, limit: number): HeatSchedule {
  const expected = (): HeatSchedule => !changed ? [0, iteration]
    : iteration < limit ? [1, iteration + 1] : [2, iteration];
  const result = rt.call(({ fn }) => {
    if ((iteration >>> 0) !== iteration || (limit >>> 0) !== limit) return undefined;
    const args = [+changed, iteration, limit] as const;
    const [mode, round] = checkHeat<HeatSchedule>(fn.heat_schedule(...args), fn.review_heat_schedule(...args), 2);
    if ((round | 0) !== round) throw new Error('Invalid thermal iteration');
    return [mode, round >>> 0] as HeatSchedule;
  });
  return result ?? legacyCalculation('thermal.schedule', () => expected());
}

/** Null means a checked out-of-range target. A missing solver is a refusal. */
export function invertHeat<T extends { totalHeatReleasedKDTUPerS: number }>(
  knownC: number, target: number, minimum: number, input: boolean, referenceTolerance: number | undefined, planAt: (c: number) => T,
): { solvedC: number; plan: T } | null {
  const inverse = thermalInverse(knownC, target, minimum, input, planAt);
  if (inverse !== undefined) return inverse;

  return legacyCalculation('heat.inverse', () => {
    const tolerance = referenceTolerance ?? Math.max(1e-8, Math.abs(target) * 1e-9);
    if (Math.abs(target) <= tolerance) return { solvedC: knownC, plan: planAt(knownC) };
    const residualAt = (unknownC: number): { residual: number; plan: T } => {
      const plan = planAt(unknownC);
      return { residual: plan.totalHeatReleasedKDTUPerS - target, plan };
    };
    // Solving the output: heating (negative target) moves upward, cooling moves
    // downward. Solving the input has the opposite temperature/heat relation.
    const sign = input
      ? (target > 0 ? -1 : 1)
      : (target > 0 ? 1 : -1);
    const minimumC = minimum;
    const maximumC = Math.max(10_000, knownC + 10_000);
    let leftC = knownC;
    let left = residualAt(leftC);
    let rightC = knownC;
    let right = left;
    let stepC = 1;
    let bracketed = false;
    for (let i = 0; i < 64; i++) {
      rightC = Math.max(minimumC, Math.min(maximumC, knownC + sign * stepC));
      right = residualAt(rightC);
      if (Math.abs(right.residual) <= tolerance || left.residual * right.residual <= 0) {
        bracketed = true;
        break;
      }
      if (rightC === minimumC || rightC === maximumC) break;
      stepC *= 2;
    }
    if (!bracketed) return null;
    if (Math.abs(right.residual) <= tolerance) return { solvedC: rightC, plan: right.plan };

    let lowC = Math.min(leftC, rightC);
    let highC = Math.max(leftC, rightC);
    let low = residualAt(lowC);
    let bestC = Math.abs(low.residual) <= Math.abs(right.residual) ? lowC : rightC;
    let best = Math.abs(low.residual) <= Math.abs(right.residual) ? low : right;
    for (let i = 0; i < 96; i++) {
      const midC = (lowC + highC) / 2;
      const mid = residualAt(midC);
      if (Math.abs(mid.residual) < Math.abs(best.residual)) {
        bestC = midC;
        best = mid;
      }
      if (Math.abs(mid.residual) <= tolerance || highC - lowC <= 1e-9) break;
      if (low.residual * mid.residual <= 0) {
        highC = midC;
      } else {
        lowC = midC;
        low = mid;
      }
    }
    return { solvedC: bestC, plan: best.plan };
  });
}
