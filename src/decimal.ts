// The syntax and archival bound are independent of whether a particular
// arithmetic backend can represent the reduced fraction.
export function parseDecimal(text: unknown) {
  if (typeof text !== 'string' || text.length > 1240) return;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text.trim());
  if (!match) return;
  const [, sign, whole, fractional = '', power = '0'] = match;
  const digits = whole + fractional, exponent = Number(power);
  if (!digits || Math.abs(exponent) > 1200) return;
  return { digits, negative: sign === '-', places: fractional.length - exponent };
}

export function isDecimalText(text: unknown): boolean {
  return parseDecimal(text) !== undefined;
}

/** A nonzero decimal may become binary zero. Never use it as a request
 * to clear a constraint or to set a zero rate. */
export function canStoreDecimal(text: string, value: number) {
  const parsed = parseDecimal(text);
  return !!parsed && Number.isFinite(value) && (value !== 0 || !/[1-9]/.test(parsed.digits));
}
