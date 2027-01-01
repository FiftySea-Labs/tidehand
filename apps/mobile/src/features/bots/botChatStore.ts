import type { StructuredContextRef } from '@tidehand/composer-kit';
import {
  RemoteProtocolError,
  ACTIVE_RUN_STATUSES,
  isTerminalRunStatus,
  MOBILE_CONTEXT_CAPABILITY,
  type MessageCardActionMeta,
  type MobileClientContext,
  type RemoteRpcClient,
  type SteerFallbackReason,
} from '@tidehand/remote-protocol';
import { normalizeOpenBotResponse, type RawOpenBotPayload } from './bot-chat-helpers';
import {
  applyAuthoritativeRunSnapshot,
  asMobileRunErrorDetail,
  cloneActiveRunStream,
  isUncertainDeliveryError,
  normalizeConversationSearchHits,
  normalizeMobileChatMessages,
  normalizeMobileFailedRunSummary,
  resolveMobileInternalRouteHref,
  settleStaleStreamingRows,
  stripOuterInlineMarkdown,
} from './botChatSnapshotHelpers';
import type {
  MobileActiveRunStream,
  MobileBotSummary,
  MobileChatMessage,
  MobileConversationItem,
  MobileFailedRunSummary,
  MobileHydratedActiveRun,
  MobileModelCatalog,
  MobileModelPickerPrefs,
} from './botChatTypes';
import { normalizeSteerDeliveryResult, type NormalizedSteerDelivery } from './durableOutbox';
import { parseInlineSpans, type InlineMarkdownSpan } from './inlineMarkdownSpans';
import { normalizeActiveBotRuns } from './normalizeActiveBotRuns';
import { normalizeMobileChatMessage, normalizeMobileCompactionMeta } from './normalizeMobileChatMessage';
import { parseRichBlocks, type RichContentBlock, type RichListItem } from './richMarkdownBlocks';
import { applyRunEventToStream as reduceRunEventToStream, mergeHydratedActiveRunStream } from './run-event-reducer';
import type { MobileAsyncBotTask } from './subagentStepMeta';

export * from './botChatTypes';
export {
  isUncertainDeliveryError,
  normalizeActiveBotRuns,
  normalizeConversationSearchHits,
  normalizeMobileChatMessage,
  normalizeMobileChatMessages,
  normalizeMobileCompactionMeta,
  normalizeMobileFailedRunSummary,
  parseInlineSpans,
  parseRichBlocks,
  resolveMobileInternalRouteHref,
  settleStaleStreamingRows,
  stripOuterInlineMarkdown,
  type InlineMarkdownSpan,
  type MobileAsyncBotTask,
  type RichContentBlock,
  type RichListItem,
};

const ACTIVE_BOT_RUN_STATUSES: ReadonlySet<string> = ACTIVE_RUN_STATUSES;
const MAX_STEER_OUTBOX_ENTRIES = 64;

/**
 * Deterministic idempotent BOT conversation controller for Mobile (M09).
 *
 * Guarantees:
 * - Reuses the exact same `requestId` across weak-network retries (`AC-M09-4`);
 * - Accumulates `run.delta` / `run.step` / `run.settled` in seq order;
 * - Supports live `steerCapability` probe, `steerActive`, `promoteQueuedToSteer`
 *   with explicit `steered` vs `queued` feedback, and 60s `lockQueuedEdit` lock;
 * - Sends `runs.cancel` over the high-priority `control` lane.
 */
