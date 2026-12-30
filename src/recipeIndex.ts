import type { DriverNode, Graph, Mat, Recipe } from './linsolve';
import { materialPlan, materialPlanEnabled } from './rt/materialplan';

type Visit = (material: Mat, visit: (driver: DriverNode, recipe: Recipe, ordinal: number) => void) => void;
type Slot = { driver: number; ordinal: number; recipe: Recipe };
const fields = ['rates', 'materialFlows', 'exactRates', 'projectionRates'] as const;
export type RecipeIndex = (graph: Graph) => Visit | undefined;

function plain(value: unknown): value is object {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// Only inspect store-built records. An accessor or inherited table
// requires the ordinary traversal, with its original read order.
function data(obj: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(obj, key);
  if (d && Object.hasOwn(d, 'value')) return d.value;
  if (key in obj) throw new TypeError('Non-data recipe field');
}

function ordinaryArray(value: unknown): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
    && !Object.hasOwn(value, Symbol.iterator) && !Object.hasOwn(value, 'forEach');
}

function gross(value: unknown): boolean {
  if (!plain(value)) return false;
  const input = data(value, 'input'), output = data(value, 'output');
  return typeof input === 'number' && Number.isFinite(input) && input >= 0
    && typeof output === 'number' && Number.isFinite(output) && output >= 0;
}

export function materialVisitor(g: Graph, index?: RecipeIndex): Visit {
  const selected = index?.(g);
  return (material, visit) => {
    if (selected && materialPlanEnabled() && typeof material === 'string' && !(material in Object.prototype)) {
      selected(material, visit);
    } else {
      for (const d of g.drivers) d.recipes.forEach((r, i) => visit(d, r, i));
    }
  };
}

/** One projection, including its integer probes. Never used by the public graph solver. */
export function indexRecipes(g: Graph): RecipeIndex | undefined {
  if (!materialPlanEnabled()) return;
  try {
    const names = new Map<Mat, number>();
    const keys: number[] = [], columns: number[] = [];
    const groups: { id: string; recipes: unknown[]; size: number }[] = [];
    const slots: Slot[] = [];
    const tables: unknown[] = [];
    const ids = new Set<string>();

    // Only the schedule is reusable. Recheck all source keys, including
    // in-place additions. Rates, priorities and evidence are read afresh.
    function scan(graph: Graph, checking: boolean): boolean {
      if (!plain(graph)) return false;
      const drivers = data(graph, 'drivers');
      if (!ordinaryArray(drivers) || (checking && drivers.length !== groups.length)) return false;
      let col = 0, at = 0, tableAt = 0;
      for (let di = 0; di < drivers.length; di++) {
        const d = data(drivers, di);
        if (!plain(d)) return false;
        const id = data(d, 'id'), recipes = data(d, 'recipes');
        if (typeof id !== 'string' || !ordinaryArray(recipes)) return false;
        if (checking) {
          const group = groups[di];
          if (id !== group.id || recipes !== group.recipes || recipes.length !== group.size) return false;
        } else {
          if (ids.has(id)) return false;
          ids.add(id);
          groups.push({ id, recipes, size: recipes.length });
        }
        for (let ri = 0; ri < recipes.length; ri++, col++) {
          const recipe = data(recipes, ri);
          if (col >= 65536 || !plain(recipe)) return false;
          if (checking) {
            if (recipe !== slots[col].recipe) return false;
          } else slots.push({ driver: di, ordinal: ri, recipe: recipe as Recipe });
          for (const field of fields) {
            const table = data(recipe, field);
            if (checking) {
              if (table !== tables[tableAt++]) return false;
            } else tables.push(table);
            if (table === undefined && field !== 'rates') continue;
            if (!plain(table)) return false;
            for (const material of Object.getOwnPropertyNames(table)) {
              if (material in Object.prototype) return false;
              const value = data(table, material);
              if ((field === 'rates' && !Number.isFinite(value))
                || (field === 'materialFlows' && !gross(value))) return false;
              const key = names.get(material);
              if (checking) {
                if (at >= keys.length || key !== keys[at] || col !== columns[at]) return false;
              } else {
                if (at >= 262144 || (key === undefined && names.size === 65536)) return false;
                keys.push(key ?? names.size);
                if (key === undefined) names.set(material, names.size);
                columns.push(col);
              }
              at++;
            }
          }
        }
      }
      return !checking || (at === keys.length && col === slots.length);
    }

    if (!scan(g, false)) return;
    const plan = materialPlan(keys, columns, names.size);
    if (!plan) return;
    const { end, slots: order } = plan;
    return graph => {
      try {
        if (!materialPlanEnabled() || !scan(graph, true)) return;
      } catch {
        return;
      }
      return (material, visit) => {
        const id = names.get(material);
        if (id === undefined) return;
        for (let k = id ? end[id - 1] : 0; k < end[id]; k++) {
          const slot = slots[order[k]];
          visit(graph.drivers[slot.driver], slot.recipe, slot.ordinal);
        }
      };
    };
  } catch {
    return;
  }
}
