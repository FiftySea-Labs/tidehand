/**
 * Safe system-default external link dispatcher for mobile inline Markdown links.
 *
 * Uses OS-level URL opening (`Linking.openURL`) directly without pre-gating on
 * `canOpenURL` so iOS Universal Links and Android App Links launch installed
 * native apps (e.g., Notion, GitHub, Figma, Feishu) automatically, while
 * falling back cleanly to the user's system default browser for web URLs.
 */

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'mailto:']);

export function normalizeSafeMobileExternalUrl(rawHref: string | null | undefined): string | null {
  const trimmed = (rawHref ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(protocol)) {
      return null;
    }
    if (protocol === 'mailto:') {
      if (!parsed.pathname.replace(/^\/+/, '').trim()) {
        return null;
      }
    } else if (!parsed.hostname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Formats a sanitized log target (`protocol//host` or `mailto:`) without paths,
 * query strings, or hash fragments so device logs never leak sensitive tokens.
 */
export function formatMobileExternalLinkLogTarget(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === 'mailto:') return 'mailto:';
    if ((protocol === 'https:' || protocol === 'http:') && parsed.host) {
      return `${protocol}//${parsed.host}`;
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function openMobileExternalLink(
  rawHref: string | null | undefined,
  openUrl: (url: string) => Promise<unknown>,
  onError?: (err: unknown, url: string) => void,
): Promise<boolean> {
  const safeUrl = normalizeSafeMobileExternalUrl(rawHref);
  if (!safeUrl) return false;
  try {
    await openUrl(safeUrl);
    return true;
  } catch (err) {
    onError?.(err, safeUrl);
    return false;
  }
}
