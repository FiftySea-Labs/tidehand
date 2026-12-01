/**
 * Pure URL classification helpers for click-to-load remote chat content gating
 * (shared across desktop renderer, mobile app, and Node tests).
 */
export function isExternalRemoteImageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function extractRemoteImageHost(raw: string): string {
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}
