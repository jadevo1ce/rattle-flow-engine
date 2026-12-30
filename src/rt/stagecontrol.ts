// One receipt per decision. No LP callbacks or source computations run
// inside the Wasm instance. A failed call cannot replay an earlier stage.
import type { LpResult } from '../lp';
import { legacyCalculation, rattleOnly, refuseLegacy } from './execution';
import { receiptWord, receiptWords } from './replayReceipt';
import { runtime, type KernelApi } from './runtime';
import { addRational, compareRational, multiplyRational, rationalFromNumber } from './sourceArithmetic';
import { wasm } from './stagecontrol.generated';

const rt = runtime('stagecontrol', wasm, 65536, 'redundant', 'review_redundant');

function receipt(value: unknown, expected: unknown): number {
  if (typeof value !== 'number' || !Object.is(value, expected)) throw new Error('Invalid stage receipt');
  return value;
}

export function mode(verify: boolean, byDefault: boolean, fast: boolean, requested: boolean) {
  const args = [+verify, +byDefault, +fast, +requested] as const;
  const code = rt.call(({fn}) => receiptWord('mode', fn.mode(...args), fn.review_mode(...args)))
    ?? legacyCalculation('stagecontrol.mode', () => Number(fast) + 2 * Number(verify || byDefault || (!fast && requested)));
  return { requireExactVerification: code >= 2, certifyOptimalFace: code === 2, auditFloating: code === 0 };
}

const sessions = ['plain', 'numeric', 'certified', 'probe'] as const;
export function session(explicit: boolean, disabled: boolean, fast: boolean, inspect: boolean, certify: boolean) {
  const args = [+explicit, +disabled, +fast, +inspect, +certify] as const;
  const code = rt.call(({fn}) => receiptWord('session', fn.session(...args), fn.review_session(...args)))
    ?? legacyCalculation('stagecontrol.session', () => explicit && !inspect && (fast || certify)
      ? fast ? 1 : 2 : fast && disabled ? 3 : 0);
  return sessions[code];
}

export function authority(cert: boolean, candidates: boolean, unsupported: boolean, breakpoint: boolean, original: boolean) {
  const args = [+cert, +candidates, +unsupported, +breakpoint, +original] as const;
  return (rt.call(({fn}) => receiptWord('authority', fn.authority(...args), fn.review_authority(...args)))
    ?? legacyCalculation('stagecontrol.authority', () => Number(cert && !candidates && !unsupported && !breakpoint && original))) === 1;
}

export function retry(audit: boolean, price: boolean, inspect: boolean, constrained: boolean, source: boolean) {
  const args = [+audit, +price, +inspect, +constrained, +source] as const;
  return (rt.call(({fn}) => receiptWord('retry', fn.retry(...args), fn.review_retry(...args)))
    ?? legacyCalculation('stagecontrol.retry', () => Number(audit && ((price && !inspect) || (constrained && source))))) === 1;
}

const tails = ['failed', 'pins', 'objective', 'utilization', 'mixed'] as const;
export function stage(audit: boolean, partial: boolean, width: boolean, optimal: boolean,
    primal: boolean, complete: boolean | undefined, fair: boolean, mixed: boolean) {
  const args = [+audit, +partial, Number(complete === false), +width, +optimal, +primal,
    Number(complete === true), +fair, +mixed] as const;
  const code = rt.call(({fn}) => receiptWord('stage', fn.stage(...args), fn.review_stage(...args)))
    ?? legacyCalculation('stagecontrol.stage', () => {
      const batch = !audit && !partial && complete !== false && width;
      const tail = !optimal || !primal ? 0 : mixed ? 4 : complete ? 1 : fair ? 3 : 2;
      return tail + (batch ? 8 : 0);
    });
  return { batch: code >= 8, tail: tails[code % 8] };
}

export function serial(present: boolean, neutral: boolean, raises: boolean) {
  const args = [+present, +neutral, +raises] as const;
  return (rt.call(({fn}) => receiptWord('serial', fn.serial(...args), fn.review_serial(...args)))
    ?? legacyCalculation('stagecontrol.serial', () => Number(present && neutral && !raises))) === 1;
}

