import { compareRational as compareThresholds } from '../rt/sourceArithmetic';
import {
  addRational, compareRational, multiplyRational, negateRational, rationalFromIntegers,
  rationalParts, subtractRational, type SourceRational,
} from '../rt/replayRational';
import { isLegacySolveBlocked, legacyCalculation, rattleOnly } from '../rt/execution';
import { cutCoverPlan, exactCutCover } from '../rt/cutcover';
import { matchesSourceRhs, mixedApproximation } from '../rt/mixedLocks';
import type { NetworkCut } from './networkCut';
import type { SupplyCut } from './supplyCut';

export type SupplyRaise = {
  materialNodeId: string;
  current: number;
  required: number;
  exactRequired: SourceRational;
};

type Cut = SupplyCut | NetworkCut;
type Row = NetworkCut['rows'][number];
type Column = { raise: SupplyRaise; mask: number; thresholds: SourceRational[] };
const zero = rationalFromIntegers(0n)!, one = rationalFromIntegers(1n)!;

function displayed(value: SourceRational, hint: number) {
  return Number.isFinite(hint) && mixedApproximation(value) === hint;
}

// Use the network convention net >= minimum. A supply cap S has
// minimum -S. A count-only conflict cannot be covered by raising caps.
function rowsOf(cut: Cut): Row[] | undefined {
  if (cut.kind === 'network-cut') return cut.rows;
  if (cut.kind !== 'supply-cut' || !cut.supplyMaterialId || cut.supply == null ||
      !Number.isFinite(cut.supply) || !cut.exact.supply) return;
  const minimum = negateRational(cut.exact.supply);
  if (!minimum) return;
  return [
    {materialNodeId:cut.demandMaterialId,kind:'demand',minimum:cut.demand,exact:cut.exact.demand,weight:one},
    {materialNodeId:cut.supplyMaterialId,kind:'supply',minimum:-cut.supply,exact:minimum,
      weight:cut.exact.weight,requiredSupply:cut.requiredSupply,exactRequiredSupply:cut.exact.requiredSupply},
  ];
}

function collect(family: readonly Cut[]) {
  const facts = new Map<string,Row>(), pins = new Map<string,SupplyCut['conditions'][number]>();
  const columns = new Map<string,Column>(), unknown = new Set<string>();
  for (const [i,cut] of family.entries()) {
    if (!cut?.exact || cut.demandMaterialId !== family[0].demandMaterialId ||
        !displayed(cut.exact.demand,cut.demand) || !displayed(cut.exact.possibleDemand,cut.possibleDemand) ||
        !rationalParts(cut.exact.bound) || !Array.isArray(cut.conditions) || !Array.isArray(cut.processNodeIds)) return;
    const gap = subtractRational(cut.exact.demand,cut.exact.possibleDemand);
    if (!gap || compareRational(gap,zero) !== 1) return;
    const processes = new Set(cut.processNodeIds), seen = new Set<string>();
    if (processes.size !== cut.processNodeIds.length) return;
    for (const id of processes) if (!id || typeof id !== 'string') return;
    for (const condition of cut.conditions) {
      if (!condition || !processes.has(condition.processNodeId) || seen.has(condition.processNodeId) ||
          (condition.kind !== 'fixed' && condition.kind !== 'capacity') ||
          !Number.isFinite(condition.count) || condition.count < 0 ||
          !matchesSourceRhs(condition.count,condition.exact)) return;
      const prior = pins.get(condition.processNodeId);
      if (prior && (prior.kind !== condition.kind || prior.count !== condition.count ||
          compareRational(prior.exact,condition.exact) !== 0)) return;
      seen.add(condition.processNodeId);
      pins.set(condition.processNodeId,condition);
    }

    const rows = rowsOf(cut);
    if (!Array.isArray(rows) || !rows.length || rows.length > 96 || rows[0]?.kind !== 'demand' ||
        rows[0].materialNodeId !== cut.demandMaterialId || compareRational(rows[0].weight,one) !== 0 ||
        compareRational(rows[0].exact,cut.exact.demand) !== 0) return;
    const materials = new Set<string>();
    let possible = cut.exact.bound;
    for (const [j,row] of rows.entries()) {
      const id = row?.materialNodeId;
      if (!id || typeof id !== 'string' || materials.has(id) || compareRational(row.weight,zero) !== 1 ||
          !displayed(row.exact,row.minimum)) return;
      materials.add(id);
      const prior = facts.get(id);
      if (prior && (prior.kind !== row.kind || prior.minimum !== row.minimum ||
          compareRational(prior.exact,row.exact) !== 0)) return;
      facts.set(id,row);
      if (j) {
        const term = multiplyRational(row.weight,row.exact);
        const next = term && subtractRational(possible,term);
        if (!next) return;
        possible = next;
      }
      if (row.kind !== 'supply') {
        if (row.requiredSupply !== undefined || row.exactRequiredSupply !== undefined ||
            !((row.kind === 'internal' && row.minimum === 0) || (row.kind === 'demand' && row.minimum > 0))) return;
        continue;
      }
      if (row.minimum > 0) return;
      const {requiredSupply:required,exactRequiredSupply:exactRequired} = row;
      // Without every threshold for this input we cannot propose its
      // maximum. Another column can still cover the same cut.
      if (required === undefined && exactRequired === undefined) {
        unknown.add(id);
        continue;
      }
      if (!exactRequired || required === undefined || !displayed(exactRequired,required)) return;
      const delta = addRational(exactRequired,row.exact);
      const increase = delta && multiplyRational(row.weight,delta);
      if (!increase || compareRational(increase,gap) !== 0) return;
      const raise = {materialNodeId:id,current:-row.minimum || 0,required,exactRequired};
      const column = columns.get(id) ?? {raise,mask:0,thresholds:[]};
      if (compareThresholds(exactRequired,column.raise.exactRequired) === 1) column.raise = raise;
      column.thresholds[i] = exactRequired;
      column.mask |= 1 << i;
      columns.set(id,column);
    }
    if (compareRational(possible,cut.exact.possibleDemand) !== 0) return;
  }
  for (const id of unknown) columns.delete(id);
  return columns;
}

