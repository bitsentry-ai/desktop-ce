const encoder = new TextEncoder();
const hasBuffer = typeof Buffer === "function";

/** Counts the UTF-8 bytes of a string. */
export function utf8ByteLength(text: string): number {
  return hasBuffer ? Buffer.byteLength(text, "utf8") : encoder.encode(text).length;
}

/** Cuts a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8Bytes(text: string, maxBytes: number) {
  const byteLength = utf8ByteLength(text);
  if (byteLength <= maxBytes) return { text, byteLength, truncated: false };
  const { read, written } = encoder.encodeInto(text, new Uint8Array(Math.max(0, maxBytes)));
  return { text: text.slice(0, read), byteLength: written, truncated: true };
}
