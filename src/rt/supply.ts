import type { SourceBoundaryEncoding } from '../exact/sourceBoundary';
import type { Boundary, DriverNode, Recipe } from '../linsolve';
import type { BreakpointSupplyGroup } from '../breakpoint-cut';
import type { IndeterminateReason } from '../determination';
import { legacyCalculation, legacySolve } from './execution';
import { runtime, type KernelApi } from './runtime';
import { wasm } from './supply.generated';

const rt = runtime('supply', wasm);
const u32 = (x: number) => Number.isInteger(x) && x >= 0 && x <= 0xffff_ffff;

// A plausible code is not enough. Reject a different choice before it
// can change a probe budget, transfer a cap or hide a missing certificate.
function checked(value: unknown, replay: unknown, field: string): number {
  if (typeof value !== 'number' || !Object.is(value, replay)) throw new Error('Invalid supply ' + field);
  return value;
}

type Entry = KernelApi['fn'][string];
function independent(primary: Entry, review: Entry) {
  if (typeof primary !== 'function' || typeof review !== 'function' || primary === review)
    throw new Error('Missing independent supply review');
}

function codeOf(primary: Entry, review: Entry, args: readonly number[], field: string, max: number, min = 0) {
  independent(primary, review);
  const code = checked(primary(...args), review(...args), field);
  if (!Number.isInteger(code) || Object.is(code, -0) || code < min || code > max)
    throw new Error('Malformed supply ' + field);
  return code;
}

// Keep the submitted row off the shared scratch while Rattle replays
// the original instructions. An unwritten slot may not reuse the answer.
function sameRow(first: number[], replay: Float64Array) {
  if (first.length !== replay.length) throw new Error('Detached supply row');
  for (let i=0; i<first.length; i++) checked(first[i],replay[i],'coefficient');
}

// A projected value is a physical quantity, not a direction test on
// the host. In particular the opposite port is +0 for either signed zero.
export function positivePart(value: number, negate = false): number {
  return rt.call(({ fn }) => {
    independent(fn.gross, fn.review_gross);
    return checked(fn.gross(0, +negate, value), fn.review_gross(0, +negate, value), 'positive part');
  }) ?? legacyCalculation('supply.positivePart', () => Math.max(0, negate ? -value : value));
}

export function magnitudeRange(lo: number, hi: number) {
  return rt.call(({ fn }) => {
    independent(fn.magnitude, fn.review_magnitude);
    const first = fn.magnitude(lo, hi);
    if (!Array.isArray(first) || first.length !== 2) throw new Error('Missing magnitude interval');
    const [min, max] = first, replay = fn.review_magnitude(lo, hi);
    if (!Array.isArray(replay) || replay.length !== 2) throw new Error('Missing magnitude replay');
    return { min: checked(min, replay[0], 'lower magnitude'), max: checked(max, replay[1], 'upper magnitude') };
  }) ?? legacyCalculation('supply.magnitudeRange', () => {
    const a = Math.abs(lo), b = Math.abs(hi);
    return { min: lo <= 0 && hi >= 0 ? 0 : Math.min(a, b), max: Math.max(a, b) };
  });
}

export function portFace(into: boolean, out: boolean, produces: boolean, consumes: boolean) {
  const role = rt.call(({ fn }) => codeOf(fn.port_face, fn.review_port_face,
    [+into, +out, +produces, +consumes], 'supply face', 2))
    ?? legacyCalculation('supply.portFace', () => into ? 0 : out || !consumes ? 1 : produces ? 2 : 0);
  return role === 0 ? 'keep' : role === 1 ? 'omit' : 'split';
}

type Direction = 'input' | 'output';