/** Smallest covers of the supplied evidence only. Raising one selected
 * input enough for each cut suffices for these inequalities. A full
 * solve must check the actual edits against all the original constraints. */
export function repairPlans(family: readonly Cut[], eligible: readonly string[]): SupplyRaise[][] {
  if (!Array.isArray(family) || !family.length || family.length > 4 || !Array.isArray(eligible)) return [];
  // SupplyTrial may request a repair directly, outside a solve. If the
  // displayed values cannot be certified there is no safe edit to suggest.
  let columns: ReturnType<typeof collect>;
  try {
    columns = collect(family);
  } catch (error) {
    if (isLegacySolveBlocked(error)) return [];
    throw error;
  }
  if (!columns?.size) return [];
  const available: Column[] = [], seen = new Set<string>();
  let covered = 0;
  for (const id of eligible) {
    if (!id || typeof id !== 'string' || seen.has(id)) return [];
    seen.add(id);
    const column = columns.get(id);
    if (!column) continue;
    available.push(column);
    covered |= column.mask;
  }
  const target = (1 << family.length)-1;
  if (available.length > 12 || covered !== target) return [];
  const masks = Uint8Array.from(available,c => c.mask);
  const covers = cutCoverPlan(masks,target) ?? (rattleOnly ? undefined
    : legacyCalculation('diagnostics.cutCover', () => exactCutCover(masks,target)));
  if (!covers || covers.length > 3) return [];
  const plans: SupplyRaise[][] = [];
  for (const bitmap of covers) {
    if (!bitmap || bitmap >= 1 << available.length) return [];
    const plan: SupplyRaise[] = [];
    let verified = 0;
    for (const [j,{raise,thresholds}] of available.entries()) if (bitmap & (1 << j)) {
      for (const [i,value] of thresholds.entries()) if (value) {
        const order = compareRational(raise.exactRequired,value);
        if (order !== 0 && order !== 1) return [];
        verified |= 1 << i;
      }
      plan.push({...raise,exactRequired:{...raise.exactRequired}});
    }
    if (verified !== target) return [];
    plans.push(plan);
  }
  return plans;
}
