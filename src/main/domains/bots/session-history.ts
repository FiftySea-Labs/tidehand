import { deriveMessageTriggerMeta, resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import { HostError, type Run, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isSessionVisibleForActiveProject } from '../../policy/project-privacy';
import {
  canAccessBotMemory,
  canAccessSession,
  getBotGrantMode,
  isMemoryStepLike,
  type PrincipalAclPolicy,
} from '../../remote/acl';
import { listAllRunSteps } from '../../runtime/run-steps-history';
import { findFirstTermIndex, matchesAllTerms, parseFtsQuery, parseTimeBoundMs } from '../../storage/fts-query';
import { fuseReciprocalRank, type RrfRankedItem } from '../../storage/hybrid-rank';
import type { WorkspaceStore } from '../../storage/sqlite';
import { getVectorBackendForStore } from '../../storage/vector-store';
import { lookupText } from '../common';
import { isCloudEmbeddingBlockedForSession, type SemanticIndexer } from '../semantic-indexer';
import { parseHistoryAfterBound, redactSecretTokens, type Message, type Session } from './types';

const MAX_SEARCH_RESPONSE_BYTES = 8_192;
const MAX_READ_RESPONSE_BYTES = 16_384;
const MAX_WORK_STEPS_PER_MESSAGE = 20;
const MAX_WORK_STEP_LABEL_CHARS = 120;
const MAX_WORK_STEP_SUMMARY_CHARS = 160;

export type SessionHistoryWorkStep = {
  name: string;
  label: string;
  status: string;
  summary?: string;
};

export interface BotSessionHistoryDeps {
  store: Store;
  assertBotExists: (botId: string) => unknown;
  sessionMessages: (botId: string, sessionId: string) => Message[];
}

function projectRedactedWorkSteps(
  store: Store,
  botId: string,
  runId: string,
  canAccessMemory: boolean,
): SessionHistoryWorkStep[] {
  const run = store.get<Run>(STORE_TABLES.runs, runId);
  if (!run || run.request.executor.kind !== 'bot' || run.request.executor.id !== botId) return [];
  const { steps } = listAllRunSteps(store as WorkspaceStore, run, { limit: MAX_WORK_STEPS_PER_MESSAGE });
  return steps.map((step) => {
    if (!canAccessMemory && isMemoryStepLike(step)) {
      return {
        name: step.name,
        label: 'Memory',
        status: step.status,
      };
    }
    const rawLabel = (step.label || step.name || 'tool').trim();
    const label = redactSecretTokens(rawLabel).replace(/\s+/g, ' ').slice(0, MAX_WORK_STEP_LABEL_CHARS);
    const rawSummary = step.summary ?? step.error;
    const summary =
      typeof rawSummary === 'string' && rawSummary.trim()
        ? redactSecretTokens(rawSummary.trim()).replace(/\s+/g, ' ').slice(0, MAX_WORK_STEP_SUMMARY_CHARS)
        : undefined;
    return {
      name: step.name,
      label,
      status: step.status,
      ...(summary ? { summary } : {}),
    };
  });
}

/**
 * Read-only FTS5 history search (or recent-turn listing when `query` is omitted/empty)
 * across a BOT's conversations, strictly enforcing botId + principal isolation,
 * excluding compaction/system markers, redacting tokens, and capping response bytes.
 */
export function searchBotSessionHistory(
  deps: BotSessionHistoryDeps,
  botId: string,
  query?: string,
  options?: {
    sessionId?: string;
    excludeSessionId?: string;
    after?: string;
    before?: string;
    limit?: number;
    activeProjectId?: string;
    principalPolicy?: PrincipalAclPolicy;
  },
) {
  deps.assertBotExists(botId);
  const needle = (query ?? '').trim().slice(0, 200);
  const parsedTerms = parseFtsQuery(needle).allTerms;
  const cap = Math.max(1, Math.min(10, Math.trunc(options?.limit ?? 6)));
  const afterMs = parseTimeBoundMs(options?.after, 'start') ?? parseHistoryAfterBound(options?.after);
  const beforeMs = parseTimeBoundMs(options?.before, 'end');
  const principalPolicy = options?.principalPolicy;
  const botMode = principalPolicy ? getBotGrantMode(principalPolicy, botId) : 'chat_shared';
  const sessions = new Map(
    deps.store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((row) => row.botId === botId && !row.archived)
      .filter((row) => isSessionVisibleForActiveProject(deps.store, row, options?.activeProjectId))
      .filter(
        (row) => !principalPolicy || canAccessSession(principalPolicy, botMode, row, { store: deps.store, botId }),
      )
      .map((row) => [row.id, row]),
  );

  const rawCandidates: Message[] = needle
    ? lookupText<Message>(deps.store, 'messages', botId, needle, 'text')
    : Array.from(sessions.values())
        .filter((row) => {
          if (options?.sessionId && row.id !== options.sessionId) return false;
          if (options?.excludeSessionId && row.id === options.excludeSessionId) return false;
          return true;
        })
        .flatMap((row) => deps.sessionMessages(botId, row.id));

  const hits = rawCandidates.filter((msg) => {
    if (msg.botId !== botId || msg.kind === 'compaction' || msg.role === 'system') return false;
    if (!sessions.has(msg.sessionId)) return false;
    if (options?.sessionId && msg.sessionId !== options.sessionId) return false;
    if (options?.excludeSessionId && msg.sessionId === options.excludeSessionId) return false;
    if (afterMs !== undefined && msg.createdAt < afterMs) return false;
    if (beforeMs !== undefined && msg.createdAt > beforeMs) return false;
    if (parsedTerms.length > 0 && msg.role === 'user' && msg.text.startsWith('[A2UI Action] ')) {
      const clean = resolveUserMessagePlainDisplayText(msg);
      if (!matchesAllTerms(clean, parsedTerms)) return false;
    }
    return true;
  });
  // Preserve FTS5 BM25 relevance order when searching with a query; sort chronologically only when listing recent turns.
  if (!needle) {
    hits.sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq);
  }

  return formatSessionHistorySearchMatches(hits, sessions, parsedTerms, cap);
}

