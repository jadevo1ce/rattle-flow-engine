// Public application/engine boundary. Keep execution, raw LP/MIP, cache
// writes, receipt issuance and provider registration private.
export { solve, type SolveOptions } from './solve';
export { solveProperties, type PropertyEquation, type PropertyGroup, type PropertyPort, type PropertyRelation,
  type PropertyMeter, type PropertySystem, type PropertySolution } from './propertySystem';
export { runPropertyModel, type PropertyPass, type PropertyObservations, type PropertyFeedback,
  type PropertyTerm, type PropertyDecision, type PropertyIssue } from './propertyModel';
export * from './standalone';
export { solveFlowGraph, createFlowRuntime } from './graph';
export type { FlowRequest, FlowResponse, FlowTrace, FlowComponent, FlowRuntime } from './graph';
export type * from './diagnostics/contract';
export type { CountGap } from './diagnostics/countGap';

export { isLegacySolveBlocked as isUnavailable, withSolverScope as withVerification, rattleOnly as strictExecution } from './rt/execution';
export { flowKernelEnabled as flowEnabled } from './flow-kernel';
export { mergeIndeterminateReasons } from './determination';
export { FlowTotal, readReceipt, type FlowReceipt, type Measurement } from './flowReceipt';
export { edgeRate, heatLedger, materialBalance } from './rt/settlement';

// Authoring/formatting arithmetic remains usable before Wasm is ready.
// Solve-time arithmetic is separate and checks every required receipt.
export * as quantities from './exact/rational';
export * as checkedQuantities from './rt/sourceArithmetic';
export { countSource, hasCountText, decimalSource } from './rt/decimalSource';
export { parseDecimal, isDecimalText, canStoreDecimal } from './decimal';
export { compileSourceBalance, integerizeSourceEquation } from './exact/sourceRational';
export { compileSourceBoundary, type SourceBoundaryEncoding } from './exact/sourceBoundary';

// Property models supply coefficients and callbacks, not numerical solvers.
export { solveDenseLinear } from './linsolve';
export * as propertyPlan from './propertyPlan';
export { nextFeedback } from './feedbackPlan';
export { streamMixture, heatWeights, heatChanged, heatNet, heatTerm, thermalFloor, invertHeat, thermalFeedback } from './rt/thermal';
export { propertyEquation } from './flowProperty';
export { closedWithdrawal, UnverifiedWithdrawal, type WithdrawalFeed } from './feedbackWithdrawal';

export { fixedFlows, type FixedFlows } from './diagnostics/fixedFlows';
export { flowChain, type FlowChain } from './diagnostics/flowChain';
export { supplyCut, type SupplyCut } from './diagnostics/supplyCut';
export { additionalCuts, networkCut, type NetworkCut } from './diagnostics/networkCut';
export { stepGaps, type StepGap } from './diagnostics/stepGap';
export { repairPlans, type SupplyRaise } from './diagnostics/repairPlan';
export { stronglyConnectedComponents } from './diagnostics/stronglyConnected';
