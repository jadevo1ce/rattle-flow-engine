import type { ComputationGraph } from './contract';
import { solveFlowGraph, type FlowRequest, type FlowResponse, type FlowRuntime } from './graph';

/** The version and graph are owned by solve(). The wire API stays explicit. */
export type SolveOptions = Omit<FlowRequest, 'graph' | 'version' | 'maxSearchNodes' | 'exactVerification'> &
  Partial<Pick<FlowRequest, 'maxSearchNodes' | 'exactVerification'>>;

/** Solve a complete graph in the caller's units. A missing budget uses the
 * application default. Preserve an explicit zero and let the wire validator
 * reject malformed values before any component cache can be consulted. */
export function solve(graph: ComputationGraph, options: SolveOptions = {}, runtime?: FlowRuntime): FlowResponse {
  const { maxSearchNodes = 512, exactVerification = false, sideLinks, links,
    visibleDrivers, visibleMaterials, configurationErrors, deferred } = options;
  return solveFlowGraph({ version: 1, graph, maxSearchNodes, exactVerification,
    sideLinks, links, visibleDrivers, visibleMaterials, configurationErrors, deferred }, runtime);
}
