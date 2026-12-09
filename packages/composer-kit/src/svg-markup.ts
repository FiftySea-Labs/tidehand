/**
 * Classifies whether raw SVG markup is purely static vector graphics suitable
 * for direct zero-iframe image rendering (`<img src="data:image/svg+xml,...">`)
 * without scripts, inline event handlers, embedded HTML (`foreignObject`),
 * or external resource links.
 */
export function isStaticSvgMarkup(code: string): boolean {
  const trimmed = code.trim();
  if (!/<svg[\s>]/i.test(trimmed)) return false;
  if (/<script\b/i.test(trimmed)) return false;
  if (/<foreignObject\b/i.test(trimmed)) return false;
  if (/\bon[a-z]+\s*=/i.test(trimmed)) return false;
  if (/javascript\s*:/i.test(trimmed)) return false;
  if (/\b(?:xlink:)?href\s*=\s*["']\s*https?:/i.test(trimmed)) return false;
  return true;
}
