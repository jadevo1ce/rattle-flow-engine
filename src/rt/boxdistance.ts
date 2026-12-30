import { flowKernelEnabled } from '../flow-kernel';
import type { Graph, SolveResult } from '../linsolve';
import { legacyCalculation } from './execution';
import { boxRate } from './boxscale';
import { wasm } from './boxdistance.generated';
import { runtime } from './runtime';

const rt = runtime('boxdistance', wasm);
type Row = readonly [number, number, number, number];
const count = (x: number) => Number.isInteger(x) && x >= 0 && x <= 4096;

// All projections use the immutable packet. A changed packet, missing
// receipt or invalid replay can only forfeit a potential pruning step.
function unchanged(memory: WebAssembly.Memory, ptr: bigint, data: Uint32Array) {
  const echo = new Uint32Array(memory.buffer, Number(ptr), data.length);
  for (let j = 0; j < data.length; j++)
    if (echo[j] !== data[j]) throw new Error('Changed integer cut input');
}

export function lowerDistance(rows: readonly Row[], lead: number, pinned: number, cap: number): boolean {
  if (!Array.isArray(rows) || !rows.length || rows.length > 32
    || !count(lead) || !lead || !count(pinned) || !count(cap) || !cap) return false;
  const data = new Uint32Array(4 * rows.length);
  for (let i = 0; i < data.length; i += 4) {
    const r = rows[i / 4];
    if (!Array.isArray(r) || r.length !== 4) return false;
    const lo = r[0], hi = r[1], min = r[2], inc = r[3];
    if (!count(lo) || !lo || !count(hi) || !count(min) || !count(inc)
      || hi < lo || hi > lo + 1 || (inc !== 0 && lo !== hi)) return false;
    data[i] = lo; data[i+1] = hi; data[i+2] = min; data[i+3] = inc;
  }
  if (!flowKernelEnabled) {
    let low = 0, high = 0, base = pinned, best = 0, total = pinned * lead, peak = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lo = data[i], hi = data[i+1], min = data[i+2], inc = data[i+3];
      low += lo * min;
      high += hi * min;
      base += min;
      best += inc;
      total += lo * inc;
      peak = Math.max(peak, hi);
    }
    const authorized = (q: number) => total === cap
      && low + q * lead <= cap && cap < low + (q + 1) * lead
      && (best + q < base || high + q * lead + (best + q - base) * peak < cap);
    return referenceDistanceCut(low, cap, lead, authorized);
  }
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(data.byteLength);
    new Uint32Array(buffer, Number(ptr), data.length).set(data);
    const n = BigInt(data.length / 4);
    const code = fn.lower(ptr, n, lead, pinned, cap);
    unchanged(memory, ptr, data);
    if (Object.is(code, 0)) return false;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 4097
      || fn.audit_lower(ptr, n, lead, pinned, cap, code) !== 1) throw new Error('Invalid box distance receipt');
    unchanged(memory, ptr, data);
    return true;
  }) === true;
}

// A deliberately narrow structural certificate. Only the original binary64
// rates participate: no priority, breakpoint, decimal override, cap, alternate
// recipe or other preceding objective may be silently projected away.
function plain(value: object, ...keys: string[]) {
  return Object.getPrototypeOf(value) === Object.prototype
    && Object.getOwnPropertyNames(value).every(k => {
      const field = Object.getOwnPropertyDescriptor(value, k);
      return field?.enumerable && 'value' in field && keys.includes(k);
    });
}

