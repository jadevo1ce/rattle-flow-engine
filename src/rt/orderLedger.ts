import type { EdgeResult } from '../contract';
import type { Measurement } from '../flowReceipt';
import { orderLedgerPacket } from './discretebox';
import { rattleOnly } from './execution';
import { kernelDomain, kernelFailureEpoch, withOrderKernels } from './runtime';

export const Role = { Closed: 0, Import: 1, Export: 2, Delivery: 3, Spill: 4 } as const;
export const Purpose = { Projection: 0, Witness: 1, SpillLimit: 2 } as const;
export type LedgerPort = { role: number; actual: bigint; delivery: bigint; edges: bigint[] };
const word = (x: bigint) => typeof x === 'bigint' && x >= -9007199254740991n && x <= 9007199254740991n;
const index = (x: number) => Number.isInteger(x) && !Object.is(x,-0) && x >= 0 && x <= 0xffff_ffff;

// Emit one row for every nonzero rate, even for an unused recipe. The
// sentinel is reserved for an absent pair. An actual -1 must not encode it.
export function orderEdge(port: LedgerPort, rate: bigint, count: bigint, edge: EdgeResult,
    gross: { input: number; output: number } | undefined,
    amount: (item?: Measurement) => bigint | undefined): boolean {
  if (edge.dir !== 'in' && edge.dir !== 'out') return false;
  const magnitude = amount(edge);
  if (magnitude === undefined) return false;
  let input = -1n, output = -1n, unitIn = -1n, unitOut = -1n;
  if (edge.materialFlow) {
    const taken = amount(edge.materialFlow.input), made = amount(edge.materialFlow.output);
    if (taken === undefined || made === undefined || taken < 0n || made < 0n) return false;
    input = taken;
    output = made;
  }
  if (gross) {
    if (!Number.isSafeInteger(gross.input) || gross.input < 0
        || !Number.isSafeInteger(gross.output) || gross.output < 0) return false;
    unitIn = BigInt(gross.input);
    unitOut = BigInt(gross.output);
  }
  port.edges.push(rate, count, edge.dir === 'in' ? -1n : 1n, magnitude, input, output, unitIn, unitOut);
  return true;
}

export class IncompleteOrderLedger extends Error {
  constructor() { super('Missing order ledger receipt'); }
}

// Port identities and measurement provenance belong to the caller. Each
// Rattle material check starts with the original rates and measurements.
// The total uses only reviewed charges in exactly the same port order.
export function reviewOrderLedger(ports: readonly LedgerPort[], score: bigint, mode: number, axes: number):
    bigint | undefined {
  if (!rattleOnly || !Array.isArray(ports) || ports.length > 2048 || !word(score) || !index(mode) || !index(axes)) return;
  if (kernelDomain() !== 'order') return withOrderKernels(() => reviewOrderLedger(ports,score,mode,axes));
  const epoch = kernelFailureEpoch();
  const rows: (LedgerPort & { port: LedgerPort; input: bigint[] })[] = [];
  for (const port of ports) {
    if (!port || !index(port.role) || !word(port.actual) || !word(port.delivery) || !Array.isArray(port.edges)
        || port.edges.length > 192 * 8 || port.edges.length % 8
        || (!port.edges.length && mode !== Purpose.Projection)) return;
    const edges: bigint[] = [...port.edges];
    for (const value of edges) if (!word(value)) return;
    rows.push({ port, input: port.edges, role: port.role, actual: port.actual, delivery: port.delivery, edges });
  }
  function finish(cost: bigint | undefined) {
    if (cost === undefined || epoch !== kernelFailureEpoch() || ports.length !== rows.length)
      throw new IncompleteOrderLedger();
    for (const [i,{port,input,role,actual,delivery,edges}] of rows.entries()) {
      if (port !== ports[i] || input !== port.edges || role !== port.role || actual !== port.actual
          || delivery !== port.delivery || input.length !== edges.length
          || edges.some((value,j) => value !== input[j])) throw new IncompleteOrderLedger();
    }
    if (cost !== -1n) return cost;
  }
  const charges: bigint[] = [];
  for (const {role,actual,delivery,edges} of rows) {
    const cost = orderLedgerPacket(edges, { role, actual, delivery });
    if (cost === undefined || cost === -1n) return finish(cost);
    charges.push(BigInt(role), cost);
  }
  return finish(orderLedgerPacket(charges, { score, mode, axes }));
}
