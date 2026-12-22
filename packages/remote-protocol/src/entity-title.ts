/**
 * Shared title metadata and formatting helpers for BOT, Group Chat, and Project
 * conversations across Desktop, Mobile, and Host.
 */

export type SessionTitleSource = 'default' | 'placeholder' | 'auto' | 'fork_default' | 'system_sync' | 'user';

export const DEFAULT_SESSION_TITLE = 'New conversation';

const ENTITY_PREFIX_SEPARATOR_RE = /^\s*[·•\-—:：/]+\s*/u;

const DEFAULT_TITLE_SENTINELS = new Set(['', 'new conversation', 'new chat']);

/**
 * Returns true when a session title is still an untitled default placeholder
 * (either explicitly marked `titleSource === 'default'`, or an untagged legacy
 * session whose title is empty, `'New conversation'`, or matches `entityName`).
 */
export function isDefaultSessionTitle(
  sessionTitle: string | undefined,
  titleSource?: SessionTitleSource,
  entityName?: string,
): boolean {
  if (titleSource === 'default') return true;
  if (titleSource) return false;
  const trimmed = typeof sessionTitle === 'string' ? sessionTitle.trim() : '';
  if (DEFAULT_TITLE_SENTINELS.has(trimmed.toLowerCase())) return true;
  const entity = typeof entityName === 'string' ? entityName.trim() : '';
  if (entity && trimmed.toLowerCase() === entity.toLowerCase()) return true;
  return false;
}

/**
 * Returns a localized display title for conversation lists, popovers, and drawers.
 * Maps default/unassigned placeholder titles to `localizedDefaultLabel` so raw
 * English `'New conversation'` or empty group titles never leak into localized UIs.
 */
export function formatSessionDisplayTitle(
  sessionTitle: string | undefined,
  localizedDefaultLabel: string,
  titleSource?: SessionTitleSource,
  entityName?: string,
): string {
  const trimmed = typeof sessionTitle === 'string' ? sessionTitle.trim() : '';
  if (titleSource === 'default' || (!trimmed && titleSource !== 'user')) {
    return localizedDefaultLabel;
  }
  if (!titleSource && DEFAULT_TITLE_SENTINELS.has(trimmed.toLowerCase())) {
    return localizedDefaultLabel;
  }
  const entity = typeof entityName === 'string' ? entityName.trim() : '';
  if (!titleSource && entity && trimmed.toLowerCase() === entity.toLowerCase()) {
    return localizedDefaultLabel;
  }
  return trimmed || localizedDefaultLabel;
}

/**
 * Computes a clean conversation subtitle for a header pill that already displays
 * `entityName`, stripping default placeholders, exact entity matches, and duplicated
 * leading prefixes such as `"BOT · Schedule Name"` -> `"Schedule Name"`.
 */
export function formatEntitySessionSubtitle(
  entityName: string | undefined,
  sessionTitle: string | undefined,
  titleSource?: SessionTitleSource,
): string {
  if (isDefaultSessionTitle(sessionTitle, titleSource, entityName)) return '';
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
  titleSource?: SessionTitleSource,
): string {
  const baseName = entityName?.trim() || fallbackName;
  if (!showSubtitle) return baseName;
  const subtitle = formatEntitySessionSubtitle(entityName, sessionTitle, titleSource);
  return subtitle ? `${baseName} · ${subtitle}` : baseName;
}
