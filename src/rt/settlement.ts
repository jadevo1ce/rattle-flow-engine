import { legacySolve, rattleOnly } from './execution';
import { runtime } from './runtime';
import { wasm } from './settlement.generated';

const rt = runtime('settlement', wasm);

// Both native paths receive the original operands. A missing or changed
// field invalidates the entire publication unit, even on a warm retry.
function requireResult<T>(value: T | undefined): T {
  if (value === undefined) legacySolve('settlement.unavailable');
  return value!;
}

function fields(raw: unknown, length: number): number[] {
  if (!Array.isArray(raw) || raw.length !== length) throw new Error('settlement shape');
  return raw;
}

function same(value: unknown, replay: unknown) {
  // Preserve the sign of zero. The JS boundary does not observe NaN payloads.
  if (typeof value !== 'number' || !Object.is(value,replay)) throw new Error('settlement mismatch');
}

function checkedEdgeRate(count: number, per: number): number {
  return requireResult(rt.call(({ fn }) => {
    const value = fn.edge_rate(count,per);
    if (typeof value !== 'number' || fn.review_edge_rate === fn.edge_rate
        || !Object.is(value,fn.review_edge_rate(count,per))) throw new Error('edge rate');
    return value;
  }));
}

function checkedHeatLedger(produced: number, consumed: number, supply: number, sink: number,
  pin: number, epsilon: number) {
  return requireResult(rt.call(({ fn }) => {
    if (fn.review_heat_ledger === fn.heat_ledger) throw new Error('settlement mismatch');
    const first = fields(fn.heat_ledger(produced,consumed,supply,sink,pin,epsilon),4);
    // Hold scalars across the second call. It cannot rewrite the first
    // receipt in place and pass by comparing an array with itself.
    const requestedExport = first[0], actualExport = first[1], actualImport = first[2], flag = first[3];
    const second = fields(fn.review_heat_ledger(produced,consumed,supply,sink,pin,epsilon),4);
    same(requestedExport,second[0]);
    same(actualExport,second[1]);
    same(actualImport,second[2]);
    same(flag,second[3]);
    if (!Object.is(flag,0) && flag !== 1) throw new Error('settlement mismatch');
    return { requestedExport, actualExport, actualImport, conflict:flag === 1 };
  }));
}

// A verified net can include a closed-row difference. Independently, the
// measured external transfer may be present even without a matching pin.
function checkedMaterialBalance(produced: number, consumed: number, supply: number, sink: number,
  input: number, output: number, surplus: number, pin: number, ledger: boolean, pinned: boolean,
  exact: number | undefined, external: number | undefined) {
  return requireResult(rt.call(({ fn }) => {
    if (fn.review_material_balance === fn.material_balance) throw new Error('settlement mismatch');
    const certified = +(exact !== undefined), measured = +(external !== undefined);
    const first = fields(fn.material_balance(
      produced, consumed, supply, sink, input, output, surplus, pin, +ledger, +pinned,
      certified, exact ?? 0, measured, external ?? 0),7);
    const net = first[0], actualInput = first[1], actualOutput = first[2], flow = first[3];
    const exported = first[4], free = first[5], exchange = first[6];
    const second = fields(fn.review_material_balance(
      produced, consumed, supply, sink, input, output, surplus, pin, +ledger, +pinned,
      certified, exact ?? 0, measured, external ?? 0),7);
    same(net,second[0]);
    same(actualInput,second[1]);
    same(actualOutput,second[2]);
    same(flow,second[3]);
    same(exported,second[4]);
    same(free,second[5]);
    same(exchange,second[6]);
    return { net, actualInput, actualOutput, flow, exported, free, exchange:measured ? exchange : undefined };
  }));
}

// Isolated comparison profile. Never use this implementation to complete
// a strict call that lost either of its native receipts.
function referenceEdgeRate(count: number, per: number) {
  return count * per;
}

function referenceHeatLedger(produced: number, consumed: number, supply: number, sink: number,
  pin: number, epsilon: number) {
  const request = Math.max(0, pin);
  const net = produced + supply - consumed - sink;
  const excess = Math.max(0, net - request);
  const limit = Math.max(epsilon, Math.max(produced, consumed, request) * 1e-7);
  return { requestedExport:request, actualExport:Math.min(request,Math.max(0,net)),
    actualImport:Math.max(0,-net), conflict:excess > limit };
}

function referenceMaterialBalance(produced: number, consumed: number, supply: number, sink: number,
  input: number, output: number, surplus: number, pin: number, ledger: boolean, pinned: boolean,
  exact: number | undefined, external: number | undefined) {
  const inflow = produced + supply + input;
  const outflow = consumed + sink + output;
  const balance = exact ?? (ledger ? output + surplus - input - pin : inflow - outflow);
  const change = external === undefined ? pin + balance : 0 - external;
  const incoming = Math.max(0, -change), outgoing = Math.max(0, change);
  // Unused input allowance must never count towards physical throughput.
  const volume = !ledger && pinned ? Math.max(produced + supply + incoming, consumed + sink + outgoing)
    : Math.max(inflow, outflow);
  return { net:balance, actualInput:incoming, actualOutput:outgoing, flow:volume,
    exported:output + surplus, free:Math.max(0, pin >= 0 ? balance : outgoing),
    exchange:external === undefined ? undefined : change };
}

export const edgeRate = rattleOnly ? checkedEdgeRate : referenceEdgeRate;
export const heatLedger = rattleOnly ? checkedHeatLedger : referenceHeatLedger;
export const materialBalance = rattleOnly ? checkedMaterialBalance : referenceMaterialBalance;