export function distanceCut(
  graph: Graph, ids: readonly string[], reference: ReadonlyMap<string, number>,
  bounds: ReadonlyMap<string, { min?: number }>, incumbent: SolveResult,
  counts: readonly number[], supply: number,
): boolean {
  if (ids.length < 2 || ids.length > 33 || ids.length !== counts.length
    || reference.size !== ids.length || incumbent.verification?.complete !== true
    || incumbent.verification.issues.length || incumbent.status === 'conflict'
    || graph.breakpointSupplies?.length || !plain(graph, 'drivers', 'boundaries',
      'strictClosedMaterials', 'breakpointSupplies')) return false;
  const { drivers, boundaries, strictClosedMaterials: closed } = graph;
  if (drivers.length !== incumbent.scales.length || new Set(ids).size !== ids.length) return false;
  let material: string, cap: number;
  const outlets = new Set<string>();
  if (boundaries.length) {
    if (boundaries.length > 33 || closed?.length || supply !== -1 || drivers.length !== ids.length) return false;
    const sources = boundaries.filter(b => b.maximizeImport === true);
    if (sources.length !== 1) return false;
    const source = sources[0];
    if (!plain(source, 'material', 'maxImport', 'maximizeImport', 'importOnly')
      || source.importOnly !== true || source.maxImport == null) return false;
    material = source.material;
    cap = source.maxImport;
    if (incumbent.externals.find(e => e.material === material)?.value !== cap) return false;
    for (const b of boundaries) if (b !== source) {
      if (!plain(b, 'material') || b.material === material || outlets.has(b.material)) return false;
      outlets.add(b.material);
    }
  } else {
    if (closed?.length !== 1 || supply !== 0 || drivers.length !== ids.length + 1) return false;
    material = closed[0];
    const sink = drivers.find(d => d.fixedCount != null);
    if (!sink || !plain(sink, 'id', 'recipes', 'fixedCount') || sink.fixedCount == null
      || sink.recipes.length !== 1 || !plain(sink.recipes[0], 'id', 'rates')
      || !Object.hasOwn(sink.recipes[0].rates, material)
      || !plain(sink.recipes[0].rates, material) || sink.recipes[0].rates[material] !== -1
      || incumbent.scales.find(s => s.driver === sink.id)?.value !== sink.fixedCount) return false;
    cap = sink.fixedCount;
  }
  if (!count(cap) || !cap || new Set(drivers.map(d => d.id)).size !== drivers.length) return false;
  let lead = 0, pinned = 0;
  const rows: Row[] = [];
  for (const [index, id] of ids.entries()) {
    const d = drivers.find(v => v.id === id);
    if (!d || d.discrete !== true || !plain(d, 'id', 'recipes', 'discrete')
      || d.recipes.length !== 1 || !plain(d.recipes[0], 'id', 'rates')) return false;
    const { rates } = d.recipes[0];
    if (!plain(rates, material, ...outlets)
      || !Object.hasOwn(rates, material) || typeof rates[material] !== 'number'
      || Object.entries(rates).some(([key, x]) => key !== material
        && (!outlets.has(key) || typeof x !== 'number' || !(x >= 0 && x <= 4096)))) return false;
    const rate = boundaries.length ? -rates[material] : rates[material];
    if (!(rate >= 1 && rate <= 4096)) return false;
    const ref = reference.get(id), inc = counts[index];
    if (incumbent.scales.find(s => s.driver === id)?.value !== inc) return false;
    if (ref === 0) {
      // Enclose the exact binary64 coefficient. The kernel also requires
      // equality of these two endpoints for any nonzero incumbent count.
      const span = boxRate(rate, full, false);
      if (!span) return false;
      rows.push([span[0], span[1], bounds.get(id)?.min ?? 0, inc]);
    } else {
      if (lead || typeof ref !== 'number' || !(ref >= 1 && inc <= ref && ref <= 4096)) return false;
      lead = rate;
      pinned = inc;
    }
  }
  return lowerDistance(rows, lead, pinned, cap);
}

// Exported only for the isolated reference build's positive control.
// A refused optional cut in a live kernel must keep searching.
export function referenceDistanceCut(low: number, cap: number, lead: number, authorized: (q: number) => boolean) {
  return legacyCalculation('integer.boxDistance', () => low <= cap && authorized(Math.floor((cap - low) / lead)));
}

export function referenceLatticeCut(floor: number, ceil: number) {
  return legacyCalculation('integer.latticeDistance', () => floor > ceil + 1);
}

const tick = 1024;
const full = 4096;

// Rattle derives the lower bound and the incumbent envelope from the
// same rows. The reported binary64 distance must also fit that envelope.
export function lowerLattice(rows: readonly Row[], distance = 0): boolean {
  if (!Array.isArray(rows) || !rows.length || rows.length > 32) return false;
  const data = new Uint32Array(rows.length * 4);
  for (let i = 0; i < data.length; i += 4) {
    const r = Object.hasOwn(rows, i / 4) && rows[i / 4];
    if (!Array.isArray(r) || r.length !== 4 || !Object.hasOwn(r, 0) || !Object.hasOwn(r, 1)
      || !Object.hasOwn(r, 2) || !Object.hasOwn(r, 3)) return false;
    const l = r[0], lo = r[1], hi = r[2], p = r[3];
    if (!Number.isInteger(l) || l < 0 || l > full * tick
      || !count(lo) || !count(hi) || lo > hi || !count(p)) return false;
    data[i] = l; data[i+1] = lo; data[i+2] = hi; data[i+3] = p;
  }
  if (!Number.isFinite(distance) || distance < 0) return false;
  if (!flowKernelEnabled) {
    let floor = 0, ceil = 0;
    for (let i = 0; i < data.length; i += 4) {
      const l = data[i], lo = data[i+1], hi = data[i+2], p = data[i+3];
      const rest = l & (tick - 1);
      floor += Math.max(lo * tick - l - 1, l - hi * tick, Math.min(rest, tick - 1 - rest));
      ceil += Math.abs(p * tick - l) + 1;
    }
    return distance * tick <= ceil && referenceLatticeCut(floor, ceil);
  }
  return rt.call(({fn, memory, workspace}) => {
    const {ptr, buffer} = workspace(data.byteLength);
    new Uint32Array(buffer, Number(ptr), data.length).set(data);
    const n = BigInt(data.length / 4);
    const code = fn.lattice(ptr, n);
    unchanged(memory, ptr, data);
    if (Object.is(code, 0)) return false;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 134217729)
      throw new Error('Invalid lattice code');
    const limit = fn.audit_lattice(ptr, n, code);
    unchanged(memory, ptr, data);
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 134217760)
      throw new Error('Invalid lattice receipt');
    const accepted = fn.audit_distance(ptr, n, code, limit, limit, distance);
    unchanged(memory, ptr, data);
    return accepted === 1;
  }) === true;
}

