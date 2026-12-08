/**
 * Privacy-safe Unified Inbox snapshot sanitization for offline workspace caching.
 */

import type { UnifiedInboxItem, UnifiedInboxSnapshot } from './inbox';

const MAX_INBOX_CACHED_ITEMS = 60;
const MAX_INBOX_CACHED_UNREAD = 40;
const MAX_INBOX_CACHED_RESOLVED = 20;

const SENSITIVE_PAYLOAD_KEYS = new Set([
  'rawarguments',
  'arguments',
  'args',
  'toolinput',
  'input',
  'command',
  'cmd',
  'env',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'password',
  'cookie',
  'authorization',
  'headers',
  'body',
  'content',
  'patch',
  'diff',
  'raw',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeInboxPayload(payload: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 2) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (SENSITIVE_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
    if (typeof val === 'string') {
      out[key] = val.slice(0, 240);
    } else if (typeof val === 'number' || typeof val === 'boolean' || val === null) {
      out[key] = val;
    } else if (Array.isArray(val)) {
      const safeArr = val
        .slice(0, 12)
        .filter((entry) => typeof entry === 'string' || typeof entry === 'number' || typeof entry === 'boolean')
        .map((entry) => (typeof entry === 'string' ? entry.slice(0, 120) : entry));
      if (safeArr.length > 0) out[key] = safeArr;
    } else if (isPlainRecord(val)) {
      const nested = sanitizeInboxPayload(val, depth + 1);
      if (Object.keys(nested).length > 0) out[key] = nested;
    }
  }
  return out;
}

/**
 * Produces a privacy-safe, size-bounded copy of a UnifiedInboxSnapshot for offline display,
 * stripping high-sensitivity tool arguments and capping list lengths.
 */
export function sanitizeInboxSnapshotForCache(
  snapshot: UnifiedInboxSnapshot | null | undefined,
  limits?: { items?: number; unread?: number; resolved?: number },
): UnifiedInboxSnapshot | null {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.counts) return null;
  const maxItems = limits?.items ?? MAX_INBOX_CACHED_ITEMS;
  const maxUnread = limits?.unread ?? MAX_INBOX_CACHED_UNREAD;
  const maxResolved = limits?.resolved ?? MAX_INBOX_CACHED_RESOLVED;

  const sanitizeItem = (item: UnifiedInboxItem): UnifiedInboxItem => ({
    id: item.id,
    kind: item.kind,
    group: item.group,
    ref: item.ref,
    ...(typeof item.version === 'number' ? { version: item.version } : {}),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    ...(typeof item.expiresAt === 'number' ? { expiresAt: item.expiresAt } : {}),
    fingerprint: item.fingerprint,
    availability: item.availability,
    blocking: Boolean(item.blocking),
    batchActions: Array.isArray(item.batchActions) ? [...item.batchActions] : [],
    entity: {
      kind: item.entity.kind,
      id: item.entity.id,
      name: item.entity.name.slice(0, 100),
      ...(item.entity.sessionId ? { sessionId: item.entity.sessionId } : {}),
      ...(item.entity.sessionTitle ? { sessionTitle: item.entity.sessionTitle.slice(0, 120) } : {}),
      ...(item.entity.runId ? { runId: item.entity.runId } : {}),
      ...(item.entity.hostId ? { hostId: item.entity.hostId } : {}),
      ...(item.entity.hostAlias ? { hostAlias: item.entity.hostAlias.slice(0, 80) } : {}),
    },
    title: item.title.slice(0, 160),
    summary: item.summary.slice(0, 240),
    payload: isPlainRecord(item.payload) ? sanitizeInboxPayload(item.payload) : {},
  });

  return {
    schemaVersion: snapshot.schemaVersion,
    revision: snapshot.revision,
    generatedAt: snapshot.generatedAt,
    counts: {
      decide: snapshot.counts.decide ?? 0,
      fix: snapshot.counts.fix ?? 0,
      suggest: snapshot.counts.suggest ?? 0,
      actionable: snapshot.counts.actionable ?? 0,
      totalPending: snapshot.counts.totalPending ?? 0,
      unread: snapshot.counts.unread ?? 0,
    },
    items: Array.isArray(snapshot.items) ? snapshot.items.slice(0, maxItems).map(sanitizeItem) : [],
    unreadConversations: Array.isArray(snapshot.unreadConversations)
      ? snapshot.unreadConversations.slice(0, maxUnread).map((u) => ({
          id: u.id,
          entityKind: u.entityKind,
          entityId: u.entityId,
          entityName: u.entityName.slice(0, 100),
          sessionId: u.sessionId,
          sessionTitle: u.sessionTitle.slice(0, 120),
          lastMessageAt: u.lastMessageAt,
          preview: u.preview.slice(0, 200),
          unreadCount: u.unreadCount,
          ...(u.hostId ? { hostId: u.hostId } : {}),
          ...(u.hostAlias ? { hostAlias: u.hostAlias.slice(0, 80) } : {}),
        }))
      : [],
    resolved: Array.isArray(snapshot.resolved)
      ? snapshot.resolved.slice(0, maxResolved).map((r) => ({
          id: r.id,
          kind: r.kind,
          ref: r.ref,
          status: r.status,
          title: r.title.slice(0, 160),
          ...(r.summary ? { summary: r.summary.slice(0, 200) } : {}),
          entity: {
            kind: r.entity.kind,
            id: r.entity.id,
            name: r.entity.name.slice(0, 100),
            ...(r.entity.sessionId ? { sessionId: r.entity.sessionId } : {}),
            ...(r.entity.runId ? { runId: r.entity.runId } : {}),
          },
          resolvedAt: r.resolvedAt,
          restorable: Boolean(r.restorable),
        }))
      : [],
    ...(Array.isArray(snapshot.degradedSources) && snapshot.degradedSources.length > 0
      ? { degradedSources: snapshot.degradedSources.slice(0, 12) }
      : {}),
    ...(snapshot.truncated ? { truncated: true } : {}),
  };
}
