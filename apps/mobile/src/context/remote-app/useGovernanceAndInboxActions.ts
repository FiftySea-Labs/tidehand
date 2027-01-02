import type React from 'react';
import { useCallback, useMemo, useRef } from 'react';
import {
  buildLegacyInboxSnapshot,
  buildLegacySessionsOverviewFallback,
  HOST_UPDATE_CAPABILITY,
  parseRemoteHostUpdateInstallResult,
  parseRemoteHostUpdateState,
  parseRemoteSettingsOverview,
  RemoteProtocolError,
  rhythmToCadence,
  SESSIONS_HUB_CAPABILITY,
  unwrapQuietHoursResponse,
  type BotEventWaitPublic,
  type BotNotificationLevel,
  type InboundWebhookSummary,
  type InboxBatchActionResponse,
  type InboxBatchActionType,
  type InboxBatchTarget,
  type InboxDismissResponse,
  type InboxMarkAllReadResponse,
  type InboxUndoResponse,
  type LegacyAttentionInput,
  type LegacySessionsFallbackInput,
  type ProactiveConfigPublic,
  type QuietHoursConfig,
  type RemoteHostUpdateInstallRequest,
  type RemoteHostUpdateInstallResult,
  type RemoteHostUpdateState,
  type RemoteRpcClient,
  type RemoteSettingsOverviewSnapshot,
  type SessionsOverviewRequestDto,
  type SessionsOverviewResponseDto,
  type UnifiedInboxSnapshot,
  type WebhookDeliveryLogPublic,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import { useHostUpdateStore } from '../../features/updates/hostUpdateStore';
import { DEMO_HOST_ID } from '../../features/demo/demoFixtures';
import type { createBotChatController, MobileBotSummary } from '../../features/bots/botChatStore';
import type { MobileFlowRetrospectiveListResponse } from '../../features/flows/flowRetrospective';
import { normalizeMobileFlowList, type MobileFlowSummary } from '../../features/flows/flowStore';
import type { MobileGroupChat } from '../../features/groups/groupChatStore';
import { applyInboxUnreadToRosterSetters } from '../../features/inbox/unreadSyncHelpers';
import {
  useAttentionStore,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
  useRunStreamStore,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import { seedOptimisticActiveRun, trackTriggeredBotRun } from './activeRunSyncHelpers';
import type { RunTarget } from './types';

export interface GovernanceAndInboxDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  resolveHostRpc: (targetHostId?: string) => { rpc: RemoteRpcClient; resolvedHostId: string } | null;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  chatCtrlRef?: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  registerRunTarget?: (runId: string, target: RunTarget) => void;
  refreshBotSessionPage?: (botId: string, sessionId: string) => Promise<void>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
}

export function useGovernanceAndInboxActions(deps: GovernanceAndInboxDeps) {
  const {
    getActiveRpc,
    resolveHostRpc,
    activeHostRef,
    chatCtrlRef,
    registerRunTarget,
    refreshBotSessionPage,
    setFlows,
    setBots,
    setGroupChats,
  } = deps;
  const quietHoursVersionByHostRef = useRef<Map<string, number>>(new Map());

  const getPushPreferences = useCallback(async (): Promise<{
    pushNotificationLevel: 'needs_me' | 'all' | 'off';
    pushDeliveryMode: string;
  } | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      const res = await rpc.invoke<{ pushNotificationLevel?: 'needs_me' | 'all' | 'off'; pushDeliveryMode?: string }>(
        'remote.getPushPreferences',
        {},
      );
      return {
        pushNotificationLevel: res?.pushNotificationLevel ?? 'needs_me',
        pushDeliveryMode: res?.pushDeliveryMode ?? 'auto',
      };
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const setPushNotificationLevel = useCallback(
    async (level: 'needs_me' | 'all' | 'off') => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.setPushNotificationLevel', { pushNotificationLevel: level });
    },
    [getActiveRpc],
  );

  const getQuietHours = useCallback(async (): Promise<QuietHoursConfig | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    const hostKey = activeHostRef.current?.hostId ?? 'none';
    try {
      const res = await rpc.invoke<unknown>('settings.getQuietHours', {});
      const unwrapped = unwrapQuietHoursResponse(res);
      if (unwrapped?.version !== undefined) quietHoursVersionByHostRef.current.set(hostKey, unwrapped.version);
      return unwrapped?.quietHours ?? null;
    } catch {
      return null;
    }
  }, [activeHostRef, getActiveRpc]);

  const getSettingsOverview = useCallback(
    async (includeUsage7d = true): Promise<RemoteSettingsOverviewSnapshot | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        const res = await rpc.invoke<unknown>('settings.getOverview', { includeUsage7d });
        return parseRemoteSettingsOverview(res);
      } catch {
        return null;
      }
    },
    [getActiveRpc],
  );

  const getHostUpdateState = useCallback(async (): Promise<RemoteHostUpdateState | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId || !rpc.hasNegotiatedCapability(HOST_UPDATE_CAPABILITY)) return null;
    useHostUpdateStore.getState().setFlags(hostId, { loading: true });
    try {
      const res = await rpc.invoke<unknown>('hostUpdates.getState', {});
      const parsed = parseRemoteHostUpdateState(res);
      if (parsed) useHostUpdateStore.getState().setHostState(hostId, parsed);
      else useHostUpdateStore.getState().setFlags(hostId, { loading: false });
      return parsed;
    } catch {
      useHostUpdateStore.getState().setFlags(hostId, { loading: false });
      return null;
    }
  }, [activeHostRef, getActiveRpc]);

  const checkHostUpdates = useCallback(async (): Promise<RemoteHostUpdateState | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
    useHostUpdateStore.getState().setFlags(hostId, { checking: true, lastErrorCode: null });
    try {
      const res = await rpc.invoke<unknown>('hostUpdates.check', {}, 95_000);
      const parsed = parseRemoteHostUpdateState(res);
      if (parsed) useHostUpdateStore.getState().setHostState(hostId, parsed);
      else useHostUpdateStore.getState().setFlags(hostId, { checking: false });
      return parsed;
    } catch (error) {
      const code = error instanceof RemoteProtocolError ? error.code : 'UPDATE_CHECK_FAILED';
      useHostUpdateStore.getState().setFlags(hostId, { checking: false, lastErrorCode: code });
      throw error;
    }
  }, [activeHostRef, getActiveRpc]);

  const downloadHostUpdate = useCallback(async (): Promise<RemoteHostUpdateState | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('hostUpdates.download', {}, 30_000);
    const parsed = parseRemoteHostUpdateState(res);
    if (parsed) useHostUpdateStore.getState().setHostState(hostId, parsed);
    return parsed;
  }, [activeHostRef, getActiveRpc]);

  const pauseHostUpdateDownload = useCallback(async (): Promise<RemoteHostUpdateState | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('hostUpdates.pauseDownload', {});
    const parsed = parseRemoteHostUpdateState(res);
    if (parsed) useHostUpdateStore.getState().setHostState(hostId, parsed);
    return parsed;
  }, [activeHostRef, getActiveRpc]);

  const resumeHostUpdateDownload = useCallback(async (): Promise<RemoteHostUpdateState | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<unknown>('hostUpdates.resumeDownload', {}, 30_000);
    const parsed = parseRemoteHostUpdateState(res);
    if (parsed) useHostUpdateStore.getState().setHostState(hostId, parsed);
    return parsed;
  }, [activeHostRef, getActiveRpc]);

  const installHostUpdate = useCallback(
    async (input: RemoteHostUpdateInstallRequest): Promise<RemoteHostUpdateInstallResult> => {
      const rpc = getActiveRpc();
      const hostId = activeHostRef.current?.hostId;
      if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<unknown>(
        'hostUpdates.install',
        {
          expectedVersion: input.expectedVersion,
          mode: input.mode,
          ...(input.confirmForce === true ? { confirmForce: true } : {}),
        },
        30_000,
      );
      const parsed = parseRemoteHostUpdateInstallResult(res);
      if (!parsed) throw new RemoteProtocolError('INVALID_MESSAGE');
      useHostUpdateStore.getState().setHostState(hostId, parsed.state);
      if (parsed.phase === 'restarting') {
        useHostUpdateStore.getState().armRestartTracker(hostId, {
          fromVersion: parsed.state.currentVersion,
          targetVersion: parsed.targetVersion,
        });
      }
      return parsed;
    },
    [activeHostRef, getActiveRpc],
  );

  const cancelPendingHostRestart = useCallback(async (): Promise<{
    cancelled: boolean;
    state: RemoteHostUpdateState;
  } | null> => {
    const rpc = getActiveRpc();
    const hostId = activeHostRef.current?.hostId;
    if (!rpc || !hostId) throw new RemoteProtocolError('HOST_OFFLINE');
    const res = await rpc.invoke<{ cancelled?: unknown; state?: unknown }>('hostUpdates.cancelPendingRestart', {});
    const parsedState = parseRemoteHostUpdateState(res?.state);
    if (!parsedState) return null;
    useHostUpdateStore.getState().setHostState(hostId, parsedState);
    useHostUpdateStore.getState().clearRestartTracker(hostId);
    return { cancelled: res?.cancelled === true, state: parsedState };
  }, [activeHostRef, getActiveRpc]);

  const setQuietHours = useCallback(
    async (patch: Partial<QuietHoursConfig>): Promise<QuietHoursConfig | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const hostKey = activeHostRef.current?.hostId ?? 'none';
      const expectedVersion = quietHoursVersionByHostRef.current.get(hostKey);
      const res = await rpc.invoke<unknown>('settings.setQuietHours', {
        ...patch,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      const unwrapped = unwrapQuietHoursResponse(res);
      if (unwrapped?.version !== undefined) quietHoursVersionByHostRef.current.set(hostKey, unwrapped.version);
      return unwrapped?.quietHours ?? null;
    },
    [activeHostRef, getActiveRpc],
  );

  const getProactiveConfig = useCallback(
    async (botId: string): Promise<ProactiveConfigPublic | null> => {
      const rpc = getActiveRpc();
      if (!rpc) return null;
      try {
        return await rpc.invoke<ProactiveConfigPublic>('proactive.getConfig', { botId });
      } catch {
        // Best-effort read; older hosts without proactive-v1 return null.
        return null;
      }
    },
    [getActiveRpc],
  );

  const listProactiveAuditLogs = useCallback(
    async (botId: string, limit = 25): Promise<import('@tidehand/remote-protocol').ProactiveAuditLogPublic[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const res = await rpc.invoke<import('@tidehand/remote-protocol').ProactiveAuditLogPublic[]>(
          'proactive.listAuditLogs',
          { botId, limit },
        );
        return Array.isArray(res) ? res : [];
      } catch {
        // Best-effort read; return empty list if unsupported or offline.
        return [];
      }
    },
    [getActiveRpc],
  );

  const saveProactiveConfig = useCallback(
    async (input: {
      botId: string;
      expectedVersion?: number;
      enabled?: boolean;
      rhythm?: ProactiveConfigPublic['rhythm'];
      cadence?: ProactiveConfigPublic['cadence'];
      autoCaptureLoops?: boolean;
      checklistItems?: ProactiveConfigPublic['checklistItems'];
      dailyTokenBudget?: number;
      dailyNotificationCap?: number;
      activeHoursOverride?: ProactiveConfigPublic['activeHoursOverride'];
    }): Promise<ProactiveConfigPublic | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const payload =
        input.rhythm !== undefined && input.cadence === undefined
          ? { ...input, cadence: rhythmToCadence(input.rhythm) }
          : input;
      return rpc.invoke<ProactiveConfigPublic>('proactive.saveConfig', payload);
    },
    [getActiveRpc],
  );

  const bootstrapProactive = useCallback(
    async (botId: string): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('proactive.bootstrapNow', { botId });
    },
    [getActiveRpc],
  );

  const runProactiveCheckNow = useCallback(
    async (botId: string): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('proactive.runCheckNow', { botId });
    },
    [getActiveRpc],
  );

  const manageProactiveLoop = useCallback(
    async (input: {
      botId: string;
      expectedVersion?: number;
      loopId: string;
      action: 'dismiss' | 'resolve' | 'promote';
    }): Promise<ProactiveConfigPublic | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<ProactiveConfigPublic>('proactive.manageLoop', input);
    },
    [getActiveRpc],
  );

  const sendProactiveFeedbackAction = useCallback(
    async (input: {
      botId: string;
      sessionId?: string;
      messageId?: string;
      blockId: string;
      action: 'act' | 'dismiss' | 'throttle' | 'pause';
      actionId?: string;
      prompt?: string;
    }) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<{
        ok?: boolean;
        action?: string;
        alreadySettled?: boolean;
        sessionId?: string;
        messageId?: string;
        runId?: string;
      }>('proactive.feedbackAction', input);
      const resolvedSessionId =
        typeof res?.sessionId === 'string' && res.sessionId.trim() ? res.sessionId.trim() : input.sessionId;
      const runId = typeof res?.runId === 'string' && res.runId.trim() ? res.runId.trim() : undefined;
      if (input.action === 'act' && runId && resolvedSessionId && registerRunTarget) {
        trackTriggeredBotRun({
          rpc,
          botId: input.botId,
          sessionId: resolvedSessionId,
          runId,
          registerRunTarget,
          clearFailedRun: (sid) => useRunStreamStore.getState().setSessionFailedRun(sid, null),
          seedActiveRun: (rid, snap) => seedOptimisticActiveRun(chatCtrlRef?.current, rid, snap),
          refreshSessionPage: refreshBotSessionPage,
        });
      } else if (resolvedSessionId && refreshBotSessionPage) {
        void refreshBotSessionPage(input.botId, resolvedSessionId).catch(() => {});
      }
    },
    [chatCtrlRef, getActiveRpc, refreshBotSessionPage, registerRunTarget],
  );

  const fetchSessionsOverview = useCallback(
    async (
      options?: Omit<SessionsOverviewRequestDto, 'origin'> & { targetHostId?: string; refresh?: boolean },
    ): Promise<SessionsOverviewResponseDto | null> => {
      const resolved = resolveHostRpc(options?.targetHostId);
      const roster = useRosterStore.getState();
      const buildFallback = () =>
        buildLegacySessionsOverviewFallback({
          bots: roster.bots as unknown as LegacySessionsFallbackInput['bots'],
          groupChats: roster.groupChats as unknown as LegacySessionsFallbackInput['groupChats'],
        });
      if (!resolved) return null;
      const { rpc } = resolved;
      if (options?.refresh) rpc.sessionReads?.refreshOverview();
      if (rpc.hasNegotiatedCapability(SESSIONS_HUB_CAPABILITY)) {
        return rpc.invoke<SessionsOverviewResponseDto>('sessions.overview', {
          ...(options?.status ? { status: options.status } : {}),
          ...(options?.includeAutomation !== undefined ? { includeAutomation: options.includeAutomation } : {}),
          ...(options?.emptyFor ? { emptyFor: options.emptyFor } : {}),
          ...(options?.query ? { query: options.query } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        });
      }
      return buildFallback();
    },
    [resolveHostRpc],
  );

  const fetchUnifiedInbox = useCallback(
    async (targetHostId?: string): Promise<UnifiedInboxSnapshot | null> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) return null;
      const { rpc, resolvedHostId } = resolved;
      if (rpc.hasNegotiatedCapability('unified-inbox-v1')) {
        try {
          const snap = await rpc.invoke<UnifiedInboxSnapshot>('inbox.snapshot', { includeResolved: true });
          const activeHostIdForSync =
            activeHostRef.current?.hostId ?? (resolvedHostId === DEMO_HOST_ID ? DEMO_HOST_ID : undefined);
          useAttentionStore.getState().syncUnifiedInbox(resolvedHostId, snap, activeHostIdForSync);
          if (useAttentionStore.getState().unifiedInboxByHost[resolvedHostId] === snap) {
            applyInboxUnreadToRosterSetters({
              targetHostId: resolvedHostId,
              activeHostId: activeHostIdForSync,
              snapshot: snap,
              setBots,
              setGroupChats,
            });
          }
          return snap;
        } catch {
          return null;
        }
      }
      // Graceful legacy host fallback without `unified-inbox-v1`.
      const rawAttentions = useAttentionStore.getState().attentions as unknown as LegacyAttentionInput[];
      const roster = useRosterStore.getState();
      const flowState = useFlowStore.getState();
      const botNames = new Map(roster.bots.map((b) => [b.id, b.name]));
      const flowNames = new Map(flowState.flows.map((f) => [f.id, f.name]));
      return buildLegacyInboxSnapshot({ attentions: rawAttentions, botNames, flowNames });
    },
    [activeHostRef, resolveHostRpc, setBots, setGroupChats],
  );

  const dismissInboxItems = useCallback(
    async (itemIds: string[], targetHostId?: string): Promise<InboxDismissResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxDismissResponse>('inbox.dismiss', { itemIds });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undismissInboxItems = useCallback(
    async (itemIds: string[], targetHostId?: string): Promise<{ restoredCount: number }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ restoredCount: number }>('inbox.undismiss', { itemIds });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const runInboxBatchAction = useCallback(
    async (
      action: InboxBatchActionType,
      targets: InboxBatchTarget[],
      targetHostId?: string,
    ): Promise<InboxBatchActionResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxBatchActionResponse>('inbox.batchAction', { action, targets });
      await fetchUnifiedInbox(resolved.resolvedHostId).catch(() => {});
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const markAllInboxRead = useCallback(
    async (scope: 'all' | 'bots' | 'groups' = 'all', targetHostId?: string): Promise<InboxMarkAllReadResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxMarkAllReadResponse>('inbox.markAllRead', { scope });
      await fetchUnifiedInbox(resolved.resolvedHostId).catch(() => {});
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undoInboxAction = useCallback(
    async (undoToken: string, targetHostId?: string): Promise<InboxUndoResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<InboxUndoResponse>('inbox.undo', { undoToken });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const listFlowRetrospective = useCallback(
    async (
      flowId: string,
      options?: { includeHistory?: boolean; limit?: number },
      targetHostId?: string,
    ): Promise<MobileFlowRetrospectiveListResponse> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) return { items: [], inFlight: false, fetchFailed: true };
      try {
        const res = await resolved.rpc.invoke<MobileFlowRetrospectiveListResponse>('flows.retrospective.list', {
          flowId,
          ...(options ?? {}),
        });
        return {
          flowId: res?.flowId ?? flowId,
          items: Array.isArray(res?.items) ? res.items : [],
          inFlight: Boolean(res?.inFlight),
          cooldownUntil: res?.cooldownUntil,
          backoffUntil: res?.backoffUntil,
          lastFailure: res?.lastFailure,
        };
      } catch {
        return { items: [], inFlight: false, fetchFailed: true };
      }
    },
    [resolveHostRpc],
  );

  const triggerFlowRetrospective = useCallback(
    async (
      flowId: string,
      targetHostId?: string,
    ): Promise<{ kind?: 'stage_a' | 'queued'; suggestion?: { id: string }; run?: { id: string } }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{
        kind?: 'stage_a' | 'queued';
        suggestion?: { id: string };
        run?: { id: string };
      }>('flows.retrospective.trigger', { flowId });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res ?? {};
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const applyFlowOptimization = useCallback(
    async (
      params: { suggestionId: string; expectedFlowVersion: number; rerunAfterApply?: boolean },
      targetHostId?: string,
    ): Promise<{ flow: MobileFlowSummary; undoToken?: string; rerunId?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ flow: MobileFlowSummary; undoToken?: string; rerunId?: string }>(
        'flows.retrospective.apply',
        params,
      );
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc, setFlows],
  );

  const rollbackFlowOptimization = useCallback(
    async (
      params: { suggestionId: string; force?: boolean },
      targetHostId?: string,
    ): Promise<{ flow: MobileFlowSummary }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ flow: MobileFlowSummary }>('flows.retrospective.rollback', params);
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc, setFlows],
  );

  const dismissFlowOptimization = useCallback(
    async (suggestionId: string, targetHostId?: string): Promise<{ undoToken?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ undoToken?: string }>('flows.retrospective.dismiss', { suggestionId });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res ?? {};
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undoFlowOptimization = useCallback(
    async (
      undoToken: string,
      targetHostId?: string,
    ): Promise<{ kind: 'apply' | 'dismiss'; flow?: MobileFlowSummary }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ kind: 'apply' | 'dismiss'; flow?: MobileFlowSummary }>(
        'flows.retrospective.undo',
        { undoToken },
      );
      if (res?.flow && resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
        const normalized = normalizeMobileFlowList([res.flow])[0] ?? res.flow;
        setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
      }
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc, setFlows],
  );

  const applySkillLearningSuggestion = useCallback(
    async (
      params: { id: string; expectedRevision?: number },
      targetHostId?: string,
    ): Promise<{
      applied: true;
      suggestionId: string;
      skillId: string;
      skillName: string;
      skillVersion: number;
      controlActionId?: string;
    }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{
        applied: true;
        suggestionId: string;
        skillId: string;
        skillName: string;
        skillVersion: number;
        controlActionId?: string;
      }>('skills.suggestions.apply', params);
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const dismissSkillLearningSuggestion = useCallback(
    async (id: string, targetHostId?: string): Promise<{ dismissed: true; suggestionId: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ dismissed: true; suggestionId: string }>('skills.suggestions.dismiss', {
        id,
      });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const undoInboxControlAction = useCallback(
    async (actionId: string, targetHostId?: string): Promise<{ ok: true; alreadyUndone?: boolean }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ ok: true; alreadyUndone?: boolean }>('controlActions.undo', {
        actionId,
      });
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const handoffFlowOptimizationToBot = useCallback(
    async (
      params: { suggestionId: string; botId?: string; sessionMode?: 'new' | 'latest'; note?: string },
      targetHostId?: string,
    ): Promise<{ botId: string; sessionId: string; runId?: string }> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await resolved.rpc.invoke<{ botId: string; sessionId: string; runId?: string }>(
        'flows.retrospective.handoffToBot',
        params,
      );
      void fetchUnifiedInbox(resolved.resolvedHostId);
      return res;
    },
    [fetchUnifiedInbox, resolveHostRpc],
  );

  const rollbackFlowVersion = useCallback(
    async (
      params: { flowId: string; targetVersion: number; expectedVersion: number; confirmedHighRisk?: boolean },
      targetHostId?: string,
    ): Promise<MobileFlowSummary> => {
      const resolved = resolveHostRpc(targetHostId);
      if (!resolved) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await resolved.rpc.invoke<MobileFlowSummary>('flows.rollbackVersion', params);
      if (updated) {
        const normalized = normalizeMobileFlowList([updated])[0] ?? updated;
        if (resolved.resolvedHostId === useHostSessionStore.getState().activeHost?.hostId) {
          setFlows((prev) => prev.map((f) => (f.id === normalized.id ? normalized : f)));
        }
        return normalized;
      }
      return updated;
    },
    [resolveHostRpc, setFlows],
  );

  const listBotWaits = useCallback(
    async (botId: string): Promise<BotEventWaitPublic[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<BotEventWaitPublic[]>('waits.list', { botId, status: 'waiting' });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const closeBotWait = useCallback(
    async (waitId: string) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('waits.close', { id: waitId });
    },
    [getActiveRpc],
  );

  const setBotNotificationLevel = useCallback(
    async (botId: string, level: BotNotificationLevel | null) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('bots.setNotificationLevel', { id: botId, notificationLevel: level });
    },
    [getActiveRpc],
  );

  const listWebhooks = useCallback(async (): Promise<InboundWebhookSummary[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    try {
      const rows = await rpc.invoke<InboundWebhookSummary[]>('webhooks.list', {});
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }, [getActiveRpc]);

  const getWebhookRelayStatus = useCallback(async (): Promise<WebhookRelayStatusSummary | null> => {
    const rpc = getActiveRpc();
    if (!rpc) return null;
    try {
      return await rpc.invoke<WebhookRelayStatusSummary>('webhooks.getRelayStatus', {});
    } catch {
      return null;
    }
  }, [getActiveRpc]);

  const setWebhookEnabled = useCallback(
    async (id: string, enabled: boolean): Promise<InboundWebhookSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      return rpc.invoke<InboundWebhookSummary>('webhooks.setEnabled', { id, enabled });
    },
    [getActiveRpc],
  );

  const rotateWebhookUrl = useCallback(
    async (id: string): Promise<InboundWebhookSummary | null> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await rpc.invoke<{ webhook?: InboundWebhookSummary }>('webhooks.rotateUrl', { id });
      return res?.webhook ?? null;
    },
    [getActiveRpc],
  );

  const listWebhookDeliveries = useCallback(
    async (id: string, limit = 20): Promise<WebhookDeliveryLogPublic[]> => {
      const rpc = getActiveRpc();
      if (!rpc) return [];
      try {
        const rows = await rpc.invoke<WebhookDeliveryLogPublic[]>('webhooks.listDeliveries', { id, limit });
        return Array.isArray(rows) ? rows : [];
      } catch {
        return [];
      }
    },
    [getActiveRpc],
  );

  const sendTestPush = useCallback(async () => {
    const rpc = getActiveRpc();
    if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
    return rpc.invoke<{
      attempted: number;
      sent: number;
      forwarded: number;
      results: Array<{
        deviceId: string;
        platform: string;
        ok: boolean;
        forwarded: boolean;
        outcome?: string;
        error?: string;
      }>;
    }>('remote.testPush', {});
  }, [getActiveRpc]);

  return useMemo(
    () => ({
      getPushPreferences,
      setPushNotificationLevel,
      getQuietHours,
      getSettingsOverview,
      getHostUpdateState,
      checkHostUpdates,
      downloadHostUpdate,
      pauseHostUpdateDownload,
      resumeHostUpdateDownload,
      installHostUpdate,
      cancelPendingHostRestart,
      setQuietHours,
      getProactiveConfig,
      listProactiveAuditLogs,
      saveProactiveConfig,
      bootstrapProactive,
      runProactiveCheckNow,
      manageProactiveLoop,
      sendProactiveFeedbackAction,
      fetchUnifiedInbox,
      fetchSessionsOverview,
      dismissInboxItems,
      undismissInboxItems,
      runInboxBatchAction,
      markAllInboxRead,
      undoInboxAction,
      listFlowRetrospective,
      triggerFlowRetrospective,
      applyFlowOptimization,
      rollbackFlowOptimization,
      dismissFlowOptimization,
      undoFlowOptimization,
      applySkillLearningSuggestion,
      dismissSkillLearningSuggestion,
      undoInboxControlAction,
      handoffFlowOptimizationToBot,
      rollbackFlowVersion,
      listBotWaits,
      closeBotWait,
      setBotNotificationLevel,
      listWebhooks,
      getWebhookRelayStatus,
      setWebhookEnabled,
      rotateWebhookUrl,
      listWebhookDeliveries,
      sendTestPush,
    }),
    [
      getPushPreferences,
      setPushNotificationLevel,
      getQuietHours,
      getSettingsOverview,
      getHostUpdateState,
      checkHostUpdates,
      downloadHostUpdate,
      pauseHostUpdateDownload,
      resumeHostUpdateDownload,
      installHostUpdate,
      cancelPendingHostRestart,
      setQuietHours,
      getProactiveConfig,
      listProactiveAuditLogs,
      saveProactiveConfig,
      bootstrapProactive,
      runProactiveCheckNow,
      manageProactiveLoop,
      sendProactiveFeedbackAction,
      fetchUnifiedInbox,
      fetchSessionsOverview,
      dismissInboxItems,
      undismissInboxItems,
      runInboxBatchAction,
      markAllInboxRead,
      undoInboxAction,
      listFlowRetrospective,
      triggerFlowRetrospective,
      applyFlowOptimization,
      rollbackFlowOptimization,
      dismissFlowOptimization,
      undoFlowOptimization,
      applySkillLearningSuggestion,
      dismissSkillLearningSuggestion,
      undoInboxControlAction,
      handoffFlowOptimizationToBot,
      rollbackFlowVersion,
      listBotWaits,
      closeBotWait,
      setBotNotificationLevel,
      listWebhooks,
      getWebhookRelayStatus,
      setWebhookEnabled,
      rotateWebhookUrl,
      listWebhookDeliveries,
      sendTestPush,
    ],
  );
}