const priority = (p: number | undefined) => p === undefined || (Number.isInteger(p) && p >= 1 && p <= 9);

// Bare external ports and solver-generated spill outlets introduce no
// supply, demand or held-stock objectives. A source priority can only add
// a nonnegative penalty: a nonnegative priority gap times a positive rate
// and a nonnegative LP coordinate. The incumbent must already pay zero.
export function latticeCut(
  graph: Graph, ids: readonly string[], reference: ReadonlyMap<string, number>,
  bounds: ReadonlyMap<string, { min?: number; max?: number }>, incumbent: SolveResult,
  counts: readonly number[], distance: number,
): boolean {
  if (!ids.length || ids.length > 32 || ids.length !== counts.length || ids.length !== reference.size
    || new Set(ids).size !== ids.length || incumbent.verification?.complete !== true
    || incumbent.verification.issues.length || incumbent.status === 'conflict'
    || graph.breakpointSupplies?.length || !plain(graph, 'drivers', 'boundaries',
      'strictClosedMaterials', 'mustProcessMaterials', 'breakpointSupplies')
    || !graph.boundaries.length || graph.boundaries.some(b => !plain(b, 'material'))) return false;
  const axes = new Map<string, number>();
  for (const [i, id] of ids.entries()) axes.set(id, i);
  for (const id of bounds.keys()) if (!axes.has(id)) return false;
  let variables = 0;
  const drivers = new Set<string>();
  const rows: Row[] = [];
  for (const d of graph.drivers) {
    if (drivers.has(d.id) || Object.values(d.edgePriority ?? {}).some(p => !priority(p))) return false;
    drivers.add(d.id);
    variables += d.recipes.length;
    for (const recipe of d.recipes) {
      if (!priority(recipe.priority)
        || Object.values(recipe.rates).some(v => !Number.isFinite(v) || Math.abs(v) > 1e12)) return false;
    }
    const i = axes.get(d.id);
    if (!d.discrete || d.fixedCount != null) {
      if (i != null) return false;
      continue;
    }
    if (i == null || d.recipes.length !== 1) return false;
    const fixed = incumbent.scales.filter(s => s.driver === d.id);
    if (fixed.length !== 1 || fixed[0].recipe !== d.recipes[0].id || fixed[0].value !== counts[i]) return false;
    const ref = reference.get(d.id), bound = bounds.get(d.id);
    if (typeof ref !== 'number' || !(ref >= 0 && ref <= full)) return false;
    const span = boxRate(ref, bound?.max ?? full, true);
    if (!span) return false;
    rows[i] = [span[0], bound?.min ?? 0, span[2], counts[i]];
  }
  return variables === incumbent.scales.length && rows.length === ids.length && lowerLattice(rows, distance);
}

// D has no imports. E is strictly closed. Each driver
// contributes (D input, D output, E output, E input, fee, min, fixed)
// as nonnegative magnitudes in 2^-14 ticks, except for the last two
// fields. A negative adjusted price needs an equality, not a minimum.
export type SourceRow = readonly [number,number,number,number,number,number,number];

export function referenceSourceCut(plus: number, minus: number, upper: number) {
  return legacyCalculation('integer.sourceCut', () => {
    const low = Math.floor((plus - minus) / 16384);
    return low <= 67108864 && low > upper + 1;
  });
}

function sourceData(rows: readonly SourceRow[]) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 192) return;
  const data = new Uint32Array(rows.length * 7);
  for (let i = 0; i < data.length; i += 7) {
    const r = Object.hasOwn(rows, i / 7) && rows[i / 7];
    if (!Array.isArray(r) || r.length !== 7) return;
    for (let j = 0; j < 7; j++) {
      const v = Object.hasOwn(r,j) ? r[j] : undefined;
      if (v === undefined || !Number.isInteger(v) || v < 0 || v > (j < 5 ? 16777216 : j === 5 ? 4096 : 1)) return;
      data[i+j] = v;
    }
  }
  return data;
}

const multiplierLimit = 1048576;
type Multipliers = readonly [number, number];

export function referenceSourceMultipliers(data: Uint32Array): Multipliers | undefined {
  return legacyCalculation('integer.sourceMultipliers', () => {
    let l = multiplierLimit, h = multiplierLimit;
    for (let i = 0; i < data.length; i += 7) {
      if (!data[i+6] && data[i+1]) l = Math.min(l, Math.floor(data[i+4] * 16384 / data[i+1]));
    }
    if (!l) return;
    for (let i = 0; i < data.length; i += 7) {
      const credit = data[i+4] * 16384 + l * (data[i] - data[i+1]);
      if (!data[i+6] && data[i+3]) h = Math.min(h, Math.floor(credit / data[i+3]));
    }
    return h > 0 ? [l, h] as const : undefined;
  });
}

