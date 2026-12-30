import { legacyCalculation, rattleOnly, refuseLegacy } from '../rt/execution';
import { exactSccPlan, sccPlan } from '../rt/scc';

// The threshold applies only to optional diagnostic traversal. A partition
// that sets breakpoint priorities or schedules a cycle probe needs a receipt.
const kernelThreshold = 256;

/** Preserve Tarjan's original root, neighbour and component pop order. */
export function stronglyConnectedComponents(
  adjacency: Map<string, Set<string>>, purpose: 'diagnostic' | 'breakpoint' | 'activity' = 'diagnostic',
): string[][] {
  if (!adjacency.size) return [];
  if (adjacency.size === 1) {
    const [name,targets] = adjacency.entries().next().value!;
    if (!targets.size || (targets.size === 1 && targets.has(name))) return [[name]];
  }
  const names: string[] = [], ids = new Map<string,number>();
  let size = 0;
  for (const [name,targets] of adjacency) {
    ids.set(name,names.length);
    names.push(name);
    size += targets.size;
  }
  // Number target-only vertices after all map keys, in first-seen order.
  const edges = new Uint32Array(size);
  let offsets = new Uint32Array(names.length+1);
  let row = 0, cursor = 0;
  for (const targets of adjacency.values()) {
    for (const name of targets) {
      let id = ids.get(name);
      if (id === undefined) {
        id = names.length;
        ids.set(name,id);
        names.push(name);
      }
      edges[cursor++] = id;
    }
    offsets[++row] = cursor;
  }
  if (names.length > row) {
    const full = new Uint32Array(names.length+1);
    full.set(offsets);
    full.fill(size,row+1);
    offsets = full;
  }

  // A partition selecting an LP probe is part of the search. Unlike
  // an explanation-only traversal it needs a receipt at every size.
  const planning = purpose === 'breakpoint' || (purpose === 'activity' && rattleOnly);
  const compiled = planning || names.length >= kernelThreshold ? sccPlan(offsets, edges) : undefined;
  if (!compiled && purpose === 'activity' && rattleOnly) refuseLegacy('activity.scc');
  const plan = compiled ?? (purpose === 'breakpoint'
    ? legacyCalculation('breakpoint.scc', () => exactSccPlan(offsets, edges)!)
    : exactSccPlan(offsets, edges)!);
  const components: string[][] = [];
  let start = 0;
  for (const end of plan.ends) {
    const component = new Array<string>(end-start);
    for (let i = start; i < end; i++) component[i-start] = names[plan.members[i]];
    components.push(component);
    start = end;
  }
  return components;
}

