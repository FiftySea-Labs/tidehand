import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import { Platform } from 'react-native';
import * as Localization from 'expo-localization';
import type { MentionCandidate, StructuredContextRef } from '@tidehand/composer-kit';
import {
  RemoteProtocolError,
  type MobileLocationSnapshot,
  type RemoteRpcClient,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import { toCacheableConversations } from '../../features/cache/workspaceCacheBridge';
import type {
  createBotChatController,
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import { buildMobileClientContext } from '../../features/location/locationClient';
import { isRunStatusActive, useFlowStore, useRosterStore, useRunStreamStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { QueuedSessionRun, RunTarget } from './types';

export interface BotConversationActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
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

export function useBotConversationActions(deps: BotConversationActionDeps) {
  const {
    getActiveRpc,
    chatCtrlRef,
    activeHostRef,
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
  const inFlightBotConvListRef = useRef<Map<string, Promise<MobileConversationItem[]>>>(new Map());

  const listBotConversations = useCallback(
    async (botId: string): Promise<MobileConversationItem[]> => {
      const trimmedBotId = botId.trim();
      if (!trimmedBotId) return [];
      const ctrl = chatCtrlRef.current;
      const requestHostId = activeHostRef.current?.hostId ?? '';
      if (!ctrl) {
        const cached = conversationsByBotRef.current[trimmedBotId];
        if (cached) return cached;
        throw new RemoteProtocolError('HOST_OFFLINE');
      }

      const inFlightKey = `${requestHostId}:${trimmedBotId}`;
      const existingInFlight = inFlightBotConvListRef.current.get(inFlightKey);
      if (existingInFlight) return existingInFlight;

      const listSeq = (convListSeqByBotRef.current.get(trimmedBotId) ?? 0) + 1;
      convListSeqByBotRef.current.set(trimmedBotId, listSeq);

      const promise = ctrl
        .listConversations(trimmedBotId)
        .then((raw) => {
          const convs = Array.isArray(raw) ? raw : [];
          if (
            activeHostRef.current?.hostId === requestHostId &&
            convListSeqByBotRef.current.get(trimmedBotId) === listSeq
          ) {
            setProjectedBotConversations(trimmedBotId, convs);
            if (requestHostId && convs.length > 0) {
              runPageCacheWrite(requestHostId, () =>
                workspaceCache.saveBotConversations(requestHostId, {
                  [trimmedBotId]: toCacheableConversations(trimmedBotId, convs),
                }),
              );
            }
          }
          return convs;
        })
        .finally(() => {
          if (inFlightBotConvListRef.current.get(inFlightKey) === promise) {
            inFlightBotConvListRef.current.delete(inFlightKey);
          }
        });

      inFlightBotConvListRef.current.set(inFlightKey, promise);
      return promise;
    },
    [
      activeHostRef,
      chatCtrlRef,
      convListSeqByBotRef,
      conversationsByBotRef,
      runPageCacheWrite,
      setProjectedBotConversations,
      workspaceCache,
    ],
  );

  const createBotConversation = useCallback(
    async (botId: string, title?: string): Promise<MobileConversationItem | undefined> => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return undefined;
      const created = await ctrl.createConversation(botId, title);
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

  const archiveBotConversation = useCallback(
    async (botId: string, sessionId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      let current = (conversationsByBotRef.current[botId] ?? []).find((c) => c.id === sessionId);
      if (typeof current?.version !== 'number') {
        const fresh = await ctrl.listConversations(botId).catch(() => null);
        if (fresh) {
          setConversationsByBot((prev) => ({ ...prev, [botId]: fresh }));
          current = fresh.find((c) => c.id === sessionId);
        }
      }
      try {
        await ctrl.archiveConversation(botId, sessionId, current?.version);
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: (prev[botId] ?? []).filter((c) => c.id !== sessionId),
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
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.markConversationRead(botId, sessionId).catch(() => {});
      setConversationsByBot((prev) => ({
        ...prev,
        [botId]: (prev[botId] ?? []).map((c) =>
          c.id === sessionId && c.runtimeSummary?.unreadDone
            ? {
                ...c,
                runtimeSummary: {
                  ...c.runtimeSummary,
                  unreadDone: false,
                  state: c.runtimeSummary.state === 'unread_done' ? 'idle' : c.runtimeSummary.state,
                },
              }
            : c,
        ),
      }));
    },
    [chatCtrlRef, setConversationsByBot],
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
    async (botId: string, sessionId: string, messageId: string, text: string) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return;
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

  const sendBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      text: string,
      attachmentIds?: string[],
      attachmentPreviews?: MobileChatAttachment[],
      location?: MobileLocationSnapshot,
      contextRefs?: StructuredContextRef[],
    ) => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || (!trimmed && !attachmentIds?.length && !contextRefs?.length)) return;
      useRunStreamStore.getState().setSessionFailedRun(sessionId, null);
      const optimistic: MobileChatMessage = {
        id: `local-${Date.now()}`,
        role: 'user',
        text: trimmed,
        createdAt: Date.now(),
        pending: true,
        attachmentIds,
        ...(attachmentPreviews?.length ? { attachments: attachmentPreviews } : {}),
      };
      const localUriById = new Map(
        (attachmentPreviews ?? []).filter((a) => Boolean(a.id && a.localUri)).map((a) => [a.id, a.localUri!]),
      );
      setMessagesBySession((prev) => ({
        ...prev,
        [sessionId]: [...(prev[sessionId] ?? []), optimistic],
      }));
      const calendar = Localization.getCalendars()[0];
      const localeInfo = Localization.getLocales()[0];
      const clientContext = buildMobileClientContext({
        platform: Platform.OS === 'android' ? 'android' : 'ios',
        timezone: calendar?.timeZone ?? undefined,
        locale: localeInfo?.languageTag ?? undefined,
        location: location ?? undefined,
      });
      let res: { sessionId?: string; messageId?: string; runId?: string; requestId?: string };
      try {
        res = await ctrl.sendMessage({
          botId,
          sessionId,
          text: trimmed,
          attachmentIds,
          ...(clientContext ? { clientContext } : {}),
          contextRefs,
        });
      } catch (err) {
        // Remove the optimistic pending bubble on send failure so the composer rollback can let the user retry cleanly.
        setMessagesBySession((prev) => ({
          ...prev,
          [sessionId]: (prev[sessionId] ?? []).filter((m) => m.id !== optimistic.id),
        }));
        throw err;
      }
      if (res.runId) {
        const existingActive = useRunStreamStore.getState().activeRunsBySession[sessionId];
        const hasOtherActiveRun = Boolean(
          existingActive && existingActive.runId !== res.runId && isRunStatusActive(existingActive.status),
        );
        const optimisticStatus = hasOtherActiveRun ? 'queued' : 'preparing';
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
            nextBeforeSeqRef.current[sessionId] = page.nextBeforeSeq;
            setHasMoreBySession((prev) => ({ ...prev, [sessionId]: page.hasMore }));
            const hydratedMessages =
              localUriById.size > 0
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
            setProjectedSessionMessages(sessionId, hydratedMessages);
          })
          .catch(() => {});
      }, 350);
    },
    [
      chatCtrlRef,
      nextBeforeSeqRef,
      registerRunTarget,
      setHasMoreBySession,
      setMessagesBySession,
      setProjectedSessionMessages,
    ],
  );

  const steerOrQueueBotMessage = useCallback(
    async (
      botId: string,
      sessionId: string,
      runId: string | undefined,
      text: string,
    ): Promise<{ delivery: 'steered' | 'queued'; runId?: string }> => {
      const ctrl = chatCtrlRef.current;
      const trimmed = text.trim();
      if (!ctrl || !trimmed) return { delivery: 'queued' };
      const res = await ctrl.steerOrQueue({ botId, sessionId, runId, text: trimmed });
      if (res.delivery === 'queued' && res.runId) {
        registerRunTarget(res.runId, { kind: 'bot', botId, sessionId });
        setQueuedBySession((prev) => ({
          ...prev,
          [sessionId]: [...(prev[sessionId] ?? []), { runId: res.runId!, text: trimmed }],
        }));
      }
      return res;
    },
    [chatCtrlRef, registerRunTarget, setQueuedBySession],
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

  const promoteQueuedToSteer = useCallback(
    async (sessionId: string, runId: string) => {
      const ctrl = chatCtrlRef.current;
      if (!ctrl) return;
      await ctrl.promoteQueuedToSteer(runId);
      setQueuedBySession((prev) => ({
        ...prev,
        [sessionId]: (prev[sessionId] ?? []).filter((item) => item.runId !== runId),
      }));
    },
    [chatCtrlRef, setQueuedBySession],
  );

  const listModels = useCallback(async (): Promise<MobileModelCatalog> => {
    if (!chatCtrlRef.current) return { connections: [], models: [], routes: [] };
    return chatCtrlRef.current.listModels();
  }, [chatCtrlRef]);

  const selectBotModel = useCallback(
    async (botId: string, selection: Record<string, unknown>) => {
      if (!chatCtrlRef.current) return;
      const bot = botsRef.current.find((b) => b.id === botId);
      await chatCtrlRef.current.selectModel(botId, selection, bot?.version);
      const updated = await chatCtrlRef.current.listBots().catch(() => null);
      if (updated) setBots(updated);
    },
    [botsRef, chatCtrlRef, setBots],
  );

  return useMemo(
    () => ({
      listBotConversations,
      createBotConversation,
      renameBotConversation,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      retryBotMessage,
      editAndResendBotMessage,
      sendBotMessage,
      steerOrQueueBotMessage,
      cancelRun,
      updateQueuedMessage,
      reorderQueuedMessages,
      promoteQueuedToSteer,
      listModels,
      selectBotModel,
    }),
    [
      listBotConversations,
      createBotConversation,
      renameBotConversation,
      archiveBotConversation,
      setConversationPinned,
      markConversationRead,
      setConversationPlanMode,
      exportConversationMarkdown,
      deleteConversationPreview,
      deleteConversation,
      getMentionCatalog,
      searchBotConversations,
      retryBotMessage,
      editAndResendBotMessage,
      sendBotMessage,
      steerOrQueueBotMessage,
      cancelRun,
      updateQueuedMessage,
      reorderQueuedMessages,
      promoteQueuedToSteer,
      listModels,
      selectBotModel,
    ],
  );
}