// The two ordered price passes are replayed against the original rows.
export function sourceMultipliers(rows: readonly SourceRow[]): Multipliers | undefined {
  const data = sourceData(rows);
  if (!data) return;
  if (!flowKernelEnabled) return referenceSourceMultipliers(data);
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(data.byteLength);
    new Uint32Array(buffer, Number(ptr), data.length).set(data);
    const n = BigInt(data.length / 7);
    const pair = fn.source_multipliers(ptr, n);
    unchanged(memory, ptr, data);
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1))
      throw new Error('Invalid source multiplier pair');
    const l = pair[0], h = pair[1];
    if (Object.is(l, 0) && Object.is(h, 0)) return null;
    if (typeof l !== 'number' || !Number.isInteger(l) || l < 1 || l > multiplierLimit
      || typeof h !== 'number' || !Number.isInteger(h) || h < 1 || h > multiplierLimit
      || fn.audit_multipliers(ptr, n, l, h) !== 1) throw new Error('Invalid source multiplier receipt');
    unchanged(memory, ptr, data);
    return [l, h] as const;
  }) ?? undefined;
}

export function lowerSource(rows: readonly SourceRow[], l: number, h: number, upper: number): boolean {
  if (!Number.isInteger(l) || l < 1 || l > multiplierLimit || !Number.isInteger(h) || h < 1 || h > multiplierLimit
    || !Number.isInteger(upper) || upper < 0 || upper > 67108864) return false;
  const data = sourceData(rows);
  if (!data) return false;
  if (!flowKernelEnabled) {
    let plus = 0, minus = 0;
    for (let i = 0; i < data.length; i += 7) {
      const p = data[i] * l + data[i+2] * h + data[i+4] * 16384;
      const q = data[i+1] * l + data[i+3] * h;
      if (!data[i+6] && q > p) return false;
      plus += p * data[i+5];
      minus += q * data[i+5];
      // Both totals grow monotonically. Keep the independent check exact.
      if (plus > 2 ** 52 || minus > 2 ** 52) return false;
    }
    return referenceSourceCut(plus, minus, upper);
  }
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(data.byteLength);
    new Uint32Array(buffer, Number(ptr), data.length).set(data);
    const n = BigInt(data.length / 7);
    const code = fn.source_cut(ptr, n, l, h, upper);
    unchanged(memory, ptr, data);
    if (Object.is(code, 0)) return false;
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 67108865
      || fn.audit_source(ptr, n, l, h, upper, code) !== 1) throw new Error('Invalid source bound receipt');
    unchanged(memory, ptr, data);
    return true;
  }) === true;
}

// A route selects the next witness to request. It never certifies a
// subtree by itself. Only the first eight keys can affect this choice.
type Prefix = Readonly<{
  breakpointImport: number; demandExcess: number; residualExport: number;
  fairSupply: number; totalSupply: number; sourcePriority: number;
  materialEntities: number; materialActivity: number;
}>;
type Route = 0 | 1 | 2 | 3 | 4;

export function referenceCutRoute(
  exact: boolean, constrained: boolean, spills: boolean, paid: boolean, zeroFee: boolean, price: Prefix,
): Route {
  return legacyCalculation('integer.cutRoute', () => {
    if (!exact || constrained || price.breakpointImport !== 0 || price.demandExcess !== 0
      || price.residualExport !== 0 || price.fairSupply !== price.totalSupply) return 0;
    if (price.sourcePriority > 0) return paid && !price.fairSupply ? 1 : 0;
    if (price.sourcePriority !== 0 || price.materialEntities !== 0 || price.materialActivity !== 0) return 0;
    if (price.fairSupply === 0 && zeroFee) return spills ? 4 : 3;
    return spills ? 0 : 2;
  });
}

export function cutRoute(
  exact: boolean, constrained: boolean, spills: boolean, paid: boolean, zeroFee: boolean, price: Prefix,
): Route {
  if (typeof exact !== 'boolean' || typeof constrained !== 'boolean' || typeof spills !== 'boolean'
    || typeof paid !== 'boolean' || typeof zeroFee !== 'boolean' || !price) return 0;
  const { breakpointImport: bp, demandExcess: demand, residualExport: residual, fairSupply: fair,
    totalSupply: total, sourcePriority: source, materialEntities: entities, materialActivity: activity } = price;
  if (![bp, demand, residual, fair, total, source, entities, activity].every(Number.isFinite)) return 0;
  if (!flowKernelEnabled) return referenceCutRoute(exact, constrained, spills, paid, zeroFee, price);
  return rt.call(({ fn }) => {
    const packet = [+exact, +constrained, +spills, +paid, +zeroFee,
      bp, demand, residual, fair, total, source, entities, activity];
    const code = fn.cut_route(...packet);
    if (Object.is(code, 0)) return 0;
    if ((code !== 1 && code !== 2 && code !== 3 && code !== 4) || fn.audit_route(...packet, code) !== 1)
      throw new Error('Invalid bound route');
    return code;
  }) ?? 0;
}