// Classify the selected column in Rattle, including the not-attached
// case. The entire source list is checked even after an early match.
export function serialCopy(axis: number, sources: readonly number[], scale: number): number {
  return rt.call(({ fn, workspace, memory }) => {
    const n = sources.length;
    if (!Number.isInteger(axis) || axis < 0 || axis > 0xffff_ffff || n * 4 > 0x2000_0000) return;
    const saved = new Uint32Array(n);
    for (let j = 0; j < n; j++) {
      const id = sources[j];
      if (!Number.isInteger(id) || id < 0 || id > 0xffff_ffff) return;
      saved[j] = id;
    }
    const { ptr, buffer } = workspace(4 * n);
    new Uint32Array(buffer, Number(ptr), n).set(saved);
    const intact = () => {
      const now = new Uint32Array(memory.buffer, Number(ptr), n);
      if (sources.length !== n) throw new Error('Changed serial width');
      for (let j = 0; j < n; j++) {
        if (now[j] !== saved[j] || sources[j] !== saved[j]) throw new Error('Changed serial source');
      }
    };
    const args = [axis, ptr, BigInt(n), scale] as const;
    const step = fn.serial_copy(...args);
    intact();
    const check = fn.review_serial_copy(...args);
    intact();
    return receipt(step, check);
  }) ?? legacyCalculation('stagecontrol.serial_copy', () => sources.includes(axis) ? 1 / scale : 0);
}

function debits(raw: unknown): [number, number] {
  if (!Array.isArray(raw) || raw.length !== 2 || !Object.hasOwn(raw, 0) || !Object.hasOwn(raw, 1))
    throw new Error('Invalid serial debits');
  const rate = raw[0], fee = raw[1];
  if (typeof rate !== 'number' || typeof fee !== 'number') throw new Error('Invalid serial debits');
  return [rate, fee];
}

export function serialDebits(input: number, penalty: number): [number, number] {
  return rt.call(({ fn }): [number, number] => {
    const [rate, fee] = debits(fn.serial_debits(input, penalty));
    const [checkRate, checkFee] = debits(fn.review_serial_debits(input, penalty));
    return [receipt(rate, checkRate), receipt(fee, checkFee)];
  }) ?? legacyCalculation('stagecontrol.serial_debits', () => [-input, -penalty]);
}

// Preserve the row short circuit. A nonzero row stops before the fee is
// evaluated, and the fee itself only blocks strictly positive changes.
export function serialStop(fee: boolean, delta: number): boolean {
  return rt.call(({ fn }) => {
    const code = receiptWord('serial_stop', fn.serial_stop(+fee, delta), fn.review_serial_stop(+fee, delta));
    if (code > 1) throw new Error('Invalid serial stop');
    return code === 1;
  }) ?? legacyCalculation('stagecontrol.serial_stop', () => fee ? delta > 0 : delta !== 0);
}

export function recheck(audit: boolean, unsafe: boolean, uncertain: boolean) {
  const args = [+audit, +unsafe, +uncertain] as const;
  return (rt.call(({fn}) => receiptWord('recheck', fn.recheck(...args), fn.review_recheck(...args)))
    ?? legacyCalculation('stagecontrol.recheck', () => Number(audit && (unsafe || uncertain)))) === 1;
}

export function sensitive(value: number, low: number, high: number) {
  const args = [value, low, high] as const;
  return (rt.call(({fn}) => receiptWord('sensitive', fn.sensitive(...args), fn.review_sensitive(...args)))
    ?? legacyCalculation('stagecontrol.sensitive', () => Number(value !== 0 && (Math.abs(value) <= low || Math.abs(value) > high)))) === 1;
}

// Only dense internal LP data is staged. Always check the complete
// read-only image, including signed zero and any inputs skipped by a loop.
function vectorReceipt<T>(channel: Pick<typeof rt, 'call'>, data: ArrayLike<number>,
    call: (fn: KernelApi['fn'], ptr: bigint, intact: () => void) => T) {
  return channel.call(({ fn, workspace, memory }) => {
    const n = data.length;
    const { ptr, buffer } = workspace(8 * n);
    const view = new Float64Array(buffer, Number(ptr), n);
    view.set(data);
    const before = new Uint32Array(buffer, Number(ptr), n * 2).slice();
    const snapshot = new Float64Array(before.buffer);
    const intact = () => {
      const now = new Uint32Array(memory.buffer, Number(ptr), n * 2);
      if (n !== data.length) throw new Error('Modified stage width');
      for (let i = 0; i < n; i++) {
        if (before[2*i] !== now[2*i] || before[2*i+1] !== now[2*i+1]
          || !Object.is(snapshot[i], data[i])) throw new Error('Modified stage input');
      }
    };
    const value = call(fn, ptr, intact);
    intact();
    return value;
  });
}

