import { wasm } from './rangestate.generated';
import { runtime } from './runtime';

// A display-only failure must not disable the primary solve or its dot products.
const rt = runtime('rangestate', wasm);

// 0 invalid, 1 fixed, 2 multiple. Check the envelope before i32 coercion.
// The independent verifier accepts with a word outside the command set.
export function rtRangeState(min: number, max: number, tolerance: number): 0 | 1 | 2 | undefined {
  if (!rt.enabled || typeof min !== 'number' || typeof max !== 'number' || typeof tolerance !== 'number') return;
  return rt.call<0 | 1 | 2>(({ fn }) => {
    const code = fn.range_state(min, max, tolerance);
    if ((code !== 0 && code !== 1 && code !== 2) || Object.is(code, -0)
      || fn.review_range_state(min, max, tolerance, code) !== 4) throw new Error('Invalid range state receipt');
    return code;
  });
}