function formatSessionHistorySearchMatches(
  hits: readonly Message[],
  sessions: ReadonlyMap<string, Session>,
  parsedTerms: readonly string[],
  cap: number,
) {
  const results: Array<{
    sessionId: string;
    sessionTitle: string;
    messageId: string;
    role: 'user' | 'assistant';
    createdAt: number;
    excerpt: string;
  }> = [];
  let hasMore = hits.length > cap;
  for (const msg of hits.slice(0, cap)) {
    const clean = redactSecretTokens(resolveUserMessagePlainDisplayText(msg));
    const pos = parsedTerms.length > 0 ? findFirstTermIndex(clean, parsedTerms).index : -1;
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
    if (
      Buffer.byteLength(JSON.stringify({ matches: [...results, item], hasMore: true }), 'utf8') >
      MAX_SEARCH_RESPONSE_BYTES
    ) {
      hasMore = true;
      break;
    }
    results.push(item);
  }
  return { matches: results, hasMore };
}

/**
 * Hybrid FTS5 + local Int8 vector search across a BOT's conversation history using RRF fusion.
 * Enforces `isSessionVisibleForActiveProject`, `canAccessSession`, `after`/`before` bounds,
 * and Fence 8 (`privacyIsolated`) strictly BEFORE Top-K vector cutoff.
 */
