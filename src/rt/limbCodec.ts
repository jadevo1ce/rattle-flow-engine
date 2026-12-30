// The short ABI accepts 512 words. Full-width operations have an
// independent limit of 4096 words per operand, including a divisor.
export const fullBytes = 4096 * 4;
const fullLimit = 1n << 131072n;
export const fitsFull = (x: bigint) => typeof x === 'bigint' && x > -fullLimit && x < fullLimit;

// Magnitudes use little-endian u32 words. Use explicit
// endianness for each access, including pairs of words and odd tails.
export const limbBytes = 512 * 4;
const limit = 1n << 16384n;
const lowerLimit = -limit;
const word = 1n << 32n;
const pair = 1n << 64n;
const quad = 1n << 128n;
const directLimit = 1n << 2048n;

export function fitsLimbs(x: bigint) {
  return typeof x === 'bigint' && x > lowerLimit && x < limit;
}

/** Store an unsigned magnitude and return its length in words, including one for zero. */
export function writeMagnitude(view: DataView, offset: number, value: bigint): number {
  // One to four words cover most scalar transfers. Keep the
  // exact width so a one-word slot never touches its neighbour.
  if (value < word) {
    view.setUint32(offset, Number(value), true);
    return 1;
  }
  if (value < quad) {
    view.setBigUint64(offset, value, true);
    if (value < pair) return 2;
    const high = value >> 64n;
    if (high < word) {
      view.setUint32(offset + 8, Number(high), true);
      return 3;
    }
    view.setBigUint64(offset + 8, high, true);
    return 4;
  }
  let pos = offset;
  // Shift a very wide BigInt only once per 1024-bit block. Full blocks
  // include zero limbs. Only the highest block can have a short final word.
  while (value >= directLimit) {
    let part = BigInt.asUintN(1024, value);
    value >>= 1024n;
    for (let i = 0; i < 16; i++, pos += 8) {
      view.setBigUint64(pos, part, true);
      part >>= 64n;
    }
  }
  return (pos - offset) / 4 + writeShort(view, pos, value);
}

function writeShort(view: DataView, offset: number, value: bigint) {
  let n = 0;
  while (value >= word) {
    view.setBigUint64(offset + n * 4, value, true);
    value >>= 64n;
    n += 2;
  }
  if (value || !n) view.setUint32(offset + 4 * n++, Number(value), true);
  return n;
}

export function padMagnitude(view: DataView, offset: number, used: number, words: number) {
  for (let i = used; i < words; i++) view.setUint32(offset + i * 4, 0, true);
}

// Combine adjacent blocks in a balanced tree so a full-width accumulator
// is copied only at the final join. No conversion through a floating value.
function join(view: DataView, offset: number, words: number): bigint {
  // Keep near-1024-bit values and their final carry in one leaf.
  if (words > 36) {
    const low = (words >> 1) & ~1;
    const high = join(view, offset + low * 4, words - low);
    return (high << BigInt(32 * low)) | join(view, offset, low);
  }
  if (!words) return 0n;
  let result: bigint;
  if (words & 1) result = BigInt(view.getUint32(offset + 4 * --words, true));
  else {
    words -= 2;
    result = view.getBigUint64(offset + 4 * words, true);
  }
  while (words) {
    words -= 2;
    result = (result << 64n) | view.getBigUint64(offset + 4 * words, true);
  }
  return result;
}

export function readMagnitude(view: DataView, offset: number, words: number): bigint {
  if (words === 1) return BigInt(view.getUint32(offset, true));
  if (words === 2) return view.getBigUint64(offset, true);
  if (words === 3) return (BigInt(view.getUint32(offset + 8, true)) << 64n) | view.getBigUint64(offset, true);
  if (words === 4) return (view.getBigUint64(offset + 8, true) << 64n) | view.getBigUint64(offset, true);
  while (words && view.getUint32(offset + 4 * (words - 1), true) === 0) words--;
  return join(view, offset, words);
}

// The division ABI takes one byte per bit, most significant first. Stage
// four bits per u32 transfer. A short leading group contains no padding.
const expanded = new Uint32Array(16);
for (let i = 0; i < 16; i++) {
  expanded[i] = ((i & 8) << 21) | ((i & 4) << 14) | ((i & 2) << 7) | (i & 1);
}

export function expandBits(view: DataView, src: number, dst: number, length: number) {
  let end = dst + length;
  while (end - dst >= 8) {
    const byte = view.getUint8(src++);
    end -= 8;
    view.setUint32(end, expanded[byte >>> 4]);
    view.setUint32(end + 4, expanded[byte & 15]);
  }
  if (end !== dst) {
    let byte = view.getUint8(src);
    while (end > dst) {
      view.setUint8(--end, byte & 1);
      byte >>>= 1;
    }
  }
}

export function readBits(view: DataView, src: number, scratch: number, length: number): bigint {
  const words = Math.ceil(length / 32);
  // Overwrite the unused high bytes before staging a short quotient over
  // the old dividend. Full words are overwritten by the loop below.
  view.setUint32(scratch + 4 * (words - 1), 0, true);
  let end = src + length, pos = scratch, invalid = 0;
  while (end - src >= 8) {
    end -= 8;
    const hi = view.getUint32(end), lo = view.getUint32(end + 4);
    invalid |= hi | lo;
    // For four bytes a,b,c,d in {0,1}, the high byte of this product
    // is 8a + 4b + 2c + d. The lower partial sums cannot carry.
    const high = Math.imul(hi, 0x01020408) >>> 24;
    const low = Math.imul(lo, 0x01020408) >>> 24;
    view.setUint8(pos++, high * 16 + low);
  }
  if (end !== src) {
    let byte = 0;
    while (src < end) {
      const bit = view.getUint8(src++);
      invalid |= bit;
      byte = (byte << 1) | bit;
    }
    view.setUint8(pos, byte);
  }
  if (invalid & 0xfefefefe) throw new Error('Invalid limb quotient digit');
  return readMagnitude(view, scratch, words);
}