export function grossRate(recipe: Recipe, material: string, direction: Direction, usePorts = true): number | undefined {
  if (!rt.enabled) return undefined;
  const gross = usePorts ? recipe.materialFlows?.[material] : undefined;
  const value = gross ? gross[direction] : recipe.rates[material] ?? 0;
  if (typeof value !== 'number') return undefined;
  return rt.call(({ fn }) => {
    independent(fn.gross, fn.review_gross);
    const args = [Number(!!gross),Number(direction === 'input'),value] as const;
    return checked(fn.gross(...args),fn.review_gross(...args),'gross rate');
  });
}

/** Can a signed net formula also describe a single physical input or output? */
export function singleSide(input: number, output: number, net: number): boolean {
  return rt.call(({ fn }) => {
    return codeOf(fn.single_side, fn.review_single_side, [input, output, net], 'single side', 1) === 1;
  }) ?? legacyCalculation('supply.singleSide', () => Number.isFinite(net) &&
    ((input > 0 && output === 0 && input === -net) || (output > 0 && input === 0 && output === net)));
}

export function boundaryRole(boundary: Boundary, limit: number) {
  if (!rt.enabled) return undefined;
  const penalty = boundary.penaltyIn ?? 0, maximize = !!boundary.maximizeImport, demand = boundary.minExport != null;
  return rt.call(({ fn }) => {
    const args = [limit,penalty,+maximize,+demand] as const;
    const code = codeOf(fn.boundary_role, fn.review_boundary_role, args, 'boundary role', 2);
    return code === 0 ? 'none' : code === 1 ? 'supply' : 'demand';
  });
}

// Match only ports of materials with an explicit task. Ordinary records may
// have non-enumerable own entries. For inherited tables, retain direct lookup.
function ownPorts(table: object) {
  const prototype = Object.getPrototypeOf(table);
  return prototype === null || prototype === Object.prototype;
}

export function sourceMarks(
  drivers: readonly DriverNode[],
  directions: ReadonlyMap<string, ReadonlySet<Direction>>,
  measure: (recipe: Recipe, material: string, direction: Direction) => number,
) {
  const indices = new Map<string, number>();
  const slots: number[] = [], tags: number[] = [], rates: number[] = [];
  const record = (slot: number, tag: number, rate: number) => {
    slots.push(slot);
    tags.push(tag);
    rates.push(rate);
  };
  const direct = directions.size <= 1 || [...directions.keys()].some(key => key in Object.prototype);
  for (const driver of drivers) {
    const slot = indices.get(driver.id) ?? indices.size;
    indices.set(driver.id, slot);
    // Every slot has a pin record, including unpinned drivers. A user zero
    // and a solver zero deliberately have different tags.
    record(slot, driver.fixedCount == null ? 0 : driver.fixedCountOrigin === 'solver' ? 2 : 1, 0);
    if (!directions.size) continue;
    for (const recipe of driver.recipes) {
      const gross = recipe.materialFlows;
      const materials = direct || !ownPorts(recipe.rates) || (gross && !ownPorts(gross))
        ? directions.keys() : new Set([...Object.getOwnPropertyNames(recipe.rates),
          ...(gross ? Object.getOwnPropertyNames(gross) : [])]);
      for (const key of materials) {
        const ports = directions.get(key);
        if (!ports || (!(key in recipe.rates) && !(gross && key in gross))) continue;
        for (const direction of ports) record(slot, 3, measure(recipe, key, direction));
      }
    }
  }
  // All lookups and gross-rate calls precede the scratch lease. Rattle
  // reduces the full stream, including duplicate ids and repeated ports.
  const size = indices.size, count = slots.length, bytes = size + count * 13;
  const receipt = bytes <= 0x2000_0000 ? rt.call(api => {
    const { ptr, buffer } = api.workspace(bytes);
    const slotPtr = ptr + BigInt(count * 8), tagPtr = slotPtr + BigInt(count * 4);
    const markPtr = tagPtr + BigInt(count), n = BigInt(count);
    const values = new Float64Array(buffer, Number(ptr), count);
    const owners = new Uint32Array(buffer, Number(slotPtr), count);
    const kinds = new Uint8Array(buffer, Number(tagPtr), count);
    const out = new Uint8Array(buffer, Number(markPtr), size);
    values.set(rates);
    owners.set(slots);
    kinds.set(tags);
    independent(api.fn.mark_sources, api.fn.review_mark_sources);
    const run = (review: boolean) => {
      out.fill(255);
      const args = [markPtr, BigInt(size), slotPtr, n, tagPtr, n, ptr, n] as const;
      const processed = review ? api.fn.review_mark_sources(...args) : api.fn.mark_sources(...args);
      if (processed !== n || buffer !== api.memory.buffer)
        throw new Error('Incomplete supply marks');
      for (let i = 0; i < count; i++) {
        if (owners[i] !== slots[i] || kinds[i] !== tags[i] || !Object.is(values[i], rates[i]))
          throw new Error('Changed supply facts');
      }
    };
    run(false);
    const saved = out.slice();
    run(true);
    for (let i = 0; i < size; i++) {
      if (saved[i] > 3 || saved[i] !== out[i]) throw new Error('Invalid supply mark');
    }
    return saved;
  }) : undefined;
  const marks = receipt ?? legacyCalculation('supply.markSources', () => {
    const result = new Uint8Array(size);
    for (let i = 0; i < count; i++) {
      const slot = slots[i];
      if (tags[i] === 3 && rates[i] > 0) result[slot] = 3;
      else if (tags[i] === 1 && result[slot] !== 3) result[slot] = 1;
      else if (tags[i] === 2 && !result[slot]) result[slot] = 2;
    }
    return result;
  });
  for (const [id, slot] of indices) indices.set(id, marks[slot]);
  return indices;
}

