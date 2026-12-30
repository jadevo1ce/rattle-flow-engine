import type { IndeterminateReason } from './contract';
export type { IndeterminateReason } from './contract';

/** A failed verification takes precedence; verified multiple values are stronger evidence than a near tie. */
export function mergeIndeterminateReasons(
  reasons: Iterable<IndeterminateReason | undefined>,
): IndeterminateReason | undefined {
  let merged: IndeterminateReason | undefined;
  for (const reason of reasons) {
    if (reason === 'verification-incomplete') return reason;
    if (reason === 'numeric-range-unavailable') merged = reason;
    else if (reason === 'multiple-solutions' && merged !== 'numeric-range-unavailable') merged = reason;
    else if (reason === 'near-tie' && merged == null) merged = reason;
  }
  return merged;
}
