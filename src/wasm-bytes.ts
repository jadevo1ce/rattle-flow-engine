export function wasmBytes(encoded: string): Uint8Array<ArrayBuffer> {
  // Decode directly into a fresh buffer when the host supports it.
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function') {
    try { return Uint8Array.fromBase64(encoded); }
    catch (error) {
      // Invalid input must keep the original atob diagnostic.
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  // atob returns a binary string with one byte per code unit.
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
