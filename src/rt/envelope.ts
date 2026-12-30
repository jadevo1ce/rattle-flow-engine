import * as exactInt from './replayInteger';
import { wasm } from './envelope.generated';
import { runtime } from './runtime';

const rt = runtime('envelope', wasm);
const min = -(1n << 63n);
const max = (1n << 63n) - 1n;
const i64 = (v: bigint) => typeof v === 'bigint' && min <= v && v <= max;

function member(x: bigint, a: bigint, b: bigint, c: bigint, d: bigint) {
  return x === a || x === b || x === c || x === d;
}

// Consume the workspace synchronously. Never return a live view to the caller.
function read<T>(a: bigint, b: bigint, c: bigint, d: bigint, decode: (row: BigInt64Array) => T): T | undefined {
  if (!i64(a) || !i64(b) || !i64(c) || !i64(d)) return;
  return rt.call(api => {
    const { ptr, buffer } = api.workspace(14 * 8);
    const ac = exactInt.mul(a, c), bd = exactInt.mul(b, d), ad = exactInt.mul(a, d), bc = exactInt.mul(b, c);
    // A valid word is an endpoint or a corner product. Poison the workspace
    // with a different value so even an identical repeat must write every word.
    // At most eight distinct values exclude candidates. Nine sentinels suffice.
    const blank = [0n,-1n,-2n,-3n,-4n,-5n,-6n,-7n,-8n].find(x =>
      !member(x,a,b,c,d) && !member(x,ac,bd,ad,bc))!;
    const output = new BigInt64Array(buffer, Number(ptr), 14);
    output.fill(blank);
    const status = api.fn.product_bounds(a, b, c, d, ptr);
    if (status === 0) return;

    // Check the whole report before exposing either part. Both bounds must
    // be attained and enclose every corner. Untruncated products cannot
    // match an overflow wrapped into the signed 64-bit output.
    // Growing Wasm memory detaches the original view.
    const row = output.length ? output : new BigInt64Array(api.memory.buffer, Number(ptr), 14);
    const lo = row[0], hi = row[1];
    if (status !== 1 || a > b || c > d || !member(lo, ac, bd, ad, bc) || !member(hi, ac, bd, ad, bc) ||
        ac < lo || ac > hi || bd < lo || bd > hi || ad < lo || ad > hi || bc < lo || bc > hi ||
        row[2] !== c || row[3] !== a || row[4] !== ac ||
        row[5] !== d || row[6] !== b || row[7] !== bd ||
        row[8] !== d || row[9] !== a || row[10] !== ad ||
        row[11] !== c || row[12] !== b || row[13] !== bc) {
      throw new Error('Invalid product envelope');
    }
    return decode(row);
  });
}

const bounds = (row: BigInt64Array) => [row[0], row[1]] as const;

/** Sharp bounds for x*y on [a,b] × [c,d]. No result on overflow or unavailable Wasm. */
export function productBounds(a: bigint, b: bigint, c: bigint, d: bigint): readonly [bigint, bigint] | undefined {
  return read(a, b, c, d, bounds);
}

export type McCormickRow = Readonly<{
  x: bigint;
  y: bigint;
  z: -1n;
  sense: '<=' | '>=';
  rhs: bigint;
}>;

function plane(row: BigInt64Array, i: number, sense: McCormickRow['sense']): McCormickRow {
  return { x: row[i], y: row[i + 1], z: -1n, sense, rhs: row[i + 2] };
}

/** Coefficients of x, y and z for z=x*y. Two lower planes, then two upper planes. */
export function mcCormickRows(
  a: bigint, b: bigint, c: bigint, d: bigint,
): readonly [McCormickRow, McCormickRow, McCormickRow, McCormickRow] | undefined {
  return read(a, b, c, d, row => [
    plane(row, 2, '<='), plane(row, 5, '<='), plane(row, 8, '>='), plane(row, 11, '>='),
  ] as const);
}