export function createBotChatController(
  client: RemoteRpcClient,
  makeId: () => string = () => `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
) {
  const outbox = new Map<
    string,
    {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      contextRefs?: StructuredContextRef[];
      cardAction?: MessageCardActionMeta;
      voiceDictation?: true;
      requestId: string;
    }
  >();
  const editOutbox = new Map<string, string>();
  const steerOutbox = new Map<string, string>();
  const activeRuns = new Map<string, MobileActiveRunStream>();
  const inFlightCatchUps = new Map<string, Promise<MobileActiveRunStream | undefined>>();
  const listeners = new Set<(caughtUpRunId?: string) => void>();

  const emit = (caughtUpRunId?: string) => {
    for (const fn of listeners) fn(caughtUpRunId);
  };

  function applyRunEventToStream(
    current: MobileActiveRunStream,
    seq: number,
    type: string,
    payload: Record<string, unknown>,
    options?: { isCatchUpReplay?: boolean },
  ): void {
    reduceRunEventToStream(current, seq, type, payload, asMobileRunErrorDetail, options);
  }

  async function catchUpRunInternal(runId: string): Promise<MobileActiveRunStream | undefined> {
    const existingPromise = inFlightCatchUps.get(runId);
    if (existingPromise) return existingPromise;
    const task = (async () => {
      const initial = activeRuns.get(runId);
      let cursor = initial?.lastSeq ?? 0;
      await client.subscribe([`run:${runId}`]).catch(() => {
        // Best-effort topic subscription before catch-up replay.
      });

      const latest = activeRuns.get(runId);
      let current: MobileActiveRunStream = latest
        ? cloneActiveRunStream(latest)
        : {
            runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: cursor,
          };

      const PAGE_LIMIT = 500;
      const MAX_PAGES = 4;

      for (let page = 0; page < MAX_PAGES; page++) {
        const events = await client.invoke<Array<{ seq?: number; type?: string; payload?: Record<string, unknown> }>>(
          'runs.events',
          { runId, afterSeq: cursor, limit: PAGE_LIMIT },
        );
        if (!Array.isArray(events) || events.length === 0) break;
        let maxSeqInPage = cursor;
        for (const item of events) {
          const seq = typeof item.seq === 'number' ? item.seq : 0;
          if (seq > maxSeqInPage) maxSeqInPage = seq;
          if (seq > 0 && seq <= current.lastSeq) continue;
          applyRunEventToStream(current, seq, item.type ?? '', item.payload ?? {}, { isCatchUpReplay: true });
        }
        if (isTerminalRunStatus(current.status)) break;
        if (events.length < PAGE_LIMIT || maxSeqInPage <= cursor) break;
        cursor = maxSeqInPage;
      }

      // Whenever the event catch-up finishes without seeing a terminal event (e.g., 1000+ events
      // exceeding MAX_PAGES, legacy hosts capping at 200 events, or host crash recovery marking
      // `interrupted` without emitting a `settled` event), reconcile against authoritative `runs.get`.
      if (!isTerminalRunStatus(current.status)) {
        const snapshot = await client.invoke<Record<string, unknown> | null>('runs.get', { runId }).catch(() => null);
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot)) {
          current = applyAuthoritativeRunSnapshot(current, snapshot);
        }
      }
      current.needsCatchUp = undefined;
      current.catchUpTargetSeq = undefined;

      activeRuns.set(runId, current);
      emit(runId);
      return current;
    })();
    inFlightCatchUps.set(runId, task);
    try {
      return await task;
    } finally {
      if (inFlightCatchUps.get(runId) === task) {
        inFlightCatchUps.delete(runId);
      }
    }
  }

  const unsubscribeEvents = client.onTopicEvent((ev) => {
    if (!ev.topic.startsWith('run:')) return;
    if (ev.type === 'run.usage') return;
    const runId = ev.topic.slice(4);
    const existing = activeRuns.get(runId);
    const isEphemeralPreparing = ev.type === 'run.toolPreparing' || ev.type === 'tool_preparing';
    if (isEphemeralPreparing) {
      if (existing && ev.seq > 0 && ev.seq < existing.lastSeq) return;
    } else if (existing && ev.seq > 0 && ev.seq <= existing.lastSeq) {
      return;
    }

    const current: MobileActiveRunStream = existing
      ? cloneActiveRunStream(existing)
      : { runId, status: 'running', text: '', reasoningText: '', steps: [], lastSeq: 0 };
    applyRunEventToStream(current, ev.seq, ev.type, ev.payload);
    activeRuns.set(runId, current);
    if (current.needsCatchUp) {
      void catchUpRunInternal(runId).catch(() => {
        // Best-effort async catch-up; next reconnect will reconcile.
      });
      return;
    }
    emit();
  });

  return {
    subscribe(listener: (caughtUpRunId?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    getActiveRun(runId: string): MobileActiveRunStream | undefined {
      return activeRuns.get(runId);
    },

    /**
     * Seeds or merges a host-hydrated active run snapshot without rewinding a newer local
     * stream cursor (`lastSeq`), mutating prior snapshots, or resurrecting settled runs.
     */
    seedActiveRun(snapshot: MobileActiveRunStream): MobileActiveRunStream {
      const { merged, changed } = mergeHydratedActiveRunStream(
        activeRuns.get(snapshot.runId),
        snapshot,
        cloneActiveRunStream,
      );
      if (changed) {
        activeRuns.set(snapshot.runId, merged);
        emit();
      }
      return merged;
    },

    listActiveRunIds(): string[] {
      return [...activeRuns.values()].filter((run) => ACTIVE_BOT_RUN_STATUSES.has(run.status)).map((run) => run.runId);
    },

    /**
     * Replays missed run events after a reconnect or coalesced overlap using the
     * persisted `lastSeq` cursor (`AC-M15-1`), keeping order strict and avoiding duplicates.
     */
    async catchUpRun(runId: string): Promise<MobileActiveRunStream | undefined> {
      return catchUpRunInternal(runId);
    },

    /**
     * Reconciles a run's cached stream state with an authoritative host snapshot (e.g. from
     * `runs.get` or `flows.history`), ensuring already-terminal runs never linger in `running`.
     */
    reconcileRunSnapshot(runId: string, raw: Record<string, unknown>): MobileActiveRunStream {
      const existing = activeRuns.get(runId) ?? {
        runId,
        status: 'running',
        text: '',
        reasoningText: '',
        steps: [],
        lastSeq: 0,
      };
      const merged = applyAuthoritativeRunSnapshot(existing, raw);
      activeRuns.set(runId, merged);
      emit(runId);
      return merged;
    },

    async listBots(): Promise<MobileBotSummary[]> {
      return client.invoke<MobileBotSummary[]>('bots.list', { includeArchived: false });
    },

    async listConversations(botId: string, options?: { subscribe?: boolean }): Promise<MobileConversationItem[]> {
      if (options?.subscribe !== false) {
        await client.subscribe([`bot:${botId}:sessions`]);
      }
      return client.invoke<MobileConversationItem[]>('conversations.list', { botId });
    },

    async createConversation(
      botId: string,
      title?: string,
      options?: { modelOverride?: Record<string, unknown>; projectId?: string },
    ): Promise<MobileConversationItem> {
      return client.invoke<MobileConversationItem>('conversations.create', {
        botId,
        ...(title ? { title } : {}),
        ...(options?.projectId ? { projectId: options.projectId } : {}),
        ...(options?.modelOverride ? { modelOverride: options.modelOverride } : {}),
      });
    },

    async listModels(): Promise<MobileModelCatalog> {
      const raw = await client.invoke<Partial<MobileModelCatalog>>('models.list', {});
      const rawPrefs = raw?.pickerPrefs;
      const pickerPrefs: MobileModelPickerPrefs | undefined =
        rawPrefs && typeof rawPrefs === 'object' && !Array.isArray(rawPrefs)
          ? {
              favorites: Array.isArray(rawPrefs.favorites) ? rawPrefs.favorites : [],
              recent: Array.isArray(rawPrefs.recent) ? rawPrefs.recent : [],
            }
          : undefined;
      return {
        connections: Array.isArray(raw?.connections) ? raw.connections : [],
        ...(raw?.connectionsScrubbed === true ? { connectionsScrubbed: true } : {}),
        models: Array.isArray(raw?.models) ? raw.models : [],
        routes: Array.isArray(raw?.routes) ? raw.routes : [],
        ...(pickerPrefs ? { pickerPrefs } : {}),
        selection: raw?.selection,
        botSelection: raw?.botSelection,
        botInheritsFlow: raw?.botInheritsFlow,
      };
    },

    async toggleFavoriteModel(selection: Record<string, unknown>): Promise<MobileModelPickerPrefs> {
      const raw = await client.invoke<Partial<MobileModelPickerPrefs>>('models.toggleFavorite', { selection });
      return {
        favorites: Array.isArray(raw?.favorites) ? raw.favorites : [],
        recent: Array.isArray(raw?.recent) ? raw.recent : [],
      };
    },

    async recordRecentModel(selection: Record<string, unknown>): Promise<MobileModelPickerPrefs> {
      const raw = await client.invoke<Partial<MobileModelPickerPrefs>>('models.recordRecent', { selection });
      return {
        favorites: Array.isArray(raw?.favorites) ? raw.favorites : [],
        recent: Array.isArray(raw?.recent) ? raw.recent : [],
      };
    },

    async loadPage(
      botId: string,
      sessionId: string,
      beforeSeq?: number,
      limit = 30,
      ifNoneMatch?: string,
    ): Promise<{
      messages: MobileChatMessage[];
      nextBeforeSeq?: number;
      hasMore: boolean;
      etag?: string;
      unchanged?: boolean;
    }> {
      const raw = await client.invoke<{
        unchanged?: boolean;
        etag?: string;
        items?: MobileChatMessage[];
        messages?: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore?: boolean;
      }>('conversations.page', {
        botId,
        sessionId,
        limit,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
        ...(beforeSeq === undefined && ifNoneMatch ? { ifNoneMatch } : {}),
      });
      if (raw?.unchanged === true) {
        return {
          messages: [],
          hasMore: false,
          etag: raw.etag ?? ifNoneMatch,
          unchanged: true,
        };
      }
      const rawMessages = Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.messages) ? raw.messages : [];
      const messages = normalizeMobileChatMessages(rawMessages);
      const nextBeforeSeq = typeof raw?.nextBeforeSeq === 'number' ? raw.nextBeforeSeq : undefined;
      return {
        messages,
        nextBeforeSeq,
        hasMore: Boolean(raw?.hasMore || nextBeforeSeq !== undefined),
        ...(typeof raw?.etag === 'string' ? { etag: raw.etag } : {}),
      };
    },

    /**
     * Opens a BOT in a single composite RPC (`conversations.openBot` under `delta-sync-v1`),
     * falling back to `conversations.list` + `conversations.page` on older hosts.
     */
    async openBot(
      botId: string,
      sessionId?: string,
      limit = 30,
      options?: { ifNoneMatch?: string; ifNoneMatchSessionId?: string },
    ): Promise<{
      sessions: MobileConversationItem[];
      activeSessionId?: string;
      activeRuns?: MobileHydratedActiveRun[];
      latestFailedRun?: MobileFailedRunSummary | null;
      pageUnchanged?: boolean;
      etag?: string;
      page?: {
        messages: MobileChatMessage[];
        nextBeforeSeq?: number;
        hasMore: boolean;
        etag?: string;
      };
    }> {
      if (client.hasNegotiatedCapability('delta-sync-v1')) {
        try {
          const raw = await client.invoke<RawOpenBotPayload<MobileConversationItem, MobileChatMessage>>(
            'conversations.openBot',
            {
              botId,
              ...(sessionId ? { sessionId } : {}),
              limit,
              ...(options?.ifNoneMatch ? { ifNoneMatch: options.ifNoneMatch } : {}),
              ...(options?.ifNoneMatch && options?.ifNoneMatchSessionId
                ? { ifNoneMatchSessionId: options.ifNoneMatchSessionId }
                : {}),
            },
          );
          if (sessionId && raw.activeSessionId !== sessionId) throw new RemoteProtocolError('CONVERSATION_NOT_FOUND');
          const normalized = normalizeOpenBotResponse(
            raw,
            options?.ifNoneMatch,
            normalizeActiveBotRuns,
            normalizeMobileFailedRunSummary,
          );
          if (normalized.page) {
            normalized.page = {
              ...normalized.page,
              messages: normalizeMobileChatMessages(normalized.page.messages),
            };
          }
          return normalized;
        } catch (error) {
          if (
            !['REMOTE_ACTION_NOT_ALLOWED', 'ACTION_UNSUPPORTED', 'UNSUPPORTED_ACTION'].includes(
              String((error as { code?: string }).code),
            )
          )
            throw error;
          // Only unsupported composite reads can safely retry as separate calls.
        }
      }

      const sessions = await this.listConversations(botId);
      const target =
        (sessionId ? sessions.find((c) => c.id === sessionId) : undefined) ??
        (sessionId ? { id: sessionId, botId, title: 'Session' } : sessions[0]);
      if (!target) return { sessions };
      const page = await this.loadPage(botId, target.id, undefined, limit);
      return {
        sessions,
        activeSessionId: target.id,
        page,
      };
    },

    /**
     * Sends a message with deterministic `requestId`. Passing `draftKey` lets
     * retries after dropped RPC responses reuse the exact same `requestId`.
     */
    async sendMessage(params: {
      botId: string;
      sessionId: string;
      text: string;
      attachmentIds?: string[];
      clientContext?: MobileClientContext;
      contextRefs?: StructuredContextRef[];
      cardAction?: MessageCardActionMeta;
      voiceDictation?: true;
      draftKey?: string;
      requestId?: string;
    }): Promise<{
      sessionId?: string;
      runId?: string;
      messageId?: string;
      queued?: boolean;
      requestId: string;
      resolvedAttentionId?: string;
      rolledOverFromSessionId?: string;
      rolloverReason?: 'daily_idle' | 'context_threshold';
    }> {
      const key = params.requestId ?? params.draftKey ?? `${params.botId}:${params.sessionId}:${params.text}`;
      let entry = outbox.get(key);
      if (!entry) {
        entry = {
          botId: params.botId,
          sessionId: params.sessionId,
          text: params.text,
          attachmentIds: params.attachmentIds,
          contextRefs: params.contextRefs,
          ...(params.cardAction ? { cardAction: params.cardAction } : {}),
          ...(params.voiceDictation === true ? { voiceDictation: true as const } : {}),
          requestId: params.requestId ?? makeId(),
        };
        outbox.set(key, entry);
      }

      const includeClientContext = Boolean(
        params.clientContext && client.hasNegotiatedCapability(MOBILE_CONTEXT_CAPABILITY),
      );
      const result = await client.invoke<{
        sessionId?: string;
        runId?: string;
        messageId?: string;
        queued?: boolean;
        resolvedAttentionId?: string;
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }>('conversations.send', {
        botId: entry.botId,
        sessionId: entry.sessionId,
        text: entry.text,
        requestId: entry.requestId,
        ...(entry.attachmentIds?.length ? { attachmentIds: entry.attachmentIds } : {}),
        ...(includeClientContext ? { clientContext: params.clientContext } : {}),
        ...(entry.contextRefs?.length ? { contextRefs: entry.contextRefs } : {}),
        ...(entry.cardAction ? { cardAction: entry.cardAction } : {}),
        ...(entry.voiceDictation === true ? { voiceDictation: true } : {}),
      });

      outbox.delete(key);
      if (result?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${result.runId}`]).catch(() => {
          // Best-effort legacy run subscription.
        });
      }
      return { ...result, requestId: entry.requestId };
    },

    async cancelRun(runId: string): Promise<unknown> {
      return client.invoke('runs.cancel', { runId });
    },

    async lockQueuedEdit(runId: string, locked: boolean): Promise<unknown> {
      return client.invoke('runs.lockQueuedEdit', { runId, locked });
    },

    async updateQueued(runId: string, text: string): Promise<unknown> {
      return client.invoke('runs.updateQueued', { runId, text });
    },

    async reorderQueued(botId: string, sessionId: string, runIds: string[]): Promise<unknown> {
      return client.invoke('runs.reorderQueued', { botId, sessionId, runIds });
    },

    async promoteQueuedToSteer(runId: string): Promise<unknown> {
      return client.invoke('runs.promoteQueuedToSteer', { runId });
    },

    async resumePausedQueue(runId: string): Promise<unknown> {
      return client.invoke('runs.queue.resume', { runId });
    },

    async pauseQueuedRun(runId: string): Promise<unknown> {
      return client.invoke('runs.queue.pause', { runId });
    },

    async mergeQueuedRuns(botId: string, sessionId: string, runIds: string[]): Promise<unknown> {
      return client.invoke('runs.queue.merge', { botId, sessionId, runIds });
    },

    async renameConversation(
      botId: string,
      sessionId: string,
      title: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.rename', {
        botId,
        sessionId,
        title,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async archiveConversation(
      botId: string,
      sessionId: string,
      expectedVersion?: number,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.archive', {
        botId,
        sessionId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
    },

    async setConversationPinned(
      botId: string,
      sessionId: string,
      pinned: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPinned', {
        botId,
        sessionId,
        pinned,
      });
    },

    async markConversationRead(
      botId: string,
      sessionId: string,
    ): Promise<{ lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined> {
      return client.invoke<{ lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined>(
        'conversations.markRead',
        { botId, sessionId },
      );
    },

    async setConversationPlanMode(
      botId: string,
      sessionId: string,
      enabled: boolean,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setPlanMode', {
        botId,
        sessionId,
        enabled,
      });
    },

    async setConversationModelOverride(
      botId: string,
      sessionId: string,
      selection: Record<string, unknown> | null,
    ): Promise<MobileConversationItem | undefined> {
      return client.invoke<MobileConversationItem | undefined>('conversations.setModelOverride', {
        botId,
        sessionId,
        selection,
      });
    },

    async exportConversationMarkdown(
      botId: string,
      sessionId: string,
    ): Promise<{ fileName: string; markdown: string }> {
      return client.invoke<{ fileName: string; markdown: string }>('conversations.exportMarkdown', {
        botId,
        sessionId,
        includeSteps: true,
      });
    },

    async deleteConversationPreview(
      botId: string,
      sessionId: string,
    ): Promise<{
      version?: number;
      messages?: number;
      messageCount?: number;
      runCount?: number;
      activeRunCount?: number;
    }> {
      return client.invoke('conversations.deletePreview', { botId, sessionId });
    },

    async deleteConversation(botId: string, sessionId: string, expectedVersion?: number): Promise<void> {
      let resolvedVersion = expectedVersion;
      if (resolvedVersion === undefined) {
        const preview = await client.invoke<{ version?: number }>('conversations.deletePreview', {
          botId,
          sessionId,
        });
        resolvedVersion = preview?.version;
      }
      await client.invoke('conversations.delete', {
        botId,
        sessionId,
        ...(resolvedVersion !== undefined ? { expectedVersion: resolvedVersion } : {}),
        confirmed: true,
        confirmedHighRisk: true,
      });
    },

    async searchConversations(
      botId: string,
      query: string,
    ): Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>> {
      const raw = await client.invoke<unknown>('conversations.search', { botId, query });
      return normalizeConversationSearchHits(raw);
    },

    async retryMessage(
      botId: string,
      sessionId: string,
      messageId?: string,
      runId?: string,
    ): Promise<{ runId?: string }> {
      const res = await client.invoke<{ runId?: string }>('conversations.retry', {
        botId,
        sessionId,
        ...(messageId ? { messageId } : {}),
        ...(runId ? { runId } : {}),
        requestId: makeId(),
      });
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {
          // Best-effort legacy run subscription.
        });
      }
      return res ?? {};
    },

    async editAndResend(
      botId: string,
      sessionId: string,
      messageId: string,
      text: string,
    ): Promise<{ runId?: string }> {
      const outboxKey = `${botId}:${sessionId}:${messageId}:${text}`;
      let reqId = editOutbox.get(outboxKey);
      if (!reqId) {
        reqId = makeId();
        editOutbox.set(outboxKey, reqId);
      }
      const res = await client.invoke<{ runId?: string }>('conversations.editAndResend', {
        botId,
        sessionId,
        messageId,
        text,
        requestId: reqId,
      });
      editOutbox.delete(outboxKey);
      if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
        void client.subscribe([`run:${res.runId}`]).catch(() => {
          // Best-effort legacy run subscription.
        });
      }
      return res ?? {};
    },

    async steerOrQueue(params: {
      botId: string;
      sessionId: string;
      runId?: string;
      text: string;
      requestId?: string;
      voiceDictation?: true;
    }): Promise<NormalizedSteerDelivery<SteerFallbackReason | string> & { messageId?: string }> {
      const cap = await client
        .invoke<{ mode?: string; supported?: boolean }>('runs.steerCapability', {
          botId: params.botId,
          sessionId: params.sessionId,
        })
        .catch(() => ({ mode: 'queue-only', supported: false }));

      if (cap?.mode === 'native' || cap?.mode === 'reported' || cap?.supported === true) {
        const steerKey = params.requestId ?? `${params.botId}:${params.sessionId}:${params.text}`;
        let reqId = params.requestId ?? steerOutbox.get(steerKey);
        if (!reqId) {
          reqId = makeId();
          if (steerOutbox.size >= MAX_STEER_OUTBOX_ENTRIES) {
            const oldestKey = steerOutbox.keys().next().value;
            if (oldestKey !== undefined) steerOutbox.delete(oldestKey);
          }
          steerOutbox.set(steerKey, reqId);
        }
        let res:
          | {
              delivery?: string;
              runId?: string;
              messageId?: string;
              resolvedAttentionId?: string;
              reason?: SteerFallbackReason | string;
            }
          | undefined;
        try {
          res = await client.invoke<
            | {
                delivery?: string;
                runId?: string;
                messageId?: string;
                resolvedAttentionId?: string;
                reason?: SteerFallbackReason | string;
                queued?: boolean;
              }
            | undefined
          >('runs.steerActive', {
            botId: params.botId,
            sessionId: params.sessionId,
            ...(params.runId ? { runId: params.runId } : {}),
            text: params.text,
            requestId: reqId,
            ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
          });
        } catch (err) {
          if (!isUncertainDeliveryError(err)) {
            steerOutbox.delete(steerKey);
          }
          throw err;
        }
        steerOutbox.delete(steerKey);
        if (res?.runId && !client.hasNegotiatedCapability('delta-sync-v1')) {
          void client.subscribe([`run:${res.runId}`]).catch(() => {
            // Best-effort legacy run subscription.
          });
        }
        const normalized = normalizeSteerDeliveryResult(res);
        return typeof res?.messageId === 'string' ? { ...normalized, messageId: res.messageId } : normalized;
      }

      const sent = await this.sendMessage({
        botId: params.botId,
        sessionId: params.sessionId,
        text: params.text,
        ...(params.requestId ? { requestId: params.requestId } : {}),
        ...(params.voiceDictation === true ? { voiceDictation: true } : {}),
      });
      const normalized = normalizeSteerDeliveryResult({
        delivery: 'queued',
        reason: 'QUEUE_ONLY',
        runId: sent.runId,
        resolvedAttentionId: sent.resolvedAttentionId,
        ...(typeof sent.queued === 'boolean' ? { queued: sent.queued } : {}),
      });
      return typeof sent.messageId === 'string' ? { ...normalized, messageId: sent.messageId } : normalized;
    },

    async selectModel(botId: string, selection: Record<string, unknown>, expectedVersion?: number) {
      return client.invoke('remote.botSelectModel', {
        botId,
        selection,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
    },

    dispose() {
      unsubscribeEvents();
      listeners.clear();
    },
  };
}
