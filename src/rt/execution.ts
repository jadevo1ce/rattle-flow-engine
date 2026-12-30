/// <reference types="vite/client" />
// Fixed for the lifetime of the realm. No per-request override or retry
// is allowed to turn a Rattle-only Worker into a compatibility Worker.
const mode = import.meta.env?.VITE_RATTLE_ONLY
  ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITE_RATTLE_ONLY;
// Outside Vite the unconfigured library is strict too. Only the explicit
// comparison harness sets '0'. Treat missing and misspelled flags as strict.
export const rattleOnly = mode !== '0';

class LegacySolveBlocked extends Error {
  constructor(readonly route: string) {
    super('Rattle solver unavailable (' + route + ')');
    this.name = 'LegacySolveBlocked';
  }
}

export function isLegacySolveBlocked(error: unknown): error is LegacySolveBlocked {
  return error instanceof LegacySolveBlocked;
}

// Test instrumentation. Keep the decision to refuse independent of listeners.
type Listener = (route: string) => void;
const listeners = new Set<Listener>();
export function observeLegacySolve(observer: Listener): () => void {
  listeners.add(observer);
  return () => { listeners.delete(observer); };
}

type Scope = { first?: LegacySolveBlocked; token?: symbol };
let current: Scope | undefined;

// Identity only. A caller cannot mutate a scope, clear a refusal, or
// reuse a proof across independent publication units using this token.
export function scopeToken() {
  if (current) return current.token ??= Symbol();
}

function observe(route: string): void {
  if (listeners.size) for (const listener of listeners) listener(route);
}

// A strict-only receipt has no comparison callback to run on rejection.
export function refuseLegacy(route: string): never {
  const error = current?.first ?? new LegacySolveBlocked(route);
  if (current) current.first = error;
  try {
    observe(route);
  } finally {
    throw error;
  }
}

function runLegacy<T>(route: string, work: () => T): T {
  observe(route);
  return work();
}

// The strict implementation takes only the route. Vite can omit the
// unused callback and its numerical dependencies in both production bundles.
export const legacyCalculation: typeof runLegacy = rattleOnly ? refuseLegacy : runLegacy;

/** Direct test hook for refusal and nested-scope behavior. */
export const legacySolve: (route: string) => void = rattleOnly ? refuseLegacy : observe;

/**
 * Synchronous, one independent publication unit. A catch inside a numerical
 * adapter cannot authorize a result after a forbidden operation. Independent
 * subproblems open their own scope and restore the enclosing one on exit.
 */
export function withSolverScope<T>(work: () => T): T {
  if (!rattleOnly) return work();
  const parent = current;
  const local: Scope = {};
  current = local;
  try {
    return work();
  } finally {
    current = parent;
    if (local.first) throw local.first;
  }
}
