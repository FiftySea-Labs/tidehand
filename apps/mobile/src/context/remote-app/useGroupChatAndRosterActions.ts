import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import { clearSessionRuntimeSummaryOnRead, type StructuredContextRef } from '@tidehand/composer-kit';
import {
  RemoteProtocolError,
  type MessageCardActionMeta,
  type RemoteRpcClient,
  type WorkspaceFrameCache,
} from '@tidehand/remote-protocol';
import {
  resolveMobileA2uiSendPayload,
  type A2uiSurfaceActionInput,
  type createAttentionController,
} from '../../features/attention/attentionStore';
import type { createBotChatController, MobileBotSummary } from '../../features/bots/botChatStore';
import type { MobileRunInspectDetail } from '../../features/bots/controlAndInsightsStore';
import { toCacheableGroupMessages } from '../../features/cache/workspaceCacheBridge';
import type {
  createFlowController,
  MobileFlowGroup,
  MobileFlowSummary,
  MobileScheduleSummary,
} from '../../features/flows/flowStore';
import {
  normalizeMobileGroupFailedRun,
  type MobileBotGroup,
  type MobileGroupChat,
  type MobileGroupFailedRun,
  type MobileGroupMessage,
  type MobileGroupRound,
  type MobileGroupSession,
  type MobileSidebarItemRef,
  type MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import { isTransientOutboxError } from '../../features/bots/durableOutbox';
import { requireOnlineHandle } from '../../features/groups/groupSendHelper';
import type { DurableReadQueueStore } from '../../features/inbox/durableReadQueue';
import {
  applyOptimisticSessionReadToInbox,
  computeLocalVisibleReadWatermark,
  computeNextEntityUnreadCountAfterRead,
  extractAuthoritativeReadWatermark,
} from '../../features/inbox/unreadSyncHelpers';
import { useAttentionStore, useChatStore, useRunStreamStore } from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';

export interface GroupChatAndRosterActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  refreshWorkspace: () => Promise<void>;
  loadBotConversation: (
    botId: string,
    sessionId?: string,
    options?: { loadOlder?: boolean },
  ) => Promise<string | undefined>;
  sendBotMessage: (
    botId: string,
    sessionId: string,
    text: string,
    attachmentIds?: string[],
    attachmentPreviews?: never,
    location?: never,
    contextRefs?: never,
    cardAction?: MessageCardActionMeta,
  ) => Promise<unknown>;
  registerGroupRunStreams: (
    rpc: RemoteRpcClient,
    groupChatId: string,
    groupSessionId: string,
    runIds: string[],
    roundId?: string,
  ) => Promise<void>;
  clearRunTarget: (runId: string) => void;
  runPageCacheWrite: (hostId: string, operation: () => Promise<void>) => void;
  setProjectedGroupSessions: (groupChatId: string, incoming: MobileGroupSession[]) => void;
  setProjectedGroupMessages: (sessionId: string, incoming: readonly MobileGroupMessage[]) => void;
  workspaceCache: WorkspaceFrameCache;
  durableReadQueue: DurableReadQueueStore;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  attentionCtrlsByHostRef: React.MutableRefObject<Map<string, ReturnType<typeof createAttentionController>>>;
  groupSessionsByChatRef: React.MutableRefObject<Record<string, MobileGroupSession[]>>;
  activeGroupSessionRef: React.MutableRefObject<Map<string, string>>;
  setSidebarPrefs: React.Dispatch<React.SetStateAction<MobileSidebarPrefs | null>>;
  setBotGroups: React.Dispatch<React.SetStateAction<MobileBotGroup[]>>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setFlowGroups: React.Dispatch<React.SetStateAction<MobileFlowGroup[]>>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setGroupSessionsByChat: React.Dispatch<React.SetStateAction<Record<string, MobileGroupSession[]>>>;
  setGroupMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileGroupMessage[]>>>;
}

