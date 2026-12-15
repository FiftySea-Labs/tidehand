/**
 * Classifies whether raw SVG markup is complete, purely static vector graphics
 * suitable for direct zero-iframe image rendering (`<img src="data:image/svg+xml,...">`)
 * without scripts, inline event handlers, embedded HTML (`foreignObject`),
 * or external resource links.
 */
export function isStaticSvgMarkup(code: string): boolean {
  const trimmed = code.trim();
  if (!/<svg[\s>]/i.test(trimmed)) return false;
  // Require a closed SVG root so incomplete streamed fragments do not trigger premature image decode errors.
  if (!/<\/svg\s*>/i.test(trimmed) && !/<svg\b[^>]*\/\s*>/i.test(trimmed)) return false;
  if (/<script\b/i.test(trimmed)) return false;
  if (/<foreignObject\b/i.test(trimmed)) return false;
  if (/\bon[a-z]+\s*=/i.test(trimmed)) return false;
  if (/javascript\s*:/i.test(trimmed)) return false;
  if (/\b(?:xlink:)?href\s*=\s*["']\s*https?:/i.test(trimmed)) return false;
  return true;
}

/**
 * Detects whether an SVG adapts to dark/light themes via `currentColor` or
 * `prefers-color-scheme` CSS media queries. Static SVGs without these hints typically
 * assume a light canvas and benefit from a subtle light inner backdrop in dark mode.
 */
export function isThemeAwareSvgMarkup(code: string): boolean {
  if (!code) return false;
  return /\bcurrentColor\b/i.test(code) || /prefers-color-scheme\s*:/i.test(code);
}