// A material can affect spill direction even if there is no positive
// target. In particular, an absent limit differs from a zero limit on the wire.
export function supplyClass(
  hold: boolean, maximize: boolean, penalty: number, limit: number | undefined, tol: number,
): 0 | 1 | 2 {
  return rt.call(({ fn }) => {
    const args = [+hold,+maximize,penalty,+(limit != null),limit ?? 0,tol] as const;
    return codeOf(fn.supply_class, fn.review_supply_class, args, 'class', 2) as 0 | 1 | 2;
  }) ?? legacyCalculation('supply.class', (): 0 | 1 | 2 => {
    if (hold || !(maximize || penalty < 0)) return 0;
    return limit != null && limit > tol ? 2 : 1;
  });
}

export function probeLimit(count: number): number | undefined {
  if (!u32(count)) return undefined;
  return rt.call(({ fn }) => {
    return codeOf(fn.probe_limit, fn.review_probe_limit, [count], 'probe limit', 256, 64);
  });
}

type SupplyBranch = { kind: 'fair' | 'subset' | 'end' | 'limit'; mask: number };

// A bit chooses the corresponding signed net input for the objective.
// 'limit' has no implication for feasibility. 'end' exhausts the plan.
export function supplyBranches(
  variable: number, forcedExport: boolean, multiple: boolean, step: number,
): SupplyBranch {
  const valid = u32(variable) && u32(step) && typeof forcedExport === 'boolean' && typeof multiple === 'boolean';
  const receipt = valid ? rt.call<SupplyBranch>(({ fn }) => {
    independent(fn.supply_branch, fn.review_supply_branch);
    const args = [variable, +forcedExport, +multiple, step] as const;
    const pair = fn.supply_branch(...args);
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error('Missing supply branch');
    const [kind, mask] = pair;
    if (typeof kind !== 'number' || !u32(kind) || Object.is(kind, -0) || kind > 3 ||
        typeof mask !== 'number' || !u32(mask) || Object.is(mask, -0) || mask >= 4096 ||
        ((kind === 0 || kind === 3) && mask !== 0) ||
        fn.review_supply_branch(...args, kind, mask) !== 1) throw new Error('Invalid supply branch');
    return { kind: kind === 1 ? 'fair' : kind === 2 ? 'subset' : kind === 0 ? 'end' : 'limit', mask };
  }) : undefined;
  return receipt ?? legacyCalculation('supply.branches', (): SupplyBranch => {
    if (!valid || variable > 12) return { kind: 'limit', mask: 0 };
    const count = 2 ** variable;
    if (step >= count) return { kind: 'end', mask: 0 };
    if (!forcedExport && (multiple || variable === 0)) {
      if (step === 0) return { kind: 'fair', mask: count - 1 };
      return { kind: 'subset', mask: step - 1 };
    }
    return { kind: 'subset', mask: step || 0 };
  });
}