export async function searchBotSessionHistoryHybrid(
  deps: BotSessionHistoryDeps,
  botId: string,
  query?: string,
  options?: {
    sessionId?: string;
    excludeSessionId?: string;
    after?: string;
    before?: string;
    limit?: number;
    activeProjectId?: string;
    principalPolicy?: PrincipalAclPolicy;
    semanticIndexer?: SemanticIndexer;
  },
) {
  deps.assertBotExists(botId);
  const needle = (query ?? '').trim().slice(0, 200);
  if (!needle || !options?.semanticIndexer?.isEnabledSync()) {
    return searchBotSessionHistory(deps, botId, query, options);
  }

  const parsedTerms = parseFtsQuery(needle).allTerms;
  const cap = Math.max(1, Math.min(10, Math.trunc(options?.limit ?? 6)));
  const afterMs = parseTimeBoundMs(options?.after, 'start') ?? parseHistoryAfterBound(options?.after);
  const beforeMs = parseTimeBoundMs(options?.before, 'end');
  const principalPolicy = options?.principalPolicy;
  const botMode = principalPolicy ? getBotGrantMode(principalPolicy, botId) : 'chat_shared';
  const sessions = new Map(
    deps.store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((row) => row.botId === botId && !row.archived)
      .filter((row) => isSessionVisibleForActiveProject(deps.store, row, options?.activeProjectId))
      .filter(
        (row) => !principalPolicy || canAccessSession(principalPolicy, botMode, row, { store: deps.store, botId }),
      )
      .map((row) => [row.id, row]),
  );

  const lexicalHits = lookupText<Message>(deps.store, STORE_TABLES.messages, botId, needle, 'text').filter((msg) => {
    if (msg.botId !== botId || msg.kind === 'compaction' || msg.role === 'system') return false;
    if (!sessions.has(msg.sessionId)) return false;
    if (options?.sessionId && msg.sessionId !== options.sessionId) return false;
    if (options?.excludeSessionId && msg.sessionId === options.excludeSessionId) return false;
    if (afterMs !== undefined && msg.createdAt < afterMs) return false;
    if (beforeMs !== undefined && msg.createdAt > beforeMs) return false;
    if (parsedTerms.length > 0 && msg.role === 'user' && msg.text.startsWith('[A2UI Action] ')) {
      const clean = resolveUserMessagePlainDisplayText(msg);
      if (!matchesAllTerms(clean, parsedTerms)) return false;
    }
    return true;
  });

  const backend = getVectorBackendForStore(deps.store);
  const queryEmbed = backend
    ? await options.semanticIndexer.embedQuery(needle, {
        projectId: options?.activeProjectId,
        sessionId: options?.sessionId,
      })
    : null;

  if (!backend || !queryEmbed) {
    return formatSessionHistorySearchMatches(lexicalHits, sessions, parsedTerms, cap);
  }

  const msgCache = new Map<string, Message | null>();
  const loadEligibleMessage = (messageId: string, metaSessionId?: string): Message | null => {
    if (msgCache.has(messageId)) return msgCache.get(messageId)!;
    if (metaSessionId) {
      if (!sessions.has(metaSessionId)) {
        msgCache.set(messageId, null);
        return null;
      }
      if (options?.sessionId && metaSessionId !== options.sessionId) {
        msgCache.set(messageId, null);
        return null;
      }
      if (options?.excludeSessionId && metaSessionId === options.excludeSessionId) {
        msgCache.set(messageId, null);
        return null;
      }
    }
    const msg = deps.store.get<Message>(STORE_TABLES.messages, messageId);
    if (!msg || msg.botId !== botId || msg.kind === 'compaction' || msg.role === 'system') {
      msgCache.set(messageId, null);
      return null;
    }
    const session = sessions.get(msg.sessionId);
    if (!session) {
      msgCache.set(messageId, null);
      return null;
    }
    if (options?.sessionId && msg.sessionId !== options.sessionId) {
      msgCache.set(messageId, null);
      return null;
    }
    if (options?.excludeSessionId && msg.sessionId === options.excludeSessionId) {
      msgCache.set(messageId, null);
      return null;
    }
    if (isCloudEmbeddingBlockedForSession(deps.store, session, queryEmbed)) {
      msgCache.set(messageId, null);
      return null;
    }
    if (afterMs !== undefined && msg.createdAt < afterMs) {
      msgCache.set(messageId, null);
      return null;
    }
    if (beforeMs !== undefined && msg.createdAt > beforeMs) {
      msgCache.set(messageId, null);
      return null;
    }
    msgCache.set(messageId, msg);
    return msg;
  };

  const vecHits = backend.query({
    entityKind: 'message',
    ownerId: botId,
    modelFingerprint: queryEmbed.modelFingerprint,
    queryVector: queryEmbed.vector,
    limit: Math.min(cap * 4, 40),
    ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
    // Strictly enforce session visibility, principal ACL, and time bounds BEFORE Top-K cutoff.
    predicate: (meta) => loadEligibleMessage(meta.entityId, meta.sessionId) !== null,
  });

  if (vecHits.length === 0) {
    return formatSessionHistorySearchMatches(lexicalHits, sessions, parsedTerms, cap);
  }

  const ftsItems: RrfRankedItem<Message>[] = lexicalHits.map((msg) => ({ id: msg.id, item: msg }));
  const vecItems: RrfRankedItem<Message>[] = [];
  for (const hit of vecHits) {
    const msg = loadEligibleMessage(hit.entityId, hit.sessionId);
    if (msg) vecItems.push({ id: msg.id, item: msg });
  }

  const fused = fuseReciprocalRank(ftsItems, vecItems, {
    tieBreak: (a, b) =>
      (b.item as Message).createdAt - (a.item as Message).createdAt ||
      (b.item as Message).seq - (a.item as Message).seq,
  }).map((entry) => entry.item);

  return formatSessionHistorySearchMatches(fused, sessions, parsedTerms, cap);
}