export function referenceCutAfter(route: number, hit: boolean): 0 | 1 | 2 {
  return legacyCalculation('integer.cutAfter', () => hit ? 1 : route === 3 ? 2 : 0);
}

export function cutAfter(route: number, hit: boolean): 0 | 1 | 2 {
  if (!Number.isInteger(route) || route < 1 || route > 4 || typeof hit !== 'boolean') return 0;
  if (!flowKernelEnabled) return referenceCutAfter(route, hit);
  return rt.call(({ fn }) => {
    const code = fn.cut_after(route, +hit);
    if (Object.is(code, 0)) return 0;
    if ((code !== 1 && code !== 2) || fn.audit_after(route, +hit, code) !== 1)
      throw new Error('Invalid bound continuation');
    return code;
  }) ?? 0;
}

// A missing receipt never certifies a cut. The checks below use the
// original doubles and order, not values read back from Wasm memory.
const sourceScale = 16384;

export function referenceSourceCap(price: number): number {
  return legacyCalculation('integer.sourceCap', () => Math.ceil(price * sourceScale) + 1);
}

export function sourceCap(price: number): number | undefined {
  if (!(price > 0 && price < 4096)) return;
  if (!flowKernelEnabled) return referenceSourceCap(price);
  return rt.call(({ fn }) => {
    const upper = fn.source_cap(price);
    if (typeof upper !== 'number' || !Number.isInteger(upper) || fn.audit_cap(price, upper) !== 1)
      throw new Error('Invalid source objective ceiling');
    return upper;
  });
}

// Each D/E material may need the extra tick independently.
export type SourceRate = readonly [number,number,number,number,number];
const sourceMask = (x: number) => x === 0 || x === 1;

export function referenceSourceTerms(rates: readonly SourceRate[]): SourceRate {
  return legacyCalculation('integer.sourceTerms', (): SourceRate => {
    let hi = -Infinity, lo = Infinity, fee = Infinity;
    for (const [d,e,c,sd,se] of rates) {
      hi = Math.max(hi, Math.ceil(d * sourceScale) + sd);
      lo = Math.min(lo, Math.floor(e * sourceScale) - se);
      fee = Math.min(fee, c);
    }
    return [Math.max(0, -hi), Math.max(0, hi), Math.max(0, lo), Math.max(0, -lo), Math.floor(fee * sourceScale)];
  });
}

export function sourceTerms(rates: readonly SourceRate[]): SourceRate | undefined {
  if (!rates.length || rates.length > 0x1000000) return;
  for (const [d,e,c,sd,se] of rates)
    if (!(Math.abs(d) <= 1024 && Math.abs(e) <= 1024 && Number.isFinite(c) && c >= 0 && sourceMask(sd) && sourceMask(se))) return;
  if (!flowKernelEnabled) return referenceSourceTerms(rates);
  return rt.call(({ fn, workspace, memory }): SourceRate => {
    const n = rates.length, { ptr, buffer } = workspace(n * 32);
    const f = new Float64Array(buffer, Number(ptr), n * 4);
    const u = new Uint32Array(buffer, Number(ptr), n * 8);
    for (let i = 0; i < n; i++) {
      const r = rates[i];
      f[i*4] = r[0]; f[i*4+1] = r[1]; f[i*4+2] = r[2];
      u[i*8+6] = r[3]; u[i*8+7] = r[4];
    }
    const terms = fn.source_terms(ptr, BigInt(n));
    if (memory.buffer !== buffer || !Array.isArray(terms) || terms.length !== 5)
      throw new Error('Invalid source terms');
    for (let j = 0; j < 5; j++) {
      const x = terms[j];
      if (!Object.hasOwn(terms, j) || typeof x !== 'number' || !(x >= 0)
        || (j < 4 && (!Number.isInteger(x) || Object.is(x, -0)))
        || (j === 4 && x !== Infinity && !Number.isInteger(x))) throw new Error('Invalid source coefficient');
    }
    const [a,b,c,d,fee] = terms as number[];
    if ((a && b) || (c && d)) throw new Error('Ambiguous source signs');
    const check = () => {
      if (memory.buffer !== buffer) throw new Error('Moved source recipe');
      for (let i = 0; i < n; i++) {
        const r = rates[i];
        if (!Object.is(f[i*4], r[0]) || !Object.is(f[i*4+1], r[1]) || !Object.is(f[i*4+2], r[2])
          || u[i*8+6] !== r[3] || u[i*8+7] !== r[4]) throw new Error('Changed source recipe');
      }
    };
    check();
    if (fn.audit_terms(ptr, BigInt(n), a, b, c, d, fee) !== 1) throw new Error('Invalid source envelope');
    check();
    return [a,b,c,d,fee];
  });
}

// Consecutive rows of each recipe retain Object.keys order, including
// external ports. A recipe ordinal is unique even for repeated names.
export type SourcePort = readonly [number,number,number,number];
type CandidatePair = readonly [number, number];