export function retryProjection(conflict: boolean, missing: number, numeric: boolean, basisIssue: boolean) {
  if (!u32(missing)) return undefined;
  return rt.call(({ fn }) => codeOf(fn.retry_projection, fn.review_retry_projection,
    [+conflict, missing, +numeric, +basisIssue], 'projection retry', 1) === 1);
}

export function preferRetry(conflict: boolean, missing: number, original: number) {
  if (!u32(missing) || !u32(original)) return undefined;
  return rt.call(({ fn }) => codeOf(fn.prefer_retry, fn.review_prefer_retry,
    [+conflict, missing, original], 'retry choice', 1) === 1);
}

interface Flow {
  value: number;
  determined: boolean;
  range?: { max: number; optimal?: { max: number } };
  indeterminateReason?: IndeterminateReason;
}

export type SupplyDecision = { action: 'fail' }
  | { action: 'skip'; numericFallback: boolean }
  | { action: 'use'; numericFallback: boolean; target: number };

// Only select the measurement. The caller retains the exact rational object,
// and validates its encoding against the original LP before carrying it over.
export function selectTarget(flow: Flow | undefined, complete: boolean, tolerance: number): SupplyDecision | undefined {
  if (!rt.enabled) return undefined;
  const available = !!flow && flow.indeterminateReason !== 'verification-incomplete';
  const numeric = flow?.indeterminateReason === 'numeric-range-unavailable';
  const upper = flow?.range?.optimal?.max ?? flow?.range?.max;
  const value = flow?.value;
  const fixed = !!flow?.determined;
  if ((upper != null && typeof upper !== 'number') || (value != null && typeof value !== 'number')) return undefined;
  return rt.call<SupplyDecision | undefined>(({ fn }) => {
    const args = [+available,+numeric,+complete,+fixed,Number(upper != null),
      value ?? NaN,upper ?? NaN,tolerance] as const;
    const code = codeOf(fn.select_target, fn.review_select_target, args, 'target', 6);
    if (code === 0) return { action: 'fail' };
    if (code === 1 || code === 2) return { action: 'skip', numericFallback: code === 2 };
    const target = code === 4 || code === 6 ? upper : value;
    if (target == null || !Number.isFinite(target) || target <= tolerance) return undefined;
    return { action: 'use', target, numericFallback: code >= 5 };
  });
}

export function verificationState(conflict: boolean, failed: boolean, numeric: boolean) {
  return rt.call(({ fn }) => {
    const code = codeOf(fn.verification_state, fn.review_verification_state,
      [+conflict, +failed, +numeric], 'verification state', 2);
    return code === 0 ? 'unchanged' : code === 1 ? 'numeric' : 'failed';
  });
}

type Allocation = {
  index: number;
  regionId: string;
  supply: { id: string; material: string };
};
type Drivers = ReadonlyMap<string, DriverNode>;
type Indices = ReadonlyMap<string, number>;
type Write = (slot: number, kind: number, rate?: number) => void;

// The caller has a comparison-only row builder. Never use it after a
// failed or missing receipt in a strict solve, even for an all-zero row.
function unavailable(route: string): undefined {
  legacySolve(route);
  return undefined;
}

