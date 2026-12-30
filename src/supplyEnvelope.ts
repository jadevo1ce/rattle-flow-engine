import type { FlowRange, SolveResult } from './linsolve';
import { readReceipt } from './flowReceipt';
import { isLegacySolveBlocked } from './rt/execution';
import { mixedApproximation } from './rt/mixedLocks';
import { intersectBound } from './rt/replan';
import { kernelFailureEpoch } from './rt/runtime';
import { compareRational } from './rt/sourceArithmetic';

type Field = Omit<NonNullable<SolveResult['breakpointSupplyFlows']>[number], 'id'>;
type Span = NonNullable<FlowRange['optimal']>;
type Change = { row: Field; range: FlowRange; reason: 'multiple-solutions' | 'near-tie' };

// The same reviewed scalar selector tightens a lower bound upwards and
// an upper bound downwards. Exchange their roles for an enclosing span.
function hull(a: Span, b: Span): Span | undefined {
  const min = intersectBound(false, a.min, b.min);
  const max = intersectBound(true, a.max, b.max);
  // The adapter checks both replies and endpoint identity. Even a pair
  // of matching replies selecting the wrong input must cover both rows.
  if (!(min <= a.min && min <= b.min && max >= a.max && max >= b.max)) return;
  if (Object.is(min, 0) && (Object.is(a.min, -0) || Object.is(b.min, -0))) return;
  if (Object.is(max, -0) && (Object.is(a.max, 0) || Object.is(b.max, 0))) return;
  return { min, max };
}

function covers(span: Span, value: number) {
  return typeof span.min === 'number' && typeof span.max === 'number'
    && span.min <= value && value <= span.max;
}

function projection(row: Field, signed: boolean) {
  const { value, determined, range, indeterminateReason: reason, exactValue } = row;
  if (!Number.isFinite(value) || typeof determined !== 'boolean' || (!signed && value < 0)) return;
  const point = { min: value, max: value };
  if (determined) {
    if (reason !== undefined || (range !== undefined && (!range || range.min !== value || range.max !== value))) return;
    if (range?.optimal !== undefined && (range.optimal?.min !== value || range.optimal.max !== value)) return;
    if (exactValue !== undefined) {
      // A query retains the signed q·x as its exact source, while
      // materialFlowResult publishes zero for a net-consuming region.
      const raw = exactValue && mixedApproximation(exactValue);
      if (raw == null || (raw < 0 ? value !== 0 : raw !== value)) return;
    }
    return { outer: point, strict: point };
  }
  if (exactValue !== undefined || !range || !covers(range, value) || (!signed && range.min < 0)
      || (reason !== 'multiple-solutions' && reason !== 'near-tie')) return;
  // rangecontrol.determine emits near-tie only after a *fixed* narrow
  // projection. Its exact representative supplies that singleton.
  const strict = range.optimal === undefined ? (reason === 'near-tie' ? point : range) : range.optimal;
  if (!strict || !covers(strict, value) || strict.min < range.min || strict.max > range.max
      || (reason === 'near-tie' && strict.min !== strict.max)) return;
  return { outer: range, strict };
}

function complete(result: SolveResult) {
  // A completed search can select a different integer plan. Its ranges
  // belong to that plan alone. Merge inside the continuous solve only.
  return !!result && (result.status === 'determined' || result.status === 'underdetermined')
    && result.verification?.complete === true && Array.isArray(result.verification.issues)
    && !result.verification.issues.length
    && !result.integerSearch && !result.conflict && !result.materialSurplusIssues?.length
    && !result.materialSurplusBalances?.length;
}

function paired<T>(left: T[], right: T[], key: (row: T) => string | undefined,
    visit: (a: T, b: T) => boolean) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  const byId = new Map<string, T>();
  for (const row of right) {
    const id = row && key(row);
    if (typeof id !== 'string' || byId.has(id)) return false;
    byId.set(id, row);
  }
  for (const row of left) {
    const id = row && key(row);
    if (typeof id !== 'string') return false;
    const other = byId.get(id);
    if (other === undefined || !visit(row, other)) return false;
    byId.delete(id);
  }
  return true;
}

const pairKey = (driver: string, port: string) =>
  typeof driver === 'string' && typeof port === 'string' ? JSON.stringify([driver, port]) : undefined;

function writable(row: object, key: string) {
  const desc = Object.getOwnPropertyDescriptor(row, key);
  return desc ? desc.writable === true : !(key in row) && Object.isExtensible(row);
}

/**
 * linsolve owns the private objective and may call this only after it has
 * certified a tie between directions at the same integer assignment.
 * Merge coordinate extrema, without claiming that gaps are attainable.
 * Preserve the left representative, including its private leaf identity.
 */
