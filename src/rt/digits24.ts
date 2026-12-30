const base = 1 << 24;

// Each signed digit travels as an i64. Two adjacent digits fit exactly
// in a JS number, so move each large BigInt by 48 bits per iteration.
function put(view: DataView, at: number, digit: number) {
  view.setInt32(at,digit,true);
  view.setInt32(at+4,digit >> 31,true);
}

// The destination slot must be cleared before packing.
export function write24(view: DataView, start: number, x: bigint) {
  const sign = x < 0n ? -1 : 1;
  let v = x < 0n ? -x : x, at = start*8;
  while (v) {
    const part = Number(BigInt.asUintN(48,v));
    put(view,at,sign * (part & 0xffffff));
    if (part >= base) put(view,at+8,sign * Math.trunc(part / base));
    v >>= 48n;
    at += 16;
  }
}

function digit(view: DataView, at: number, name: string) {
  const n = view.getInt32(at,true);
  if (n <= -base || n >= base || view.getInt32(at+4,true) !== (n >> 31)) {
    throw new Error(`Invalid ${name} digit`);
  }
  return n;
}

export function read24(view: DataView, start: number, width: number, name: string) {
  let value = 0n;
  let cursor = (start+width)*8;
  if (width & 1) {
    cursor -= 8;
    value = BigInt(digit(view,cursor,name));
  }
  for (let i = width>>1; i > 0; i--) {
    cursor -= 16;
    const pair = digit(view,cursor+8,name)*base + digit(view,cursor,name);
    if (value || pair) value = (value << 48n) + BigInt(pair);
  }
  return value;
}