// Layout is [row f64][rates f64][column u32][operation u32]. Repeated
// columns must be applied in encounter order, even for cancelling terms.
function assemble(size: number, fill: (write: Write) => void): number[] | undefined {
  if (!rt.enabled) return unavailable('supply.assemble');
  if (!u32(size) || size * 8 > 0x2000_0000) return undefined;
  const slots: number[] = [], kinds: number[] = [], rates: number[] = [];
  let valid = true;
  fill((slot, kind, rate) => {
    if (!u32(slot) || slot >= size || (kind !== 1 && kind !== 5 && typeof rate !== 'number')) {
      valid = false;
      return;
    }
    slots.push(slot);
    kinds.push(kind);
    rates.push(rate ?? 0);
  });
  const count = slots.length;
  const bytes = size * 8 + count * 16;
  if (!valid || bytes > 0x2000_0000) return undefined;
  return rt.call(api => {
    independent(api.fn.assemble, api.fn.review_assemble);
    const { ptr, buffer } = api.workspace(bytes);
    const values = ptr + BigInt(size * 8);
    const indices = values + BigInt(count * 8);
    const operations = indices + BigInt(count * 4);
    new Float64Array(buffer, Number(ptr), size).fill(0);
    new Float64Array(buffer, Number(values), count).set(rates);
    new Uint32Array(buffer, Number(indices), count).set(slots);
    new Uint32Array(buffer, Number(operations), count).set(kinds);
    const n = BigInt(count);
    const args = [ptr,BigInt(size),indices,n,operations,n,values,n] as const;
    const response = () => {
      const after = api.memory.buffer;
      const packedSlots = new Uint32Array(after, Number(indices), count);
      const packedKinds = new Uint32Array(after, Number(operations), count);
      const packedRates = new Float64Array(after, Number(values), count);
      for (let i=0; i<count; i++) {
        if (packedSlots[i] !== slots[i] || packedKinds[i] !== kinds[i] || !Object.is(packedRates[i],rates[i]))
          throw new Error('Changed supply instruction');
      }
      return new Float64Array(after,Number(ptr),size);
    };
    if (api.fn.assemble(...args) !== undefined) throw new Error('Invalid supply assembly');
    const first = response();
    const row = Array.from(first);
    first.fill(0);
    if (api.fn.review_assemble(...args) !== undefined) throw new Error('Invalid supply replay');
    sameRow(row,response());
    return row;
  }) ?? unavailable('supply.assemble');
}

/** Enter signed rates in model order. Equal columns must be added, not
 * replaced. External input is positive and external output negative. */
export function balanceRow(
  size: number, terms: readonly (readonly [number, number])[], external?: readonly [number, number],
): number[] {
  return assemble(size, write => {
    for (const [column, value] of terms) write(column, 0, value);
    if (external) { write(external[0], 1); write(external[1], 4, 1); }
  }) ?? legacyCalculation('supply.balanceRow', () => {
    const row = new Array<number>(size).fill(0);
    for (const [column, value] of terms) row[column] += value;
    if (external) { row[external[0]] += 1; row[external[1]] -= 1; }
    return row;
  });
}

export function projection(
  size: number, drivers: Drivers, scaleIdx: Indices, group: BreakpointSupplyGroup, allocations: readonly Allocation[],
) {
  return assemble(size, write => {
    for (const id of group.regionDriverIds) drivers.get(id)?.recipes.forEach((recipe, ri) => {
      write(scaleIdx.get(`${id}#${ri}`)!, 0, recipe.rates[group.material] ?? 0);
    });
    for (const a of allocations) {
      if (a.supply.material === group.material && a.regionId === group.regionId) write(a.index, 1);
    }
  });
}