function zip(a: readonly number[], b: readonly number[]) {
  if (a.length !== b.length) throw new RangeError('Invalid stage width');
  const data = new Float64Array(2 * a.length);
  for (let j = 0; j < a.length; j++) {
    data[2 * j] = a[j];
    data[2 * j + 1] = b[j];
  }
  return data;
}

export function prices(strict: boolean, stage: number[], main: number[]) {
  const useStage = vectorReceipt(rt, zip(stage, main), (fn, ptr, intact) => {
    const args = [+strict, ptr, BigInt(stage.length)] as const;
    const raw = fn.prices(...args);
    intact();
    return receiptWord('prices', raw, fn.review_prices(...args)) === 1;
  }) ?? legacyCalculation('stagecontrol.prices', () =>
    stage.every((v, i) => Number.isFinite(v) && (strict || v !== 0 || main[i] === 0)));
  return useStage ? stage : main;
}

function scalePacket(out: unknown) {
  if (!Array.isArray(out) || out.length !== 2 || !Object.hasOwn(out,0) || !Object.hasOwn(out,1)
    || typeof out[0] !== 'number') throw new Error('Invalid stage scale');
  return { unit: out[0] as number, hit: out[1] as unknown };
}

// Bind both the proposed pin and the coordinate basis vector to the same
// cost and the same signed, nonzero scale. The native multiple check then
// enforces the coordinate shape too. A separate instance for each optional
// entry keeps a rejected shortcut from retiring the mandatory controller.
export function pinned(cost: number[], row: number[], rhs: number, column: number): boolean {
  if (row.length !== cost.length || !Number.isInteger(column) || column < 0 || column >= row.length) return false;
  const channel = rt.isolated('dedicated', 'redundant');
  const reviewer = rt.isolated('dedicated', 'review_redundant');
  if (!channel?.enabled || !reviewer?.enabled) return false;
  const data = new Float64Array(4 * row.length), n = BigInt(2 * row.length);
  for (let j = 0; j < row.length; j++) {
    data[4*j] = row[j];
    data[4*j+1] = cost[j];
    data[4*j+2] = Number(j === column);
    data[4*j+3] = cost[j];
  }
  const proof = vectorReceipt(reviewer, data, (fn, ptr) =>
    scalePacket(fn.review_redundant(cost[column], rhs, ptr, n)));
  if (!proof) return false;
  return vectorReceipt(channel, data, (fn, ptr) =>
    receiptWord('pinned', fn.redundant(proof.unit, rhs, ptr, n), proof.hit)) === 1;
}

function compareRedundant(cost: number[], rows: number[][], rhs: number[], mixed: boolean) {
  if (mixed) return false;
  const unit = Math.abs(cost.find(v => v !== 0) ?? 0);
  if (!(unit > 0) || !Number.isFinite(unit)) return false;
  return rows.some((row, i) => rhs[i] === 0 && [unit, -unit].some(scale => row.every((v, j) =>
    (v === 0 || v === 1 || v === -1) && cost[j] === scale * v)));
}

// Rattle asks for a row, skips it without copying, or returns the first
// match. The bridge streams one row at a time in the original order.
export function redundant(cost: number[], rows: number[][], rhs: number[], mixed: boolean): boolean {
  const scan = (fn: KernelApi['fn'], unit: number, hit: number, i: number) => {
    const args = [+mixed, unit, hit, Number(i < rows.length), rhs[i] ?? 0] as const;
    return receiptWord('row_scan', fn.row_scan(...args), fn.review_row_scan(...args));
  };
  const start = vectorReceipt(rt, cost, (fn, ptr, intact) => {
    const n = BigInt(cost.length);
    const raw = fn.magnitude(ptr, n);
    intact();
    const unit = receipt(raw, fn.review_magnitude(ptr, n));
    return { unit, command: scan(fn, unit, 0, 0) };
  });
  if (!start) return legacyCalculation('stagecontrol.magnitude', () => compareRedundant(cost, rows, rhs, mixed));
  const { unit } = start;
  let command = start.command;
  for (let i = 0; command > 1; i++) {
    const next = command === 3
      ? rt.call(({fn}) => scan(fn, unit, 0, i+1))
      : vectorReceipt(rt, zip(rows[i],cost), (fn, ptr, intact) => {
        const args = [unit, rhs[i], ptr, BigInt(cost.length)] as const;
        const raw = fn.redundant(...args);
        intact();
        const proof = scalePacket(fn.review_redundant(...args));
        receipt(proof.unit, unit);
        return scan(fn, unit, receiptWord('redundant', raw, proof.hit), i+1);
      });
    if (next === undefined) return legacyCalculation('stagecontrol.redundant', () => compareRedundant(cost, rows, rhs, mixed));
    command = next;
  }
  return command === 1;
}

