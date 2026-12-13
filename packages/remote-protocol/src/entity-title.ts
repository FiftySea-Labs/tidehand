/**
 * Shared title formatting helpers for BOT and Group Chat header pills
 * across Desktop and Mobile.
 */

const ENTITY_PREFIX_SEPARATOR_RE = /^\s*[·•\-—:：/]+\s*/u;

/**
 * Computes a clean conversation subtitle for a header pill that already displays
 * `entityName`, stripping exact matches and duplicated leading prefixes such as
 * `"BOT · Schedule Name"` -> `"Schedule Name"`.
 */
export function formatEntitySessionSubtitle(entityName: string | undefined, sessionTitle: string | undefined): string {
  const title = typeof sessionTitle === 'string' ? sessionTitle.trim() : '';
  if (!title) return '';
  const entity = typeof entityName === 'string' ? entityName.trim() : '';
  if (!entity) return title;
  if (title.toLowerCase() === entity.toLowerCase()) return '';
  if (title.toLowerCase().startsWith(entity.toLowerCase())) {
    const rest = title.slice(entity.length);
    if (ENTITY_PREFIX_SEPARATOR_RE.test(rest)) {
      const stripped = rest.replace(ENTITY_PREFIX_SEPARATOR_RE, '').trim();
      if (stripped) return stripped;
      return '';
    }
  }
  return title;
}

/**
 * Formats a compact single-line pill title `"EntityName · Subtitle"` when
 * `showSubtitle` is enabled and a non-redundant subtitle exists.
 */
export function formatEntityHeaderTitle(
  entityName: string | undefined,
  sessionTitle: string | undefined,
  fallbackName: string,
  showSubtitle = true,
): string {
  const baseName = entityName?.trim() || fallbackName;
  if (!showSubtitle) return baseName;
  const subtitle = formatEntitySessionSubtitle(entityName, sessionTitle);
  return subtitle ? `${baseName} · ${subtitle}` : baseName;
}