export function grossRow(
  size: number, drivers: Drivers, scaleIdx: Indices, ids: readonly string[],
  material: string, direction: Direction, allocations: readonly Allocation[],
  matches: (a: Allocation) => boolean, slack: number,
) {
  return assemble(size, write => {
    for (const a of allocations) if (matches(a)) write(a.index, 5);
    write(slack, 5);
    for (const id of ids) drivers.get(id)?.recipes.forEach((recipe, ri) => {
      const gross = recipe.materialFlows?.[material];
      const column = scaleIdx.get(`${id}#${ri}`)!;
      if (gross) write(column, 4, gross[direction]);
      else write(column, direction === 'input' ? 2 : 3, recipe.rates[material] ?? 0);
    });
  });
}

type SourceColumns = { positive: number; negative: number; cap?: boolean }
  | { allocations: readonly Allocation[]; matches: (a: Allocation) => boolean };
type SourceOptions = SourceColumns & {
  slack: number;
  target: number;
  utilization?: number;
  source?: SourceBoundaryEncoding;
  parts?: readonly { index: number; value: number }[];
};
type SourceRows = { A: number[][]; b: number[] };

// Only encode column identity here. Source certificates and candidate-only
// markings belong to the caller. The numeric kernel writes each coefficient,
// flips signs and selects the RHS, including separate rows for exact parts.
export function sourceRows(size: number, options: SourceOptions): SourceRows | undefined {
  if (!rt.enabled) return unavailable('supply.sourceRows');
  if (!u32(size) || !size || size * 12 > 0x2000_0000) return undefined;
  const { slack, utilization, target, source } = options;
  const parts = options.parts?.map(({ index, value }) => ({ index, value })) ?? [];
  const cut = 'allocations' in options;
  const cap = !cut && !!options.cap;
  const fair = utilization != null;
  if (typeof target !== 'number' || (cap && (source || fair))) return undefined;
  const factored = source?.kind === 'factored';
  const direct = source?.kind === 'direct';
  if (factored ? parts.length !== source.parts.length
      || parts.some((part, i) => !Object.is(part.value, source.parts[i])) : parts.length) return undefined;

  const roles = new Map<number, number>();
  const mark = (column: number, role: number) => {
    if (!u32(column) || column >= size || roles.has(column)) return false;
    roles.set(column, role);
    return true;
  };
  if (!mark(slack, 3) || (fair && !mark(utilization, 4))) return undefined;
  if (cut) {
    for (const allocation of options.allocations) {
      if (options.matches(allocation) && !mark(allocation.index, 1)) return undefined;
    }
  } else if (!mark(options.positive, 1) || !mark(options.negative, 2)) return undefined;
  for (const part of parts) if (!mark(part.index, 5)) return undefined;

  const encoding = direct ? 1 : factored ? 2 : cap ? 3 : 0;
  const [a, b, c] = direct ? source.row : [factored ? source.factor : 0, 0, 0];
  const right = direct ? source.rhs : 0, sign = factored ? source.sign : 0;
  return rt.call(api => {
    independent(api.fn.source_row, api.fn.review_source_row);
    if (parts.length) independent(api.fn.source_part, api.fn.review_source_part);
    const { ptr, buffer } = api.workspace(size * 12);
    const n = BigInt(size);
    const rolePtr = ptr + 8n * n;
    const columns = new Uint32Array(buffer, Number(rolePtr), size);
    columns.fill(0);
    for (const [index, role] of roles) columns[index] = role;
    const args = [ptr,n,rolePtr,n,encoding,+fair,+cut,target,a,b,c,right,sign] as const;
    const row = () => new Float64Array(api.memory.buffer,Number(ptr),size);
    const active = () => {
      const actual = new Uint32Array(api.memory.buffer,Number(rolePtr),size);
      for (let i=0; i<size; i++)
        if (actual[i] !== (roles.get(i) ?? 0)) throw new Error('Changed supply column');
      return row();
    };
    row().fill(NaN);
    const answer = api.fn.source_row(...args);
    const first = Array.from(active());
    row().fill(NaN);
    const rhs = checked(answer,api.fn.review_source_row(...args),'source RHS');
    sameRow(first,active());
    const result: SourceRows = { A: [first], b: [rhs] };
    for (const part of parts) {
      const item = [ptr,n,BigInt(part.index),BigInt(utilization ?? 0),+fair,part.value] as const;
      row().fill(0);
      const response = api.fn.source_part(...item);
      const aux = Array.from(row());
      row().fill(0);
      const value = checked(response,api.fn.review_source_part(...item),'source part RHS');
      sameRow(aux,row());
      result.A.push(aux);
      result.b.push(value);
    }
    return result;
  }) ?? unavailable('supply.sourceRows');
}

