import { feedback } from './rt/outer';
import { heatSchedule } from './rt/thermal';
import { refuseLegacy } from './rt/execution';

// Only the host knows which ledger IDs changed. The kernel owns admission,
// progress, and the distinction between stable and budget-limited.
export function nextFeedback(changed: boolean, iteration: number, limit: number) {
  if (typeof changed !== 'boolean' || typeof iteration !== 'number' || typeof limit !== 'number')
    return refuseLegacy('outer.heatCommand');
  const command = heatSchedule(changed, iteration, limit);
  const next = command[1];
  return [feedback(changed, iteration, limit, command), next] as const;
}
