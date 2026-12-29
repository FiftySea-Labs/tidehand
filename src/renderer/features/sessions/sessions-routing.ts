import { LEGACY_DEFAULT_SESSION_SENTINEL, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';

export type ParsedSessionsRoute =
  | { kind: 'empty' }
  | { kind: 'bot'; botId: string; sessionId: string; projectId?: string }
  | { kind: 'group'; groupId: string; sessionId: string; projectId?: string };

/**
 * Parses hash route segments under `#/sessions/...`:
 * - `#/sessions` -> empty
 * - `#/sessions/bot/:botId/:sessionId`
 * - `#/sessions/group/:groupId/:sessionId`
 * - `#/sessions/project/:projectId/bot/:botId/:sessionId`
 * - `#/sessions/project/:projectId/group/:groupId/:sessionId`
 */
export function parseSessionsRoute(parts: readonly string[]): ParsedSessionsRoute {
  if (parts[0] !== 'sessions') return { kind: 'empty' };
  const mode = parts[1];
  if (mode === 'bot' && parts[2] && parts[3]) {
    return { kind: 'bot', botId: parts[2], sessionId: parts[3] };
  }
  if (mode === 'group' && parts[2] && parts[3]) {
    return { kind: 'group', groupId: parts[2], sessionId: parts[3] };
  }
  if (mode === 'project' && parts[2] && parts[3] && parts[4] && parts[5]) {
    if (parts[3] === 'bot') {
      return { kind: 'bot', projectId: parts[2], botId: parts[4], sessionId: parts[5] };
    }
    if (parts[3] === 'group') {
      return { kind: 'group', projectId: parts[2], groupId: parts[4], sessionId: parts[5] };
    }
  }
  return { kind: 'empty' };
}

/**
 * Builds the canonical route path for a unified session row:
 * - Real sessions stay anchored in `#/sessions/...`
 * - Legacy fallback rows without a real session ID navigate cleanly to the entity route so
 *   the entity view resolves its default conversation without passing a sentinel ID.
 */
export function buildSessionsRoute(
  item: Pick<UnifiedSessionItemDto, 'kind' | 'entityId' | 'sessionId' | 'projectId' | 'isLegacyEntityFallback'>,
): string {
  if (item.isLegacyEntityFallback || item.sessionId === LEGACY_DEFAULT_SESSION_SENTINEL) {
    return item.kind === 'bot'
      ? `bots/${encodeURIComponent(item.entityId)}`
      : `groups/${encodeURIComponent(item.entityId)}`;
  }
  if (item.projectId) {
    return `sessions/project/${encodeURIComponent(item.projectId)}/${item.kind}/${encodeURIComponent(item.entityId)}/${encodeURIComponent(item.sessionId)}`;
  }
  return `sessions/${item.kind}/${encodeURIComponent(item.entityId)}/${encodeURIComponent(item.sessionId)}`;
}

/**
 * Keeps in-chat session switches/creations (e.g. via `SessionPopover` or `/new`) inside the
 * `#/sessions/...` tab whenever the user is currently browsing from the Sessions tab.
 */
export function resolveContextAwareSessionRoute(
  kind: 'bot' | 'group',
  entityId: string,
  sessionId: string,
  currentHash?: string,
): string {
  const rawHash = currentHash ?? (typeof window !== 'undefined' ? window.location.hash : '');
  const normalized = rawHash.replace(/^#\/?/, '').split('?')[0] ?? '';
  const parts = normalized.split('/').filter(Boolean);
  if (parts[0] === 'sessions') {
    const parsed = parseSessionsRoute(parts);
    const sameProject =
      parsed.kind !== 'empty' &&
      parsed.projectId &&
      ((kind === 'bot' && parsed.kind === 'bot' && parsed.botId === entityId) ||
        (kind === 'group' && parsed.kind === 'group' && parsed.groupId === entityId))
        ? parsed.projectId
        : undefined;
    return buildSessionsRoute({ kind, entityId, sessionId, ...(sameProject ? { projectId: sameProject } : {}) });
  }
  return kind === 'bot'
    ? `bots/${encodeURIComponent(entityId)}/${encodeURIComponent(sessionId)}`
    : `groups/${encodeURIComponent(entityId)}/${encodeURIComponent(sessionId)}`;
}
