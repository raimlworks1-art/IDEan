// Binary files travel through the app as tagged base64, so their bytes are never decoded as text.
export const BINARY_TAG = 'sbox:b64:';
export const isBinary = (content: string) => content.startsWith(BINARY_TAG);

export function toBytes(content: string): Uint8Array<ArrayBuffer> {
  if (!isBinary(content)) return new TextEncoder().encode(content);
  return Uint8Array.from(atob(content.slice(BINARY_TAG.length)), (c) => c.charCodeAt(0));
}

export function fromBytes(bytes: Uint8Array): string {
  if (!bytes.includes(0)) {
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      // not valid UTF-8, keep the raw bytes
    }
  }
  let raw = '';
  for (let i = 0; i < bytes.length; i += 0x8000) raw += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return BINARY_TAG + btoa(raw);
}
