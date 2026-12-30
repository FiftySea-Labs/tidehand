export const MAX_CACHED_SESSIONS = 8;
export const MAX_CACHED_GROUP_SESSIONS = 4;
export const MAX_CACHED_CONVERSATIONS_PER_BOT = 10;
export const MAX_CACHED_MESSAGES_PER_SESSION = 30;
export const MAX_META_CACHE_BYTES = 512 * 1024;
export const MAX_PAGES_CACHE_BYTES = 2 * 1024 * 1024;

/** Counts exact UTF-8 byte length without relying on global TextEncoder/Blob availability. */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.codePointAt(i) ?? 0;
    if (code > 0xffff) i += 1;
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  return bytes;
}
