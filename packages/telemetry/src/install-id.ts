/**
 * Anonymous, hardware-independent install identifier with automatic 180-day rotation.
 *
 * Security invariant: NEVER derived from MAC address, serial number, IDFV,
 * hostId, or cryptographic pairing keys.
 */

export const INSTALL_ID_ROTATION_MS = 180 * 24 * 60 * 60 * 1_000;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function bytesToUuidV4(bytes: Uint8Array): string {
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function generateAnonymousInstallId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (arr: Uint8Array) => Uint8Array } };
  if (typeof g.crypto?.randomUUID === 'function') {
    return g.crypto.randomUUID().toLowerCase();
  }
  const bytes = new Uint8Array(16);
  if (typeof g.crypto?.getRandomValues === 'function') {
    g.crypto.getRandomValues(bytes);
    return bytesToUuidV4(bytes);
  }
  for (let i = 0; i < 16; i += 1) {
    bytes[i] = Math.floor(Math.random() * 256);
  }
  return bytesToUuidV4(bytes);
}

export function isValidInstallId(raw: unknown): raw is string {
  return typeof raw === 'string' && UUID_V4_RE.test(raw);
}

export function isInstallIdExpired(createdAt: number | undefined, nowMs: number = Date.now()): boolean {
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) return true;
  return nowMs - createdAt >= INSTALL_ID_ROTATION_MS;
}

export function formatInstallIdPreview(id: string | undefined): string {
  if (!id || id.length < 8) return 'none';
  return `${id.slice(0, 8)}…`;
}
