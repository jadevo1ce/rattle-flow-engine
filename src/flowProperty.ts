import { propertyPacket } from './rt/property';

/** One scalar coordinate on an already metered graph. A number is a
 * known value, a string is an unknown (including a shared observation).
 * Units, weights and applicability belong to the process model. */
type Coordinate = number | string;
export function propertyEquation(
  output: Coordinate,
  inputs: readonly { value: Coordinate; weight: number }[],
  offset = 0,
): { constant: number; coeffs: Map<string, number> } | undefined {
  if ((typeof output !== 'string' && typeof output !== 'number') || !Array.isArray(inputs)) return;
  const keys = new Map<string, number>();
  const index = (key: string) => {
    let i = keys.get(key);
    if (i == null) { i = keys.size; keys.set(key, i); }
    return i;
  };
  const out = typeof output === 'string' ? index(output) : undefined;
  const known: number[] = [], factors: number[] = [];
  const columns: number[] = [], weights: number[] = [];
  for (const input of inputs) {
    if (!input) return;
    const { value, weight } = input;
    if (typeof value === 'number') {
      known.push(value);
      factors.push(weight);
    } else if (typeof value === 'string') {
      columns.push(index(value));
      weights.push(weight);
    } else return;
  }
  const row = propertyPacket({
    output: out, observation: typeof output === 'number' ? output : undefined,
    offset, columns, weights, width: keys.size, known, factors,
  });
  if (!row) return;
  const coeffs = new Map<string, number>();
  for (const [key, i] of keys) if (row.coefficients[i] !== 0) coeffs.set(key, row.coefficients[i]);
  return { constant: row.constant, coeffs };
}