type Publication = {
  published: boolean;
  pinned: boolean;
  spill: boolean;
  port: boolean;
  plus: number;
  minus: number;
};

// One packet per row. Each nonzero scale coefficient contributes its
// amount, recipe count, fixed presence, solver origin, discreteness and
// determination. Even a zero amount may change the all-owners anchor.
export function publication(owners: number[], info: Publication) {
  const { published, pinned, spill, port, plus, minus } = info;
  if (owners.length % 6) throw new RangeError('Invalid publication width');
  // The Rattle tuple is 16 bytes: f64 amount, u32 recipe count and
  // four individual bytes. A full-width row stays below the 24-byte
  // per-term audit workspace limit. Reject any narrowing on input.
  const count = owners.length / 6;
  const packet = new Float64Array(2 * count);
  const words = new Uint32Array(packet.buffer), bytes = new Uint8Array(packet.buffer);
  for (let i = 0, j = 0; i < owners.length; i += 6, j++) {
    packet[2*j] = owners[i];
    words[4*j+2] = owners[i+1];
    bytes[16*j+12] = owners[i+2];
    bytes[16*j+13] = owners[i+3];
    bytes[16*j+14] = owners[i+4];
    bytes[16*j+15] = owners[i+5];
    if (words[4*j+2] !== owners[i+1]) throw new RangeError('Invalid publication recipe count');
    for (let k = 0; k < 4; k++) {
      const value = bytes[16*j+12+k];
      if (value > 1 || value !== owners[i+2+k]) throw new RangeError('Invalid publication descriptor');
    }
  }
  return vectorReceipt(rt, packet, (fn, ptr, intact) => {
    const args = [ptr, BigInt(count), +published, +pinned, +spill, +port, plus, minus] as const;
    const raw = fn.publication(...args);
    intact();
    const flags = receiptWords('publication', 4, raw, fn.review_publication(...args));
    if (flags.some(v => v > 1)) throw new Error('Invalid publication flags');
    return { fixed: flags[0] === 1, anchored: flags[1] === 1, allZero: flags[2] === 1, dust: flags[3] === 1 };
  }) ?? legacyCalculation('stagecontrol.publication', () => {
    let fixed = true, anchored = true, allZero = published;
    for (let i = 0; i < owners.length; i += 6) {
      const amount = owners[i], single = owners[i+1] === 1;
      const userFixed = single && !!owners[i+2] && !owners[i+3];
      anchored &&= userFixed;
      if (amount !== 0) {
        fixed &&= userFixed;
        allZero &&= single && !owners[i+2] && !owners[i+4] && !!owners[i+5] && amount > 0 && amount < 1e-6;
      }
    }
    const dust = !pinned && !anchored && allZero && port && plus === 0 && minus === 0 && spill;
    return { fixed, anchored, allZero, dust };
  });
}

type Audit = {
  rhs: number;
  material: boolean;
  rate?: number;
  cap?: number;
  constrained: boolean;
  fixed: boolean;
  dust: boolean;
};