// The published path has a total contract: return the entire reviewed
// block or refuse. An invalid layout must never trigger a local repair.
// This one reference implementation is stripped from the strict package.
export function compiledRows(size: number, options: SourceOptions): SourceRows {
  return sourceRows(size, options) ?? legacyCalculation('supply.compiledRows', () => {
    const { source, target, slack, utilization, parts = [] } = options;
    const row = new Array<number>(size).fill(0);
    const cut = 'allocations' in options;
    const scale = source?.kind === 'direct' ? source.row[0] : source?.kind === 'factored' ? source.factor : 1;
    const rhs = source?.kind === 'direct' ? source.rhs : source?.kind === 'factored' ? 0
      : !cut && options.cap ? Math.max(0, target) : target;
    if (cut) {
      for (const allocation of options.allocations) if (options.matches(allocation)) row[allocation.index] = scale;
    } else {
      row[options.positive] = scale;
      row[options.negative] = source?.kind === 'direct' ? source.row[1] : -scale;
    }
    const unit = !cut && source?.kind === 'direct' ? source.row[2] : scale;
    row[slack] = utilization == null ? unit : -unit;
    if (utilization != null) row[utilization] = source?.kind === 'factored' ? 0
      : !source && !cut ? 0 - rhs : -rhs;
    const A = [row], b = [utilization == null ? rhs : 0];
    for (const part of parts) {
      if (source?.kind === 'factored') row[part.index] = -source.sign;
      const auxiliary = new Array<number>(size).fill(0);
      auxiliary[part.index] = 1;
      if (utilization != null) auxiliary[utilization] = -part.value;
      A.push(auxiliary);
      b.push(utilization == null ? part.value : 0);
    }
    return { A, b };
  });
}

export function importCap(size: number, positive: number, negative: number, slack: number, target: number) {
  return sourceRows(size, { positive, negative, slack, target, cap: true });
}

// An active demand has already reserved its delivery in the boundary row.
// Clearing the excess then selects the demand slack instead of the port.
export function zeroRow(size: number, normal: number, limit = 0, demandSlack?: number): number[] | undefined {
  if (!rt.enabled) return unavailable('supply.zeroRow');
  if (!u32(size) || size * 8 > 0x2000_0000 || !u32(normal) || normal >= size
    || (demandSlack != null && (!u32(demandSlack) || demandSlack >= size))) return undefined;
  return rt.call(api => {
    independent(api.fn.clear_row, api.fn.review_clear_row);
    const { ptr, buffer } = api.workspace(size * 8);
    new Float64Array(buffer, Number(ptr), size).fill(0);
    const args = [ptr,BigInt(size),BigInt(normal),BigInt(demandSlack ?? 0),Number(demandSlack != null),limit] as const;
    if (api.fn.clear_row(...args) !== undefined) throw new Error('Invalid supply clear');
    const first = new Float64Array(api.memory.buffer,Number(ptr),size);
    const row = Array.from(first);
    first.fill(0);
    if (api.fn.review_clear_row(...args) !== undefined) throw new Error('Invalid supply clear');
    sameRow(row,new Float64Array(api.memory.buffer,Number(ptr),size));
    return row;
  }) ?? unavailable('supply.zeroRow');
}
