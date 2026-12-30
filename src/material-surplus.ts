import type { Boundary, Graph, SolveResult } from './linsolve';
import { flowSettlement } from './flow-kernel';
import { readReceipt } from './flowReceipt';
import { compareAmounts } from './rt/amounts';
import { positivePart } from './rt/supply';
import { legacyCalculation, rattleOnly } from './rt/execution';

const demand = (boundary: Boundary) => positivePart(boundary.minExport ?? -(boundary.fixedValue ?? 0));

function settle(output: number, requested: number) {
  const whole = flowSettlement(output, requested);
  if (whole) return whole;
  if (rattleOnly) {
    // Covers fractions, large totals and a rejected unsigned packet. The
    // amounts kernel returns the checked binary64 difference (zero on ties).
    const delta = compareAmounts([output], [requested]);
    if (delta !== undefined) return delta > 0
      ? { actualExport: requested, surplus: delta }
      : { actualExport: output, surplus: 0 };
  }
  return legacyCalculation('material.surplusSettlement', () => ({
    actualExport: Math.min(requested, output),
    surplus: Math.max(0, output - requested),
  }));
}

/** Public accounting uses actual net external flow, never input allowance + flow. */
export function withMaterialSurplusBalances(graph: Graph, result: SolveResult): SolveResult {
  const selected = graph.boundaries.filter((boundary) => boundary.surplusPolicy);
  for (const material of graph.mustProcessMaterials ?? []) if (!selected.some(boundary => boundary.material === material)) {
    selected.push({ material, surplusPolicy: 'all' });
  }
  if (!selected.length) return result;
  const external = new Map(result.externals.map((value) => [value.material, value]));
  const closed = new Set(graph.strictClosedMaterials ?? []);
  // The existing IIS deletes user pins, not stock equations. Include these
  // associated hard stock conditions as conservative context, never as a claim
  // that each one independently caused the conflict or belongs to a minimum IIS.
  const conflictingStock = result.status === 'conflict'
    ? selected.filter((boundary) => boundary.surplusPolicy === 'all') : [];
  return {
    ...result,
    ...(conflictingStock.length ? {
      conflict: {
        driverIds: result.conflict?.driverIds ?? [], ...result.conflict,
        materialIds: [...new Set([...(result.conflict?.materialIds ?? []),
          ...conflictingStock.map((boundary) => boundary.material)])],
      },
      materialSurplusIssues: [
        ...(result.materialSurplusIssues ?? []),
        ...conflictingStock.map((boundary) => ({ material: boundary.material, reason: 'must-use-conflict' as const })),
      ],
    } : {}),
    materialSurplusBalances: selected.map((boundary) => {
      const flow = external.get(boundary.material);
      const requestedExport = demand(boundary);
      const actualImport = positivePart(flow?.value ?? 0);
      const totalOutput = positivePart(flow?.value ?? 0, true);
      const settlement = settle(totalOutput, requestedExport);
      const balance = readReceipt(flow)?.balance;
      const exactSurplus = balance && balance.pin === requestedExport ? positivePart(balance.net) : undefined;
      return {
        material: boundary.material, policy: boundary.surplusPolicy!, requestedExport,
        actualExport: settlement.actualExport, actualImport,
        surplus: exactSurplus ?? settlement.surplus,
        determined: result.status !== 'conflict' && (flow?.determined === true || closed.has(boundary.material))
          && result.verification?.complete !== false && result.integerSearch?.complete !== false,
      };
    }),
  };
}