// This check is independent of the solver's locks. No estimate about a
// nearly tight row is itself sufficient to establish infeasibility.
export function audit(terms: number[], info: Audit) {
  const { material, constrained, fixed, dust, rhs } = info;
  const port = info.rate != null, capped = port && info.cap != null;
  const cap = info.cap ?? 0, rate = info.rate ?? 0;
  const [restart, limit, checkLimit, internal, direction, after] = vectorReceipt(rt, terms, (fn, ptr, intact) => {
    const args = [ptr, BigInt(terms.length / 3), rhs, cap, rate, +material,
      +port, +capped, +constrained, +fixed, +dust] as const;
    const raw = fn.audit(...args);
    intact();
    return receiptWords('audit', 6, raw, fn.review_audit(...args)).map(v => v === 1);
  }) ?? legacyCalculation('stagecontrol.audit', () => {
    let residual = -rhs, norm = Math.abs(rhs), net = 0, safe = true;
    for (let i = 0; i < terms.length; i += 3) {
      const coefficient = terms[i], amount = terms[i + 1], term = coefficient * amount;
      if (terms[i + 2]) {
        net += term;
        if (amount !== 0) safe &&= Number.isSafeInteger(coefficient) && Number.isSafeInteger(amount)
          && Number.isSafeInteger(term) && Number.isSafeInteger(net);
      }
      residual += term;
      norm += Math.abs(term);
    }
    const target = cap * rate, margin = Number.EPSILON * (5 + terms.length / 3);
    const tight = capped && Math.abs(net + target) <= margin * (norm + Math.abs(target));
    return [
      !Number.isFinite(norm) || (capped && -net > target),
      tight,
      tight && !(safe && Number.isSafeInteger(cap) && Number.isSafeInteger(rate) && Number.isSafeInteger(target)),
      material && !port && !safe,
      port && constrained && !safe && Math.abs(net) <= margin * norm,
      (material && !port && fixed && residual !== 0) || (!dust && Math.abs(residual) > margin * norm),
    ];
  });
  return { restart, limit, checkLimit, internal, direction, after };
}

// Each decision applies to one immutable row. Work on the exact dyadic
// representations, retaining the original order, intermediate limits and
// failure policy. No decoder or integer kernel is called from rt.call.
export function exactBalance(terms: readonly number[], rate?: number, cap?: number): -1 | 0 | 1 | undefined {
  if (!rattleOnly || !Array.isArray(terms) || terms.length % 3 || (cap != null
      && (typeof cap !== 'number' || typeof rate !== 'number'))) return;
  const row: readonly number[] = terms.slice(), n = row.length / 3;
  const capped = cap != null;
  const zero = rationalFromNumber(0);
  let sum = zero;
  let phase = 0, index: number = 0, status = sum ? 1 : 0;
  // Each row entry, the optional cap, the comparison and its receipt.
  for (let left = n + 3; left > 0; left--) {
    const off = 3 * index;
    const owner = index < n ? row[off + 2] : 0;
    if (owner !== 0 && owner !== 1) return;
    const coefficient = index < n ? row[off] : 0;
    const amount = index < n ? row[off + 1] : 0;
    if (typeof coefficient !== 'number' || typeof amount !== 'number') return;
    const args = [index, n, phase, owner, coefficient, amount, +capped, status] as const;
    const [command, next] = rt.call(({fn}) => {
      if (fn.balance_step === fn.review_balance_step) throw new Error('Aliased balance review');
      const [op, cursor] = receiptWords('balance_step', 2, fn.balance_step(...args), fn.review_balance_step(...args));
      if (!op || op > 8 || cursor > n || cursor !== index + Number(op <= 2)
          || (op === 3 && (phase !== 0 || !capped)) || (op === 4 && phase === 2)
          || (op !== 5 && op >= 3 && index !== n) || (op >= 6 && phase !== 2)) {
        throw new Error('Invalid balance step');
      }
      return [op, cursor] as const;
    }) ?? refuseLegacy('stagecontrol.balance_step');
    index = next;
    if (command === 1) continue;
    if (command === 2 || command === 3) {
      const a = rationalFromNumber(command === 2 ? coefficient : rate!);
      const b = rationalFromNumber(command === 2 ? amount : cap!);
      const product = a && b && multiplyRational(a, b);
      sum = sum && product && addRational(sum, product);
      status = sum ? 1 : 0;
      if (command === 3) phase = 1;
    } else if (command === 4) {
      const order = sum && zero && compareRational(sum, zero);
      status = order === -1 ? 2 : order === 0 ? 3 : order === 1 ? 4 : 0;
      phase = 2;
    } else {
      return command === 6 ? -1 : command === 7 ? 0 : command === 8 ? 1 : undefined;
    }
  }
  return refuseLegacy('stagecontrol.balance_step');
}

type History = { supply: boolean; demand: boolean; uncertain: boolean };

