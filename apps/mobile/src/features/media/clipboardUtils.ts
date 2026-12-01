/**
 * Pure base64 normalizer for clipboard image payloads (P2-1).
 * Separated from Expo native module imports so Node unit tests run cleanly.
 */
export function normalizeClipboardImageBase64(
  raw: string,
): { base64: string; mimeType: string; ext: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const dataUriMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s.exec(trimmed);
  if (dataUriMatch) {
    const mimeType = dataUriMatch[1]!.toLowerCase();
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg') ? 'jpg' : 'png';
    return { base64: dataUriMatch[2]!.trim(), mimeType, ext };
  }
  return { base64: trimmed, mimeType: 'image/png', ext: 'png' };
}
