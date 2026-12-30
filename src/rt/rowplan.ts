import { wasm } from './rowplan.generated';
import { positiveResidues, replayResidue } from './residues';
import { rattleOnly } from './execution';
import { runtime } from './runtime';

const rt = runtime('rowplan', wasm, 65536, 'positive_residues', 'audit_residue');
function auditor() {
  return rt.isolated(rt.failed ? 'recovery' : 'dedicated','audit_residue');
}
export function originalResidue(x: bigint, modulus: number) {
  return auditor()?.call(api => replayResidue(api,x,modulus));
}

// Only rowplan binds the residue ABI. The polynomial projection has a
// restricted instance of its own, even after a failed linear selection.
export function polynomialResidues(values: bigint[], modulus: bigint) {
  const projection = rt.isolated('dedicated') ?? rt.isolated('recovery');
  return projection?.call(api => {
    const image = positiveResidues(api, values, modulus, originalResidue);
    return image && Array.from(image);
  });
}
const prime = 2147483647n;
const narrow = 64;
const mixed = 192;
const maxRows = 640;

/** Original row indices, greedily selected over the residue field. A
 * modularly independent set is independent over Q. A skipped row may
 * still matter, so callers must check the original system in full. */
export function independentRows(rows: readonly (readonly bigint[])[]): number[] | undefined {
  return select(rows, false);
}

// The original standalone adapter only accepts the 64-column ABI.
// A locked equation proposal can span the full mixed certificate.
export function proposalRows(rows: readonly (readonly bigint[])[]): number[] | undefined {
  return select(rows, true);
}

function select(rows: readonly (readonly bigint[])[], allowMixed: boolean): number[] | undefined {
  if (!rt.enabled || !Array.isArray(rows) || rows.length > maxRows) return;
  const m = rows.length, n = m ? rows[0]?.length : 0;
  if (!Number.isInteger(n) || n < 0) return;
  const stride = allowMixed && n > narrow ? mixed : narrow;
  if (n > stride) return;
  for (const row of rows) if (!Array.isArray(row) || row.length !== n) return;
  const replay = auditor();
  return rt.call(api => {
    const { fn, workspace, memory } = api;
    const scan = stride === narrow ? fn.select_rows : fn.select_wide;
    if (typeof scan !== 'function') return;
    // The many empty matrix cells share one checked zero. An index
    // records the exact position of every nonzero, including multiples
    // of the prime (which only the kernel may project to zero).
    const slots = rattleOnly ? new Uint32Array(m*n) : undefined;
    const values: bigint[] = [0n];
    if (slots) {
      for (let i = 0; i < m; i++) {
        const row = rows[i];
        for (let j = 0; j < n; j++) {
          const x = row[j];
          if (typeof x !== 'bigint') return;
          if (x) {
            slots[i*n+j] = values.length;
            values.push(x);
          }
        }
      }
    }
    const image = slots && positiveResidues(api, values, prime,
      (x,m) => replay?.call(audit => replayResidue(audit,x,m)));
    if (slots && !image) return;
    const bytes = m * stride * Uint32Array.BYTES_PER_ELEMENT;
    const { ptr, buffer } = workspace(bytes + maxRows);
    const data = new Uint32Array(buffer, Number(ptr), m * stride);
    if (rattleOnly) {
      if (!image || !slots) return;
      for (let i = 0; i < m; i++)
        for (let j = 0; j < n; j++) data[i * stride + j] = image[slots[i*n+j]];
    } else {
      for (let i = 0; i < m; i++) {
        const row = rows[i];
        for (let j = 0; j < n; j++) {
          const value = row[j];
          if (typeof value !== 'bigint') return;
          const r = value % prime;
          data[i * stride + j] = Number(r < 0n ? r + prime : r);
        }
      }
    }
    const out = ptr + BigInt(bytes);
    // An unwritten flag must not silently reuse a previous greedy choice.
    new Uint8Array(buffer, Number(out), m).fill(0xff);
    if (scan(ptr, BigInt(m), BigInt(n), out) !== 1) return;
    if (slots) {
      if (rows.length !== m) return;
      for (let i = 0; i < m; i++) {
        const row = rows[i];
        if (!Array.isArray(row) || row.length !== n) return;
        for (let j = 0; j < n; j++) if (row[j] !== values[slots[i*n+j]]) return;
      }
    }
    const flags = new Uint8Array(memory.buffer, Number(out), m);
    const selected: number[] = [];
    for (let i = 0; i < m; i++) {
      if (flags[i] === 1) selected.push(i);
      else if (flags[i] !== 0) return;
    }
    return selected.length <= n ? selected : undefined;
  });
}