/**
 * Searches BOT conversation messages for `conversations.search`, filtering out legacy
 * `[A2UI Action]` JSON false-positives and returning sanitized message text.
 */
export function searchBotConversationMessages(
  store: Store,
  botId: string,
  query: string,
  scope: ReadonlyMap<string, Session>,
  sanitizeMessage: (session: Session, message: Message) => Message,
  activeProjectId?: string,
): Array<{ session: Session | undefined; message: Message }> {
  const parsedTerms = parseFtsQuery(query).allTerms;
  const out: Array<{ session: Session | undefined; message: Message }> = [];
  for (const row of lookupText<Message>(store, STORE_TABLES.messages, botId, query, 'text')) {
    if (row.botId !== botId) continue;
    const session = scope.get(row.sessionId);
    if (!session) continue;
    if (!isSessionVisibleForActiveProject(store, session, activeProjectId)) continue;
    let message = sanitizeMessage(session, row);
    if (message.role === 'user' && message.text.startsWith('[A2UI Action] ')) {
      const cleanText = resolveUserMessagePlainDisplayText(message);
      if (parsedTerms.length > 0 && !matchesAllTerms(cleanText, parsedTerms)) continue;
      message = { ...message, text: cleanText };
    }
    out.push({ session, message });
  }
  return out;
}

/**
 * Searches BOT conversation titles and messages for `conversations.search` while
 * enforcing `privacyIsolated` project session isolation.
 */
export function searchBotConversations(
  store: Store,
  botId: string,
  query: string,
  options: {
    includeArchived?: boolean;
    activeProjectId?: string;
    sanitizeMessage: (session: Session, message: Message) => Message;
  },
): Array<{ session: Session | undefined; message?: Message }> {
  const scope = new Map(
    store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter((row) => row.botId === botId && (options.includeArchived === true || !row.archived))
      .filter((row) => isSessionVisibleForActiveProject(store, row, options.activeProjectId))
      .map((row) => [row.id, row]),
  );
  const titles = lookupText<Session>(store, STORE_TABLES.bot_sessions, botId, query, 'title')
    .filter((row) => scope.has(row.id))
    .map((session) => ({ session }));
  const messages = searchBotConversationMessages(
    store,
    botId,
    query,
    scope,
    options.sanitizeMessage,
    options.activeProjectId,
  );
  return [...titles, ...messages].slice(0, 100);
}

