import { randomUUID } from 'node:crypto';
import {
  computeUnifiedInboxCounts,
  DEFAULT_INBOX_SNAPSHOT_LIMIT,
  makeInboxItemId,
  MAX_BATCH_RETRY_RUNS,
  resolveInboxItemKindLabelKey,
  sortUnifiedInboxItems,
  UNIFIED_INBOX_SCHEMA_VERSION,
  type InboxBatchActionResponse,
  type InboxBatchActionType,
  type InboxBatchItemResult,
  type InboxBatchTarget,
  type InboxDismissResponse,
  type InboxMarkAllReadResponse,
  type InboxUndoResponse,
  type UnifiedInboxCounts,
  type UnifiedInboxItem,
  type UnifiedInboxItemKind,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Item, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { createLogger } from '../diagnostics/logger';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { queryInboxTriageRecords, queryRecentRunsBySession } from '../storage/indexed-queries';
import { dispatchInboxMemoryBatchItem, restoreRejectedMemoryInboxUndo } from './inbox-memory-actions';
import { BUILTIN_INBOX_SOURCES, collectResolvedHistory, collectUnreadConversations } from './inbox-sources';
import {
  collectResolvedProjectMemoryProposals,
  createProjectMemoryProposalInboxSource,
} from './projects/memory-proposals';
import { triageDocId } from '../../shared/inbox-triage-state';
import {
  formatInboxRunFailureText,
  INBOX_MAX_UNDO_ENTRIES,
  INBOX_TRIAGE_RETENTION_MS,
  INBOX_TRIAGE_TABLE,
  INBOX_UNDO_TTL_MS,
  type InboxRuntimeAdapters,
  type InboxSourceContext,
  type InboxSourceProvider,
  type InboxTriageRecord,
  type UnifiedInboxDomain,
  type UnifiedInboxListener,
} from './inbox-types';

const inboxLog = createLogger('domains:inbox');

type UndoEntry =
  | {
      kind: 'dismiss';
      principalId: string;
      createdAt: number;
      recordIds: string[];
      flowRetroUndoTokens?: string[];
      skillLearningSuggestionIds?: string[];
    }
  | {
      kind: 'mark_read';
      principalId: string;
      createdAt: number;
      previousCursors: Array<{
        entityKind: 'bot' | 'group';
        sessionId: string;
        previousLastReadAt?: number;
        previousPrincipalReadAt?: number;
      }>;
    }
  | {
      kind: 'reject_memory';
      principalId: string;
      createdAt: number;
      candidateIds: string[];
      projectProposalIds?: string[];
    };

function resolvePrincipalId(input: Data | undefined): string {
  const origin =
    input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
      ? (input.origin as Data)
      : undefined;
  const raw = typeof origin?.principalId === 'string' ? origin.principalId.trim() : '';
  return raw || OWNER_PRINCIPAL_ID;
}

export interface CreateUnifiedInboxOptions {
  store: Store;
  adapters?: InboxRuntimeAdapters;
  now?: () => number;
}

/**
 * Host-derived Unified Inbox aggregator with per-principal persistent dismissal ledger,
 * fingerprinted fault resurfacing, per-item atomic batch actions, and restart-safe diffing.
 */
export function createUnifiedInbox(options: CreateUnifiedInboxOptions): UnifiedInboxDomain {
  const { store } = options;
  const adapters = options.adapters ?? {};
  const now = options.now ?? Date.now;

  const sources = new Set<InboxSourceProvider>([...BUILTIN_INBOX_SOURCES, createProjectMemoryProposalInboxSource()]);
  const listeners = new Set<UnifiedInboxListener>();
  const undoEntries = new Map<string, UndoEntry>();

  let revision = 1;
  let lastNotifiedRevision = 1;
  let lastOwnerIds: Set<string> | null = null;
  let lastOwnerHash: string | null = null;

  function pruneExpiredUndo(nowMs: number): void {
    for (const [token, entry] of undoEntries) {
      if (nowMs - entry.createdAt > INBOX_UNDO_TTL_MS) {
        undoEntries.delete(token);
      }
    }
    while (undoEntries.size > INBOX_MAX_UNDO_ENTRIES) {
      const oldest = undoEntries.keys().next().value;
      if (!oldest) break;
      undoEntries.delete(oldest);
    }
  }

  function recordUndo(entry: UndoEntry): string {
    const nowMs = now();
    pruneExpiredUndo(nowMs);
    const token = `undo_${randomUUID()}`;
    undoEntries.set(token, entry);
    return token;
  }

  function buildContext(principalId: string, nowMs: number): InboxSourceContext {
    const botNames = new Map<string, string>();
    const activeBotIds = new Set<string>();
    for (const bot of store.list<Item & { name?: string; archived?: boolean }>(STORE_TABLES.bots)) {
      const name = typeof bot.name === 'string' && bot.name.trim() ? bot.name.trim() : bot.id;
      botNames.set(bot.id, name);
      if (!bot.archived) activeBotIds.add(bot.id);
    }

    const flowNames = new Map<string, string>();
    const activeFlowIds = new Set<string>();
    for (const flow of store.list<Item & { name?: string; archived?: boolean }>(STORE_TABLES.flows)) {
      const name = typeof flow.name === 'string' && flow.name.trim() ? flow.name.trim() : flow.id;
      flowNames.set(flow.id, name);
      if (!flow.archived) activeFlowIds.add(flow.id);
    }

    const groupNames = new Map<string, string>();
    const activeGroupIds = new Set<string>();
    for (const group of store.list<Item & { name?: string; archived?: boolean }>(STORE_TABLES.group_chats)) {
      const name = typeof group.name === 'string' && group.name.trim() ? group.name.trim() : group.id;
      groupNames.set(group.id, name);
      if (!group.archived) activeGroupIds.add(group.id);
    }

    return {
      store,
      principalId,
      nowMs,
      adapters,
      botNames,
      flowNames,
      groupNames,
      activeBotIds,
      activeFlowIds,
      activeGroupIds,
      browserHandoffProfiles: new Set<string>(),
    };
  }

  function collectRawItems(ctx: InboxSourceContext): {
    items: UnifiedInboxItem[];
    degradedSources: string[];
    degradedKinds: ReadonlySet<UnifiedInboxItemKind>;
    hasUnknownDegradedKinds: boolean;
  } {
    const deduped = new Map<string, UnifiedInboxItem>();
    const degradedSources: string[] = [];
    const degradedKinds = new Set<UnifiedInboxItemKind>();
    let hasUnknownDegradedKinds = false;

    for (const provider of sources) {
      const started = Date.now();
      try {
        const list = provider.collect(ctx);
        for (const item of list) {
          if (!item || typeof item.id !== 'string' || !item.id) continue;
          if (!deduped.has(item.id)) {
            deduped.set(item.id, item);
          }
        }
      } catch (error) {
        degradedSources.push(provider.name);
        if (provider.kinds && provider.kinds.length > 0) {
          for (const k of provider.kinds) degradedKinds.add(k);
        } else {
          hasUnknownDegradedKinds = true;
        }
        adapters.warn?.('Unified Inbox source failed', {
          source: provider.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const elapsedMs = Date.now() - started;
      if (elapsedMs > 50) {
        adapters.warn?.('Slow Unified Inbox source', { source: provider.name, elapsedMs });
      }
    }

    return { items: [...deduped.values()], degradedSources, degradedKinds, hasUnknownDegradedKinds };
  }

  function collectSnapshot(opts?: {
    principalId?: string;
    includeResolved?: boolean;
    limit?: number;
  }): UnifiedInboxSnapshot {
    const principalId = opts?.principalId || OWNER_PRINCIPAL_ID;
    const nowMs = now();
    const limit = Math.max(1, Math.min(500, opts?.limit ?? DEFAULT_INBOX_SNAPSHOT_LIMIT));
    const ctx = buildContext(principalId, nowMs);

    const { items: rawItems, degradedSources, degradedKinds, hasUnknownDegradedKinds } = collectRawItems(ctx);
    const liveById = new Map(rawItems.map((item) => [item.id, item]));

    // Load per-principal dismissal receipts and auto-prune expired or self-healed ones.
    // CRITICAL: Never prune `!live` receipts belonging to a transiently degraded source provider.
    const triageRows = queryInboxTriageRecords<InboxTriageRecord>(store, principalId);
    const dismissedByItemId = new Map<string, InboxTriageRecord>();
    const activeDismissals: InboxTriageRecord[] = [];
    const staleReceiptIds: string[] = [];

    for (const row of triageRows) {
      if (row.expiresAt <= nowMs) {
        staleReceiptIds.push(row.id);
        continue;
      }
      const live = liveById.get(row.itemId);
      if (!live) {
        if (hasUnknownDegradedKinds || degradedKinds.has(row.kind)) {
          // Preserve receipt while its source provider is transiently degraded.
          dismissedByItemId.set(row.itemId, row);
          activeDismissals.push(row);
          continue;
        }
        // Underlying fault has self-healed or resolved natively: prune so future recurrence resurfaces cleanly.
        staleReceiptIds.push(row.id);
        continue;
      }
      if (live.fingerprint !== row.fingerprint) {
        // Fault recurred with a new runId / errorCode / version: auto-resurface and prune old receipt.
        staleReceiptIds.push(row.id);
        continue;
      }
      dismissedByItemId.set(row.itemId, row);
      activeDismissals.push(row);
    }

    if (staleReceiptIds.length > 0) {
      try {
        store.transaction(() => {
          for (const staleId of staleReceiptIds) {
            store.remove(INBOX_TRIAGE_TABLE, staleId);
          }
        });
      } catch {
        // Ignore best-effort cleanup failure during read.
      }
    }

    const visible = rawItems.filter((item) => !dismissedByItemId.has(item.id));
    const sorted = sortUnifiedInboxItems(visible, nowMs);
    const truncated = sorted.length > limit;
    const boundedItems = truncated ? sorted.slice(0, limit) : sorted;

    const unreadConversations = collectUnreadConversations(ctx);
    const counts = computeUnifiedInboxCounts(sorted, unreadConversations);
    const resolved =
      opts?.includeResolved === false
        ? []
        : [
            ...collectResolvedHistory(ctx, activeDismissals, 100),
            ...collectResolvedProjectMemoryProposals(ctx).filter(
              (entry) => entry.resolvedAt >= nowMs - 7 * 24 * 60 * 60_000,
            ),
          ]
            .sort((a, b) => b.resolvedAt - a.resolvedAt || a.id.localeCompare(b.id))
            .slice(0, 100);

    return {
      schemaVersion: UNIFIED_INBOX_SCHEMA_VERSION,
      revision,
      generatedAt: nowMs,
      counts,
      items: boundedItems,
      unreadConversations,
      resolved,
      ...(degradedSources.length > 0 ? { degradedSources } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  function getCounts(principalId = OWNER_PRINCIPAL_ID): UnifiedInboxCounts {
    return collectSnapshot({ principalId, includeResolved: false }).counts;
  }

  function computeNonOwnerReadDigest(): string {
    const parts: string[] = [];
    const appendTable = (prefix: 'b' | 'g', table: string) => {
      for (const row of store.list<Item & { readByPrincipal?: Record<string, number> }>(table)) {
        const map = row.readByPrincipal;
        if (!map || typeof map !== 'object') continue;
        for (const [pid, ts] of Object.entries(map)) {
          if (pid === OWNER_PRINCIPAL_ID || typeof ts !== 'number') continue;
          parts.push(`${prefix}:${row.id}:${pid}=${ts}`);
        }
      }
    };
    appendTable('b', STORE_TABLES.bot_sessions);
    appendTable('g', STORE_TABLES.group_sessions);
    if (parts.length > 1) parts.sort();
    return parts.join('|');
  }

  function notifyChanged(): UnifiedInboxCounts {
    const snapshot = collectSnapshot({ principalId: OWNER_PRINCIPAL_ID, includeResolved: false });
    const currentIds = new Set(snapshot.items.map((item) => item.id));
    const fingerprintParts = snapshot.items.map((i) => `${i.id}@${i.fingerprint}`);
    const unreadParts = snapshot.unreadConversations.map((u) => `${u.id}@${u.lastMessageAt}`);
    const nonOwnerReadDigest = computeNonOwnerReadDigest();
    const hash = `${fingerprintParts.join('|')}#${unreadParts.join('|')}#${nonOwnerReadDigest}`;

    const isFirstPrime = lastOwnerIds === null;
    const prevIds = lastOwnerIds ?? new Set<string>();
    const changedIds: string[] = [];
    const removedIds: string[] = [];

    if (!isFirstPrime) {
      for (const item of snapshot.items) {
        if (!prevIds.has(item.id)) changedIds.push(item.id);
      }
      for (const oldId of prevIds) {
        if (!currentIds.has(oldId)) removedIds.push(oldId);
      }
    }

    const mutated = hash !== lastOwnerHash || revision !== lastNotifiedRevision;
    lastOwnerIds = currentIds;
    lastOwnerHash = hash;

    if (isFirstPrime) {
      // Restart-safe baseline: learn existing pending items without re-firing notifications.
      lastNotifiedRevision = revision;
      return snapshot.counts;
    }

    if (!mutated) return snapshot.counts;
    // Avoid double-bumping when a direct `inbox.*` write already incremented `revision`.
    if (revision === lastNotifiedRevision) {
      revision += 1;
    }
    lastNotifiedRevision = revision;

    for (const item of snapshot.items) {
      if (!prevIds.has(item.id)) {
        for (const listener of listeners) {
          try {
            listener.onItemAdded?.(item);
          } catch (err) {
            inboxLog.warn('Unified inbox onItemAdded listener failed', {
              itemId: item.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
    for (const removedId of removedIds) {
      for (const listener of listeners) {
        try {
          listener.onItemSettled?.(removedId);
        } catch (err) {
          inboxLog.warn('Unified inbox onItemSettled listener failed', {
            itemId: removedId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
    const event = {
      revision,
      counts: snapshot.counts,
      changedIds,
      removedIds,
    };
    for (const listener of listeners) {
      try {
        listener.onChanged?.(event);
      } catch (err) {
        inboxLog.warn('Unified inbox onChanged listener failed', {
          revision,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return snapshot.counts;
  }

  function dismissItems(
    principalId: string,
    itemIds: readonly string[],
    origin?: Data,
  ): InboxDismissResponse | Promise<InboxDismissResponse> {
    const nowMs = now();
    const ctx = buildContext(principalId, nowMs);
    const { items: liveItems } = collectRawItems(ctx);
    const liveMap = new Map(liveItems.map((i) => [i.id, i]));

    const dismissedIds: string[] = [];
    const skippedIds: string[] = [];
    const writtenRecordIds: string[] = [];
    const flowOptTargets: UnifiedInboxItem[] = [];
    const skillSugTargets: UnifiedInboxItem[] = [];

    for (const itemId of itemIds) {
      let live = liveMap.get(itemId);
      // Fallback: allow dismissing a failed BOT session error card even if the run was
      // excluded from active inbox feeds (e.g. archived session or non-chat trigger),
      // so closing the inline error card always persists across switches and restarts.
      if (!live && itemId.startsWith('failed_bot_turn:')) {
        const targetSessionId = itemId.slice('failed_bot_turn:'.length).trim();
        if (targetSessionId) {
          let latestSessionRun: Run | undefined;
          for (const run of queryRecentRunsBySession(store, targetSessionId, 8)) {
            if (run.request.executor.kind !== 'bot' || run.request.target.sessionId !== targetSessionId) continue;
            if (
              !latestSessionRun ||
              run.createdAt > latestSessionRun.createdAt ||
              (run.createdAt === latestSessionRun.createdAt && run.id > latestSessionRun.id)
            ) {
              latestSessionRun = run;
            }
          }
          if (
            latestSessionRun &&
            (latestSessionRun.status === 'failed' ||
              latestSessionRun.status === 'interrupted' ||
              latestSessionRun.status === 'partial')
          ) {
            const botId = latestSessionRun.request.executor.id;
            const at =
              typeof latestSessionRun.endedAt === 'number' ? latestSessionRun.endedAt : latestSessionRun.createdAt;
            const summary = formatInboxRunFailureText(latestSessionRun, `Run ${latestSessionRun.status}`);
            live = {
              id: itemId,
              kind: 'failed_bot_turn',
              group: 'fix',
              ref: targetSessionId,
              createdAt: latestSessionRun.createdAt,
              updatedAt: at,
              fingerprint: `run:${latestSessionRun.id}:${latestSessionRun.status}`,
              availability: 'all',
              blocking: false,
              batchActions: ['dismiss'],
              entity: {
                kind: 'bot',
                id: botId,
                name: ctx.botNames.get(botId) ?? botId,
                sessionId: targetSessionId,
                runId: latestSessionRun.id,
              },
              title: summary,
              summary,
              payload: {
                runId: latestSessionRun.id,
                botId,
                sessionId: targetSessionId,
                status: latestSessionRun.status,
                error: latestSessionRun.error,
              },
            };
          }
        }
      }
      // Blocking `decide` items cannot be silently dismissed — except `switch_offer` which users can explicitly decline.
      if (!live || (live.group === 'decide' && live.kind !== 'switch_offer')) {
        skippedIds.push(itemId);
        continue;
      }
      if (adapters.authorize && !adapters.authorize.canReadItem(principalId, live)) {
        skippedIds.push(itemId);
        continue;
      }
      if (live.kind === 'flow_optimization' && adapters.invokeAction) {
        if (adapters.authorize && !adapters.authorize.canActOnItem(principalId, 'dismiss', live)) {
          skippedIds.push(itemId);
          continue;
        }
        flowOptTargets.push(live);
        continue;
      }
      if (live.kind === 'skill_learning_suggestion' && adapters.invokeAction) {
        if (adapters.authorize && !adapters.authorize.canActOnItem(principalId, 'dismiss', live)) {
          skippedIds.push(itemId);
          continue;
        }
        skillSugTargets.push(live);
        continue;
      }
      const docId = triageDocId(principalId, itemId);
      const existing = store.get<InboxTriageRecord>(INBOX_TRIAGE_TABLE, docId);
      const resolvedKindLabelKey = resolveInboxItemKindLabelKey(live);
      store.put<InboxTriageRecord>(INBOX_TRIAGE_TABLE, {
        id: docId,
        version: (existing?.version ?? 0) + 1,
        principalId,
        itemId,
        kind: live.kind,
        ...(resolvedKindLabelKey !== `inbox.kind.${live.kind}` ? { kindLabelKey: resolvedKindLabelKey } : {}),
        disposition: 'dismissed',
        fingerprint: live.fingerprint,
        title: live.title,
        summary: live.summary,
        entity: live.entity,
        updatedAt: nowMs,
        expiresAt: nowMs + INBOX_TRIAGE_RETENTION_MS,
      });
      dismissedIds.push(itemId);
      writtenRecordIds.push(docId);
    }

    const finalize = (flowRetroUndoTokens: string[], skillLearningSuggestionIds: string[]): InboxDismissResponse => {
      const undoToken =
        writtenRecordIds.length > 0 || flowRetroUndoTokens.length > 0 || skillLearningSuggestionIds.length > 0
          ? recordUndo({
              kind: 'dismiss',
              principalId,
              createdAt: nowMs,
              recordIds: writtenRecordIds,
              ...(flowRetroUndoTokens.length > 0 ? { flowRetroUndoTokens } : {}),
              ...(skillLearningSuggestionIds.length > 0 ? { skillLearningSuggestionIds } : {}),
            })
          : undefined;
      if (dismissedIds.length > 0) revision += 1;
      return { dismissedIds, skippedIds, ...(undoToken ? { undoToken } : {}) };
    };

    if (flowOptTargets.length === 0 && skillSugTargets.length === 0) {
      return finalize([], []);
    }

    return (async () => {
      const flowRetroUndoTokens: string[] = [];
      const skillLearningSuggestionIds: string[] = [];
      for (const live of flowOptTargets) {
        try {
          const suggestionId = typeof live.payload.suggestionId === 'string' ? live.payload.suggestionId : live.ref;
          const res = (await adapters.invokeAction!('flows.retrospective.dismiss', {
            suggestionId,
            ...(origin ? { origin } : {}),
          })) as { undoToken?: string } | undefined;
          if (typeof res?.undoToken === 'string' && res.undoToken) {
            flowRetroUndoTokens.push(res.undoToken);
          }
          dismissedIds.push(live.id);
        } catch {
          skippedIds.push(live.id);
        }
      }
      for (const live of skillSugTargets) {
        try {
          const id = typeof live.payload.suggestionId === 'string' ? live.payload.suggestionId : live.ref;
          await adapters.invokeAction!('skills.suggestions.dismiss', {
            id,
            ...(origin ? { origin } : {}),
          });
          skillLearningSuggestionIds.push(id);
          dismissedIds.push(live.id);
        } catch {
          skippedIds.push(live.id);
        }
      }
      return finalize(flowRetroUndoTokens, skillLearningSuggestionIds);
    })();
  }

  function markSessionsRead(
    principalId: string,
    targets: ReadonlyArray<{ entityKind: 'bot' | 'group'; sessionId: string }>,
  ): { markedCount: number; undoToken?: string } {
    const nowMs = now();
    const isOwner = principalId === OWNER_PRINCIPAL_ID;
    const previousCursors: Extract<UndoEntry, { kind: 'mark_read' }>['previousCursors'] = [];

    for (const target of targets) {
      if (target.entityKind === 'bot') {
        const sess = store.get<
          Item & {
            lastReadAt?: number;
            readByPrincipal?: Record<string, number>;
            lastAssistantMessageAt?: number;
            version?: number;
          }
        >(STORE_TABLES.bot_sessions, target.sessionId);
        if (!sess) continue;
        const watermark = Math.max(nowMs, sess.lastAssistantMessageAt ?? 0);
        previousCursors.push({
          entityKind: 'bot',
          sessionId: sess.id,
          previousLastReadAt: sess.lastReadAt,
          previousPrincipalReadAt: sess.readByPrincipal?.[principalId],
        });
        const readByPrincipal = { ...(sess.readByPrincipal ?? {}), [principalId]: watermark };
        store.put(STORE_TABLES.bot_sessions, {
          ...sess,
          ...(isOwner ? { lastReadAt: Math.max(sess.lastReadAt ?? 0, watermark) } : {}),
          readByPrincipal,
          version: (sess.version ?? 0) + 1,
        });
      } else {
        const sess = store.get<
          Item & {
            lastReadAt?: number;
            readByPrincipal?: Record<string, number>;
            lastBotMessageAt?: number;
            version?: number;
          }
        >(STORE_TABLES.group_sessions, target.sessionId);
        if (!sess) continue;
        const watermark = Math.max(nowMs, sess.lastBotMessageAt ?? 0);
        previousCursors.push({
          entityKind: 'group',
          sessionId: sess.id,
          previousLastReadAt: sess.lastReadAt,
          previousPrincipalReadAt: sess.readByPrincipal?.[principalId],
        });
        const readByPrincipal = { ...(sess.readByPrincipal ?? {}), [principalId]: watermark };
        store.put(STORE_TABLES.group_sessions, {
          ...sess,
          ...(isOwner ? { lastReadAt: Math.max(sess.lastReadAt ?? 0, watermark) } : {}),
          readByPrincipal,
          version: (sess.version ?? 0) + 1,
        });
      }
    }

    const undoToken =
      previousCursors.length > 0
        ? recordUndo({
            kind: 'mark_read',
            principalId,
            createdAt: nowMs,
            previousCursors,
          })
        : undefined;

    if (previousCursors.length > 0) revision += 1;
    return { markedCount: previousCursors.length, ...(undoToken ? { undoToken } : {}) };
  }

  async function executeBatchAction(
    principalId: string,
    action: InboxBatchActionType,
    targets: readonly InboxBatchTarget[],
    origin: Data | undefined,
  ): Promise<InboxBatchActionResponse> {
    const nowMs = now();
    const ctx = buildContext(principalId, nowMs);
    const { items: liveItems } = collectRawItems(ctx);
    const liveMap = new Map(liveItems.map((i) => [i.id, i]));

    const results: InboxBatchItemResult[] = [];
    let appliedCount = 0;
    let failedCount = 0;
    let retryDispatched = 0;
    const dismissedRecordIds: string[] = [];
    const flowRetroUndoTokens: string[] = [];
    const dismissedSkillSuggestionIds: string[] = [];
    const rejectedCandidateIds: string[] = [];
    const rejectedProjectProposalIds: string[] = [];
    const readTargets: Array<{ entityKind: 'bot' | 'group'; sessionId: string }> = [];
    const retryRunIds: string[] = [];

    for (const target of targets) {
      const itemId = typeof target.itemId === 'string' ? target.itemId.trim() : '';
      if (!itemId) {
        results.push({ itemId: '', ok: false, status: 'failed', errorCode: 'INVALID_INPUT' });
        failedCount += 1;
        continue;
      }

      if (action === 'mark_read') {
        const parts = itemId.split(':');
        if (parts[0] === 'unread' && (parts[1] === 'bot' || parts[1] === 'group') && parts[2] && parts[3]) {
          const entityKind = parts[1];
          const entityId = parts[2];
          const sessionId = parts.slice(3).join(':');
          if (
            adapters.authorize &&
            !adapters.authorize.canAccessUnreadSession(principalId, entityKind, entityId, sessionId)
          ) {
            results.push({ itemId, ok: false, status: 'failed', errorCode: 'ACL_FORBIDDEN' });
            failedCount += 1;
            continue;
          }
          readTargets.push({ entityKind, sessionId });
          results.push({ itemId, ok: true, status: 'applied' });
          appliedCount += 1;
        } else {
          results.push({ itemId, ok: false, status: 'skipped', errorCode: 'INVALID_UNREAD_ID' });
          failedCount += 1;
        }
        continue;
      }

      const live = liveMap.get(itemId);
      if (!live) {
        results.push({ itemId, ok: true, status: 'already_settled' });
        continue;
      }

      // Strict D2-A safety boundary: NEVER allow batch actions on blocking `decide` items.
      if (live.group === 'decide') {
        results.push({ itemId, ok: false, status: 'failed', errorCode: 'BATCH_ACTION_FORBIDDEN' });
        failedCount += 1;
        continue;
      }

      if (!live.batchActions.includes(action)) {
        results.push({ itemId, ok: false, status: 'failed', errorCode: 'BATCH_ACTION_FORBIDDEN' });
        failedCount += 1;
        continue;
      }

      // Strict M18 per-principal authorization before touching any underlying domain mutation.
      if (adapters.authorize && !adapters.authorize.canActOnItem(principalId, action, live)) {
        results.push({ itemId, ok: false, status: 'failed', errorCode: 'ACL_FORBIDDEN' });
        failedCount += 1;
        continue;
      }

      try {
        if (action === 'dismiss') {
          if (live.kind === 'flow_optimization' && adapters.invokeAction) {
            const suggestionId = typeof live.payload.suggestionId === 'string' ? live.payload.suggestionId : live.ref;
            const res = (await adapters.invokeAction('flows.retrospective.dismiss', {
              suggestionId,
              ...(origin ? { origin } : {}),
            })) as { undoToken?: string } | undefined;
            if (typeof res?.undoToken === 'string' && res.undoToken) {
              flowRetroUndoTokens.push(res.undoToken);
            }
            results.push({ itemId, ok: true, status: 'applied' });
            appliedCount += 1;
            continue;
          }
          if (live.kind === 'skill_learning_suggestion' && adapters.invokeAction) {
            const id = typeof live.payload.suggestionId === 'string' ? live.payload.suggestionId : live.ref;
            await adapters.invokeAction('skills.suggestions.dismiss', {
              id,
              ...(origin ? { origin } : {}),
            });
            dismissedSkillSuggestionIds.push(id);
            results.push({ itemId, ok: true, status: 'applied' });
            appliedCount += 1;
            continue;
          }
          const docId = triageDocId(principalId, itemId);
          const existing = store.get<InboxTriageRecord>(INBOX_TRIAGE_TABLE, docId);
          const resolvedKindLabelKey = resolveInboxItemKindLabelKey(live);
          store.put<InboxTriageRecord>(INBOX_TRIAGE_TABLE, {
            id: docId,
            version: (existing?.version ?? 0) + 1,
            principalId,
            itemId,
            kind: live.kind,
            ...(resolvedKindLabelKey !== `inbox.kind.${live.kind}` ? { kindLabelKey: resolvedKindLabelKey } : {}),
            disposition: 'dismissed',
            fingerprint: live.fingerprint,
            title: live.title,
            summary: live.summary,
            entity: live.entity,
            updatedAt: nowMs,
            expiresAt: nowMs + INBOX_TRIAGE_RETENTION_MS,
          });
          dismissedRecordIds.push(docId);
          results.push({ itemId, ok: true, status: 'applied' });
          appliedCount += 1;
        } else if (action === 'apply_memory' || action === 'reject_memory') {
          await dispatchInboxMemoryBatchItem({
            action,
            live,
            target,
            origin,
            invokeAction: adapters.invokeAction,
            rejectedCandidateIds,
            rejectedProjectProposalIds,
          });
          results.push({ itemId, ok: true, status: 'applied' });
          appliedCount += 1;
        } else if (action === 'retry_run') {
          if (retryDispatched >= MAX_BATCH_RETRY_RUNS) {
            results.push({ itemId, ok: false, status: 'skipped', errorCode: 'BATCH_CONCURRENCY_CAPPED' });
            failedCount += 1;
            continue;
          }
          if (!adapters.invokeAction) throw new HostError('ACTION_UNSUPPORTED');
          let retryRunId: string | undefined;
          if (live.kind === 'failed_bot_turn') {
            const retried =
              live.entity.kind === 'group'
                ? ((await adapters.invokeAction('groupChats.retry', {
                    runId: live.payload.runId,
                    requestId: `inbox-retry-${randomUUID()}`,
                    ...(origin ? { origin } : {}),
                  })) as { runId?: unknown; id?: unknown } | undefined)
                : ((await adapters.invokeAction('conversations.retry', {
                    botId: live.payload.botId,
                    sessionId: live.payload.sessionId,
                    runId: live.payload.runId,
                    requestId: `inbox-retry-${randomUUID()}`,
                    ...(origin ? { origin } : {}),
                  })) as { runId?: unknown; id?: unknown } | undefined);
            retryRunId =
              typeof retried?.runId === 'string' && retried.runId.trim()
                ? retried.runId.trim()
                : typeof retried?.id === 'string' && retried.id.trim()
                  ? retried.id.trim()
                  : undefined;
          } else if (live.kind === 'failed_flow_run') {
            const retried = (await adapters.invokeAction('flows.rerun', {
              runId: live.payload.runId,
              reuseInput: true,
              requestId: `inbox-rerun-${randomUUID()}`,
              ...(origin ? { origin } : {}),
            })) as { runId?: unknown; id?: unknown } | undefined;
            retryRunId =
              typeof retried?.runId === 'string' && retried.runId.trim()
                ? retried.runId.trim()
                : typeof retried?.id === 'string' && retried.id.trim()
                  ? retried.id.trim()
                  : undefined;
          }
          retryDispatched += 1;
          if (retryRunId) retryRunIds.push(retryRunId);
          results.push({ itemId, ok: true, status: 'applied', ...(retryRunId ? { runId: retryRunId } : {}) });
          appliedCount += 1;
        } else if (action === 'close_follow_up') {
          if (!adapters.invokeAction) throw new HostError('ACTION_UNSUPPORTED');
          const fu = live.payload.followUp as { id?: string; botId?: string; version?: number } | undefined;
          await adapters.invokeAction('followUps.close', {
            botId: fu?.botId,
            id: fu?.id,
            expectedVersion: target.expectedVersion ?? fu?.version,
            ...(origin ? { origin } : {}),
          });
          results.push({ itemId, ok: true, status: 'applied' });
          appliedCount += 1;
        } else if (action === 'dismiss_proactive') {
          if (!adapters.invokeAction) throw new HostError('ACTION_UNSUPPORTED');
          await adapters.invokeAction('proactive.feedbackAction', {
            botId: live.payload.botId,
            sessionId: live.payload.sessionId,
            messageId: live.payload.messageId,
            blockId: live.payload.blockId,
            action: 'dismiss',
            ...(origin ? { origin } : {}),
          });
          results.push({ itemId, ok: true, status: 'applied' });
          appliedCount += 1;
        }
      } catch (error) {
        const code = error instanceof HostError ? error.code : 'APPLICATION_ERROR';
        if (code === 'VERSION_CONFLICT' || code === 'FOLLOW_UP_RESOLVED' || code === 'ATTENTION_INACTIVE') {
          results.push({ itemId, ok: true, status: 'already_settled', errorCode: code });
        } else {
          results.push({ itemId, ok: false, status: 'failed', errorCode: code });
          failedCount += 1;
        }
      }
    }

    let undoToken: string | undefined;
    if (readTargets.length > 0) {
      const readRes = markSessionsRead(principalId, readTargets);
      undoToken = readRes.undoToken;
    } else if (
      dismissedRecordIds.length > 0 ||
      flowRetroUndoTokens.length > 0 ||
      dismissedSkillSuggestionIds.length > 0
    ) {
      undoToken = recordUndo({
        kind: 'dismiss',
        principalId,
        createdAt: nowMs,
        recordIds: dismissedRecordIds,
        ...(flowRetroUndoTokens.length > 0 ? { flowRetroUndoTokens } : {}),
        ...(dismissedSkillSuggestionIds.length > 0 ? { skillLearningSuggestionIds: dismissedSkillSuggestionIds } : {}),
      });
    } else if (rejectedCandidateIds.length > 0 || rejectedProjectProposalIds.length > 0) {
      undoToken = recordUndo({
        kind: 'reject_memory',
        principalId,
        createdAt: nowMs,
        candidateIds: rejectedCandidateIds,
        ...(rejectedProjectProposalIds.length > 0 ? { projectProposalIds: rejectedProjectProposalIds } : {}),
      });
    }

    if (appliedCount > 0) revision += 1;
    return {
      action,
      results,
      appliedCount,
      failedCount,
      ...(undoToken ? { undoToken } : {}),
      ...(retryRunIds.length > 0 ? { retryRunIds } : {}),
    };
  }

  const handlers: Handlers = {
    'inbox.snapshot': (input) => {
      const principalId = resolvePrincipalId(input);
      const includeResolved = input?.includeResolved !== false;
      const limit = typeof input?.limit === 'number' && Number.isFinite(input.limit) ? input.limit : undefined;
      return collectSnapshot({ principalId, includeResolved, limit });
    },
    'inbox.dismiss': (input) => {
      const principalId = resolvePrincipalId(input);
      const rawIds = Array.isArray(input?.itemIds)
        ? input.itemIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : typeof input?.itemId === 'string' && input.itemId.trim()
          ? [input.itemId.trim()]
          : [];
      if (rawIds.length === 0) throw new HostError('INVALID_INPUT');
      const origin =
        input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return dismissItems(principalId, rawIds, origin);
    },
    'inbox.undismiss': (input) => {
      const principalId = resolvePrincipalId(input);
      const rawIds = Array.isArray(input?.itemIds)
        ? input.itemIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : typeof input?.itemId === 'string' && input.itemId.trim()
          ? [input.itemId.trim()]
          : [];
      if (rawIds.length === 0) throw new HostError('INVALID_INPUT');
      let restoredCount = 0;
      for (const itemId of rawIds) {
        const docId = triageDocId(principalId, itemId);
        if (store.get<InboxTriageRecord>(INBOX_TRIAGE_TABLE, docId)) {
          store.remove(INBOX_TRIAGE_TABLE, docId);
          restoredCount += 1;
        }
      }
      if (restoredCount > 0) revision += 1;
      return { restoredCount };
    },
    'inbox.batchAction': async (input) => {
      const principalId = resolvePrincipalId(input);
      const action = input?.action as InboxBatchActionType;
      const validActions = new Set<InboxBatchActionType>([
        'dismiss',
        'retry_run',
        'apply_memory',
        'reject_memory',
        'close_follow_up',
        'dismiss_proactive',
        'mark_read',
      ]);
      if (!validActions.has(action) || !Array.isArray(input?.targets) || input.targets.length === 0) {
        throw new HostError('INVALID_INPUT');
      }
      const targets = (input.targets as InboxBatchTarget[]).slice(0, 100);
      const origin =
        input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return await executeBatchAction(principalId, action, targets, origin);
    },
    'inbox.markAllRead': (input): InboxMarkAllReadResponse => {
      const principalId = resolvePrincipalId(input);
      const scope = input?.scope === 'bots' || input?.scope === 'groups' ? input.scope : 'all';
      const ctx = buildContext(principalId, now());
      const unread = collectUnreadConversations(ctx).filter((entry) => {
        if (scope === 'bots' && entry.entityKind !== 'bot') return false;
        if (scope === 'groups' && entry.entityKind !== 'group') return false;
        if (
          adapters.authorize &&
          !adapters.authorize.canAccessUnreadSession(principalId, entry.entityKind, entry.entityId, entry.sessionId)
        ) {
          return false;
        }
        return true;
      });
      if (unread.length === 0) return { markedCount: 0 };
      return markSessionsRead(
        principalId,
        unread.map((u) => ({ entityKind: u.entityKind, sessionId: u.sessionId })),
      );
    },
    'runs.respondSwitchOffer': async (input) => {
      const principalId = resolvePrincipalId(input);
      const runId = typeof input?.runId === 'string' ? input.runId.trim() : '';
      const accept = input?.accept;
      if (!runId || typeof accept !== 'boolean') throw new HostError('INVALID_INPUT');
      const run = store.get<Run>(STORE_TABLES.runs, runId);
      if (!run || !run.switchOffer || run.needsVerification) {
        throw new HostError('RUN_NOT_FOUND');
      }
      const offerItemId = makeInboxItemId('switch_offer', run.id);
      if (!accept) {
        return dismissItems(principalId, [offerItemId]);
      }
      if (!adapters.invokeAction) throw new HostError('ACTION_UNSUPPORTED');
      const origin =
        input?.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const reqId =
        typeof input?.requestId === 'string' && input.requestId.trim()
          ? input.requestId.trim()
          : `switch-${randomUUID()}`;
      const rawCandidateIndex = input?.candidateIndex;
      let candidate = run.switchOffer.candidate;
      if (rawCandidateIndex !== undefined) {
        if (typeof rawCandidateIndex !== 'number' || !Number.isInteger(rawCandidateIndex) || rawCandidateIndex < 0) {
          throw new HostError('INVALID_INPUT');
        }
        if (rawCandidateIndex > 0) {
          const alt = run.switchOffer.alternatives?.[rawCandidateIndex - 1];
          if (!alt) throw new HostError('INVALID_INPUT');
          candidate = alt;
        }
      }
      const trigger = run.request.trigger;
      if (trigger === 'schedule' || trigger === 'schedule_trial') {
        const scheduleId =
          typeof run.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId.trim() : '';
        if (!scheduleId) throw new HostError('RUN_NOT_RETRYABLE');
        const rule = store.get<Item & { version?: number; deleted?: boolean }>(STORE_TABLES.schedules, scheduleId);
        if (!rule || rule.deleted || typeof rule.version !== 'number') {
          throw new HostError('SCHEDULE_NOT_FOUND');
        }
        return await adapters.invokeAction('schedules.runNow', {
          id: scheduleId,
          requestId: reqId,
          expectedVersion: rule.version,
          modelOverride: candidate.selection,
          ...(origin ? { origin } : {}),
        });
      }
      if (run.request.executor.kind === 'bot') {
        if (trigger !== 'bot_message') throw new HostError('RUN_NOT_RETRYABLE');
        return await adapters.invokeAction('conversations.retry', {
          botId: run.request.executor.id,
          runId: run.id,
          requestId: reqId,
          modelOverride: candidate.selection,
          ...(origin ? { origin } : {}),
        });
      }
      return await adapters.invokeAction('flows.start', {
        flowId: run.request.executor.id,
        requestId: reqId,
        input: run.request.input ?? {},
        modelOverride: candidate.selection,
        ...(origin ? { origin } : {}),
      });
    },
    'inbox.undo': (input): InboxUndoResponse | Promise<InboxUndoResponse> => {
      const principalId = resolvePrincipalId(input);
      const token = typeof input?.undoToken === 'string' ? input.undoToken.trim() : '';
      if (!token) throw new HostError('INVALID_INPUT');
      pruneExpiredUndo(now());
      const entry = undoEntries.get(token);
      if (!entry || entry.principalId !== principalId) {
        return { restoredCount: 0, kind: 'unknown' };
      }
      undoEntries.delete(token);

      if (entry.kind === 'dismiss') {
        let restoredCount = 0;
        for (const docId of entry.recordIds) {
          if (store.get<InboxTriageRecord>(INBOX_TRIAGE_TABLE, docId)) {
            store.remove(INBOX_TRIAGE_TABLE, docId);
            restoredCount += 1;
          }
        }
        for (const sugId of entry.skillLearningSuggestionIds ?? []) {
          const sug = store.get<Item & { status?: string; version?: number; updatedAt?: number }>(
            STORE_TABLES.skill_learning_suggestions,
            sugId,
          );
          if (sug && sug.status === 'dismissed') {
            store.put(STORE_TABLES.skill_learning_suggestions, {
              ...sug,
              status: 'pending',
              version: (sug.version ?? 0) + 1,
              updatedAt: now(),
            });
            restoredCount += 1;
          }
        }
        const retroTokens = entry.flowRetroUndoTokens ?? [];
        if (retroTokens.length > 0 && adapters.invokeAction) {
          return (async () => {
            for (const retroToken of retroTokens) {
              try {
                await adapters.invokeAction!('flows.retrospective.undo', { undoToken: retroToken });
                restoredCount += 1;
              } catch (err) {
                inboxLog.warn('Flow retrospective undo skipped or failed during inbox undo', {
                  error: err instanceof Error ? err.message : String(err),
                });
              }
            }
            if (restoredCount > 0) revision += 1;
            return { restoredCount, kind: 'dismiss' as const };
          })();
        }
        if (restoredCount > 0) revision += 1;
        return { restoredCount, kind: 'dismiss' };
      }

      if (entry.kind === 'mark_read') {
        let restoredCount = 0;
        const isOwner = principalId === OWNER_PRINCIPAL_ID;
        for (const prev of entry.previousCursors) {
          const table = prev.entityKind === 'bot' ? 'bot_sessions' : 'group_sessions';
          const sess = store.get<
            Item & {
              lastReadAt?: number;
              readByPrincipal?: Record<string, number>;
              version?: number;
            }
          >(table, prev.sessionId);
          if (!sess) continue;
          const nextMap = { ...(sess.readByPrincipal ?? {}) };
          if (prev.previousPrincipalReadAt === undefined) delete nextMap[principalId];
          else nextMap[principalId] = prev.previousPrincipalReadAt;
          const nextRow: Record<string, unknown> = {
            ...sess,
            readByPrincipal: nextMap,
            version: (sess.version ?? 0) + 1,
          };
          if (isOwner) {
            if (prev.previousLastReadAt === undefined) delete nextRow.lastReadAt;
            else nextRow.lastReadAt = prev.previousLastReadAt;
          }
          store.put(table, nextRow as Item);
          restoredCount += 1;
        }
        if (restoredCount > 0) revision += 1;
        return { restoredCount, kind: 'mark_read' };
      }

      if (entry.kind === 'reject_memory') {
        const restoredCount = restoreRejectedMemoryInboxUndo(store, entry.candidateIds, entry.projectProposalIds);
        if (restoredCount > 0) revision += 1;
        return { restoredCount, kind: 'reject_memory' };
      }

      return { restoredCount: 0, kind: 'unknown' };
    },
  };

  return {
    handlers,
    registerSource(provider) {
      sources.add(provider);
      return () => {
        sources.delete(provider);
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    collectSnapshot,
    getCounts,
    notifyChanged,
    registerProjectProposalRejectUndo(proposalId: string, principalId: string = OWNER_PRINCIPAL_ID): string {
      return recordUndo({
        kind: 'reject_memory',
        principalId,
        createdAt: now(),
        candidateIds: [],
        projectProposalIds: [proposalId],
      });
    },
  };
}
