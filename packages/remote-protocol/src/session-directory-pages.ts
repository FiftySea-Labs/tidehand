import { utf8ByteLength } from './cache-budgets';
import {
  object,
  nameKey,
  rowKey,
  validId,
  validTime,
  SESSION_TTL,
  type SessionDirectoryData,
  type Fields,
  type SessionPreview,
  type SessionTarget,
} from './session-directory-model';
import type { CachedSessionSnapshot, CachedGroupSessionSnapshot, WorkspacePagesSnapshot } from './workspace-cache';
import { normalizeMessageTriggerMeta } from './message-trigger';

type StoredPage = { id: string; data: CachedSessionSnapshot | CachedGroupSessionSnapshot };
export interface DirectoryPages {
  format: 4;
  scope: string;
  entries: Record<string, StoredPage>;
}
export function parsePages(raw: string | null, scope: string): DirectoryPages {
  try {
    const parsed = raw && JSON.parse(raw);
    if (parsed?.format === 4 && parsed.scope === scope && object(parsed.entries)) return parsed;
  } catch {
    /* An unverified legacy page cannot establish a new binding. */
  }
  return { format: 4, scope, entries: {} };
}
export function pageTarget(action: string, input: Fields, result: unknown) {
  if (!object(result) || input.beforeSeq !== undefined) return;
  const open = action === 'conversations.openBot';
  const group = action === 'groupChats.messages.page';
  if (!open && !group && action !== 'conversations.page') return;
  const page = open ? result.page : result;
  const entityId = group ? input.groupChatId : input.botId;
  const sessionId = open ? result.activeSessionId : (input.groupSessionId ?? input.sessionId);
  if (
    !validId(sessionId) ||
    !validId(entityId) ||
    !object(page) ||
    !Array.isArray(page.items) ||
    page.unchanged ||
    result.pageUnchanged
  )
    return;
  return { key: rowKey({ kind: group ? 'group' : 'bot', entityId, sessionId }), items: page.items };
}
export function savePage(d: SessionDirectoryData, pages: DirectoryPages, key: string, items: unknown[], now: number) {
  const row = d.rows[key];
  if (!row || row.archived) return false;
  const messages = new Map<string, Fields>();
  for (const item of items.slice(-30)) {
    if (
      !object(item) ||
      !validId(item.id) ||
      typeof item.text !== 'string' ||
      item.hiddenNoReply ||
      item.location ||
      item.sharedLocation ||
      /^\s*\[A2UI Action\]/.test(item.text) ||
      item.kind === 'compaction'
    )
      continue;
    messages.set(item.id, item);
  }
  const single: CachedSessionSnapshot['messages'] = [];
  const group: CachedGroupSessionSnapshot['messages'] = [];
  let lastSeq = 0;
  for (const [id, m] of [...messages].sort(([, a], [, b]) => (Number(a.seq) || 0) - (Number(b.seq) || 0))) {
    const seq = Number(m.seq) || lastSeq + 1;
    lastSeq = Math.max(lastSeq, seq);
    const common = { id, text: String(m.text).slice(0, 4000), createdAt: Number(m.createdAt) || 0 };
    if (row.kind === 'group') {
      const sender = object(m.sender) ? m.sender : {};
      group.push({
        ...common,
        seq,
        sender: {
          kind: sender.kind === 'bot' || sender.kind === 'user' ? sender.kind : 'system',
          displayName: typeof sender.displayName === 'string' ? sender.displayName : '',
          ...(validId(sender.botId) ? { botId: sender.botId } : {}),
        },
      });
    } else if (m.role === 'user' || m.role === 'assistant') {
      const trigger = normalizeMessageTriggerMeta(m.trigger);
      single.push({ ...common, role: m.role, ...(trigger ? { trigger } : {}) });
    }
  }
  const old = pages.entries[key];
  const next =
    row.kind === 'bot'
      ? { sessionId: row.sessionId, botId: row.entityId, lastSeq, messages: single }
      : { sessionId: row.sessionId, groupChatId: row.entityId, messages: group };
  if (
    old &&
    d.pages[key]?.id === old.id &&
    JSON.stringify({ ...old.data, updatedAt: undefined }) === JSON.stringify(next)
  ) {
    d.pages[key]!.at = now;
    return false;
  }
  const id = String(now) + '-' + Math.random().toString(36).slice(2);
  d.pages[key] = { id, at: now, project: row.projectId ?? null };
  pages.entries[key] = { id, data: { ...next, updatedAt: now } };
  return true;
}
export function prunePages(d: SessionDirectoryData, p: DirectoryPages, now: number) {
  let changed = false;
  const keys = Object.keys(p.entries).sort((a, b) => (d.pages[b]?.at ?? 0) - (d.pages[a]?.at ?? 0));
  let bots = 0,
    groups = 0;
  for (const k of keys) {
    const proof = d.pages[k],
      r = d.rows[k];
    if (
      !r ||
      !proof ||
      proof.id !== p.entries[k]?.id ||
      !validTime(proof.at, now) ||
      proof.project !== (r.projectId ?? null) ||
      (r.kind === 'bot' ? ++bots > 8 : ++groups > 4)
    ) {
      delete p.entries[k];
      delete d.pages[k];
      changed = true;
    }
  }
  while (keys.length && utf8ByteLength(JSON.stringify(p)) > 2 * 1024 * 1024) {
    const k = keys.pop()!;
    delete p.entries[k];
    delete d.pages[k];
    changed = true;
  }
  return changed;
}
export function verifiedPage(d: SessionDirectoryData, p: DirectoryPages, target: SessionTarget, now: number) {
  const key = rowKey(target),
    page = p.entries[key],
    proof = d.pages[key];
  if (
    !proof ||
    !page ||
    !validTime(proof.at, now) ||
    page.id !== proof.id ||
    proof.project !== (target.projectId ?? null) ||
    !page.data ||
    page.data.sessionId !== target.sessionId ||
    !Array.isArray(page.data.messages) ||
    ('botId' in page.data ? page.data.botId !== target.entityId : page.data.groupChatId !== target.entityId)
  )
    return;
  return page.data;
}
export function previewPage(
  d: SessionDirectoryData,
  p: DirectoryPages,
  target: SessionTarget,
  expiresAt: number,
  now: number,
): SessionPreview | null {
  const page = verifiedPage(d, p, target, now);
  if (!page?.messages.length || expiresAt <= now) return null;
  return {
    expiresAt: Math.min(expiresAt, d.pages[rowKey(target)]!.at + SESSION_TTL),
    messages: page.messages.map((m) => ({
      id: m.id,
      label:
        'sender' in m
          ? m.sender.displayName
          : m.role === 'user'
            ? 'user'
            : d.names[nameKey(target.kind, target.entityId)] || 'BOT',
      text: m.text,
    })),
  };
}
export function workspacePages(
  hostId: string,
  d: SessionDirectoryData,
  p: DirectoryPages,
  now: number,
): WorkspacePagesSnapshot {
  const out: WorkspacePagesSnapshot = {
    hostId,
    savedAt: now,
    conversationsByBot: Object.create(null),
    recentSessions: [],
    recentGroupSessions: [],
  };
  for (const [idx, index] of Object.entries(d.indexes)) {
    if (!idx.startsWith('["bot",') || !validTime(index.at, now)) continue;
    for (const key of index.keys) {
      const row = d.rows[key];
      if (row?.kind !== 'bot' || row.archived) continue;
      (out.conversationsByBot[row.entityId] ??= []).push({
        botId: row.entityId,
        id: row.sessionId,
        title: row.title,
        pinned: row.pinned,
        archived: row.archived,
        updatedAt: row.updatedAt,
      });
    }
  }
  for (const key of Object.keys(d.pages).sort((a, b) => d.pages[b]!.at - d.pages[a]!.at)) {
    const row = d.rows[key];
    if (!row || row.archived) continue;
    const membership = d.indexes[nameKey(row.kind, row.entityId)];
    const explicit = d.indexes['opened:' + key];
    if (!membership || !validTime(membership.at, now)) continue;
    if (
      !membership.keys.includes(key) &&
      !(membership.partial && explicit && validTime(explicit.at, now) && explicit.keys.includes(key))
    )
      continue;
    const page = verifiedPage(d, p, row, now);
    if (page && 'botId' in page) out.recentSessions.push({ ...page, title: row.title });
    else if (page) out.recentGroupSessions.push({ ...page, title: row.title });
  }
  return out;
}
