/** Copy bytes into an ArrayBuffer-backed view for Web APIs requiring BufferSource. */
export function toArrayBuffer(bytes: Uint8Array<ArrayBufferLike>): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}
