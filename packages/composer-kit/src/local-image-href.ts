const LOCAL_IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif)$/i;
const REMOTE_OR_SPECIAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

export interface LocalImageHrefRef {
  /** Normalized workspace-relative or absolute local path (never containing `file://` or query/hash). */
  path: string;
  /** Basename for safe display fallback. */
  name: string;
}

/**
 * Classifies whether a Markdown image `href` refers to a local workspace image file
 * (relative path, absolute path, or `file://` URI with an allowed image extension)
 * while excluding remote URLs, `data:`, `blob:`, control characters, and traversal escapes.
 */
export function classifyLocalImageHref(rawHref: string | null | undefined): LocalImageHrefRef | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\u0000-\u001f]/.test(trimmed)) return null;

  let path = trimmed;
  if (trimmed.toLowerCase().startsWith('file://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'file:') return null;
      path = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
  } else if (REMOTE_OR_SPECIAL_SCHEME_RE.test(trimmed)) {
    // Allow Windows drive letters like C:\foo\bar.png only if explicitly formatted, block http/https/data/javascript.
    if (!/^[a-zA-Z]:[\\/]/.test(trimmed)) return null;
  }

  // Strip optional query string or fragment before extension check.
  const withoutFrag = path.split('#')[0]?.split('?')[0] ?? '';
  if (!withoutFrag) return null;

  let decoded = withoutFrag;
  try {
    decoded = decodeURIComponent(withoutFrag);
  } catch {
    // Keep raw path if percent-encoding is partial/literal.
  }

  if (!LOCAL_IMAGE_EXT_RE.test(decoded)) return null;

  // Reject explicit parent-directory traversal segments.
  const normalizedSlashes = decoded.replace(/\\/g, '/');
  const segments = normalizedSlashes.split('/');
  if (segments.some((seg) => seg === '..')) return null;

  const clean = normalizedSlashes.replace(/^\.\//, '');
  const name = segments[segments.length - 1] || clean;
  if (!clean || !name) return null;

  return { path: clean, name };
}
