/** Integer coefficients in physical units. A -1 index denotes the constant 1. */
export type Term = readonly [bigint, number, number];
export type Polynomial = readonly Term[];
export type Variable = { lo: bigint; hi: bigint; integer?: boolean };
export type Constraint = { terms: Polynomial; op: '=' | '<=' | '>=' };
export type GlobalModel = { variables: readonly Variable[]; constraints: readonly Constraint[]; objectives?: readonly Polynomial[] };
export type Rational = { numerator: bigint; denominator: bigint };
export type GlobalOptions = { maxNodes?: number; maxDepth?: number; witness?: readonly Rational[] };
export type GlobalResult = {
  status: 'optimal' | 'infeasible' | 'unknown' | 'invalid';
  nodes: number;
  point?: Rational[];
  values?: Rational[];
  lower?: Rational[];
  reason?: string;
};