/**
 * Read-only paginated reader for a specific conversation of a BOT.
 * Enforces botId + principal isolation, redacts secrets, optionally projects compact
 * redacted work-step summaries, and caps total payload at 16 KB.
 */
export function readBotSessionHistory(
  deps: BotSessionHistoryDeps,
  botId: string,
  sessionId: string,
  options?: {
    aroundMessageId?: string;
    offset?: number;
    limit?: number;
    includeWorkSteps?: boolean;
    activeProjectId?: string;
    principalPolicy?: PrincipalAclPolicy;
  },
) {
  deps.assertBotExists(botId);
  const session = deps.store.get<Session>(STORE_TABLES.bot_sessions, sessionId);
  if (!session || session.botId !== botId || session.archived) {
    throw new HostError('SESSION_NOT_FOUND');
  }
  if (!isSessionVisibleForActiveProject(deps.store, session, options?.activeProjectId)) {
    throw new HostError('SESSION_NOT_FOUND');
  }
  if (options?.principalPolicy) {
    const botMode = getBotGrantMode(options.principalPolicy, botId);
    if (!canAccessSession(options.principalPolicy, botMode, session, { store: deps.store, botId })) {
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
    workSteps?: SessionHistoryWorkStep[];
  }> = [];
  const includeWorkSteps = options?.includeWorkSteps === true;
  const canAccessMemory = !options?.principalPolicy || canAccessBotMemory(options.principalPolicy, botId);
  const measureResponseBytes = (candidateMessages: typeof messages) =>
    Buffer.byteLength(
      JSON.stringify({
        sessionId: session.id,
        sessionTitle: session.title,
        total: all.length,
        offset: start,
        hasMore: true,
        messages: candidateMessages,
      }),
      'utf8',
    );
  let truncated = false;
  for (const msg of slice) {
    const clean = redactSecretTokens(resolveUserMessagePlainDisplayText(msg)).slice(0, 4_000);
    const workSteps =
      includeWorkSteps && msg.role === 'assistant' && msg.runId
        ? projectRedactedWorkSteps(deps.store, botId, msg.runId, canAccessMemory)
        : undefined;
    const item: (typeof messages)[number] = {
      id: msg.id,
      seq: msg.seq,
      role: msg.role as 'user' | 'assistant',
      createdAt: msg.createdAt,
      text: clean,
      ...(workSteps && workSteps.length > 0 ? { workSteps } : {}),
    };
    if (measureResponseBytes([...messages, item]) > MAX_READ_RESPONSE_BYTES) {
      if (item.workSteps && item.workSteps.length > 0) {
        const trimmedSteps = [...item.workSteps];
        while (trimmedSteps.length > 0) {
          trimmedSteps.pop();
          if (trimmedSteps.length > 0) {
            item.workSteps = trimmedSteps;
          } else {
            delete item.workSteps;
          }
          if (measureResponseBytes([...messages, item]) <= MAX_READ_RESPONSE_BYTES) {
            break;
          }
        }
      }
      if (measureResponseBytes([...messages, item]) > MAX_READ_RESPONSE_BYTES) {
        if (messages.length > 0) {
          truncated = true;
          break;
        }
        // Single message exceeds the 16 KB response cap (e.g. dense multi-byte UTF-8); shrink text to fit.
        while (item.text.length > 0 && measureResponseBytes([item]) > MAX_READ_RESPONSE_BYTES) {
          item.text = item.text.slice(0, Math.floor(item.text.length * 0.75));
        }
        truncated = true;
      }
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
  if (msg.role !== 'assistant' || msg.userMessageId || msg.kind) {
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
