// Two separately exported entry points run in Wasm. Accept only the
// same complete packet. This adapter never infers a missing decision.
export function receiptWord(name: string, first: unknown, replay: unknown): number {
  if (typeof first !== 'number' || !Number.isInteger(first) || first < 0 || first > 0xffff_ffff
      || Object.is(first,-0) || !Object.is(first,replay)) throw new Error('Inconsistent ' + name);
  return first;
}

export function receiptWords(name: string, size: number, first: unknown, replay: unknown): number[] {
  if (!Array.isArray(first) || first.length !== size || !Array.isArray(replay) || replay.length !== size)
    throw new Error('Invalid ' + name + ' tuple');
  const packet = new Array<number>(size);
  for (let i = 0; i < size; i++) {
    if (!Object.hasOwn(first,i) || !Object.hasOwn(replay,i)) throw new Error('Missing ' + name + ' field');
    packet[i] = receiptWord(name,first[i],replay[i]);
  }
  return packet;
}