export function referenceSourcePairs(rows: readonly SourcePort[], n: number): readonly CandidatePair[] {
  return legacyCalculation('integer.sourcePairs', () => {
    const pairs: CandidatePair[] = [];
    for (let e = 0; e < n; e++) if (rows[e][1] > 0 && rows[e][3] === 2 && rows[e][0] > 0) {
      for (let d = 0; d < n; d++) if (rows[d][2] === rows[e][2] && rows[d][3] && rows[d][0] < 0) {
        pairs.push([d,e]);
        if (pairs.length === 8) return pairs;
      }
    }
    return pairs;
  });
}

export function sourcePairs(rows: readonly SourcePort[]): readonly CandidatePair[] | undefined {
  const n = rows.length;
  if (!n) return [];
  if (n > 0x1555555) return;
  for (let i = 0; i < n; i++) {
    const [rate, min, recipe, tag] = rows[i];
    if (!Number.isFinite(rate) || !Number.isFinite(min) || !Number.isInteger(recipe) || recipe < 0
      || recipe > 0xffff_ffff || (i && recipe < rows[i-1][2]) || !(tag === 0 || tag === 1 || tag === 2)) return;
  }
  if (!flowKernelEnabled) return referenceSourcePairs(rows, n);
  return rt.call(({ fn, workspace, memory }) => {
    const { ptr, buffer } = workspace(n * 24);
    const f = new Float64Array(buffer, Number(ptr), n * 3);
    const u = new Uint32Array(buffer, Number(ptr), n * 6);
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      f[i*3] = r[0]; f[i*3+1] = r[1];
      u[i*6+4] = r[2]; u[i*6+5] = r[3];
    }
    const check = () => {
      if (memory.buffer !== buffer) throw new Error('Moved source port');
      for (let i = 0; i < n; i++) {
        const r = rows[i];
        if (!Object.is(f[i*3], r[0]) || !Object.is(f[i*3+1], r[1]) || u[i*6+4] !== r[2] || u[i*6+5] !== r[3])
          throw new Error('Changed source port');
      }
    };
    const pairs: CandidatePair[] = [];
    for (let ticket = 0; ticket < 8; ticket++) {
      const p = fn.source_pair(ptr, BigInt(n), BigInt(ticket));
      if (memory.buffer !== buffer || !Array.isArray(p) || p.length !== 2
        || !Object.hasOwn(p,0) || !Object.hasOwn(p,1) || typeof p[0] !== 'bigint' || typeof p[1] !== 'bigint')
        throw new Error('Invalid source pair');
      // Check each call before the next ticket can touch the same buffer.
      check();
      if (p[0] < 0n || p[1] < 0n || p[0] > BigInt(n) || p[1] > BigInt(n)
        || fn.audit_pair(ptr, BigInt(n), BigInt(ticket), p[0], p[1]) !== 1) throw new Error('Invalid source order');
      check();
      if (p[0] === 0n && p[1] === 0n) break;
      const e = Number(p[0]) - 1, d = Number(p[1]) - 1;
      if (e < 0 || e >= n || d < 0 || d >= n) throw new Error('Invalid source index');
      pairs.push([d,e]);
    }
    return pairs;
  });
}

// All seven fields are unsigned. Resource and terminal rates use the
// same exact unit. Counts at the node and at the incumbent are distinct.
export type ResidualRow = readonly [supply: number, use: number, make: number, loss: number,
  minimum: number, pinned: number, incumbent: number];

// Reference-only check for the isolated comparison build.
function acceptsResidual(data: Uint32Array, p: number, q: number): boolean {
  if (!Number.isInteger(p) || p < 0 || Object.is(p, -0) || p > 65536
    || !Number.isInteger(q) || q < 1 || q > 65536) return false;
  let left = 0, right = 0;
  for (let i = 0; i < data.length; i += 7) {
    const credit = p * data[i] + q * data[i+2], debit = p * data[i+1] + q * data[i+3];
    if (!data[i+5] && credit > debit) return false;
    left += credit * data[i+4] + q * data[i+3] * data[i+6];
    right += debit * data[i+4] + q * data[i+2] * data[i+6];
  }
  return left < right;
}

// Isolated comparison profile only. No retry after a refused Wasm call.
export function referenceResidualCut(data: Uint32Array) {
  return legacyCalculation('integer.residualCut', () => {
    let p = 0, q = 1;
    for (let i = 0; i < data.length; i += 7) {
      if (data[i+5] || !data[i+1] || p * data[i+1] >= q * data[i+2]) continue;
      p = data[i+2]; q = data[i+1];
    }
    return acceptsResidual(data, p, q);
  });
}

export function requestResidual(certified: boolean, present: boolean, bp: number, demand: number): boolean {
  if (typeof certified !== 'boolean' || typeof present !== 'boolean'
    || !Number.isFinite(bp) || !Number.isFinite(demand)) return false;
  if (!flowKernelEnabled) return certified && present && bp === 0 && demand === 0;
  return rt.call(({ fn }) => {
    const args = [+certified, +present, bp, demand];
    const requested = fn.request_residual(...args);
    if (Object.is(requested, 0)) return false;
    if (requested !== 1 || fn.audit_request(...args) !== 1) throw new Error('Invalid residual request');
    return true;
  }) === true;
}

