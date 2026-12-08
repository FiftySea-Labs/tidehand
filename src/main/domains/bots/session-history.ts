import { deriveMessageTriggerMeta } from '@tidehand/remote-protocol';
import { HostError, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { canAccessSession, getBotGrantMode, type PrincipalAclPolicy } from '../../remote/acl';
import { lookupText } from '../common';
import { parseHistoryAfterBound, redactSecretTokens, type Message, type Session } from './types';

export interface BotSessionHistoryDeps {
  store: Store;
  assertBotExists: (botId: string) => unknown;
  sessionMessages: (botId: string, sessionId: string) => Message[];
}

/**
 * Read-only FTS5 history search across a BOT's conversations, strictly enforcing botId isolation,
 * excluding deleted messages and compaction markers, redacting tokens, and capping response bytes.
 */
export function searchBotSessionHistory(
  deps: BotSessionHistoryDeps,
  botId: string,
  query: string,
  options?: {
    sessionId?: string;
    excludeSessionId?: string;
    after?: string;
    limit?: number;
    principalPolicy?: PrincipalAclPolicy;
  },
) {
  deps.assertBotExists(botId);
  const needle = query.trim().slice(0, 200);
  if (!needle) return { matches: [], hasMore: false };
  const cap = Math.max(1, Math.min(10, Math.trunc(options?.limit ?? 6)));
  const afterMs = parseHistoryAfterBound(options?.after);
  const principalPolicy = options?.principalPolicy;
  const botMode = principalPolicy ? getBotGrantMode(principalPolicy, botId) : 'chat_shared';
  const sessions = new Map(
    deps.store
      .list<Session>('bot_sessions')
      .filter((row) => row.botId === botId && !row.archived)
      .filter((row) => !principalPolicy || canAccessSession(principalPolicy, botMode, row))
      .map((row) => [row.id, row]),
  );
  const hits = lookupText<Message>(deps.store, 'messages', botId, needle, 'text')
    .filter((msg) => {
      if (msg.botId !== botId || msg.kind === 'compaction' || msg.role === 'system') return false;
      if (!sessions.has(msg.sessionId)) return false;
      if (options?.sessionId && msg.sessionId !== options.sessionId) return false;
      if (options?.excludeSessionId && msg.sessionId === options.excludeSessionId) return false;
      if (afterMs !== undefined && msg.createdAt < afterMs) return false;
      return true;
    })
    .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq);

  const results: Array<{
    sessionId: string;
    sessionTitle: string;
    messageId: string;
    role: 'user' | 'assistant';
    createdAt: number;
    excerpt: string;
  }> = [];
  let hasMore = hits.length > cap;
  const lowerNeedle = needle.toLowerCase();
  for (const msg of hits.slice(0, cap)) {
    const clean = redactSecretTokens(msg.text);
    const pos = clean.toLowerCase().indexOf(lowerNeedle);
    const start = pos >= 0 ? Math.max(0, pos - 120) : 0;
    const excerpt = clean.slice(start, start + 420);
    const item = {
      sessionId: msg.sessionId,
      sessionTitle: sessions.get(msg.sessionId)?.title ?? 'Conversation',
      messageId: msg.id,
      role: msg.role as 'user' | 'assistant',
      createdAt: msg.createdAt,
      excerpt,
    };
    if (Buffer.byteLength(JSON.stringify({ matches: [...results, item], hasMore: true }), 'utf8') > 8_192) {
      hasMore = true;
      break;
    }
    results.push(item);
  }
  return { matches: results, hasMore };
}

/**
 * Read-only paginated reader for a specific conversation of a BOT.
 * Enforces botId + principal isolation, redacts secrets, and caps payload at 16 KB.
 */
export function readBotSessionHistory(
  deps: BotSessionHistoryDeps,
  botId: string,
  sessionId: string,
  options?: {
    aroundMessageId?: string;
    offset?: number;
    limit?: number;
    principalPolicy?: PrincipalAclPolicy;
  },
) {
  deps.assertBotExists(botId);
  const session = deps.store.get<Session>('bot_sessions', sessionId);
  if (!session || session.botId !== botId || session.archived) {
    throw new HostError('SESSION_NOT_FOUND');
  }
  if (options?.principalPolicy) {
    const botMode = getBotGrantMode(options.principalPolicy, botId);
    if (!canAccessSession(options.principalPolicy, botMode, session)) {
      throw new HostError('SESSION_NOT_FOUND');
    }
  }
  const all = deps
    .sessionMessages(botId, sessionId)
    .filter((msg) => msg.kind !== 'compaction' && (msg.role === 'user' || msg.role === 'assistant'));
  const limit = Math.max(1, Math.min(30, Math.trunc(options?.limit ?? 12)));
  let start = Math.max(0, Math.trunc(options?.offset ?? Math.max(0, all.length - limit)));
  if (options?.aroundMessageId) {
    const idx = all.findIndex((msg) => msg.id === options.aroundMessageId);
    if (idx >= 0) {
      start = Math.max(0, idx - Math.floor(limit / 2));
    }
  }
  const slice = all.slice(start, start + limit);
  const messages: Array<{
    id: string;
    seq: number;
    role: 'user' | 'assistant';
    createdAt: number;
    text: string;
  }> = [];
  let truncated = false;
  for (const msg of slice) {
    const clean = redactSecretTokens(msg.text).slice(0, 4_000);
    const item = {
      id: msg.id,
      seq: msg.seq,
      role: msg.role as 'user' | 'assistant',
      createdAt: msg.createdAt,
      text: clean,
    };
    if (Buffer.byteLength(JSON.stringify({ messages: [...messages, item] }), 'utf8') > 16_384 && messages.length > 0) {
      truncated = true;
      break;
    }
    messages.push(item);
  }
  const hasMore = truncated || start + messages.length < all.length;
  return {
    sessionId: session.id,
    sessionTitle: session.title,
    total: all.length,
    offset: start,
    hasMore,
    messages,
  };
}

/**
 * Resolves `Message.trigger` for a stored message, falling back to deriving
 * trigger metadata from the associated `Run` record for legacy rows.
 */
export function resolveLegacyMessageTrigger(store: Store, msg: Message): Message['trigger'] {
  if (msg.trigger) return msg.trigger;
  if (msg.role !== 'assistant' || msg.userMessageId || Boolean(msg.kind)) {
    return undefined;
  }
  if (!msg.runId) {
    return msg.id.startsWith('proactive:') ? { kind: 'proactive_notice' } : undefined;
  }
  const run = store.get<Run>(STORE_TABLES.runs, msg.runId);
  return run ? deriveMessageTriggerMeta(run.request) : undefined;
}

/**
 * Hydrates `Message.trigger` for legacy automated assistant messages persisted
 * prior to trigger-metadata storage without requiring a schema migration.
 */
export function hydrateLegacyMessageTriggers(store: Store, items: readonly Message[]): Message[] {
  return items.map((msg) => {
    if (msg.trigger) return msg;
    const derived = resolveLegacyMessageTrigger(store, msg);
    return derived ? { ...msg, trigger: derived } : msg;
  });
}