export function mergeSupplyFaces(left: SolveResult, right: SolveResult): boolean {
  if (!complete(left) || !complete(right)) return false;
  // Filtering can remove a proven zero temporary outlet. Require both
  // the visible exchanges and the same underlying outlet inventory.
  if (!paired(left.activitySpills ?? [], right.activitySpills ?? [], id => id, () => true)) return false;
  const epoch = kernelFailureEpoch();
  const pending: Change[] = [];
  const seen = new Set<Field>();
  function stage(a: Field, b: Field, signed = false, reversed = false): boolean {
    if (!a || !b || a === b || seen.has(a) || seen.has(b)) return false;
    seen.add(a);
    seen.add(b);
    const first = projection(a, signed), second = projection(b, signed);
    if (!first || !second) return false;

    // Edge ranges already measure |net| on each continuous face. Opposite
    // directions on *different* faces do not witness an intervening zero.
    // Equal nonzero magnitudes still leave the direction undetermined.
    const multiple = a.indeterminateReason === 'multiple-solutions' || b.indeterminateReason === 'multiple-solutions';
    const opposite = reversed && a.value !== 0 && a.value === b.value;
    // A near-tie edge takes its display direction from the recipe rates.
    // If that tag alone distinguishes the strict points, it is ambiguous.
    if (opposite && !multiple && (!a.determined || !b.determined)) return false;
    let differs = a.value !== b.value || opposite;
    if (!differs && a.determined && b.determined) {
      if (a.value === 0 && a.exactValue && b.exactValue) return true;
      // Distinct exact quantities can round to the same display number.
      const x = a.exactValue ?? readReceipt(a)?.quantity;
      const y = b.exactValue ?? readReceipt(b)?.quantity;
      if (!x && !y) return true;
      if (!x || !y) return false;
      if (x.numerator === y.numerator && x.denominator === y.denominator) return true;
      const order = compareRational(x, y);
      if (order === undefined) return false;
      if (order === 0) return true;
      differs = true;
    }

    const range: FlowRange | undefined = hull(first.outer, second.outer);
    if (!range) return false;
    const reason = differs || multiple ? 'multiple-solutions' : 'near-tie';
    if (a.range?.optimal || b.range?.optimal || a.indeterminateReason === 'near-tie'
        || b.indeterminateReason === 'near-tie') {
      const strict = hull(first.strict, second.strict);
      if (!strict || strict.min < range.min || strict.max > range.max) return false;
      if (a.range?.optimal || b.range?.optimal
          || (reason === 'multiple-solutions' && (strict.min !== range.min || strict.max !== range.max))) {
        range.optimal = strict;
      }
    }
    pending.push({ row: a, range, reason });
    return true;
  }

  try {
    if (!paired(left.scales, right.scales, s => pairKey(s.driver, s.recipe), stage)
        || !paired(left.edges, right.edges, e => pairKey(e.driver, e.material), (a, b) => {
          if ((a.dir !== 'out' && a.dir !== 'in') || (b.dir !== 'out' && b.dir !== 'in')
              || !stage(a, b, false, a.dir !== b.dir)) return false;
          const p = a.materialFlow, q = b.materialFlow;
          if (p === undefined || q === undefined) return p === q;
          return !!p && !!q && stage(p.input, q.input) && stage(p.output, q.output);
        })
        || !paired(left.externals, right.externals, e => e.material,
          (a, b) => typeof a.fixed === 'boolean' && a.fixed === b.fixed && stage(a, b, true))
        || !paired(left.breakpointSupplyFlows ?? [], right.breakpointSupplyFlows ?? [], f => f.id, stage)
        || epoch !== kernelFailureEpoch()) return false;
  } catch (error) {
    // The surrounding strict scope retains its refusal latch.
    if (isLegacySolveBlocked(error)) return false;
    throw error;
  }

  const downgrade = left.status === 'determined' && (pending.length > 0 || right.status === 'underdetermined');
  if (downgrade && !writable(left, 'status')) return false;
  for (const { row } of pending) {
    if (!writable(row, 'determined') || !writable(row, 'range') || !writable(row, 'indeterminateReason')
        || (row.exactValue !== undefined && !Object.getOwnPropertyDescriptor(row, 'exactValue')?.configurable)) {
      return false;
    }
  }
  // No result or row is replaced. Private receipts for unchanged fixed
  // quantities survive. A varying supply must lose its old exact cap.
  for (const { row, range, reason } of pending) {
    row.range = range;
    row.determined = false;
    row.indeterminateReason = reason;
    if (row.exactValue !== undefined) delete row.exactValue;
  }
  if (downgrade) left.status = 'underdetermined';
  return true;
}