// A signed callback may itself use Rattle. Leave the runtime before
// invoking it and check the entire next command before each new call.
export function checkRow(terms: number[], info: Audit & { exportOnly: boolean; importOnly: boolean; last: boolean },
    history: History, balance: (cap?: number) => number | undefined) {
  const report = audit(terms, info);
  const cap = info.cap ?? 0;
  let cursor = 0, sign = 0;
  for (;;) {
    const args = [+report.restart, +report.limit, +report.checkLimit, +report.internal, +report.direction,
      +report.after, cap, +info.constrained, +info.exportOnly, +info.importOnly, +info.last,
      +history.supply, +history.demand, +history.uncertain, cursor, sign] as const;
    const next = rt.call(({fn}) => {
      const [command, a, b, c] = receiptWords('confirm', 4, fn.confirm(...args), fn.review_confirm(...args));
      return { command, supply: a === 1, demand: b === 1, uncertain: c === 1 };
    }) ?? legacyCalculation('stagecontrol.confirm', () => {
      const supply = history.supply || (report.limit && cap > 0);
      const demand = history.demand || (report.limit && cap < 0);
      const uncertain = history.uncertain || report.checkLimit || report.internal;
      const finish = report.after || (info.last && supply && demand && uncertain);
      const failed = cursor > 0 && (!sign || (cursor === 2 ? sign !== 2 : cursor === 4 ? sign === 3 : sign === 1));
      const expected = report.restart || failed ? 5
        : cursor < 1 && report.checkLimit ? 1
        : cursor < 2 && report.internal && info.constrained ? 2
        : cursor < 3 && report.direction && info.exportOnly ? 3
        : cursor < 4 && report.direction && info.importOnly ? 4
        : finish ? 5 : 0;
      return { command: expected, supply, demand, uncertain };
    });
    if (next.command === 0 || next.command === 5) return {
      replay: next.command === 5, supply: next.supply, demand: next.demand, uncertain: next.uncertain,
    };
    cursor = next.command;
    const value = balance(cursor === 1 ? cap : undefined);
    sign = value === -1 ? 1 : value === 0 ? 2 : value === 1 ? 3 : 0;
  }
}

// Strict-only operations. The comparison runs intentionally perform the
// full objective and never reuse an exact one-row pin.
export function hardStage(closed: boolean, fast: boolean, original: boolean, infeasible: boolean,
  tried: boolean, prior: boolean) {
  if (!rattleOnly) return 0;
  const args = [+closed, +fast, +original, +infeasible, +tried, +prior] as const;
  return rt.call(({fn}) => receiptWord('hard_stage', fn.hard_stage(...args), fn.review_hard_stage(...args)))
    ?? refuseLegacy('stagecontrol.hard_stage');
}

// Only a result with a partial-domain signal reaches
// this path. Source authority was established before the first stage.
// The callback is outside both Wasm transactions and is never retried.
export function reviewPartial(result: LpResult, state: {
  source: boolean; original: boolean; probe: boolean; unsafe: boolean;
  failed: boolean; tried: boolean; retained: boolean; rows: number; columns: number;
}, checkOriginal: () => LpResult): LpResult {
  if (!rattleOnly || !result.partialDomainInfeasible) return result;
  const args = [+state.source, +state.original, +state.probe, +state.unsafe, +state.failed,
    +(result.status === 'optimal' && result.x?.length === state.columns),
    +(result.optimalFaceCertificateComplete === false), +(result.partialDomainInfeasible === true), +state.tried,
    +state.retained, BigInt(state.rows), BigInt(state.columns), BigInt(result.unverifiedVariableIndices?.length ?? 0),
    BigInt(result.forcedZeroIndices?.length ?? 0)] as const;
  const granted = rt.call(({fn}) => receiptWord('partial_domain',
    fn.partial_domain(...args), fn.review_partial_domain(...args)))
    ?? refuseLegacy('stagecontrol.partial_domain');
  if (granted !== 1) return result;
  const trial = checkOriginal();
  const proof = [granted, +(trial.status === 'infeasible'), +(trial.infeasibleCertificateComplete === true),
    +(trial.equationConflict != null), +(trial.partialDomainInfeasible != null)] as const;
  const confirmed = rt.call(({fn}) => receiptWord('partial_separation',
    fn.partial_separation(...proof), fn.review_partial_separation(...proof)))
    ?? refuseLegacy('stagecontrol.partial_separation');
  return confirmed === 1 ? trial : result;
}

export function reuseLock(store: boolean, exact: boolean, inspect: boolean, eligible: boolean, verified: boolean,
  tail: boolean, unique: boolean, current = false, fair = false, mixed = false) {
  if (!rattleOnly) return 0;
  const args = [+store, +exact, +inspect, +eligible, +tail, +unique, +verified, +current, +fair, +mixed] as const;
  return rt.call(({fn}) => receiptWord('lock_reuse', fn.lock_reuse(...args), fn.review_lock_reuse(...args)))
    ?? refuseLegacy('stagecontrol.lock_reuse');
}
