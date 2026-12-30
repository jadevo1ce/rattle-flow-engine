import { runtime } from './runtime';
import { wasm } from './domainplan.generated';

const rt = runtime('domainplan', wasm);
type Action = 0 | 1 | 2 | 3;

// A claimed command must fit its wire format before crossing the i32
// boundary. A replay accepts only with 4, disjoint from every command.
function checked(code: unknown, limit: Action, review: (...args: number[]) => unknown, input: readonly number[]) {
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 0 || Object.is(code, -0)
    || code > limit || review(...input, code) !== 4) throw new Error('Invalid domain plan');
  return code as Action;
}

// An unavailable acceleration only discards the hint. The caller still
// computes the complete stage sequence through the ordinary Rattle path.
export function projectedPhase(live: boolean, ready: boolean, columns: boolean, same: boolean, extra: boolean) {
  if (typeof live !== 'boolean' || typeof ready !== 'boolean' || typeof columns !== 'boolean'
    || typeof same !== 'boolean' || typeof extra !== 'boolean') return 0;
  return rt.call(({ fn }) => {
    const input = [+live, +ready, +columns, +same, +extra];
    return checked(fn.projected_phase(...input), 2, fn.review_projected_phase, input);
  }) ?? 0;
}

export function rejectStage(exact: boolean, original: boolean, supported: boolean, verify: boolean, bounded: boolean,
  failed: boolean, prior: boolean, asked: boolean, direct: boolean) {
  if (typeof exact !== 'boolean' || typeof original !== 'boolean' || typeof supported !== 'boolean'
    || typeof verify !== 'boolean' || typeof bounded !== 'boolean' || typeof failed !== 'boolean'
    || typeof prior !== 'boolean' || typeof asked !== 'boolean' || typeof direct !== 'boolean') return 0;
  return rt.call(({ fn }) => {
    const input = [+exact, +original, +supported, +verify, +bounded, +failed, +prior, +asked, +direct];
    return checked(fn.reject_stage(...input), 3, fn.review_reject_stage, input);
  }) ?? 0;
}

// A missing or inconsistent receipt leaves the full stage sequence in place.
export function closeDomain(exact: boolean, base: boolean, supported: boolean,
  infeasible: boolean, direct: boolean, partial: boolean): boolean {
  if (typeof exact !== 'boolean' || typeof base !== 'boolean' || typeof supported !== 'boolean'
    || typeof infeasible !== 'boolean' || typeof direct !== 'boolean' || typeof partial !== 'boolean') return false;
  return rt.call(({ fn }) => {
    const input = [+exact, +base, +supported, +infeasible, +direct, +partial];
    return checked(fn.close_domain(...input), 1, fn.review_close_domain, input);
  }) === 1;
}
