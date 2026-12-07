import type { Handlers, Item, Store } from '../../shared/host';
import {
  canAccessBotMemory,
  canAccessGroupSession,
  canAccessSession,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  isBotReadable,
  isGroupReadable,
  isOwnerPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import { integer, optionalText, text } from './common';

export type GlobalSearchResultKind = 'bot' | 'group_chat' | 'flow' | 'session' | 'message' | 'schedule' | 'memory';

export interface GlobalSearchHit {
  kind: GlobalSearchResultKind;
  id: string;
  title: string;
  snippet: string;
  path: string;
  botId?: string;
  groupChatId?: string;
  sessionId?: string;
  messageId?: string;
  updatedAt?: number;
}

function buildSnippet(source: string, query: string, maxLen = 140): string {
  const clean = source.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  const idx = clean.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return `${clean.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, idx - 36);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

/**
 * Cross-entity SQLite FTS5 global full-text search across messages, sessions,
 * BOTs, Flows, schedules, and effective memories with ACL isolation.
 */
export function createGlobalSearch(store: Store, aclStore?: RemoteAclStore) {
  const handlers: Handlers = {
    'search.global': (input) => {
      const query = text(input.query, 'query', 200).trim();
      const limit = input.limit === undefined ? 24 : integer(input.limit, 'limit', 1, 60);
      const principalId = optionalText(input.principalId, 'principalId', 128);
      const policy = principalId && aclStore ? aclStore.resolvePolicy(principalId) : undefined;
      const nonOwner = Boolean(policy && !isOwnerPolicy(policy));

      const rawHits = store.searchGlobal
        ? store.searchGlobal(query, nonOwner ? Math.min(400, limit * 10) : Math.min(100, limit * 3))
        : [];

      const botCache = new Map<string, Item | undefined>();
      const getBot = (botId: string) => {
        if (!botCache.has(botId)) botCache.set(botId, store.get('bots', botId));
        return botCache.get(botId);
      };

      const canSeeBot = (botId: string): boolean => {
        const bot = getBot(botId);
        if (!bot || bot.archived === true) return false;
        if (!nonOwner || !policy) return true;
        return isBotReadable(getBotGrantMode(policy, botId));
      };

      const canSeeFlow = (flow: Item): boolean => {
        if (flow.archived === true) return false;
        if (!nonOwner || !policy) return true;
        return getFlowGrantMode(policy, flow.id) !== 'none';
      };

      const hits: GlobalSearchHit[] = [];
      const seen = new Set<string>();
      const lowerQuery = query.toLowerCase();

      // Include authorized multi-BOT group chats whose name or instructions match the query.
      for (const gc of store.list<
        Item & { name?: string; instructions?: string; memberBotIds?: string[]; archived?: boolean; updatedAt?: number }
      >('group_chats')) {
        if (hits.length >= limit) break;
        if (gc.archived === true) continue;
        if (nonOwner && policy) {
          if (!isGroupReadable(getGroupGrantMode(policy, gc.id))) continue;
          const visibleMembers = filterAuthorizedGroupMembers(
            policy,
            Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
            false,
          );
          if (visibleMembers.length === 0) continue;
        }
        const name = String(gc.name ?? '');
        const instructions = String(gc.instructions ?? '');
        if (!name.toLowerCase().includes(lowerQuery) && !instructions.toLowerCase().includes(lowerQuery)) continue;
        const key = `group_chat:${gc.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        hits.push({
          kind: 'group_chat',
          id: gc.id,
          title: name || gc.id,
          snippet: buildSnippet(instructions, query),
          path: `groups/${gc.id}`,
          groupChatId: gc.id,
          updatedAt: typeof gc.updatedAt === 'number' ? gc.updatedAt : undefined,
        });
      }

      for (const row of rawHits) {
        if (hits.length >= limit) break;
        const body = row.body;
        if (row.scope === 'bots') {
          if (!canSeeBot(row.id)) continue;
          const name = String(body.name ?? '');
          const summary = String(body.summary ?? '');
          if (nonOwner && !name.toLowerCase().includes(lowerQuery) && !summary.toLowerCase().includes(lowerQuery)) {
            continue;
          }
          const key = `bot:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'bot',
            id: row.id,
            title: name || row.id,
            snippet: buildSnippet(nonOwner ? summary : String(body.summary ?? body.role ?? ''), query),
            path: `bots/${row.id}`,
            botId: row.id,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'flows') {
          if (!canSeeFlow(body)) continue;
          const key = `flow:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'flow',
            id: row.id,
            title: String(body.name ?? row.id),
            snippet: buildSnippet(String(body.goal ?? ''), query),
            path: `flows/${row.id}`,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'bot_sessions') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          if (!botId || !canSeeBot(botId) || body.archived === true) continue;
          if (
            nonOwner &&
            policy &&
            !canAccessSession(
              policy,
              getBotGrantMode(policy, botId),
              body as { ownerPrincipalId?: string; visibility?: 'private' | 'shared' },
            )
          ) {
            continue;
          }
          const bot = getBot(botId);
          const key = `session:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'session',
            id: row.id,
            title: String(body.title ?? 'Conversation'),
            snippet: String(bot?.name ?? botId),
            path: `bots/${botId}`,
            botId,
            sessionId: row.id,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'messages') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (!botId || !sessionId || !canSeeBot(botId)) continue;
          const session = store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
            'bot_sessions',
            sessionId,
          );
          if (!session || session.archived === true) continue;
          if (nonOwner && policy && !canAccessSession(policy, getBotGrantMode(policy, botId), session)) continue;
          const bot = getBot(botId);
          const key = `message:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'message',
            id: row.id,
            title: `${String(bot?.name ?? 'BOT')} · ${String(session.title ?? 'Chat')}`,
            snippet: buildSnippet(String(body.text ?? ''), query),
            path: `bots/${botId}`,
            botId,
            sessionId,
            messageId: row.id,
            updatedAt: typeof body.createdAt === 'number' ? body.createdAt : undefined,
          });
        } else if (row.scope === 'schedules') {
          if (nonOwner) continue;
          const key = `schedule:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'schedule',
            id: row.id,
            title: String(body.name ?? body.title ?? row.id),
            snippet: buildSnippet(String(body.summary ?? body.prompt ?? ''), query),
            path: `schedules/${row.id}`,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'memories') {
          const botId = typeof body.botId === 'string' ? body.botId : '';
          if (!botId || !canSeeBot(botId) || body.status !== 'effective') continue;
          if (nonOwner && policy && !canAccessBotMemory(policy, botId)) continue;
          const bot = getBot(botId);
          const key = `memory:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'memory',
            id: row.id,
            title: `${String(bot?.name ?? 'BOT')} · Memory`,
            snippet: buildSnippet(String(body.text ?? ''), query),
            path: `bots/${botId}`,
            botId,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'group_chats') {
          if (body.archived === true) continue;
          if (nonOwner && policy) {
            if (!isGroupReadable(getGroupGrantMode(policy, row.id))) continue;
            const visibleMembers = filterAuthorizedGroupMembers(
              policy,
              Array.isArray(body.memberBotIds) ? (body.memberBotIds as string[]) : [],
              false,
            );
            if (visibleMembers.length === 0) continue;
          }
          const key = `group_chat:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'group_chat',
            id: row.id,
            title: String(body.name ?? row.id),
            snippet: buildSnippet(String(body.instructions ?? ''), query),
            path: `groups/${row.id}`,
            groupChatId: row.id,
            updatedAt: typeof body.updatedAt === 'number' ? body.updatedAt : undefined,
          });
        } else if (row.scope === 'group_messages') {
          const groupChatId = typeof body.groupChatId === 'string' ? body.groupChatId : '';
          const groupSessionId = typeof body.groupSessionId === 'string' ? body.groupSessionId : '';
          if (!groupChatId || !groupSessionId) continue;
          const gc = store.get<Item & { name?: string; memberBotIds?: string[]; archived?: boolean }>(
            'group_chats',
            groupChatId,
          );
          if (!gc || gc.archived === true) continue;
          const session = store.get<
            Item & { title?: string; archived?: boolean; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
          >('group_sessions', groupSessionId);
          if (!session || session.archived === true) continue;
          if (nonOwner && policy) {
            const groupMode = getGroupGrantMode(policy, groupChatId);
            if (!isGroupReadable(groupMode)) continue;
            const visibleMembers = filterAuthorizedGroupMembers(
              policy,
              Array.isArray(gc.memberBotIds) ? gc.memberBotIds : [],
              false,
            );
            if (visibleMembers.length === 0) continue;
            if (!canAccessGroupSession(policy, groupMode, session)) continue;
            const sender =
              body.sender && typeof body.sender === 'object' ? (body.sender as Record<string, unknown>) : undefined;
            if (
              sender?.kind === 'bot' &&
              typeof sender.botId === 'string' &&
              sender.botId &&
              !isBotReadable(getBotGrantMode(policy, sender.botId))
            ) {
              continue;
            }
          }
          const key = `group_message:${row.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({
            kind: 'message',
            id: row.id,
            title: `${String(gc.name ?? 'Group chat')} · ${String(session.title ?? 'Chat')}`,
            snippet: buildSnippet(String(body.text ?? ''), query),
            path: `groups/${groupChatId}/${groupSessionId}`,
            groupChatId,
            sessionId: groupSessionId,
            messageId: row.id,
            updatedAt: typeof body.createdAt === 'number' ? body.createdAt : undefined,
          });
        }
      }

      return { query, items: hits };
    },
  };

  return { handlers };
}
