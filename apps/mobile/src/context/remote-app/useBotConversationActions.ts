import type React from 'react';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Platform } from 'react-native';
import * as Localization from 'expo-localization';
import type { MentionCandidate, StructuredContextRef } from '@tidehand/composer-kit';
import type {
  MessageCardActionMeta,
  MobileLocationSnapshot,
  RemoteRpcClient,
  WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import type {
  createBotChatController,
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import {
  isTransientOutboxError,
  mergeOutboxWithProjectedMessages,
  reconcileMessagesBySessionWithOutbox,
  type DurableOutboxStore,
} from '../../features/bots/durableOutbox';
import { requireOnlineHandle } from '../../features/groups/groupSendHelper';
import type { DurableReadQueueStore } from '../../features/inbox/durableReadQueue';
import {
  applyOptimisticSessionReadToInbox,
  computeLocalVisibleReadWatermark,
  computeNextEntityUnreadCountAfterRead,
  extractAuthoritativeReadWatermark,
} from '../../features/inbox/unreadSyncHelpers';
import { buildMobileClientContext } from '../../features/location/locationClient';
import type { MobileLanguage } from '../../i18n';
import {
  appendOptimisticSteeredMessage,
  isRunStatusActive,
  useAttentionStore,
  useChatStore,
  useFlowStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import { createBotConversationsLoader, type InFlightBotConversationLoad } from './botConversationListLoader';
import {
  buildAttachmentLocalUriMap,
  buildBotSendResolutionMeta,
  moveOptimisticMessageToSession,
  removeQueuedSessionRun,
  resolveQueuedSendLabel,
  shouldQueueBotSendOptimistically,
  shouldTreatSteerFallbackAsQueued,
  upsertQueuedSessionRun,
} from './botQueueSendHelpers';
import type { HostAccessRevisionCache, HostAccessRevisionTracker } from './helpers';
import type { QueuedSessionRun, RunTarget } from './types';
import { resolveManualOutboxRetryTarget } from '../../features/bots/outboxFlushScheduler';
import { useBotTitleAndQueueActions } from './useBotTitleAndQueueActions';
import { useBotModelActions } from './useBotModelActions';

export interface BotConversationActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  languageRef: React.MutableRefObject<MobileLanguage>;
  flushHostOutboxRef?: React.MutableRefObject<((hostId: string) => Promise<unknown>) | null>;
  durableOutbox: DurableOutboxStore;
  durableReadQueue: DurableReadQueueStore;
  hostAccessRevisions: HostAccessRevisionTracker;
  modelCatalogCache: HostAccessRevisionCache<MobileModelCatalog>;
  botsRef: React.MutableRefObject<MobileBotSummary[]>;
  conversationsByBotRef: React.MutableRefObject<Record<string, MobileConversationItem[]>>;
  convListSeqByBotRef: React.MutableRefObject<Map<string, number>>;
  nextBeforeSeqRef: React.MutableRefObject<Record<string, number | undefined>>;
  registerRunTarget: (runId: string, target: RunTarget) => void;
  removeQueuedRun: (runId: string) => void;
  runPageCacheWrite: (hostId: string, task: () => Promise<void>) => void;
  workspaceCache: WorkspaceFrameCache;
  setProjectedBotConversations: (botId: string, incoming: MobileConversationItem[]) => void;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, QueuedSessionRun[]>>>;
}

function buildCurrentMobileClientContext(location?: MobileLocationSnapshot) {
  const calendar = Localization.getCalendars()[0];
  const localeInfo = Localization.getLocales()[0];
  return buildMobileClientContext({
    platform: Platform.OS === 'android' ? 'android' : 'ios',
    timezone: calendar?.timeZone ?? undefined,
    locale: localeInfo?.languageTag ?? undefined,
    location,
  });
}

export function useBotConversationActions(deps: BotConversationActionDeps) {
  const {
    getActiveRpc,
    chatCtrlRef,
    chatCtrlHostIdRef,
    activeHostRef,
    languageRef,
    flushHostOutboxRef,
    durableOutbox,
    durableReadQueue,
    hostAccessRevisions,
    modelCatalogCache,
    botsRef,
    conversationsByBotRef,
    convListSeqByBotRef,
    nextBeforeSeqRef,
    registerRunTarget,
    removeQueuedRun,
    runPageCacheWrite,
    workspaceCache,
    setProjectedBotConversations,
    setProjectedSessionMessages,
    setBots,
    setConversationsByBot,
    setMessagesBySession,
    setHasMoreBySession,
    setQueuedBySession,
  } = deps;
  const inFlightBotConvListRef = useRef<Map<string, InFlightBotConversationLoad>>(new Map());
  const markReadInFlightRef = useRef<Set<string>>(new Set());

  const listBotConversations = useCallback(
    (botId: string): Promise<MobileConversationItem[]> => {
      const loader = createBotConversationsLoader({
        getChatCtrl: () => chatCtrlRef.current,
        getActiveHostId: () => activeHostRef.current?.hostId ?? '',
        convListSeqByBot: convListSeqByBotRef.current,
        inFlightByKey: inFlightBotConvListRef.current,
        setProjectedBotConversations,
        runPageCacheWrite,
        saveBotConversationsCache: (hostId, patch) => workspaceCache.saveBotConversations(hostId, patch),
      });
      return loader(botId);
    },
    [activeHostRef, chatCtrlRef, convListSeqByBotRef, runPageCacheWrite, setProjectedBotConversations, workspaceCache],
  );

  const createBotConversation = useCallback(
    async (
      botId: string,
      title?: string,
      options?: { modelOverride?: Record<string, unknown>; projectId?: string },
    ): Promise<MobileConversationItem | undefined> => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      const created = await ctrl.createConversation(botId, title, options);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: [created, ...(prev[botId] ?? []).filter((c) => c.id !== created.id)],
      }));
      setMessagesBySession((prev) => ({ ...prev, [created.id]: [] }));
      setHasMoreBySession((prev) => ({ ...prev, [created.id]: false }));
      nextBeforeSeqRef.current[created.id] = undefined;
      return created;
    },
    [chatCtrlRef, nextBeforeSeqRef, setConversationsByBot, setHasMoreBySession, setMessagesBySession],
  );

  const renameBotConversation = useCallback(
    async (botId: string, sessionId: string, title: string) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = title.trim();
      if (!ctrl || !trimmed) return;
      let current = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
      if (typeof current?.version !== 'number') {
        const fresh = await ctrl.listConversations(botId).catch(() => null);
        if (fresh) {
          setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
          current = fresh.find((c) => c.id === sessionId);
        }
      }
      try {
        const updated = await ctrl.renameConversation(botId, sessionId, trimmed, current?.version);
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((c) =>
            c.id === sessionId
              ? {
                  ...c,
                  ...(updated && typeof updated === 'object' ? updated : {}),
                  title: updated?.title || trimmed,
                  version:
                    typeof updated?.version === 'number'
                      ? updated.version
                      : typeof c.version === 'number'
                        ? c.version + 1
                        : c.version,
                }
              : c,
          ),
        }));
      } catch (err) {
        const fresh = await ctrl.listConversations(botId).catch(() => null);
        if (fresh) {
          setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
        }
        throw err;
      }
    },
    [chatCtrlRef, conversationsByBotRef, setConversationsByBot],
  );

  const titleAndQueueActions = useBotTitleAndQueueActions({
    getActiveRpc,
    chatCtrlRef,
    requireOnline: requireOnlineHandle,
    setConversationsByBot,
    setQueuedBySession,
  });

  const archiveBotConversation = useCallback(
    async (botId: string, sessionId: string, expectedVersion?: number) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      let current = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
      if (typeof expectedVersion !== 'number' && typeof current?.version !== 'number') {
        const fresh = await ctrl.listConversations(botId).catch(() => null);
        if (fresh) {
          setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
          current = fresh.find((c) => c.id === sessionId);
        }
      }
      const ver =
        expectedVersion !== undefined && current?.version !== undefined
          ? Math.max(expectedVersion, current.version)
          : (expectedVersion ?? current?.version);
      try {
        await ctrl.archiveConversation(botId, sessionId, ver);
        setConversationsByBot((prev) => ({ ...prev, [botId]: (prev[botId] ?? []).filter((c) => c.id !== sessionId) }));
      } catch (err) {
        const fresh = await ctrl.listConversations(botId).catch(() => null);
        if (fresh) setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
        throw err;
      }
    },
    [chatCtrlRef, conversationsByBotRef, setConversationsByBot],
  );

  const setConversationPinned = useCallback(
    async (botId: string, sessionId: string, pinned: boolean) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.setConversationPinned(botId, sessionId, pinned);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).map((c) =>
          c.id === sessionId
            ? {
                ...c,
                pinned,
                runtimeSummary: c.runtimeSummary ? { ...c.runtimeSummary, pinned } : c.runtimeSummary,
              }
            : c,
        ),
      }));
    },
    [chatCtrlRef, setConversationsByBot],
  );

  const markConversationRead = useCallback(
    async (botId: string, sessionId: string) => {
      const inFlightKey = `${botId}:${sessionId}`;
      if (markReadInFlightRef.current.has(inFlightKey)) return;
      markReadInFlightRef.current.add(inFlightKey);
      const capturedHostId = activeHostRef.current?.hostId;

      const applyLocalReadState = (readWatermark: number) => {
        if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return;
        const attentionState = useAttentionStore.getState();
        const activeHostId = activeHostRef.current?.hostId;
        const currentInbox = activeHostId
          ? (attentionState.unifiedInboxByHost[activeHostId] ?? attentionState.unifiedInbox)
          : attentionState.unifiedInbox;
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).map((c) =>
            c.id === sessionId
              ? {
                  ...c,
                  lastReadAt: Math.max(c.lastReadAt ?? 0, readWatermark),
                  ...(c.runtimeSummary
                    ? {
                        runtimeSummary: {
                          ...c.runtimeSummary,
                          unreadDone: false,
                          hasUnreadMessage: false,
                          state: c.runtimeSummary.state === 'unread_done' ? 'idle' : c.runtimeSummary.state,
                        },
                      }
                    : {}),
                }
              : c,
          ),
        }));
        const { snapshot: nextInbox, changed: inboxChanged } = applyOptimisticSessionReadToInbox({
          snapshot: currentInbox,
          entityKind: 'bot',
          entityId: botId,
          sessionId,
          readAtMs: readWatermark,
        });
        if (inboxChanged && activeHostId) {
          attentionState.syncUnifiedInbox(activeHostId, nextInbox, activeHostId);
        }
        const entitySessions = conversationsByBotRef.current[botId];
        setBots((prev) => {
          let changed = false;
          const next = prev.map((bot) => {
            if (bot.id !== botId) return bot;
            const nextUnread = computeNextEntityUnreadCountAfterRead({
              entityKind: 'bot',
              entityId: botId,
              sessionId,
              currentUnreadCount: bot.unreadCount,
              nextInboxSnapshot: nextInbox,
              entitySessions,
            });
            if ((bot.unreadCount ?? 0) === nextUnread) return bot;
            changed = true;
            return { ...bot, unreadCount: nextUnread };
          });
          return changed ? next : prev;
        });
      };

      let localVisibleWatermark = 0;
      try {
        const attentionState = useAttentionStore.getState();
        const currentInbox = capturedHostId
          ? (attentionState.unifiedInboxByHost[capturedHostId] ?? attentionState.unifiedInbox)
          : attentionState.unifiedInbox;
        const currentSession = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
        const cachedMessages = useChatStore.getState().messagesBySession[sessionId];
        // Strictly use locally visible message/session timestamps (never Date.now()) before server ack
        // so offline reads never mask newer host replies on reconnect.
        localVisibleWatermark = computeLocalVisibleReadWatermark({
          entityKind: 'bot',
          entityId: botId,
          sessionId,
          session: currentSession,
          inboxSnapshot: currentInbox,
          cachedMessages,
        });
        if (localVisibleWatermark > 0) {
          applyLocalReadState(localVisibleWatermark);
          if (capturedHostId) {
            await durableReadQueue
              .enqueue({
                hostId: capturedHostId,
                entityKind: 'bot',
                entityId: botId,
                sessionId,
                readWatermarkMs: localVisibleWatermark,
              })
              .catch(() => {
                // Best-effort durable read persistence.
              });
          }
        }
        const ctrl = chatCtrlRef.current;
        if (!ctrl) return;
        const updatedSession = await ctrl.markConversationRead(botId, sessionId);
        if (capturedHostId && localVisibleWatermark > 0) {
          await durableReadQueue.remove(capturedHostId, 'bot', botId, sessionId, localVisibleWatermark).catch(() => {
            // Best-effort queue cleanup after host ack.
          });
        }
        if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return;
        const authoritativeWatermark = extractAuthoritativeReadWatermark(
          updatedSession,
          localVisibleWatermark > 0 ? localVisibleWatermark : undefined,
        );
        if (authoritativeWatermark > localVisibleWatermark) {
          applyLocalReadState(authoritativeWatermark);
        }
      } catch (err) {
        if (capturedHostId && localVisibleWatermark > 0 && !isTransientOutboxError(err)) {
          await durableReadQueue.remove(capturedHostId, 'bot', botId, sessionId).catch(() => {
            // Drop deterministic markRead failure from durable queue.
          });
        }
      } finally {
        markReadInFlightRef.current.delete(inFlightKey);
      }
    },
    [activeHostRef, chatCtrlRef, conversationsByBotRef, durableReadQueue, setBots, setConversationsByBot],
  );

  const setConversationPlanMode = useCallback(
    async (botId: string, sessionId: string, enabled: boolean) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.setConversationPlanMode(botId, sessionId, enabled);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).map((c) =>
          c.id === sessionId
            ? {
                ...c,
                planMode: enabled,
                runtimeSummary: c.runtimeSummary ? { ...c.runtimeSummary, planMode: enabled } : c.runtimeSummary,
              }
            : c,
        ),
      }));
    },
    [chatCtrlRef, setConversationsByBot],
  );

  const exportConversationMarkdown = useCallback(
    async (botId: string, sessionId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      return ctrl.exportConversationMarkdown(botId, sessionId);
    },
    [chatCtrlRef],
  );

  const deleteConversationPreview = useCallback(
    async (botId: string, sessionId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      return ctrl.deleteConversationPreview(botId, sessionId);
    },
    [chatCtrlRef],
  );

  const deleteConversation = useCallback(
    async (botId: string, sessionId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.deleteConversation(botId, sessionId);
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).filter((c) => c.id !== sessionId),
      }));
    },
    [chatCtrlRef, setConversationsByBot],
  );

  const getMentionCatalog = useCallback(
    async (params: {
      botId?: string;
      groupChatId?: string;
      projectId?: string;
      query?: string;
      fileLimit?: number;
    }): Promise<{ hasWorkspace: boolean; truncatedFiles: boolean; items: MentionCandidate[] }> => {
      const rpc = getActiveRpc();
      if (rpc?.hasNegotiatedCapability('composer-ux-v1')) {
        try {
          const res = await rpc.invoke<{
            hasWorkspace?: boolean;
            truncatedFiles?: boolean;
            items?: MentionCandidate[];
          }>('composer.mentionCatalog', {
            ...(params.botId ? { botId: params.botId } : {}),
            ...(params.groupChatId ? { groupChatId: params.groupChatId } : {}),
            ...(params.projectId ? { projectId: params.projectId } : {}),
            ...(params.query ? { query: params.query } : {}),
            fileLimit: params.fileLimit ?? 600,
          });
          if (res && Array.isArray(res.items)) {
            return {
              hasWorkspace: Boolean(res.hasWorkspace),
              truncatedFiles: Boolean(res.truncatedFiles),
              items: res.items,
            };
          }
        } catch {
          // Fall through to local roster fallback for older hosts.
        }
      }
      // Graceful fallback when connected to a host predating `composer-ux-v1`.
      const items: MentionCandidate[] = [];
      const roster = useRosterStore.getState();
      const flowList = useFlowStore.getState().flows;
      const targetGroup = params.groupChatId ? roster.groupChats.find((g) => g.id === params.groupChatId) : undefined;
      if (targetGroup) {
        items.push({
          kind: 'all',
          id: '__all__',
          label: 'all',
          subtitle: String(targetGroup.memberBotIds.length),
        });
      }
      const memberSet = new Set(targetGroup?.memberBotIds ?? []);
      for (const bot of roster.bots) {
        if (bot.archived) continue;
        if (!targetGroup && bot.id === params.botId) continue;
        items.push({
          kind: 'bot',
          id: bot.id,
          label: bot.name,
          subtitle: bot.summary || bot.role,
          groupMember: memberSet.has(bot.id),
          lead: targetGroup?.leadBotId === bot.id,
        });
      }
      for (const flow of flowList) {
        if (flow.archived) continue;
        items.push({
          kind: 'flow',
          id: flow.id,
          label: flow.name,
        });
      }
      const sessions = params.botId ? (conversationsByBotRef.current[params.botId] ?? []) : [];
      for (const sess of sessions.slice(0, 12)) {
        if (sess.archived) continue;
        items.push({
          kind: 'session',
          id: sess.id,
          label: sess.title,
          updatedAt: sess.updatedAt,
        });
      }
      return { hasWorkspace: false, truncatedFiles: false, items };
    },
    [conversationsByBotRef, getActiveRpc],
  );

  const searchBotConversations = useCallback(
    async (
      botId: string,
      query: string,
    ): Promise<Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>> => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl || !query.trim()) return [];
      return ctrl.searchConversations(botId, query.trim());
    },
    [chatCtrlRef],
  );

  const retryBotMessage = useCallback(
    async (botId: string, sessionId: string, messageId?: string, runId?: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      const prevFailed = useRunStreamStore.getState().failedRunBySession[sessionId] ?? null;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      let res: { runId?: string };
      try {
        res = await ctrl.retryMessage(botId, sessionId, messageId, runId);
      } catch (err) {
        if (prevFailed) {
          useRunStreamStore.getState().setSessionFailedRun(sessionId, prevFailed);
        }
        throw err;
      }
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        useRunStreamStore.getState().updateActiveRuns((prev) => ({
          ...prev,
          [res.runId!]: prev[res.runId!] ?? {
            runId: res.runId!,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
    },
    [chatCtrlRef, registerRunTarget],
  );

  const editAndResendBotMessage = useCallback(
    async (botId: string, sessionId: string, messageId: string, text: string, options?: { allowEmpty?: boolean }) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || (!trimmed && !options?.allowEmpty)) return;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      const res = await ctrl.editAndResend(botId, sessionId, messageId, trimmed);
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
      }
      const page = await ctrl.loadPage(botId, sessionId).catch(() => null);
      if (page) {
        nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
        setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
        setProjectedSessionMessages(sessionId, page.messages);
      }
    },
    [chatCtrlRef, nextBeforeSeqRef, registerRunTarget, setHasMoreBySession, setProjectedSessionMessages],
  );

  const syncSessionOutboxMessages = useCallback(
    (hostId: string, botId: string, sessionId: string) => {
      if (activeHostRef.current?.hostId !== hostId) return;
      const entries = durableOutbox.listSession(hostId, botId, sessionId);
      setMessagesBySession((prev) => ({
        ...prev,
        [sessionId]: mergeOutboxWithProjectedMessages(prev[sessionId] ?? [], entries),
      }));
    },
    [activeHostRef, durableOutbox, setMessagesBySession],
  );

  // Subscribe to outbox state transitions so `'queued_offline' -> 'sending' -> 'failed'` and entry removals render live.
  useEffect(() => {
    return durableOutbox.subscribe((changedHostId) => {
      if (activeHostRef.current?.hostId !== changedHostId) return;
      const hostEntries = durableOutbox.listHost(changedHostId);
      setMessagesBySession((prev) => reconcileMessagesBySessionWithOutbox(prev, hostEntries));
    });
  }, [activeHostRef, durableOutbox, setMessagesBySession]);

  const registerSentRunAndRefresh = useCallback(
    (
      ctrl: ReturnType<typeof createBotChatController>,
      hostId: string | undefined,
      botId: string,
      sessionId: string,
      res: { runId?: string; queued?: boolean; resolvedAttentionId?: string },
      localUriById?: Map<string, string>,
    ) => {
      if (res.runId && !res.resolvedAttentionId) {
        const existingActive = useRunStreamStore.getState().activeRunsBySession[sessionId];
        const hasOtherActiveRun = Boolean(
          existingActive && existingActive.runId !== res.runId && isRunStatusActive(existingActive.status),
        );
        const optimisticStatus = res.queued || hasOtherActiveRun ? 'queued' : 'preparing';
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        useRunStreamStore.getState().updateActiveRuns((prev) => ({
          ...prev,
          [res.runId!]: prev[res.runId!] ?? {
            runId: res.runId!,
            status: optimisticStatus,
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      setTimeout(() => {
        void ctrl
          .loadPage(botId, sessionId)
          .then((page) => {
            if (activeHostRef.current?.hostId !== hostId || chatCtrlRef.current !== ctrl) return;
            nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
            setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
            const hydratedMessages =
              localUriById && localUriById.size > 0
                ? page.messages.map((m) =>
                    m.attachments?.length
                      ? {
                          ...m,
                          attachments: m.attachments.map((att) =>
                            localUriById.has(att.id) ? { ...att, localUri: localUriById.get(att.id) } : att,
                          ),
                        }
                      : m,
                  )
                : page.messages;
            // `setProjectedSessionMessages` reconciles confirmed outbox entries via `projectSessionMessagesWithOutbox`.
            setProjectedSessionMessages(sessionId, hydratedMessages);
          })
          .catch(() => {
            // Best-effort post-send history refresh.
          });
      }, 350);
    },
    [activeHostRef, chatCtrlRef, nextBeforeSeqRef, registerRunTarget, setHasMoreBySession, setProjectedSessionMessages],
  );

  const flushHostOutbox = useCallback(
    async (hostId: string) => {
      const hasBoundHostCtrl = () =>
        Boolean(
          chatCtrlRef.current &&
            getActiveRpc() &&
            hostId &&
            activeHostRef.current?.hostId === hostId &&
            (!chatCtrlHostIdRef || chatCtrlHostIdRef.current === hostId),
        );
      if (!hasBoundHostCtrl()) return undefined;
      const result = await durableOutbox.flushHost(
        hostId,
        async (entry) => {
          const activeCtrl = chatCtrlRef.current;
          if (!activeCtrl || !hasBoundHostCtrl()) {
            throw Object.assign(new Error('Host disconnected'), { code: 'NOT_CONNECTED' });
          }
          const clientContext = buildCurrentMobileClientContext(entry.location);
          const ack = await activeCtrl.sendMessage({
            botId: entry.botId,
            sessionId: entry.sessionId,
            text: entry.text,
            attachmentIds: entry.attachmentIds,
            ...(clientContext ? { clientContext } : {}),
            contextRefs: entry.contextRefs,
            ...(entry.cardAction ? { cardAction: entry.cardAction } : {}),
            ...(entry.voiceDictation === true ? { voiceDictation: true } : {}),
            requestId: entry.clientRequestId,
          });
          // Skip run registration / refresh if the entry was cancelled or host cleared mid-flight.
          if (durableOutbox.getEntry(entry.id)) {
            if (ack.queued === true && ack.runId && !ack.resolvedAttentionId) {
              registerRunTarget(ack.runId, { kind: 'bot', botId: entry.botId, sessionId: entry.sessionId });
              const label = resolveQueuedSendLabel(entry.text.trim(), entry.attachmentPreviews, entry.location);
              setQueuedBySession((prev) =>
                upsertQueuedSessionRun(prev, entry.sessionId, { runId: ack.runId!, text: label }),
              );
            } else {
              const localUris = buildAttachmentLocalUriMap(entry.attachmentPreviews);
              registerSentRunAndRefresh(activeCtrl, hostId, entry.botId, entry.sessionId, ack, localUris);
            }
          }
          return ack;
        },
        { language: languageRef.current },
      );
      const entries = durableOutbox.listHost(hostId);
      const touchedSessions = new Set<string>(entries.map((e) => `${e.botId}\0${e.sessionId}`));
      for (const pair of touchedSessions) {
        const [botId, sessionId] = pair.split('\0');
        if (botId && sessionId) syncSessionOutboxMessages(hostId, botId, sessionId);
      }
      return result;
    },
    [
      activeHostRef,
      chatCtrlHostIdRef,
      chatCtrlRef,
      durableOutbox,
      getActiveRpc,
      languageRef,
      registerRunTarget,
      registerSentRunAndRefresh,
      setQueuedBySession,
      syncSessionOutboxMessages,
    ],
  );

  const sendBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      text: string,
      attachmentIds?: string[],
      attachmentPreviews?: MobileChatAttachment[],
      location?: MobileLocationSnapshot,
      contextRefs?: StructuredContextRef[],
      cardAction?: MessageCardActionMeta,
      options?: { voiceDictation?: true; directAskUserReply?: boolean },
    ) => {
      const ctrl = chatCtrlRef.current;
      const activeRpc = getActiveRpc();
      const hostId = activeHostRef.current?.hostId;
      const trimmed = text.trim();
      const voiceDictation = options?.voiceDictation === true ? (true as const) : undefined;
      if (!trimmed && !attachmentIds?.length && !contextRefs?.length && !location) return;
      const outboxBase = {
        botId,
        sessionId,
        text: trimmed,
        attachmentIds,
        attachmentPreviews,
        ...(location ? { location } : {}),
        contextRefs,
        ...(cardAction ? { cardAction } : {}),
        ...(voiceDictation ? { voiceDictation } : {}),
      };
      if (!ctrl || !activeRpc) {
        if (!hostId) return;
        await durableOutbox.enqueue({ hostId, ...outboxBase });
        syncSessionOutboxMessages(hostId, botId, sessionId);
        return { sessionId, queuedOffline: true };
      }
      // Preserve strict FIFO ordering: if earlier outbox entries for this session are still pending/sending,
      // append to the durable outbox behind them and trigger a flush through the scheduler rather than jumping the queue.
      if (hostId && durableOutbox.hasPendingSessionEntries(hostId, botId, sessionId)) {
        await durableOutbox.enqueue({ hostId, ...outboxBase });
        syncSessionOutboxMessages(hostId, botId, sessionId);
        void (flushHostOutboxRef?.current ? flushHostOutboxRef.current(hostId) : flushHostOutbox(hostId)).catch(() => {
          // Best-effort FIFO outbox flush; transient failures remain queued for backoff retry.
        });
        return { sessionId, queuedOffline: true };
      }
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      const clientRequestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      const existingActive = useRunStreamStore.getState().activeRunsBySession[sessionId];
      const optimisticQueueId =
        options?.directAskUserReply !== true && shouldQueueBotSendOptimistically(existingActive)
          ? `optimistic:${clientRequestId}`
          : undefined;
      const queueLabel = resolveQueuedSendLabel(trimmed, attachmentPreviews, location);
      const optimistic: MobileChatMessage = {
        id: `local-${Date.now()}`,
        role: 'user',
        text: trimmed,
        createdAt: Date.now(),
        pending: true,
        requestId: clientRequestId,
        attachmentIds,
        ...(attachmentPreviews?.length ? { attachments: attachmentPreviews } : {}),
        ...(location ? { location } : {}),
        ...(cardAction ? { cardAction } : {}),
      };
      const localUriById = buildAttachmentLocalUriMap(attachmentPreviews);
      if (optimisticQueueId) {
        setQueuedBySession((prev) =>
          upsertQueuedSessionRun(prev, sessionId, { runId: optimisticQueueId, text: queueLabel }),
        );
      } else {
        setMessagesBySession((prev) => ({ ...prev, [sessionId]: [...(prev[sessionId] ?? []), optimistic] }));
      }
      const clientContext = buildCurrentMobileClientContext(location);
      let res: Awaited<ReturnType<typeof ctrl.sendMessage>>;
      try {
        res = await ctrl.sendMessage({
          botId,
          sessionId,
          text: trimmed,
          requestId: clientRequestId,
          attachmentIds,
          ...(clientContext ? { clientContext } : {}),
          contextRefs,
          ...(cardAction ? { cardAction } : {}),
          ...(voiceDictation ? { voiceDictation } : {}),
        });
      } catch (err) {
        if (optimisticQueueId) setQueuedBySession((prev) => removeQueuedSessionRun(prev, sessionId, optimisticQueueId));
        if (hostId && isTransientOutboxError(err)) {
          await durableOutbox.enqueue({
            hostId,
            ...outboxBase,
            clientRequestId,
            createdAt: optimistic.createdAt,
          });
          setMessagesBySession((prev) => ({
            ...prev,
            [sessionId]: mergeOutboxWithProjectedMessages(
              (prev[sessionId] ?? []).filter((m) => m.id !== optimistic.id),
              durableOutbox.listSession(hostId, botId, sessionId),
            ),
          }));
          return { sessionId, queuedOffline: true };
        }
        // Remove the optimistic pending bubble on deterministic failure so the composer rollback can let the user retry cleanly.
        if (!optimisticQueueId) {
          setMessagesBySession((prev) => ({
            ...prev,
            [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== optimistic.id),
          }));
        }
        throw err;
      }
      const sendMeta = buildBotSendResolutionMeta(sessionId, res);
      const effectiveSessionId = sendMeta.sessionId;
      if (effectiveSessionId !== sessionId) {
        setMessagesBySession((prev) => moveOptimisticMessageToSession(prev, sessionId, effectiveSessionId, optimistic));
      }
      if (optimisticQueueId) setQueuedBySession((prev) => removeQueuedSessionRun(prev, sessionId, optimisticQueueId));
      if (res.queued === true && res.runId && !res.resolvedAttentionId) {
        if (!optimisticQueueId) {
          setMessagesBySession((prev) => ({
            ...prev,
            [effectiveSessionId]: (prev[effectiveSessionId] ?? []).filter((m) => m.id !== optimistic.id),
          }));
        }
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId: effectiveSessionId });
        setQueuedBySession((prev) =>
          upsertQueuedSessionRun(prev, effectiveSessionId, { runId: res.runId!, text: queueLabel }),
        );
        return sendMeta;
      }
      if (optimisticQueueId && effectiveSessionId === sessionId) {
        setMessagesBySession((prev) => ({
          ...prev,
          [effectiveSessionId]: [...(prev[effectiveSessionId] ?? []), optimistic],
        }));
      }
      registerSentRunAndRefresh(ctrl, hostId, botId, effectiveSessionId, res, localUriById);
      return sendMeta;
    },
    [
      activeHostRef,
      chatCtrlRef,
      durableOutbox,
      flushHostOutbox,
      flushHostOutboxRef,
      getActiveRpc,
      registerRunTarget,
      registerSentRunAndRefresh,
      setMessagesBySession,
      setQueuedBySession,
      syncSessionOutboxMessages,
    ],
  );

  const retryOutboxMessage = useCallback(
    async (entryId: string) => {
      const target = await resolveManualOutboxRetryTarget(durableOutbox, entryId);
      if (!target) return;
      syncSessionOutboxMessages(target.hostId, target.botId, target.sessionId);
      if (chatCtrlRef.current && getActiveRpc() && activeHostRef.current?.hostId === target.hostId) {
        await (flushHostOutboxRef?.current
          ? flushHostOutboxRef.current(target.hostId)
          : flushHostOutbox(target.hostId));
      }
    },
    [
      activeHostRef,
      chatCtrlRef,
      durableOutbox,
      flushHostOutbox,
      flushHostOutboxRef,
      getActiveRpc,
      syncSessionOutboxMessages,
    ],
  );

  const cancelOutboxMessage = useCallback(
    async (entryId: string) => {
      const removed = await durableOutbox.cancelEntry(entryId);
      if (!removed) return;
      setMessagesBySession((prev) => ({
        ...prev,
        [removed.sessionId]: (prev[removed.sessionId] ?? []).filter(
          (m) => m.outboxEntryId !== removed.id && m.id !== `outbox-${removed.id}`,
        ),
      }));
    },
    [durableOutbox, setMessagesBySession],
  );

  const steerOrQueueBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      runId: string | undefined,
      text: string,
      options?: { voiceDictation?: true },
    ): Promise<{
      delivery: 'steered' | 'queued' | 'queued_offline' | 'answered_input';
      runId?: string;
      queued?: boolean;
      outboxEntryId?: string;
      resolvedAttentionId?: string;
    }> => {
      const ctrl = chatCtrlRef.current;
      const activeRpc = getActiveRpc();
      const hostId = activeHostRef.current?.hostId;
      const trimmed = text.trim();
      const voiceDictation = options?.voiceDictation === true ? (true as const) : undefined;
      if (!trimmed) return { delivery: 'queued' };
      if (!ctrl || !activeRpc) {
        if (!hostId) return { delivery: 'queued' };
        const entry = await durableOutbox.enqueue({
          hostId,
          botId,
          sessionId,
          text: trimmed,
          ...(voiceDictation ? { voiceDictation } : {}),
        });
        syncSessionOutboxMessages(hostId, botId, sessionId);
        return { delivery: 'queued_offline', outboxEntryId: entry.id };
      }
      if (hostId && durableOutbox.hasPendingSessionEntries(hostId, botId, sessionId)) {
        const entry = await durableOutbox.enqueue({
          hostId,
          botId,
          sessionId,
          text: trimmed,
          ...(voiceDictation ? { voiceDictation } : {}),
        });
        syncSessionOutboxMessages(hostId, botId, sessionId);
        void (flushHostOutboxRef?.current ? flushHostOutboxRef.current(hostId) : flushHostOutbox(hostId)).catch(() => {
          // Best-effort FIFO outbox flush; transient failures remain queued for backoff retry.
        });
        return { delivery: 'queued_offline', outboxEntryId: entry.id };
      }
      const clientRequestId = `req-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      let res: Awaited<ReturnType<typeof ctrl.steerOrQueue>>;
      try {
        res = await ctrl.steerOrQueue({
          botId,
          sessionId,
          runId,
          text: trimmed,
          requestId: clientRequestId,
          ...(voiceDictation ? { voiceDictation } : {}),
        });
      } catch (err) {
        if (hostId && isTransientOutboxError(err)) {
          const entry = await durableOutbox.enqueue({
            hostId,
            botId,
            sessionId,
            text: trimmed,
            clientRequestId,
            ...(voiceDictation ? { voiceDictation } : {}),
          });
          syncSessionOutboxMessages(hostId, botId, sessionId);
          return { delivery: 'queued_offline', outboxEntryId: entry.id };
        }
        throw err;
      }
      if (res.delivery === 'answered_input' || res.resolvedAttentionId) {
        if (hostId) {
          registerSentRunAndRefresh(ctrl, hostId, botId, sessionId, {
            runId: res.runId,
            resolvedAttentionId: res.resolvedAttentionId ?? 'answered',
          });
        }
        return {
          delivery: 'answered_input',
          runId: res.runId,
          ...(res.resolvedAttentionId ? { resolvedAttentionId: res.resolvedAttentionId } : {}),
        };
      }
      const projectDeliveredUserTurn = (deliveredRunId?: string, messageId?: string) => {
        setMessagesBySession((prev) => {
          const current = prev[sessionId] ?? [];
          const next = appendOptimisticSteeredMessage(current, {
            messageId,
            requestId: clientRequestId,
            text: trimmed,
            runId: deliveredRunId,
          });
          if (next === current) return prev;
          return { ...prev, [sessionId]: next };
        });
        if (hostId) {
          void ctrl
            .loadPage(botId, sessionId)
            .then((page) => {
              if (activeHostRef.current?.hostId !== hostId || chatCtrlRef.current !== ctrl) return;
              nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
              setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
              setProjectedSessionMessages(sessionId, page.messages);
            })
            .catch(() => {
              // Best-effort post-steer/queue history refresh.
            });
        }
      };
      if (res.delivery === 'steered') {
        projectDeliveredUserTurn(res.runId, res.messageId);
        return res;
      }
      if (res.delivery === 'queued' && res.runId) {
        const currentActive = useRunStreamStore.getState().activeRunsBySession[sessionId];
        if (shouldTreatSteerFallbackAsQueued(res, currentActive)) {
          registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
          setQueuedBySession((prev) => upsertQueuedSessionRun(prev, sessionId, { runId: res.runId!, text: trimmed }));
        } else {
          projectDeliveredUserTurn(res.runId, res.messageId);
          if (hostId) {
            registerSentRunAndRefresh(ctrl, hostId, botId, sessionId, { runId: res.runId });
          }
        }
      }
      return res;
    },
    [
      activeHostRef,
      chatCtrlRef,
      durableOutbox,
      flushHostOutbox,
      getActiveRpc,
      nextBeforeSeqRef,
      registerRunTarget,
      registerSentRunAndRefresh,
      setHasMoreBySession,
      setMessagesBySession,
      setProjectedSessionMessages,
      setQueuedBySession,
      syncSessionOutboxMessages,
    ],
  );

  const cancelRun = useCallback(
    async (runId: string) => {
      removeQueuedRun(runId);
      await chatCtrlRef.current?.cancelRun(runId);
    },
    [chatCtrlRef, removeQueuedRun],
  );

  const updateQueuedMessage = useCallback(
    async (sessionId: string, runId: string, text: string) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return;
      await ctrl.lockQueuedEdit(runId, true).catch(() => {});
      try {
        await ctrl.updateQueued(runId, trimmed);
        setQueuedBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).map((item) =>
            item.runId === runId ? { ...item, text: trimmed } : item,
          ),
        }));
      } finally {
        await ctrl.lockQueuedEdit(runId, false).catch(() => {});
      }
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const reorderQueuedMessages = useCallback(
    async (botId: string, sessionId: string, runIds: string[]) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl || !botId || !sessionId || runIds.length < 2) return;
      await ctrl.reorderQueued(botId, sessionId, runIds);
      setQueuedBySession((prev) => {
        const current = prev[sessionId] ?? [];
        const byId = new Map(current.map((item) => [item.runId, item]));
        const reordered = runIds.map((id) => byId.get(id)).filter((x): x is QueuedSessionRun => Boolean(x));
        return { ...prev, [sessionId]: reordered };
      });
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const { setConversationModelOverride, listModels, selectBotModel } = useBotModelActions({
    chatCtrlRef,
    activeHostRef,
    hostAccessRevisions,
    modelCatalogCache,
    botsRef,
    conversationsByBotRef,
    setBots,
    setConversationsByBot,
  });

  return useMemo(
    () => ({
      listBotConversations,
      createBotConversation,
      renameBotConversation,
      ...titleAndQueueActions,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      setConversationModelOverride,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      retryBotMessage,
      editAndResendBotMessage,
      sendBotMessage,
      retryOutboxMessage,
      cancelOutboxMessage,
      flushHostOutbox,
      steerOrQueueBotMessage,
      cancelRun,
      updateQueuedMessage,
      reorderQueuedMessages,
      listModels,
      selectBotModel,
    }),
    [
      listBotConversations,
      createBotConversation,
      renameBotConversation,
      titleAndQueueActions,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      setConversationModelOverride,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      retryBotMessage,
      editAndResendBotMessage,
      sendBotMessage,
      retryOutboxMessage,
      cancelOutboxMessage,
      flushHostOutbox,
      steerOrQueueBotMessage,
      cancelRun,
      updateQueuedMessage,
      reorderQueuedMessages,
      listModels,
      selectBotModel,
    ],
  );
}
