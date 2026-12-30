import { runtime } from './runtime';
import { wasm } from './fullcheck.generated';

const rt = runtime('fullcheck', wasm);
const resultLimit = 1n << 262145n;

// The producer uses base 2^32. Replay in base 2^24, with no joint
// scratch space or shared carry. The sign belongs to the length header.
export function fullCheck(a: bigint, b: bigint, c: bigint, d: bigint, z: bigint) {
  if (!rt.enabled || z <= -resultLimit || z >= resultLimit) return;
  const packet: number[] = [];
  for (const value of [a, b, c, d, z]) {
    if (!value) { packet.push(0); continue; }
    const hex = (value < 0n ? -value : value).toString(16);
    packet.push(2 * Math.ceil(hex.length / 6) + Number(value < 0n));
    for (let i = hex.length; i > 0; i -= 6) packet.push(parseInt(hex.slice(Math.max(0, i - 6), i), 16));
  }
  return rt.call(({ fn, memory, workspace }) => {
    const { ptr, buffer } = workspace(packet.length * 4);
    const input = new DataView(buffer, Number(ptr), packet.length * 4);
    packet.forEach((x, i) => input.setUint32(4 * i, x, true));
    const receipt = fn.full_check(ptr, BigInt(packet.length), 1n);
    const after = new DataView(memory.buffer, Number(ptr), packet.length * 4);
    if (!Array.isArray(receipt) || receipt.length !== 2 ||
      packet.some((x, i) => after.getUint32(4 * i, true) !== x)) throw new Error('Invalid full check receipt');
    if (receipt[0] === 2 && receipt[1] === 0) return false;
    if (receipt[0] !== 1 || receipt[1] !== 1) throw new Error('Incomplete full check');
    return true;
  });
}
