import { validateRequest } from './graph';
import { nextFeedback } from './feedbackPlan';
import { overlay, Overlay, Heat } from './rt/outer';
import type { FeedbackRequest, FeedbackResponse, KernelRequest, KernelResponse } from './contract.js';
import { evaluateComponent } from './component';
import { componentAbort } from './rt/componentplan';
import { isLegacySolveBlocked, rattleOnly, withSolverScope } from './rt/execution';
import { setNativeIntegerSolver } from './nativeIntegerBackend';
import { beginRattleFrame } from './rt/native';
import { shareWorkerCache } from './rt/runtime';

export type * from './contract.js';

// No backend mutation on import. A long-lived graph worker calls this once.
export function prepareFlowEngine(options?: { sharedRenderer?: boolean }): void {
  if (options?.sharedRenderer) shareWorkerCache();
  if (typeof WebAssembly !== 'undefined') setNativeIntegerSolver(beginRattleFrame);
}

export function solveComponent(input: KernelRequest): KernelResponse {
  if (!rattleOnly) throw new Error('The standalone engine requires strict execution');
  // Snapshot once. A caller cannot change a coefficient between projection and
  // certification. Keep the component interface independent of solver scratch data.
  const { version, maxSearchNodes, exactVerification, graph } = structuredClone(input);
  validateRequest({ version, maxSearchNodes, exactVerification, graph });
  const { drivers, boundaries, strictClosedMaterials, mustProcessMaterials } = graph;
  prepareFlowEngine();
  try {
    return withSolverScope(() => evaluateComponent({
      version, maxSearchNodes, exactVerification: true,
      graph: { drivers, boundaries, strictClosedMaterials, mustProcessMaterials },
    }));
  } catch (error) {
    if (!isLegacySolveBlocked(error)) throw error;
    // No trusted counter survived. Reserve the allowance for any branching
    // search, just as the component scheduler does for a thrown request.
    const active = drivers.some(d => d.discrete && d.fixedCount == null);
    const [, remaining, used] = componentAbort(active, maxSearchNodes);
    return { version, state: 'unavailable', used, remaining };
  }
}

/** Call after checking all affected ledgers. No graph edits or hidden retries. */
export function advanceFeedback(input: FeedbackRequest): FeedbackResponse {
  if (!rattleOnly) throw new Error('The standalone engine requires strict execution');
  const { version, iteration, maxIterations, changed, portsChanged, rebuilt } = structuredClone(input);
  if (version !== 1 || (iteration >>> 0) !== iteration || (maxIterations >>> 0) !== maxIterations
    || iteration > maxIterations || typeof changed !== 'boolean' || typeof portsChanged !== 'boolean'
    || typeof rebuilt !== 'boolean') throw new TypeError('Invalid feedback state');
  try {
    return withSolverScope((): FeedbackResponse => {
      const stage = overlay(rebuilt, portsChanged, iteration > 0);
      if (stage === Overlay.Rebuild) return {version,action:'rebuild',iteration:0,rebuilt:true};
      if (stage === Overlay.Stop) return {version,action:'hold',iteration,rebuilt};
      const [command, next] = nextFeedback(changed, iteration, maxIterations);
      const action = command === Heat.Repeat ? 'repeat' : command === Heat.Hold ? 'hold' : 'settled';
      return { version, action, iteration: next, rebuilt };
    });
  } catch (error) {
    if (!isLegacySolveBlocked(error)) throw error;
    return {version,action:'unavailable'};
  }
}
