import { utf8ByteLength } from './cache-budgets';
import { buildEffectiveAclSignature } from './acl-eval';
import type { EffectiveAclView } from './types';
import type { SessionsOverviewResponseDto, UnifiedSessionItemDto } from './sessions-overview';

export const DIRECTORY_PREFIX = 'tidehand:session-directory:v1:';
export const SESSION_TTL = 24 * 60 * 60 * 1000;
export const DIRECTORY_BUDGET = 512 * 1024;
export type SessionTarget = Pick<UnifiedSessionItemDto, 'kind' | 'entityId' | 'sessionId' | 'projectId'>;
export type SessionBinding = { hostId: string; hostPubKey: string; deviceId: string; pairedAt: number };
export type DirectoryRow = SessionTarget &
  Pick<UnifiedSessionItemDto, 'title' | 'pinned' | 'archived' | 'purpose' | 'updatedAt' | 'createdAt' | 'version'>;
export interface SessionIndex {
  at: number;
  keys: string[];
  partial: boolean;
}
export interface SessionDirectoryData {
  format: 1;
  migrated?: boolean;
  scope: string;
  rows: Record<string, DirectoryRow>;
  names: Record<string, string>;
  indexes: Record<string, SessionIndex>;
  pages: Record<string, { id: string; at: number; project: string | null }>;
}
export interface CachedOverview extends SessionsOverviewResponseDto {
  cachedAt: number;
  expiresAt: number;
  partial: boolean;
}
export interface SessionPreview {
  expiresAt: number;
  messages: { id: string; label: string; text: string }[];
}
export type Fields = Record<string, unknown>;
export function object(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !value.includes('\0');
}
export function validTime(at: number, now: number) {
  return Number.isFinite(at) && at > 0 && now >= at && now - at < SESSION_TTL;
}
export function sessionScope(binding: SessionBinding, acl: EffectiveAclView | null | undefined) {
  if (
    acl?.isOwner !== true ||
    !validId(binding.hostId) ||
    !validId(acl.principalId) ||
    !Number.isFinite(acl.aclVersion) ||
    !validId(binding.deviceId) ||
    !binding.hostPubKey ||
    !binding.pairedAt
  )
    return undefined;
  return JSON.stringify([
    binding.hostId,
    binding.hostPubKey,
    binding.deviceId,
    binding.pairedAt,
    buildEffectiveAclSignature(acl),
  ]);
}
export function formatSessionCacheTime(at: number) {
  const date = new Date(at),
    today = new Date();
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  return today.toDateString() === date.toDateString()
    ? time
    : date.toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' }) + ' ' + time;
}
export function rowKey(t: SessionTarget) {
  return JSON.stringify([t.kind, t.entityId, t.sessionId]);
}
export function nameKey(kind: string, id: string) {
  return JSON.stringify([kind, id]);
}
export function overviewKey(automation: boolean) {
  return automation ? 'overview:auto' : 'overview';
}
export function cleanLabel(value: unknown, limit = 120) {
  if (typeof value !== 'string') return '';
  const plain = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (
    /\[A2UI Action\]|(?:bearer|password|api[_-]?key|token|secret)[\s=:]+\S+|sk-[a-z0-9_-]{12,}|(?:file|sandbox):\/|\/(?:Users|home|private|var)\/|[a-z]:\\/i.test(
      plain,
    )
  )
    return '';
  if (plain.length <= limit) return plain;
  if (typeof Intl.Segmenter === 'function') {
    let out = '',
      n = 0;
    for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(plain)) {
      if (n++ >= limit) break;
      out += segment;
    }
    return out;
  }
  return Array.from(plain)
    .slice(0, limit)
    .join('')
    .replace(/(?:[\u200d\ufe0f]|\p{M})+$/gu, '');
}
export function emptyDirectory(scope: string): SessionDirectoryData {
  return { format: 1, scope, rows: {}, names: {}, indexes: {}, pages: {} };
}
export function readDirectory(raw: string | null, scope: string): SessionDirectoryData {
  if (raw && utf8ByteLength(raw) <= DIRECTORY_BUDGET) {
    try {
      const d = JSON.parse(raw) as SessionDirectoryData;
      if (
        d.format === 1 &&
        d.scope === scope &&
        object(d.rows) &&
        object(d.names) &&
        object(d.pages) &&
        object(d.indexes) &&
        Object.entries(d.rows).every(
          ([k, v]) =>
            v && rowKey(v) === k && validId(v.sessionId) && validId(v.entityId) && typeof v.title === 'string',
        ) &&
        Object.values(d.indexes).every(
          (i) => i && Array.isArray(i.keys) && i.keys.every((k) => !!d.rows[k] && Object.hasOwn(d.rows, k)),
        )
      )
        return d;
    } catch {
      /* Treat damaged snapshots as misses. */
    }
  }
  return emptyDirectory(scope);
}
export function forgetRow(d: SessionDirectoryData, key: string, partial: boolean) {
  delete d.rows[key];
  delete d.pages[key];
  for (const index of Object.values(d.indexes)) {
    if (index.keys.includes(key)) {
      index.keys = index.keys.filter((k) => k !== key);
      index.partial ||= partial;
    }
  }
}
function collect(d: SessionDirectoryData, now: number) {
  const retained = new Set<string>(),
    names = new Set<string>();
  for (const [key, index] of Object.entries(d.indexes)) {
    if (!validTime(index.at, now)) {
      delete d.indexes[key];
      continue;
    }
    for (const k of index.keys) retained.add(k);
  }
  for (const [key, p] of Object.entries(d.pages)) {
    if (!p || !validTime(p.at, now) || !d.rows[key]) delete d.pages[key];
    else retained.add(key);
  }
  for (const [key, row] of Object.entries(d.rows)) {
    if (!retained.has(key)) {
      delete d.rows[key];
      continue;
    }
    names.add(nameKey(row.kind, row.entityId));
    if (row.projectId) names.add(nameKey('project', row.projectId));
  }
  for (const k of Object.keys(d.names)) if (!names.has(k)) delete d.names[k];
}
export function fitDirectory(d: SessionDirectoryData, now: number) {
  collect(d, now);
  const bytes = () => utf8ByteLength(JSON.stringify(d));
  if (bytes() <= DIRECTORY_BUDGET) return;
  const indexes = Object.keys(d.indexes)
    .filter((k) => !k.startsWith('overview'))
    .sort((a, b) => d.indexes[a]!.at - d.indexes[b]!.at);
  while (indexes.length) {
    for (const k of indexes.splice(0, Math.ceil(indexes.length / 4))) delete d.indexes[k];
    collect(d, now);
    if (bytes() <= DIRECTORY_BUDGET) return;
  }
  const victims = Object.entries(d.rows).sort(
    ([, a], [, b]) => Number(a.pinned) - Number(b.pinned) || a.updatedAt - b.updatedAt,
  );
  while (victims.length && bytes() > DIRECTORY_BUDGET) {
    for (const [k] of victims.splice(0, 5)) forgetRow(d, k, true);
    collect(d, now);
  }
}
export function projectOverview(d: SessionDirectoryData, auto: boolean, now: number): CachedOverview | null {
  const index = d.indexes[overviewKey(auto)];
  if (!index || !validTime(index.at, now)) return null;
  const items: UnifiedSessionItemDto[] = [];
  const groups = new Map<
    string,
    { id: string; kind: 'project' | 'unscoped_bots'; name: string; sessionCount: number }
  >();
  for (const key of index.keys) {
    const row = d.rows[key];
    if (!row || row.archived) continue;
    const projectName = row.projectId ? d.names[nameKey('project', row.projectId)] : undefined;
    const groupId = row.projectId ?? 'unscoped_bots';
    const group = groups.get(groupId) ?? {
      id: groupId,
      kind: row.projectId ? 'project' : 'unscoped_bots',
      name: projectName ?? '',
      sessionCount: 0,
    };
    group.sessionCount++;
    groups.set(groupId, group);
    items.push({
      ...row,
      entityName: d.names[nameKey(row.kind, row.entityId)] ?? '',
      projectName,
      turnCount: 0,
      runtimeSummary: { state: 'idle', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
    });
  }
  if (!items.length && index.partial) return null;
  return {
    schemaVersion: 1,
    generatedAt: index.at,
    cachedAt: index.at,
    expiresAt: index.at + SESSION_TTL,
    partial: index.partial,
    items,
    workspaces: [...groups.values()],
    counts: {
      activeTotal: items.length,
      pinned: items.filter((i) => i.pinned).length,
      needsAttention: 0,
      archivedTotal: 0,
    },
  };
}