type ResidualQuote = Readonly<{ score: number; external: number }>;

export function lowerResidual(rows: readonly ResidualRow[], quote?: ResidualQuote): boolean {
  if (!Array.isArray(rows) || !rows.length || rows.length > 64) return false;
  const data = new Uint32Array(7 * rows.length);
  for (let i = 0; i < data.length; i += 7) {
    const row = Object.hasOwn(rows, i / 7) && rows[i / 7];
    if (!Array.isArray(row) || row.length !== 7) return false;
    for (let j = 0; j < 7; j++) {
      const v = Object.hasOwn(row, j) ? row[j] : undefined;
      if (!Number.isInteger(v) || v < 0 || v > (j < 4 ? 65536 : j === 5 ? 1 : 4096)) return false;
      data[i+j] = v;
    }
  }
  if (quote && (!Number.isFinite(quote.score) || !Number.isFinite(quote.external))) return false;
  if (!flowKernelEnabled) {
    if (quote) {
      let net = 0;
      for (let i = 0; i < data.length; i += 7) net += (data[i+2] - data[i+3]) * data[i+6];
      if (net <= 0 || net > 67108864 || quote.score !== -10000 * net / 64 || quote.external !== -net / 64) return false;
    }
    return referenceResidualCut(data);
  }
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(data.byteLength);
    new Uint32Array(buffer, Number(ptr), data.length).set(data);
    const n = BigInt(data.length / 7);
    if (quote) {
      const t = fn.residual_ticks(ptr, n);
      unchanged(memory, ptr, data);
      if (Object.is(t, 0)) return false;
      if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > 67108864)
        throw new Error('Invalid incumbent ticks');
      const ok = fn.audit_ticks(ptr, n, t, t, quote.score, quote.external);
      unchanged(memory, ptr, data);
      if (ok !== 1) return false;
    }
    const pair = fn.residual_cut(ptr, n);
    unchanged(memory, ptr, data);
    if (!Array.isArray(pair) || pair.length !== 2 || !Object.hasOwn(pair, 0) || !Object.hasOwn(pair, 1))
      throw new Error('Missing residual cut receipt');
    const [p, q] = pair;
    if (Object.is(p, 0) && Object.is(q, 0)) return false;
    if (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || Object.is(p, -0) || p > 65536
      || typeof q !== 'number' || !Number.isInteger(q) || q < 1 || q > 65536
      || fn.audit_residual(ptr, n, p, q) !== 1) throw new Error('Invalid residual cut receipt');
    unchanged(memory, ptr, data);
    return true;
  }) === true;
}

// The residual receipt always refers to the two original count intervals.
// 2^53 marks a missing upper bound, beyond any finite safe integer. Supply
// and output rates travel as signed i32 words in the original 1/64 unit.
type AxisRow = readonly [number, number, number, number, number, number];

export function residualAxis(min: number, max: number, localMin: number, localMax: number,
    supply: number, terminal: number): AxisRow | undefined {
  const endpoint = (x: number) => Number.isSafeInteger(x) && x >= 0;
  if (!endpoint(min) || !endpoint(localMin) || (max !== Infinity && !endpoint(max))
      || (localMax !== Infinity && !endpoint(localMax))
      || !Number.isInteger(supply) || Math.abs(supply) > 65536
      || !Number.isInteger(terminal) || Math.abs(terminal) > 65536) return;
  if (!flowKernelEnabled) {
    const lo = Math.max(min, localMin), hi = Math.min(max, localMax);
    if (!count(lo) || lo > hi) return;
    return [Math.max(supply, 0), Math.max(-supply, 0), Math.max(terminal, 0), Math.max(-terminal, 0),
      lo, Number(lo === hi)];
  }
  const a = BigInt(min), b = max === Infinity ? 9007199254740992n : BigInt(max);
  const c = BigInt(localMin), d = localMax === Infinity ? 9007199254740992n : BigInt(localMax);
  return rt.call<AxisRow | undefined>(({ fn }) => {
    if (typeof fn.residual_axis !== 'function' || typeof fn.audit_residual_axis !== 'function'
        || fn.residual_axis === fn.audit_residual_axis) throw new Error('Missing residual axis');
    const packet = fn.residual_axis(a, b, c, d, supply, terminal);
    if (!Array.isArray(packet) || packet.length !== 6) throw new Error('Invalid residual axis');
    const fields: number[] = [];
    for (let i = 0; i < 6; i++) {
      const field = Object.getOwnPropertyDescriptor(packet, i);
      const v = field && 'value' in field ? field.value : undefined;
      if (typeof v !== 'number' || !Number.isInteger(v) || Object.is(v, -0)
          || v < 0 || v > (i < 4 ? 65536 : i === 4 ? 4096 : 2)) throw new Error('Invalid residual word');
      fields.push(v);
    }
    const [give, use, make, loss, low, tag] = fields;
    if (tag === 0 && fields.every(x => x === 0)) return;
    if (tag === 0 || fn.audit_residual_axis(a, b, c, d, supply, terminal, give, use, make, loss, low, tag) !== 1
        || packet.length !== 6 || fields.some((x,i) => !Object.is(Object.getOwnPropertyDescriptor(packet,i)?.value, x))) {
      throw new Error('Invalid residual axis review');
    }
    return [give, use, make, loss, low, Number(tag === 2)];
  });
}

