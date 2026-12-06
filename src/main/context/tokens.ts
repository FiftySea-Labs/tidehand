/**
 * Estimates token count using a CJK-aware heuristic (~1.5 chars per CJK token, ~4 chars per Latin token).
 */
export function estimateTokens(value: string): number {
  if (!value) return 0;
  let cjk = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      cjk += 1;
    }
  }
  const other = value.length - cjk;
  return Math.max(1, Math.ceil(cjk / 1.5 + other / 4));
}
