import { legacyCalculation, rattleOnly } from './rt/execution';
import { solveDutyExact, solveDutyModel } from './rt/duty';
import type { GlobalModel, GlobalResult } from './globalTypes';

// Continuous m,T and inequalities on H=m*T and Q=m*(T-target).
// m≥0 is a hard premise. Intersect all bands, then project onto m.
// This fast path does not round a coefficient or discard a secondary goal.
export function reduceDuty(model: GlobalModel): GlobalResult | undefined {
  return rattleOnly ? solveDutyModel(model) : referenceDuty(model);
}

// Historical normalization and optional host projection for differential
// builds. The strict dispatcher leaves an unavailable shortcut unresolved.
function referenceDuty(model: GlobalModel): GlobalResult | undefined {
  if (model.variables.length !== 2 || model.variables.some(v => v.integer) || !model.constraints.length) return;
  if (model.variables[0].lo < 0n) return;
  const [m,t] = model.variables;
  let direction = 0n;
  for (const goal of model.objectives ?? []) {
    let slope = 0n;
    for (const [k,i,j] of goal) {
      if (Math.min(i,j) !== -1 || Math.max(i,j) === 1) return;
      if (Math.max(i,j) === 0) slope += k;
    }
    if (!direction) direction = slope;
  }
  const band = (offset: bigint): [bigint,bigint] => {
    const l = t.lo-offset, h = t.hi-offset;
    return [l*(l < 0n ? m.hi : m.lo), h*(h > 0n ? m.hi : m.lo)];
  };
  const heat = band(0n);
  let target: bigint | undefined, duty: [bigint,bigint] | undefined;
  for (const {terms, op} of model.constraints) {
    let a = 0n, b = 0n, c = 0n;
    for (const [k,i,j] of terms) {
      const x = Math.min(i,j), y = Math.max(i,j);
      if (x === 0 && y === 1) a += k;
      else if (x === -1 && y === 0) b += k;
      else if (y === -1) c += k;
      else return;
    }
    if (!a || b%a || c%a) return;
    const offset = -b/a, rhs = -c/a;
    if (offset && target !== undefined && target !== offset) return;
    if (offset) { target = offset; duty ??= band(offset); }
    const bounds = offset ? duty! : heat;
    if ((op === '=' || op === (a > 0n ? '>=' : '<=')) && rhs > bounds[0]) bounds[0] = rhs;
    if ((op === '=' || op === (a > 0n ? '<=' : '>=')) && rhs < bounds[1]) bounds[1] = rhs;
  }
  const invalid = {status:'infeasible', nodes:1} as const;
  if (heat[0] > heat[1] || (duty && duty[0] > duty[1])) return invalid;
  const projection = solveDutyExact({ mass: [m.lo,m.hi], temperature: [t.lo,t.hi], heat, target, duty });
  if (projection?.status === 'infeasible') return invalid;
  const endpoint = projection
    ? (direction < 0n ? projection.maxWitness : projection.witness)
    : legacyCalculation('global.duty', () => {
      // Exact host fallback. Every lower line in (m,H) must lie below
      // every upper line. Check and reconstruct an endpoint independently.
      const bands = [[t.lo,0n,t.hi,0n],[0n,heat[0],0n,heat[1]]];
      if (duty && target !== undefined) bands.push([target,duty[0],target,duty[1]]);
      let l = {numerator:m.lo,denominator:1n}, h = {numerator:m.hi,denominator:1n};
      for (const [a,b] of bands) for (const [,,c,d] of bands) {
        const k = a-c, rhs = d-b;
        if (!k && rhs < 0n) return;
        if (k > 0n && k*h.numerator > rhs*h.denominator) h = {numerator:rhs,denominator:k};
        if (k < 0n && k*l.numerator > rhs*l.denominator) l = {numerator:-rhs,denominator:-k};
      }
      if (l.numerator*h.denominator > h.numerator*l.denominator) return;
      const mass = direction < 0n ? h : l;
      const n = mass.numerator, d = mass.denominator;
      const z = bands.map(([a,b]) => a*n+b*d).reduce((a,b) => a>b ? a : b);
      const temperature = n ? {numerator:z,denominator:n} : {numerator:t.lo,denominator:1n};
      return { mass, temperature };
    });
  if (!endpoint) return invalid;
  // The dispatcher reduces fractions and rechecks the original equations.
  return {status:'optimal',nodes:1,point:[endpoint.mass,endpoint.temperature]};
}
