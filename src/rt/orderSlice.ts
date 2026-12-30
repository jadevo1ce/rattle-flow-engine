import type { GlobalModel } from '../globalTypes';
import { bindOrderSlice } from './boxsplit';
import { certifyEmptyIntegerBox } from './discretebox';
import type { OrderBasis } from './orderProjection';
import { withOrderKernels } from './runtime';

type OrderSource = Readonly<{
  dims: number; rows: number; cap: number; masks: number;
  cost: number; ranks: number; basis: OrderBasis;
}>;

export const orderRankLimit = 1024;

// Snapshot the independently replayed ledger in original driver order.
// Rattle checks the meaning of each field against the sparse matrix.
// Width checks here prevent a malformed source from wrapping on the wire.
function encode({ dims, rows, cap, masks, cost, ranks, basis }: OrderSource) {
  if (!basis || ![dims, rows, cap, masks, cost, ranks].every(n => Number.isSafeInteger(n) && !Object.is(n, -0))
      || dims < 2 || dims > 4 || !Array.isArray(basis.counts) || basis.counts.length !== dims
      || !Array.isArray(basis.blocked) || basis.blocked.length > 15
      || !Array.isArray(basis.inputs) || basis.inputs.length !== masks || masks > 3
      || BigInt(cost) !== basis.cost) return;
  const words = [BigInt(dims), BigInt(rows), BigInt(cap), BigInt(masks), basis.cost,
    BigInt(basis.blocked.length), basis.order, BigInt(ranks)];
  for (let i = 0; i < dims; i++) words.push(basis.counts[i]);
  for (const row of [basis.delivery, ...basis.blocked, ...basis.inputs]) {
    if (!Array.isArray(row) || row.length !== dims + 1) return;
    for (let j = 0; j <= dims; j++) words.push(row[j]);
  }
  if (words.some(x => typeof x !== 'bigint' || BigInt.asIntN(64, x) !== x)) return;
  return BigInt64Array.from(words);
}

// Only a checked counterexample is a cacheable negative answer. Failure
// to bind this side or obtain either absence receipt remains inconclusive.
export function certifyOrderSlice(model: GlobalModel, source: OrderSource, side: number): boolean | undefined {
  const basis = encode(source);
  if (!basis) return;
  const binding = bindOrderSlice(basis, side, source.ranks);
  if (typeof binding !== 'function') return;
  let incomplete = false;
  const verdict = withOrderKernels(() => certifyEmptyIntegerBox(model, orderRankLimit,
    () => { incomplete = true; }, binding));
  if (!incomplete) return verdict;
}