export function useGroupChatAndRosterActions(deps: GroupChatAndRosterActionDeps) {
  const {
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    sendBotMessage,
    registerGroupRunStreams,
    clearRunTarget,
    runPageCacheWrite,
    setProjectedGroupSessions,
    setProjectedGroupMessages,
    workspaceCache,
    durableReadQueue,
    activeHostRef,
    chatCtrlRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    groupSessionsByChatRef,
    activeGroupSessionRef,
    setSidebarPrefs,
    setBotGroups,
    setBots,
    setGroupChats,
    setFlowGroups,
    setFlows,
    setSchedules,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
  } = deps;

  const toggleSidebarPin = useCallback(
    async (kind: 'bot' | 'group' | 'flow', id: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.togglePin', { ref: { kind, id } });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc, setSidebarPrefs],
  );

  const setSidebarSortMode = useCallback(
    async (mode: 'recent' | 'manual') => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.setSortMode', { sortMode: mode });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc, setSidebarPrefs],
  );

  const reorderSidebarItems = useCallback(
    async (itemOrder: MobileSidebarItemRef[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.reorder', { itemOrder });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc, setSidebarPrefs],
  );

  const reorderSidebarPins = useCallback(
    async (pins: MobileSidebarItemRef[]) => {
      const rpc = requireOnlineHandle(getActiveRpc());
      const next = await rpc.invoke<MobileSidebarPrefs>('sidebarPrefs.reorder', { pins });
      if (next) setSidebarPrefs(next);
    },
    [getActiveRpc, setSidebarPrefs],
  );

  const assignBotGroup = useCallback(
    async (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.assign', { ref, groupId });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  const createBotGroup = useCallback(
    async (
      name: string,
      initialMembers?: Array<{ kind: 'bot' | 'group'; id: string }>,
    ): Promise<MobileBotGroup | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileBotGroup>('botGroups.create', {
        name,
        ...(initialMembers?.length ? { initialMembers } : {}),
      });
      const [groups, botsList, groupChatsList] = await Promise.all([
        rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
        chatCtrlRef.current?.listBots().catch(() => null) ?? Promise.resolve(null),
        rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
      ]);
      if (Array.isArray(groups)) setBotGroups(groups);
      if (botsList) setBots(botsList);
      if (Array.isArray(groupChatsList)) setGroupChats(groupChatsList);
      return created;
    },
    [chatCtrlRef, getActiveRpc, setBotGroups, setBots, setGroupChats],
  );

  const renameBotGroup = useCallback(
    async (id: string, name: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.rename', { id, name, expectedVersion });
      const groups = await rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null);
      if (Array.isArray(groups)) setBotGroups(groups);
    },
    [getActiveRpc, setBotGroups],
  );

  const reorderBotGroups = useCallback(
    async (orderedIds: string[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = await rpc.invoke<MobileBotGroup[]>('botGroups.reorder', { orderedIds });
      if (Array.isArray(updated)) setBotGroups(updated);
    },
    [getActiveRpc, setBotGroups],
  );

  const deleteBotGroup = useCallback(
    async (id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('botGroups.delete', { id, expectedVersion });
      const [groups, botsList, groupChatsList] = await Promise.all([
        rpc.invoke<MobileBotGroup[]>('botGroups.list', {}).catch(() => null),
        chatCtrlRef.current?.listBots().catch(() => null) ?? Promise.resolve(null),
        rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null),
      ]);
      if (Array.isArray(groups)) setBotGroups(groups);
      if (botsList) setBots(botsList);
      if (Array.isArray(groupChatsList)) setGroupChats(groupChatsList);
    },
    [chatCtrlRef, getActiveRpc, setBotGroups, setBots, setGroupChats],
  );

  const assignFlowGroup = useCallback(
    async (flowId: string, groupId: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.assign', { flowId, groupId });
      await refreshWorkspace();
    },
    [getActiveRpc, refreshWorkspace],
  );

  const createFlowGroup = useCallback(
    async (name: string, initialFlowIds?: string[]): Promise<MobileFlowGroup | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileFlowGroup>('flowGroups.create', {
        name,
        ...(initialFlowIds?.length ? { initialFlowIds } : {}),
      });
      const [groups, overview] = await Promise.all([
        rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null),
        flowCtrlRef.current?.listOverview().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (Array.isArray(groups)) setFlowGroups(groups);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      return created;
    },
    [flowCtrlRef, getActiveRpc, setFlowGroups, setFlows, setSchedules],
  );

  const renameFlowGroup = useCallback(
    async (groupId: string, name: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.rename', { groupId, name, expectedVersion });
      const groups = await rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null);
      if (Array.isArray(groups)) setFlowGroups(groups);
    },
    [getActiveRpc, setFlowGroups],
  );

  const reorderFlowGroups = useCallback(
    async (groupIds: string[]) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = await rpc.invoke<MobileFlowGroup[]>('flowGroups.reorder', { groupIds });
      if (Array.isArray(updated)) setFlowGroups(updated);
    },
    [getActiveRpc, setFlowGroups],
  );

  const deleteFlowGroup = useCallback(
    async (groupId: string, expectedVersion?: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('flowGroups.delete', {
        groupId,
        ...(typeof expectedVersion === 'number' ? { expectedVersion } : {}),
      });
      const [groups, overview] = await Promise.all([
        rpc.invoke<MobileFlowGroup[]>('flowGroups.list', {}).catch(() => null),
        flowCtrlRef.current?.listOverview().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (Array.isArray(groups)) setFlowGroups(groups);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
    },
    [flowCtrlRef, getActiveRpc, setFlowGroups, setFlows, setSchedules],
  );

  const loadGroupConversation = useCallback(
    async (groupChatId: string, requestedSessionId?: string): Promise<string | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return requestedSessionId ?? groupSessionsByChatRef.current[groupChatId]?.[0]?.id;
      const sessions = await rpc.invoke<MobileGroupSession[]>('groupChats.sessions.list', {
        groupChatId,
        includeArchived: true,
      });
      setProjectedGroupSessions(groupChatId, sessions);
      const target =
        (requestedSessionId ? sessions.find((s) => s.id === requestedSessionId) : undefined) ??
        sessions.find((s) => !s.archived) ??
        sessions[0];
      if (!target) return undefined;
      activeGroupSessionRef.current.set(groupChatId, target.id);
      const page = await rpc.invoke<{ items: MobileGroupMessage[]; failedRuns?: unknown[] }>(
        'groupChats.messages.page',
        {
          groupChatId,
          groupSessionId: target.id,
          limit: 80,
        },
      );
      const items = page?.items ?? [];
      setProjectedGroupMessages(target.id, items);
      if (Array.isArray(page?.failedRuns)) {
        const normalizedFailed = page.failedRuns
          .map(normalizeMobileGroupFailedRun)
          .filter((entry): entry is MobileGroupFailedRun => Boolean(entry));
        useRunStreamStore.getState().setGroupSessionFailedRuns(target.id, normalizedFailed);
      }
      if (activeHostRef.current) {
        const currentHostId = activeHostRef.current.hostId;
        runPageCacheWrite(currentHostId, () =>
          workspaceCache.saveGroupSessionSnapshot(currentHostId, {
            groupChatId,
            sessionId: target.id,
            title: target.title,
            updatedAt: Date.now(),
            messages: toCacheableGroupMessages(items),
          }),
        );
      }
      void rpc.subscribe([`group:${groupChatId}:sessions`]).catch(() => {});
      return target.id;
    },
    [
      activeGroupSessionRef,
      activeHostRef,
      getActiveRpc,
      groupSessionsByChatRef,
      runPageCacheWrite,
      setProjectedGroupMessages,
      setProjectedGroupSessions,
      workspaceCache,
    ],
  );

  const sendGroupMessage = useCallback(
    async (
      groupChatId: string,
      sessionId: string | undefined,
      text: string,
      replyToMessageId?: string,
      contextRefs?: StructuredContextRef[],
      cardAction?: MessageCardActionMeta,
      projectId?: string,
      dispatchMode?: 'parallel' | 'sequential',
    ) => {
      const rpc = requireOnlineHandle(getActiveRpc());
      const reqId = `mob_grp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{
        groupSessionId: string;
        sessionId?: string;
        roundId?: string;
        runIds?: string[];
        rolledOverFromSessionId?: string;
        rolloverReason?: 'daily_idle' | 'context_threshold';
      }>('groupChats.send', {
        groupChatId,
        groupSessionId: sessionId,
        requestId: reqId,
        text,
        ...(!sessionId && projectId ? { projectId } : {}),
        ...(dispatchMode ? { dispatchMode } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(contextRefs?.length ? { contextRefs } : {}),
        ...(cardAction ? { cardAction } : {}),
      });
      const targetSid = res?.groupSessionId ?? res?.sessionId ?? sessionId;
      if (targetSid && Array.isArray(res?.runIds) && res.runIds.length > 0) {
        await registerGroupRunStreams(rpc, groupChatId, targetSid, res.runIds, res.roundId);
      }
      await loadGroupConversation(groupChatId, targetSid);
      return {
        groupSessionId: targetSid,
        sessionId: targetSid,
        ...(res?.rolledOverFromSessionId ? { rolledOverFromSessionId: res.rolledOverFromSessionId } : {}),
        ...(res?.rolloverReason ? { rolloverReason: res.rolloverReason } : {}),
      };
    },
    [getActiveRpc, loadGroupConversation, registerGroupRunStreams],
  );

  const submitA2uiAction = useCallback(
    async (input: A2uiSurfaceActionInput) => {
      const hostId = activeHostRef.current?.hostId;
      const attCtrl = hostId ? attentionCtrlsByHostRef.current.get(hostId) : undefined;
      const rpc = getActiveRpc();
      if (!attCtrl || !rpc) {
        throw new RemoteProtocolError('HOST_OFFLINE');
      }
      const blockId = input.blockId ?? input.surfaceId ?? '';
      if (typeof input.dismiss === 'boolean') {
        if (!blockId.startsWith('md-a2ui-')) {
          await attCtrl.submitA2uiAction(input);
          if (input.botId && input.sessionId) {
            await loadBotConversation(input.botId, input.sessionId).catch(() => {});
          } else if (input.groupChatId && input.groupSessionId) {
            await loadGroupConversation(input.groupChatId, input.groupSessionId).catch(() => {});
          }
        }
        return;
      }
      const { text: payloadText, cardAction } = resolveMobileA2uiSendPayload(input);

      if (input.botId && input.sessionId) {
        if (!chatCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
        await sendBotMessage(
          input.botId,
          input.sessionId,
          payloadText,
          undefined,
          undefined,
          undefined,
          undefined,
          cardAction,
        );
        if (!blockId.startsWith('md-a2ui-')) {
          await attCtrl.submitA2uiAction(input).catch(() => {});
        }
        await loadBotConversation(input.botId, input.sessionId).catch(() => {});
        return;
      }

      if (input.groupChatId && input.groupSessionId) {
        await sendGroupMessage(input.groupChatId, input.groupSessionId, payloadText, undefined, undefined, cardAction);
        if (!blockId.startsWith('md-a2ui-')) {
          await attCtrl.submitA2uiAction(input).catch(() => {});
        }
        await loadGroupConversation(input.groupChatId, input.groupSessionId).catch(() => {});
        return;
      }

      // Run-only fallback: inspect the run first so BOT/Group runs always dispatch BEFORE locking DB state.
      if (input.runId) {
        const inspected = await rpc
          .invoke<MobileRunInspectDetail>('runs.get', { runId: input.runId })
          .catch(() => null);
        const req = inspected?.request;
        if (req?.trigger === 'group_message' && req.target?.groupChatId && req.target?.groupSessionId) {
          await sendGroupMessage(
            req.target.groupChatId,
            req.target.groupSessionId,
            payloadText,
            undefined,
            undefined,
            cardAction,
          );
          if (!blockId.startsWith('md-a2ui-')) {
            await attCtrl.submitA2uiAction(input).catch(() => {});
          }
          await loadGroupConversation(req.target.groupChatId, req.target.groupSessionId).catch(() => {});
          return;
        }
        if (req?.executor?.kind === 'bot' && req.executor.id && req.target?.sessionId) {
          if (!chatCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
          await sendBotMessage(
            req.executor.id,
            req.target.sessionId,
            payloadText,
            undefined,
            undefined,
            undefined,
            undefined,
            cardAction,
          );
          if (!blockId.startsWith('md-a2ui-')) {
            await attCtrl.submitA2uiAction(input).catch(() => {});
          }
          await loadBotConversation(req.executor.id, req.target.sessionId).catch(() => {});
          return;
        }
      }

      if (!blockId.startsWith('md-a2ui-')) {
        await attCtrl.submitA2uiAction(input);
      }
    },
    [
      activeHostRef,
      attentionCtrlsByHostRef,
      chatCtrlRef,
      getActiveRpc,
      loadBotConversation,
      loadGroupConversation,
      sendBotMessage,
      sendGroupMessage,
    ],
  );

  const cancelGroupRound = useCallback(
    async (roundId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.cancelRound', { roundId });
    },
    [getActiveRpc],
  );

  const cancelGroupMemberRun = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.cancelMemberRun', { runId });
      clearRunTarget(runId);
    },
    [clearRunTarget, getActiveRpc],
  );

  const createGroupChat = useCallback(
    async (input: {
      name: string;
      memberBotIds: string[];
      leadBotId?: string;
      defaultResponder?: 'lead' | 'mentions_only';
      dispatchMode?: 'parallel' | 'sequential';
      maxHops?: number;
      allowHandoff?: boolean;
      groupId?: string;
      instructions?: string;
    }): Promise<MobileGroupChat | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileGroupChat>('groupChats.save', input);
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      return created;
    },
    [getActiveRpc, setGroupChats],
  );

  const createGroupChatFromBot = useCallback(
    async (input: {
      sourceBotId: string;
      sourceSessionId?: string;
      memberBotIds: string[];
      name: string;
      defaultResponder?: 'lead' | 'mentions_only';
      dispatchMode?: 'parallel' | 'sequential';
      maxHops?: number;
      allowHandoff?: boolean;
      groupId?: string;
      instructions?: string;
      includeRecentSummary: boolean;
    }): Promise<MobileGroupChat | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const res = await rpc.invoke<{ groupChat: MobileGroupChat; session?: MobileGroupSession }>(
        'groupChats.createFromBot',
        input,
      );
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      return res?.groupChat;
    },
    [getActiveRpc, setGroupChats],
  );

  const updateGroupChat = useCallback(
    async (
      groupChatId: string,
      expectedVersion: number,
      patch: {
        name?: string;
        instructions?: string;
        defaultResponder?: 'lead' | 'mentions_only';
        dispatchMode?: 'parallel' | 'sequential';
        maxHops?: number;
        allowHandoff?: boolean;
        groupId?: string | null;
      },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.save', { id: groupChatId, expectedVersion, ...patch });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc, setGroupChats],
  );

  const updateGroupChatMembers = useCallback(
    async (
      groupChatId: string,
      expectedVersion: number,
      patch: { addBotIds?: string[]; removeBotIds?: string[]; leadBotId?: string },
    ) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.updateMembers', { groupChatId, expectedVersion, ...patch });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
      const activeSid = activeGroupSessionRef.current.get(groupChatId);
      if (activeSid) {
        void loadGroupConversation(groupChatId, activeSid).catch(() => {});
      }
    },
    [activeGroupSessionRef, getActiveRpc, loadGroupConversation, setGroupChats],
  );

  const archiveGroupChat = useCallback(
    async (groupChatId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.archive', { groupChatId, expectedVersion });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc, setGroupChats],
  );

  const restoreGroupChat = useCallback(
    async (groupChatId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.restore', { groupChatId, expectedVersion });
      const list = await rpc.invoke<MobileGroupChat[]>('groupChats.list', {}).catch(() => null);
      if (Array.isArray(list)) setGroupChats(list);
    },
    [getActiveRpc, setGroupChats],
  );

  const createGroupSession = useCallback(
    async (
      groupChatId: string,
      title?: string,
      options?: { projectId?: string },
    ): Promise<MobileGroupSession | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileGroupSession>('groupChats.sessions.create', {
        groupChatId,
        ...(title ? { title } : {}),
        ...(options?.projectId ? { projectId: options.projectId } : {}),
      });
      if (created) {
        setGroupSessionsByChat((prev) => ({
          ...prev,
          [groupChatId]: [created, ...(prev[groupChatId] ?? []).filter((s) => s.id !== created.id)],
        }));
        setGroupMessagesBySession((prev) => ({ ...prev, [created.id]: [] }));
        activeGroupSessionRef.current.set(groupChatId, created.id);
      }
      return created;
    },
    [activeGroupSessionRef, getActiveRpc, setGroupMessagesBySession, setGroupSessionsByChat],
  );

  const renameGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string, title: string) => {
      const rpc = getActiveRpc();
      const trimmed = title.trim();
      if (!rpc || !trimmed) return;
      await rpc.invoke('groupChats.sessions.rename', { groupChatId, groupSessionId, title: trimmed });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, title: trimmed } : s)),
      }));
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const regenerateGroupSessionTitle = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const updated = (await rpc.invoke('groupChats.sessions.regenerateTitle', { groupChatId, groupSessionId })) as
        | { title?: string; titleSource?: MobileGroupSession['titleSource']; version?: number }
        | undefined;
      if (updated?.title) {
        setGroupSessionsByChat((prev) => ({
          ...prev,
          [groupChatId]: (prev[groupChatId] ?? []).map((s) =>
            s.id === groupSessionId
              ? {
                  ...s,
                  title: updated.title!,
                  ...(updated.titleSource ? { titleSource: updated.titleSource } : {}),
                }
              : s,
          ),
        }));
      }
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const setGroupSessionPinned = useCallback(
    async (groupChatId: string, groupSessionId: string, pinned: boolean) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.setPinned', { groupChatId, groupSessionId, pinned });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) =>
          s.id === groupSessionId
            ? {
                ...s,
                pinned,
                runtimeSummary: s.runtimeSummary ? { ...s.runtimeSummary, pinned } : s.runtimeSummary,
              }
            : s,
        ),
      }));
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const markGroupReadInFlightRef = useRef<Set<string>>(new Set());

  const markGroupSessionRead = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const inFlightKey = `${groupChatId}:${groupSessionId}`;
      if (markGroupReadInFlightRef.current.has(inFlightKey)) return;
      markGroupReadInFlightRef.current.add(inFlightKey);
      const capturedHostId = activeHostRef.current?.hostId;

      const applyLocalGroupReadState = (readWatermark: number) => {
        if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return;
        const attentionState = useAttentionStore.getState();
        const activeHostId = activeHostRef.current?.hostId;
        const currentInbox = activeHostId
          ? (attentionState.unifiedInboxByHost[activeHostId] ?? attentionState.unifiedInbox)
          : attentionState.unifiedInbox;
        const hasActiveGroupRun =
          (useRunStreamStore.getState().activeRunsByGroupSession[groupSessionId]?.length ?? 0) > 0;
        setGroupSessionsByChat((prev) => ({
          ...prev,
          [groupChatId]: (prev[groupChatId] ?? []).map((s) =>
            s.id === groupSessionId
              ? {
                  ...s,
                  lastReadAt: Math.max(s.lastReadAt ?? 0, readWatermark),
                  ...(s.runtimeSummary
                    ? {
                        runtimeSummary: clearSessionRuntimeSummaryOnRead(s.runtimeSummary, {
                          isRunning: hasActiveGroupRun,
                        }),
                      }
                    : {}),
                }
              : s,
          ),
        }));
        const { snapshot: nextInbox, changed: inboxChanged } = applyOptimisticSessionReadToInbox({
          snapshot: currentInbox,
          entityKind: 'group',
          entityId: groupChatId,
          sessionId: groupSessionId,
          readAtMs: readWatermark,
        });
        if (inboxChanged && activeHostId) {
          attentionState.syncUnifiedInbox(activeHostId, nextInbox, activeHostId);
        }
        const entitySessions = groupSessionsByChatRef.current[groupChatId];
        setGroupChats((prev) => {
          let changed = false;
          const next = prev.map((gc) => {
            if (gc.id !== groupChatId) return gc;
            const nextUnread = computeNextEntityUnreadCountAfterRead({
              entityKind: 'group',
              entityId: groupChatId,
              sessionId: groupSessionId,
              currentUnreadCount: gc.unreadCount,
              nextInboxSnapshot: nextInbox,
              entitySessions,
            });
            if ((gc.unreadCount ?? 0) === nextUnread) return gc;
            changed = true;
            return { ...gc, unreadCount: nextUnread };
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
        const currentSession = (groupSessionsByChatRef.current[groupChatId] ?? []).find((s) => s.id === groupSessionId);
        const cachedMessages = useChatStore.getState().groupMessagesBySession[groupSessionId];
        // Strictly use locally visible message/session timestamps (never Date.now()) before server ack
        // so offline reads never mask newer host replies on reconnect.
        localVisibleWatermark = computeLocalVisibleReadWatermark({
          entityKind: 'group',
          entityId: groupChatId,
          sessionId: groupSessionId,
          session: currentSession,
          inboxSnapshot: currentInbox,
          cachedMessages,
        });
        if (localVisibleWatermark > 0) {
          applyLocalGroupReadState(localVisibleWatermark);
          if (capturedHostId) {
            await durableReadQueue
              .enqueue({
                hostId: capturedHostId,
                entityKind: 'group',
                entityId: groupChatId,
                sessionId: groupSessionId,
                readWatermarkMs: localVisibleWatermark,
              })
              .catch(() => {
                // Best-effort durable read persistence.
              });
          }
        }
        const rpc = getActiveRpc();
        if (!rpc) return;
        const updatedSession = await rpc.invoke<
          { lastReadAt?: number; readByPrincipal?: Record<string, number> } | undefined
        >('groupChats.sessions.markRead', { groupChatId, groupSessionId });
        if (capturedHostId && localVisibleWatermark > 0) {
          await durableReadQueue
            .remove(capturedHostId, 'group', groupChatId, groupSessionId, localVisibleWatermark)
            .catch(() => {
              // Best-effort queue cleanup after host ack.
            });
        }
        if (capturedHostId && activeHostRef.current?.hostId !== capturedHostId) return;
        const authoritativeWatermark = extractAuthoritativeReadWatermark(
          updatedSession,
          localVisibleWatermark > 0 ? localVisibleWatermark : undefined,
        );
        if (authoritativeWatermark > localVisibleWatermark) {
          applyLocalGroupReadState(authoritativeWatermark);
        }
      } catch (err) {
        if (capturedHostId && localVisibleWatermark > 0 && !isTransientOutboxError(err)) {
          await durableReadQueue.remove(capturedHostId, 'group', groupChatId, groupSessionId).catch(() => {
            // Drop deterministic markRead failure from durable queue.
          });
        }
      } finally {
        markGroupReadInFlightRef.current.delete(inFlightKey);
      }
    },
    [activeHostRef, durableReadQueue, getActiveRpc, groupSessionsByChatRef, setGroupChats, setGroupSessionsByChat],
  );

  const archiveGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.archive', { groupChatId, groupSessionId });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, archived: true } : s)),
      }));
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const restoreGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.restore', { groupChatId, groupSessionId });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).map((s) => (s.id === groupSessionId ? { ...s, archived: false } : s)),
      }));
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const deleteGroupSession = useCallback(
    async (groupChatId: string, groupSessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('groupChats.sessions.delete', {
        groupChatId,
        groupSessionId,
        confirmed: true,
        confirmedHighRisk: true,
      });
      setGroupSessionsByChat((prev) => ({
        ...prev,
        [groupChatId]: (prev[groupChatId] ?? []).filter((s) => s.id !== groupSessionId),
      }));
    },
    [getActiveRpc, setGroupSessionsByChat],
  );

  const retryGroupMemberRun = useCallback(
    async (runId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const reqId = `mob_grp_retry_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{ groupChatId: string; groupSessionId: string; roundId?: string; runId?: string }>(
        'groupChats.retry',
        { runId, requestId: reqId },
      );
      if (res?.runId && res.groupChatId && res.groupSessionId) {
        useRunStreamStore.getState().removeGroupSessionFailedRun(res.groupSessionId, runId);
        await registerGroupRunStreams(rpc, res.groupChatId, res.groupSessionId, [res.runId], res.roundId);
      }
    },
    [getActiveRpc, registerGroupRunStreams],
  );

  const dismissGroupFailedRun = useCallback(
    async (groupSessionId: string, botId: string | undefined, runId: string) => {
      useRunStreamStore.getState().dismissGroupSessionFailedRun(groupSessionId, runId);
      const rpc = getActiveRpc();
      if (!rpc) return;
      const ref = botId ? `group:${groupSessionId}:${botId}` : `group:${groupSessionId}`;
      await rpc
        .invoke('inbox.dismiss', {
          itemIds: [`failed_bot_turn:grouprun:${runId}`, `failed_bot_turn:${ref}`, `switch_offer:${runId}`],
        })
        .catch(() => {});
    },
    [getActiveRpc],
  );

  const getGroupRound = useCallback(
    async (roundId: string): Promise<MobileGroupRound | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileGroupRound>('groupChats.rounds.get', { roundId }).catch(() => null);
    },
    [getActiveRpc],
  );

  return useMemo(
    () => ({
      toggleSidebarPin,
      setSidebarSortMode,
      reorderSidebarItems,
      reorderSidebarPins,
      assignBotGroup,
      createBotGroup,
      renameBotGroup,
      reorderBotGroups,
      deleteBotGroup,
      assignFlowGroup,
      createFlowGroup,
      renameFlowGroup,
      reorderFlowGroups,
      deleteFlowGroup,
      loadGroupConversation,
      sendGroupMessage,
      submitA2uiAction,
      cancelGroupRound,
      cancelGroupMemberRun,
      createGroupChat,
      createGroupChatFromBot,
      updateGroupChat,
      updateGroupChatMembers,
      archiveGroupChat,
      restoreGroupChat,
      createGroupSession,
      renameGroupSession,
      regenerateGroupSessionTitle,
      setGroupSessionPinned,
      markGroupSessionRead,
      archiveGroupSession,
      restoreGroupSession,
      deleteGroupSession,
      retryGroupMemberRun,
      dismissGroupFailedRun,
      getGroupRound,
    }),
    [
      toggleSidebarPin,
      setSidebarSortMode,
      reorderSidebarItems,
      reorderSidebarPins,
      assignBotGroup,
      createBotGroup,
      renameBotGroup,
      reorderBotGroups,
      deleteBotGroup,
      assignFlowGroup,
      createFlowGroup,
      renameFlowGroup,
      reorderFlowGroups,
      deleteFlowGroup,
      loadGroupConversation,
      sendGroupMessage,
      submitA2uiAction,
      cancelGroupRound,
      cancelGroupMemberRun,
      createGroupChat,
      createGroupChatFromBot,
      updateGroupChat,
      updateGroupChatMembers,
      archiveGroupChat,
      restoreGroupChat,
      createGroupSession,
      renameGroupSession,
      regenerateGroupSessionTitle,
      setGroupSessionPinned,
      markGroupSessionRead,
      archiveGroupSession,
      restoreGroupSession,
      deleteGroupSession,
      retryGroupMemberRun,
      dismissGroupFailedRun,
      getGroupRound,
    ],
  );
}
