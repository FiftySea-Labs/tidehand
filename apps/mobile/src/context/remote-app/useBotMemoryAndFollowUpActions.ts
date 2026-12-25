import type React from 'react';
import { useCallback, useMemo } from 'react';
import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import type {
  createBotChatController,
  MobileAsyncBotTask,
  MobileConversationItem,
} from '../../features/bots/botChatStore';
import type {
  MobileSubagentDiffPayload,
  MobileSubagentInspectPayload,
  MobileSubagentInspectResult,
  MobileSubagentWorktreeMeta,
} from '../../features/bots/subagentStepMeta';
import type {
  MobileControlActionRecord,
  MobileFollowUpRecord,
  MobileMemoryBudget,
  MobileMemoryCandidate,
  MobileMemoryItem,
  MobileMemoryReviewSettings,
  MobileMemoryReviewWriteMode,
  MobileMemoryUndoPreview,
  MobileMemoryUndoResult,
  MobileRewindCommitResult,
  MobileRewindPreview,
  MobileSessionContextSnapshot,
  MobileSideQuestionResult,
} from '../../features/bots/controlAndInsightsStore';
import { useRunStreamStore } from '../../stores/remoteStores';
import { seedOptimisticActiveRun, trackTriggeredBotRun } from './activeRunSyncHelpers';
import type { RunTarget } from './types';

export interface BotMemoryAndFollowUpDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  refreshWorkspace: () => Promise<void>;
  loadBotConversation: (
    botId: string,
    sessionId?: string,
    options?: { loadOlder?: boolean },
  ) => Promise<string | undefined>;
  registerRunTarget: (runId: string, target: RunTarget) => void;
  refreshBotSessionPage?: (botId: string, sessionId: string) => Promise<void>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
}