type CountBox = ReadonlyMap<string, { min?: number; max?: number }>;

// Lift one exact, non-importable resource row and the only terminal.
// Every boundary is export-only, so import and held-demand objectives
// vanish on the entire box. Extra equations can only shrink that box.
// Build this encoding once, before admitting any search candidates.
export function prepareResidualCut(
  graph: Graph, targets: ReadonlySet<string>, inherited: CountBox, ids: readonly string[],
) {
  const { drivers, boundaries } = graph;
  if (targets.size !== 1 || !drivers.length || drivers.length > 64 || !ids.length || ids.length > 32
    || graph.breakpointSupplies?.length || graph.strictClosedMaterials?.length || graph.mustProcessMaterials?.length
    || !plain(graph, 'drivers', 'boundaries', 'breakpointSupplies', 'strictClosedMaterials', 'mustProcessMaterials')
    || new Set(drivers.map(d => d.id)).size !== drivers.length || new Set(ids).size !== ids.length) return;
  const [target] = targets;
  if (!boundaries.some(b => b.material === target && b.balanceBreakpoint === true)
    || new Set(boundaries.map(b => b.material)).size !== boundaries.length
    || boundaries.some(b => b.exportOnly !== true
      || !plain(b, 'material', 'exportOnly', 'balanceBreakpoint', 'directionOrigin'))) return;
  // Accept exactly one non-terminal input species. Reject multi-recipe
  // or authored rational overrides before reading any display rates.
  let resource: string | undefined;
  for (const d of drivers) {
    if (!plain(d, 'id', 'recipes', 'fixedCount', 'discrete') || d.recipes.length !== 1
      || !plain(d.recipes[0], 'id', 'rates')) return;
    const rates = d.recipes[0].rates;
    if (Object.getPrototypeOf(rates) !== Object.prototype) return;
    for (const material of Object.getOwnPropertyNames(rates)) {
      const field = Object.getOwnPropertyDescriptor(rates, material);
      if (!field?.enumerable || !('value' in field) || !Number.isFinite(field.value)) return;
      if (material === target || field.value >= 0) continue;
      if (resource !== undefined && material !== resource) return;
      resource = material;
    }
  }
  if (resource === undefined) return;
  // 1/64 is exactly representable. No rounding or best-effort conversion.
  const unit = 64;
  const base: {
    id: string; recipe: string; index: number; fixed: number | undefined;
    min: number; max: number; s: number; t: number;
  }[] = [];
  for (const d of drivers) {
    const r = d.recipes[0], index = ids.indexOf(d.id), fixed = d.fixedCount;
    if (fixed == null ? index < 0 || d.discrete !== true : index >= 0 || !count(fixed)) return;
    const s = Object.hasOwn(r.rates, resource) ? r.rates[resource] * unit : 0;
    const t = Object.hasOwn(r.rates, target) ? r.rates[target] * unit : 0;
    if (!Number.isInteger(s) || !Number.isInteger(t) || Math.abs(s) > 65536 || Math.abs(t) > 65536) return;
    const original = inherited.get(d.id);
    const min = fixed ?? original?.min ?? 0, max = fixed ?? original?.max ?? Infinity;
    if (!count(min) || !(max >= min) || (max !== Infinity && !Number.isSafeInteger(max))) return;
    base.push({ id: d.id, recipe: r.id, index, fixed, min, max, s, t });
  }
  return (bounds: CountBox, incumbent: SolveResult, counts: readonly number[], score: number): boolean => {
    if (ids.length !== counts.length || incumbent.verification?.complete !== true
      || incumbent.verification.issues.length || incumbent.status === 'conflict'
      || incumbent.scales.length !== base.length) return false;
    const rows: ResidualRow[] = [];
    for (const { id, recipe, index, fixed, min, max, s, t } of base) {
      const active = fixed ?? counts[index], x = incumbent.scales.find(v => v.driver === id);
      if (!count(active) || !x || x.recipe !== recipe || x.value !== active) return false;
      const local = bounds.get(id);
      const axis = residualAxis(min, max, local?.min ?? 0, local?.max ?? Infinity, s, t);
      if (!axis) return false;
      rows.push([...axis, active]);
    }
    // A one-tick loss dominates the relative tie tolerance for <= 2^26
    // incumbent ticks and every smaller nonnegative terminal export.
    const external = incumbent.externals.find(e => e.material === target)?.value;
    return external !== undefined && lowerResidual(rows, { score, external });
  };
}
