/**
 * Safe relative-path normalization for project-scoped Markdown images and links.
 * Pure TypeScript (no Node `path` dependency) so Desktop, Mobile, and tests share identical rules.
 */

const BLOCKED_TOP_SEGMENTS = new Set(['.tidehand', '.git']);

const EXTERNAL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Resolves a Markdown `href` (such as `assets/shot.png`, `./img.png`, `../shared/fig.webp`)
 * against the currently open document's project-relative path (`currentDocRelPath`).
 *
 * Returns a normalized POSIX project-relative path without leading slash, or `null` if the href
 * is external, empty, malformed, escapes above the project root, or targets `.tidehand/` / `.git/`.
 */
export function resolveProjectRelativeHref(currentDocRelPath: string, rawHref: string): string | null {
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || EXTERNAL_SCHEME_RE.test(trimmed)) {
    return null;
  }

  // Strip angle brackets `<path with spaces.png>`, query strings, and fragment hashes.
  const unwrapped =
    trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length > 2 ? trimmed.slice(1, -1).trim() : trimmed;
  // The editor passes raw Markdown destinations while rendered links are already unescaped.
  const withoutHash = unwrapped.replace(/\\([()])/g, '$1').split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  if (!withoutQuery) return null;

  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep raw path when percent-encoding is partial/malformed.
  }

  // Reject Windows drive letters or control characters.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(decoded) || /^[a-zA-Z]:[\\/]/.test(decoded)) {
    return null;
  }

  const normalizedHref = decoded.replace(/\\/g, '/');
  const isRootAnchored = normalizedHref.startsWith('/');

  const docClean = currentDocRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const baseParts = isRootAnchored ? [] : docClean.includes('/') ? docClean.split('/').slice(0, -1) : [];

  const stack = [...baseParts];
  for (const seg of normalizedHref.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null; // Escapes project root.
      stack.pop();
      continue;
    }
    stack.push(seg);
  }

  if (stack.length === 0) return null;
  if (stack.some((seg) => BLOCKED_TOP_SEGMENTS.has(seg.toLowerCase()))) return null;
  return stack.join('/');
}

/**
 * Splits a Markdown or Wiki link target into its file path and optional `#heading` anchor.
 */
export function splitLinkTargetAndAnchor(rawTarget: string): { path: string; anchor?: string } {
  const trimmed = rawTarget.trim();
  const hashIdx = trimmed.indexOf('#');
  if (hashIdx < 0) return { path: trimmed };
  const path = trimmed.slice(0, hashIdx).trim();
  const anchor = trimmed.slice(hashIdx + 1).trim();
  return anchor ? { path, anchor } : { path };
}