export function useBotMemoryAndFollowUpActions(deps: BotMemoryAndFollowUpDeps) {
  const {
    getActiveRpc,
    refreshWorkspace,
    loadBotConversation,
    registerRunTarget,
    refreshBotSessionPage,
    setConversationsByBot,
    chatCtrlRef,
  } = deps;

  const getBotMemory = useCallback(
    async (
      botId: string,
      id: string,
    ): Promise<{ memory: MobileMemoryItem | null; status: 'active' | 'paused' | 'retired' | 'deleted' }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      try {
        const res = await rpc.invoke<{
          memory: MobileMemoryItem | null;
          status: 'active' | 'paused' | 'retired' | 'deleted';
        }>('memory.get', { botId, id });
        if (res && typeof res === 'object' && 'status' in res) {
          return {
            memory: res.memory ?? null,
            status: res.memory ? res.status : 'deleted',
          };
        }
      } catch (err) {
        const rawCode = (err as { code?: unknown } | null)?.code;
        const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
        if (code === 'NOT_FOUND' || code === 'MEMORY_NOT_FOUND') {
          return { memory: null, status: 'deleted' };
        }
        const canFallback =
          code === 'UNKNOWN_ACTION' ||
          code === 'ACTION_NOT_ALLOWED' ||
          code === 'METHOD_NOT_FOUND' ||
          code === 'NOT_IMPLEMENTED' ||
          code === 'UNSUPPORTED_ACTION';
        if (!canFallback) throw err;
      }

      const rows = await rpc
        .invoke<MobileMemoryItem[]>('memory.list', { botId, statusFilter: 'all' })
        .catch(() => rpc.invoke<MobileMemoryItem[]>('memory.list', { botId, includeInactive: true }));
      const matched = Array.isArray(rows) ? rows.find((row) => row.id === id) : undefined;
      if (!matched) return { memory: null, status: 'deleted' };
      const status =
        matched.status === 'retired'
          ? 'retired'
          : matched.status === 'paused' || matched.enabled === false
            ? 'paused'
            : 'active';
      return { memory: matched, status };
    },
    [getActiveRpc],
  );

  const saveBotMemory = useCallback(
    async (input: {
      botId: string;
      id?: string;
      expectedVersion?: number;
      text: string;
      tier?: 'essential' | 'searchable';
      pinned?: boolean;
      until?: string | null;
    }): Promise<MobileMemoryItem | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.save', input);
    },
    [getActiveRpc],
  );

  const deleteBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.delete', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const setBotMemoryTier = useCallback(
    async (botId: string, id: string, expectedVersion: number, tier: 'essential' | 'searchable') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setTier', { botId, id, expectedVersion, tier });
    },
    [getActiveRpc],
  );

  const setBotMemoryPinned = useCallback(
    async (botId: string, id: string, expectedVersion: number, pinned: boolean) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setPinned', { botId, id, expectedVersion, pinned });
    },
    [getActiveRpc],
  );

  const setBotMemoryExpiry = useCallback(
    async (botId: string, id: string, expectedVersion: number, until: string | null) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.setExpiry', { botId, id, expectedVersion, until });
    },
    [getActiveRpc],
  );

  const restoreRetiredBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.restoreRetired', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const dismissBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.dismiss', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const revertAutoUpdatedBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.revertAutoUpdate', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const ackAutoUpdatedBotMemory = useCallback(
    async (botId: string, id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryItem>('memory.ackAutoUpdate', { botId, id, expectedVersion });
    },
    [getActiveRpc],
  );

  const curateBotMemoryNow = useCallback(
    async (botId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<{ queued?: boolean; expiryOnly?: boolean }>('memory.curateNow', { botId });
    },
    [getActiveRpc],
  );

  const previewUndoMemoryCuration = useCallback(
    async (botId: string, batchId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryUndoPreview>('memory.previewUndoCurationBatch', { botId, batchId });
    },
    [getActiveRpc],
  );

  const undoMemoryCurationBatch = useCallback(
    async (botId: string, batchId: string, mode: 'strict' | 'skip_conflicts' = 'strict') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileMemoryUndoResult>('memory.undoCurationBatch', { botId, batchId, mode });
    },
    [getActiveRpc],
  );

  const getMemoryReviewSettings = useCallback(
    async (botId: string): Promise<MobileMemoryReviewSettings | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        const res = await rpc.invoke<Record<string, unknown>>('memory.reviewSettings', { botId });
        if (!res || typeof res !== 'object') return null;
        const rawMode = res.writeMode;
        const writeMode: MobileMemoryReviewWriteMode =
          rawMode === 'auto_searchable' || rawMode === 'suggest_only' || rawMode === 'off'
            ? rawMode
            : res.eventDriven === false && res.enabled !== true
              ? 'off'
              : 'auto_searchable';
        return {
          botId,
          version: typeof res.version === 'number' ? res.version : 0,
          enabled: res.enabled === true,
          ...(typeof res.eventDriven === 'boolean' ? { eventDriven: res.eventDriven } : {}),
          writeMode,
        };
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const saveMemoryReviewSettings = useCallback(
    async (
      botId: string,
      input: { writeMode: MobileMemoryReviewWriteMode; expectedVersion?: number },
    ): Promise<MobileMemoryReviewSettings> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<Record<string, unknown>>('memory.saveReviewSettings', {
        botId,
        writeMode: input.writeMode,
        eventDriven: input.writeMode !== 'off',
        ...(typeof input.expectedVersion === 'number' ? { expectedVersion: input.expectedVersion } : {}),
      });
      const rawMode = res?.writeMode;
      const writeMode: MobileMemoryReviewWriteMode =
        rawMode === 'auto_searchable' || rawMode === 'suggest_only' || rawMode === 'off' ? rawMode : input.writeMode;
      return {
        botId,
        version: typeof res?.version === 'number' ? res.version : (input.expectedVersion ?? 0) + 1,
        enabled: res?.enabled === true,
        ...(typeof res?.eventDriven === 'boolean' ? { eventDriven: res.eventDriven } : {}),
        writeMode,
      };
    },
    [getActiveRpc],
  );

  const listMemoryCandidates = useCallback(
    async (botId: string): Promise<MobileMemoryCandidate[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const rows = await rpc.invoke<MobileMemoryCandidate[]>('memory.candidates', { botId }).catch(() => []);
      return Array.isArray(rows) ? rows.filter((c) => c.status === 'pending') : [];
    },
    [getActiveRpc],
  );

  const applyMemoryCandidate = useCallback(
    async (botId: string, candidateId: string, expectedVersion: number, editedText?: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.applyCandidate', {
        botId,
        id: candidateId,
        expectedVersion,
        ...(editedText ? { editedText } : {}),
      });
    },
    [getActiveRpc],
  );

  const rejectMemoryCandidate = useCallback(
    async (botId: string, candidateId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('memory.rejectCandidate', {
        botId,
        id: candidateId,
        expectedVersion,
      });
    },
    [getActiveRpc],
  );

  const askSideQuestion = useCallback(
    async (
      botId: string,
      sessionId: string,
      question: string,
      anchorMessageId?: string,
    ): Promise<MobileSideQuestionResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileSideQuestionResult>('conversations.askSideQuestion', {
        botId,
        sessionId,
        question,
        ...(anchorMessageId ? { anchorMessageId } : {}),
      });
    },
    [getActiveRpc],
  );

  const deleteConversationMessage = useCallback(
    async (botId: string, sessionId: string, messageId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('conversations.deleteMessage', {
        botId,
        sessionId,
        messageId,
        confirmedHighRisk: true,
      });
      await loadBotConversation(botId, sessionId).catch(() => {});
    },
    [getActiveRpc, loadBotConversation],
  );

  const listBotTasks = useCallback(
    async (botId: string, sessionId?: string, includeTerminal = false): Promise<MobileAsyncBotTask[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<MobileAsyncBotTask[]>('botTasks.list', {
          botId,
          ...(sessionId ? { sessionId } : {}),
          includeTerminal,
        });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const cancelBotTask = useCallback(
    async (taskId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('botTasks.cancel', { taskId });
    },
    [getActiveRpc],
  );

  const inspectSubagent = useCallback(
    async (childRunId: string): Promise<MobileSubagentInspectResult> => {
      const rpc = getActiveRpc();
      if (!rpc) return { ok: false, retryable: true, code: 'HOST_OFFLINE' };
      try {
        const res = await rpc.invoke<MobileSubagentInspectPayload>('subagents.inspect', { childRunId });
        if (!res) return { ok: false, retryable: false, code: 'RUN_NOT_FOUND' };
        return { ok: true, data: res };
      } catch (err) {
        const code =
          err instanceof RemoteProtocolError
            ? err.code
            : err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
              ? (err as { code: string }).code
              : undefined;
        const nonRetryable =
          code === 'ACL_FORBIDDEN' ||
          code === 'OWNER_ONLY' ||
          code === 'NOT_FOUND' ||
          code === 'RUN_NOT_FOUND' ||
          code === 'METHOD_NOT_FOUND' ||
          code === 'REMOTE_ACTION_NOT_ALLOWED';
        return { ok: false, retryable: !nonRetryable, ...(code ? { code } : {}) };
      }
    },
    [getActiveRpc],
  );

  const getSubagentDiff = useCallback(
    async (params: { childRunId: string; subagentId?: string }): Promise<MobileSubagentDiffPayload> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<MobileSubagentDiffPayload>('subagents.diff', params);
    },
    [getActiveRpc],
  );

  const mergeSubagentWorktree = useCallback(
    async (params: {
      childRunId: string;
      subagentId?: string;
      strategy?: 'squash' | 'merge';
    }): Promise<{
      worktree: MobileSubagentWorktreeMeta;
      siblings?: Array<{ subagentId: string; state: string; conflictFiles: string[] }>;
    }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<{
        worktree: MobileSubagentWorktreeMeta;
        siblings?: Array<{ subagentId: string; state: string; conflictFiles: string[] }>;
      }>('subagents.mergeWorktree', params);
      void refreshWorkspace().catch(() => {});
      return res;
    },
    [getActiveRpc, refreshWorkspace],
  );

  const sendSessionTypingSignal = useCallback(
    async (botId: string, sessionId: string, active: boolean): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc || !botId || !sessionId) return;
      await rpc.invoke('sessions.typingSignal', { botId, sessionId, active }).catch(() => {});
    },
    [getActiveRpc],
  );

  const cleanupSubagentWorktree = useCallback(
    async (params: {
      childRunId: string;
      subagentId?: string;
      mode: 'retain_branch' | 'discard';
      force?: boolean;
    }): Promise<{ worktree: MobileSubagentWorktreeMeta }> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<{ worktree: MobileSubagentWorktreeMeta }>('subagents.cleanupWorktree', params);
      void refreshWorkspace().catch(() => {});
      return res;
    },
    [getActiveRpc, refreshWorkspace],
  );

  const listControlActions = useCallback(
    async (params: { botId?: string; sessionId?: string; runId?: string }): Promise<MobileControlActionRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await rpc.invoke<MobileControlActionRecord[]>('controlActions.list', params).catch(() => []);
      return Array.isArray(res) ? res : [];
    },
    [getActiveRpc],
  );

  const undoControlAction = useCallback(
    async (actionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('controlActions.undo', { actionId });
      void refreshWorkspace().catch(() => {});
    },
    [getActiveRpc, refreshWorkspace],
  );

  const listBotMemory = useCallback(
    async (
      botId: string,
      query?: string,
      statusFilter?: 'active' | 'paused' | 'retired' | 'all',
    ): Promise<{ items: MobileMemoryItem[]; budget: MobileMemoryBudget | null }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { items: [], budget: null };
      const listInput = statusFilter
        ? { botId, ...(query ? { query } : {}), statusFilter }
        : { botId, ...(query ? { query } : {}) };
      const [items, budget] = await Promise.all([
        query
          ? rpc.invoke<MobileMemoryItem[]>('memory.search', listInput)
          : rpc.invoke<MobileMemoryItem[]>('memory.list', listInput),
        rpc.invoke<MobileMemoryBudget>('memory.budget', { botId }).catch(() => null),
      ]);
      return {
        items: Array.isArray(items) ? items : [],
        budget,
      };
    },
    [getActiveRpc],
  );

  const listBotFollowUps = useCallback(
    async (botId: string): Promise<MobileFollowUpRecord[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const res = await rpc.invoke<MobileFollowUpRecord[]>('followUps.list', { botId }).catch(() => []);
      return Array.isArray(res) ? res : [];
    },
    [getActiveRpc],
  );

  const respondFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord, text: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      const reqId = `mob_fu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const res = await rpc.invoke<{ runId?: string; sessionId?: string }>('followUps.respond', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
        requestId: reqId,
        text,
      });
      const targetSessionId =
        typeof res?.sessionId === 'string' && res.sessionId.trim() ? res.sessionId.trim() : followUp.sessionId;
      if (res?.runId) {
        trackTriggeredBotRun({
          rpc,
          botId,
          sessionId: targetSessionId,
          runId: res.runId,
          registerRunTarget,
          clearFailedRun: (sid) => useRunStreamStore.getState().setSessionFailedRun(sid, null),
          seedActiveRun: (rid, snap) => seedOptimisticActiveRun(chatCtrlRef.current, rid, snap),
          refreshSessionPage: refreshBotSessionPage,
        });
      }
    },
    [chatCtrlRef, getActiveRpc, refreshBotSessionPage, registerRunTarget],
  );

  const ignoreFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('followUps.ignore', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
      });
    },
    [getActiveRpc],
  );

  const closeFollowUp = useCallback(
    async (botId: string, followUp: MobileFollowUpRecord) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('followUps.close', {
        botId,
        id: followUp.id,
        expectedVersion: followUp.version,
      });
    },
    [getActiveRpc],
  );

  const getConversationContext = useCallback(
    async (botId: string, sessionId?: string): Promise<MobileSessionContextSnapshot | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const raw = await rpc
        .invoke<Record<string, unknown>>('conversations.context', {
          botId,
          ...(sessionId ? { sessionId } : {}),
        })
        .catch(() => null);
      if (!raw || typeof raw !== 'object') return null;
      const usedTokens = typeof raw.usedTokens === 'number' ? raw.usedTokens : 0;
      const windowTokens = typeof raw.windowTokens === 'number' ? raw.windowTokens : 0;
      const effectiveAutoCompactWindow =
        typeof raw.effectiveAutoCompactWindow === 'number' && raw.effectiveAutoCompactWindow > 0
          ? raw.effectiveAutoCompactWindow
          : undefined;
      const meterWindow = effectiveAutoCompactWindow ?? windowTokens;
      const percent =
        meterWindow > 0
          ? Math.min(100, Math.max(0, Math.round((usedTokens / meterWindow) * 100)))
          : typeof raw.percent === 'number'
            ? Math.min(100, Math.max(0, Math.round(raw.percent)))
            : 0;
      const autoCompactAtTokens =
        typeof raw.autoCompactAtTokens === 'number' && Number.isFinite(raw.autoCompactAtTokens)
          ? raw.autoCompactAtTokens
          : undefined;
      const compactionCount =
        typeof raw.compactedCount === 'number'
          ? raw.compactedCount
          : typeof raw.compactionCount === 'number'
            ? raw.compactionCount
            : undefined;
      const recommendedCompact =
        typeof raw.recommendedCompact === 'boolean'
          ? raw.recommendedCompact
          : autoCompactAtTokens !== undefined && autoCompactAtTokens > 0
            ? usedTokens >= autoCompactAtTokens
            : false;
      return {
        usedTokens,
        windowTokens,
        ...(effectiveAutoCompactWindow !== undefined ? { effectiveAutoCompactWindow } : {}),
        ...(autoCompactAtTokens !== undefined ? { autoCompactAtTokens } : {}),
        ...(typeof raw.allowExtendedContextWindow === 'boolean'
          ? { allowExtendedContextWindow: raw.allowExtendedContextWindow }
          : {}),
        percent,
        messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : undefined,
        compactionCount,
        recommendedCompact,
      };
    },
    [getActiveRpc],
  );

  const compactConversation = useCallback(
    async (botId: string, sessionId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      await rpc.invoke('conversations.compact', { botId, sessionId });
      await loadBotConversation(botId, sessionId).catch(() => {});
    },
    [getActiveRpc, loadBotConversation],
  );

  const forkConversation = useCallback(
    async (
      botId: string,
      sessionId: string,
      fromMessageId: string,
      title?: string,
    ): Promise<MobileConversationItem | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) return undefined;
      const created = await rpc.invoke<MobileConversationItem>('conversations.fork', {
        botId,
        sessionId,
        fromMessageId,
        ...(title ? { title } : {}),
      });
      if (created) {
        setConversationsByBot((prev) => ({
          ...prev,
          [botId]: [created, ...(prev[botId] ?? []).filter((c) => c.id !== created.id)],
        }));
      }
      return created;
    },
    [getActiveRpc, setConversationsByBot],
  );

  const listArchivedConversations = useCallback(
    async (botId: string): Promise<MobileConversationItem[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      const rows = await rpc
        .invoke<MobileConversationItem[]>('conversations.list', { botId, includeArchived: true })
        .catch(() => []);
      return Array.isArray(rows) ? rows.filter((c) => c.archived) : [];
    },
    [getActiveRpc],
  );

  const restoreConversation = useCallback(
    async (botId: string, sessionId: string, expectedVersion?: number) => {
      const rpc = getActiveRpc();
      if (!rpc) return;
      let version = expectedVersion;
      if (typeof version !== 'number') {
        const archived = await rpc
          .invoke<MobileConversationItem[]>('conversations.list', { botId, includeArchived: true })
          .catch(() => []);
        const match = Array.isArray(archived) ? archived.find((c) => c.id === sessionId) : undefined;
        if (typeof match?.version === 'number') version = match.version;
      }
      await rpc.invoke('conversations.restore', {
        botId,
        sessionId,
        ...(typeof version === 'number' ? { expectedVersion: version } : {}),
      });
      const convs = await chatCtrlRef.current?.listConversations(botId).catch(() => null);
      if (convs) {
        setConversationsByBot((prev) => ({ ...prev, [botId]: convs }));
      }
    },
    [chatCtrlRef, getActiveRpc, setConversationsByBot],
  );

  const previewRewind = useCallback(
    async (botId: string, sessionId: string, targetMessageId: string): Promise<MobileRewindPreview | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      return rpc.invoke<MobileRewindPreview>('conversations.rewindPreview', {
        botId,
        sessionId,
        targetMessageId,
      });
    },
    [getActiveRpc],
  );

  const commitRewind = useCallback(
    async (
      botId: string,
      sessionId: string,
      targetMessageId: string,
      options?: { restoreFiles?: boolean },
    ): Promise<MobileRewindCommitResult | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const result = await rpc.invoke<MobileRewindCommitResult>('conversations.rewindCommit', {
        botId,
        sessionId,
        targetMessageId,
        restoreFiles: options?.restoreFiles !== false,
        confirmedHighRisk: true,
      });
      await loadBotConversation(botId, sessionId).catch(() => {
        // Best-effort refresh after rewind commit
      });
      return result ?? null;
    },
    [getActiveRpc, loadBotConversation],
  );

  const getUserProfile = useCallback(async () => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      const res = await rpc.invoke<Record<string, unknown>>('profile.get', {});
      const supportsDisplayName = typeof res?.displayName === 'string';
      return {
        id: 'owner' as const,
        version: typeof res?.version === 'number' ? res.version : 0,
        displayName: supportsDisplayName ? String(res.displayName) : '',
        supportsDisplayName,
        ...(typeof res?.suggestedDisplayName === 'string' ? { suggestedDisplayName: res.suggestedDisplayName } : {}),
        text: typeof res?.text === 'string' ? res.text : '',
        updatedAt: typeof res?.updatedAt === 'number' ? res.updatedAt : 0,
        bytes: typeof res?.bytes === 'number' ? res.bytes : 0,
        maxBytes: typeof res?.maxBytes === 'number' ? res.maxBytes : 2_048,
      };
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const saveUserProfile = useCallback(
    async (input: { displayName?: string; text?: string; expectedVersion?: number }) => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      const res = await rpc.invoke<Record<string, unknown>>('profile.save', input);
      return {
        id: 'owner' as const,
        version: typeof res?.version === 'number' ? res.version : 0,
        displayName: typeof res?.displayName === 'string' ? res.displayName : '',
        text: typeof res?.text === 'string' ? res.text : '',
        updatedAt: typeof res?.updatedAt === 'number' ? res.updatedAt : 0,
        bytes: typeof res?.bytes === 'number' ? res.bytes : 0,
        maxBytes: typeof res?.maxBytes === 'number' ? res.maxBytes : 2_048,
      };
    },
    [getActiveRpc],
  );

  return useMemo(
    () => ({
      getUserProfile,
      saveUserProfile,
      getBotMemory,
      saveBotMemory,
      deleteBotMemory,
      setBotMemoryTier,
      setBotMemoryPinned,
      setBotMemoryExpiry,
      restoreRetiredBotMemory,
      dismissBotMemory,
      revertAutoUpdatedBotMemory,
      ackAutoUpdatedBotMemory,
      curateBotMemoryNow,
      previewUndoMemoryCuration,
      undoMemoryCurationBatch,
      getMemoryReviewSettings,
      saveMemoryReviewSettings,
      listMemoryCandidates,
      applyMemoryCandidate,
      rejectMemoryCandidate,
      askSideQuestion,
      deleteConversationMessage,
      listBotTasks,
      cancelBotTask,
      inspectSubagent,
      getSubagentDiff,
      mergeSubagentWorktree,
      cleanupSubagentWorktree,
      sendSessionTypingSignal,
      listControlActions,
      undoControlAction,
      listBotMemory,
      listBotFollowUps,
      respondFollowUp,
      ignoreFollowUp,
      closeFollowUp,
      getConversationContext,
      compactConversation,
      forkConversation,
      listArchivedConversations,
      restoreConversation,
      previewRewind,
      commitRewind,
    }),
    [
      getUserProfile,
      saveUserProfile,
      getBotMemory,
      saveBotMemory,
      deleteBotMemory,
      setBotMemoryTier,
      setBotMemoryPinned,
      setBotMemoryExpiry,
      restoreRetiredBotMemory,
      dismissBotMemory,
      revertAutoUpdatedBotMemory,
      ackAutoUpdatedBotMemory,
      curateBotMemoryNow,
      previewUndoMemoryCuration,
      undoMemoryCurationBatch,
      getMemoryReviewSettings,
      saveMemoryReviewSettings,
      listMemoryCandidates,
      applyMemoryCandidate,
      rejectMemoryCandidate,
      askSideQuestion,
      deleteConversationMessage,
      listBotTasks,
      cancelBotTask,
      inspectSubagent,
      getSubagentDiff,
      mergeSubagentWorktree,
      cleanupSubagentWorktree,
      sendSessionTypingSignal,
      listControlActions,
      undoControlAction,
      listBotMemory,
      listBotFollowUps,
      respondFollowUp,
      ignoreFollowUp,
      closeFollowUp,
      getConversationContext,
      compactConversation,
      forkConversation,
      listArchivedConversations,
      restoreConversation,
      previewRewind,
      commitRewind,
    ],
  );
}
