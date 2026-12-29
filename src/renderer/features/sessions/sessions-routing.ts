import type { UnifiedSessionItemDto } from '@tidehand/remote-protocol';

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
 * Builds the canonical `#/sessions/...` route path for a unified session row so clicking
 * any BOT, Group Chat, or Project conversation stays anchored in the Sessions tab.
 */
export function buildSessionsRoute(
  item: Pick<UnifiedSessionItemDto, 'kind' | 'entityId' | 'sessionId' | 'projectId'>,
): string {
  if (item.projectId) {
    return `sessions/project/${encodeURIComponent(item.projectId)}/${item.kind}/${encodeURIComponent(item.entityId)}/${encodeURIComponent(item.sessionId)}`;
  }
  return `sessions/${item.kind}/${encodeURIComponent(item.entityId)}/${encodeURIComponent(item.sessionId)}`;
}
