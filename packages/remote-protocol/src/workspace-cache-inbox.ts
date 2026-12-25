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

function sanitizeLocalizedTextForCache(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value)) return undefined;
  const key = typeof value.key === 'string' ? value.key.slice(0, 120) : '';
  const fallback = typeof value.fallback === 'string' ? value.fallback.slice(0, 240) : '';
  if (!key && !fallback) return undefined;
  const out: Record<string, unknown> = { key, fallback };
  if (isPlainRecord(value.params)) {
    const safeParams: Record<string, string | number> = {};
    let count = 0;
    for (const [pk, pv] of Object.entries(value.params)) {
      if (count >= 6) break;
      if (SENSITIVE_PAYLOAD_KEYS.has(pk.toLowerCase())) continue;
      if (typeof pv === 'string') {
        safeParams[pk] = pv.slice(0, 120);
        count += 1;
      } else if (typeof pv === 'number' && Number.isFinite(pv)) {
        safeParams[pk] = pv;
        count += 1;
      }
    }
    if (count > 0) out.params = safeParams;
  }
  return out;
}

/**
 * Preserves privacy-safe semantic presentation metadata (intent, risk level,
 * localized risk/auto-review rationale reasons, strong-confirm capability) while
 * omitting raw commands, arguments, diffs, and message contents from offline cache.
 */
function sanitizeAttentionPresentationForCache(value: unknown): Record<string, unknown> | undefined {
  if (!isPlainRecord(value) || value.schemaVersion !== 1) return undefined;
  if (typeof value.category !== 'string' || !value.category.trim()) return undefined;
  const intentTitle = sanitizeLocalizedTextForCache(value.intentTitle);
  if (!intentTitle) return undefined;
  const rawRisk = isPlainRecord(value.risk) ? value.risk : undefined;
  const rawReasons = Array.isArray(rawRisk?.reasons) ? rawRisk.reasons : [];
  const reasons = rawReasons
    .slice(0, 4)
    .map((entry) => sanitizeLocalizedTextForCache(entry))
    .filter((entry): entry is Record<string, unknown> => Boolean(entry));
  const rawTech = isPlainRecord(value.technical) ? value.technical : undefined;
  const rawCaps = isPlainRecord(value.capabilities) ? value.capabilities : undefined;
  const safeCapabilities: Record<string, unknown> = {};
  if (typeof rawCaps?.requireStrongConfirm === 'boolean') {
    safeCapabilities.requireStrongConfirm = rawCaps.requireStrongConfirm;
  }
  const allowOnceLabel = sanitizeLocalizedTextForCache(rawCaps?.allowOnceLabel);
  if (allowOnceLabel) safeCapabilities.allowOnceLabel = allowOnceLabel;
  const denyLabel = sanitizeLocalizedTextForCache(rawCaps?.denyLabel);
  if (denyLabel) safeCapabilities.denyLabel = denyLabel;
  return {
    schemaVersion: 1,
    category: value.category.slice(0, 48),
    ...(typeof value.icon === 'string' ? { icon: value.icon.slice(0, 32) } : {}),
    intentTitle,
    ...(typeof value.targetLabel === 'string' ? { targetLabel: value.targetLabel.slice(0, 120) } : {}),
    ...(typeof value.actorLabel === 'string' ? { actorLabel: value.actorLabel.slice(0, 80) } : {}),
    risk: {
      level: rawRisk?.level === 'high' || rawRisk?.level === 'medium' ? rawRisk.level : 'low',
      destructive: rawRisk?.destructive === true,
      reasons,
    },
    preview: { kind: 'key_value', rows: [] },
    technical: {
      toolName: typeof rawTech?.toolName === 'string' ? rawTech.toolName.slice(0, 80) : 'action',
      truncated: rawTech?.truncated === true,
    },
    capabilities: safeCapabilities,
  };
}

function sanitizeInboxPayload(payload: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 2) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(payload)) {
    if (SENSITIVE_PAYLOAD_KEYS.has(key.toLowerCase())) continue;
    if (key === 'presentation' && isPlainRecord(val)) {
      const safePres = sanitizeAttentionPresentationForCache(val);
      if (safePres) out[key] = safePres;
      continue;
    }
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
