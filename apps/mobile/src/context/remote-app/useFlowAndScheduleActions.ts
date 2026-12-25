import type React from 'react';
import { useCallback, useMemo } from 'react';
import {
  RemoteProtocolError,
  resolveScheduleAutoSessionTitle,
  SCHEDULE_AUTO_SESSION_CAPABILITY,
  type FlowGraphOp,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import type { MobileConversationItem } from '../../features/bots/botChatStore';
import type { MobileFlowTemplate } from '../../features/bots/controlAndInsightsStore';
import {
  normalizeMobileFlowList,
  normalizeMobileFlowTemplates,
  type createFlowController,
  type MobileFlowInputField,
  type MobileFlowSummary,
  type MobileScheduleOccurrence,
  type MobileScheduleReadinessReport,
  type MobileScheduleSummary,
} from '../../features/flows/flowStore';
import { requireOnlineHandle } from '../../features/groups/groupSendHelper';
import { useFlowStore, useHostSessionStore, useRunStreamStore } from '../../stores/remoteStores';
import type { HostSummarySnapshot, RunTarget } from './types';

export interface FlowAndScheduleActionDeps {
  getActiveRpc: () => RemoteRpcClient | null;
  getHostCapabilities?: () => ReadonlySet<string>;
  createBotConversation?: (botId: string, title?: string) => Promise<MobileConversationItem | undefined>;
  listBotConversations?: (botId: string) => Promise<MobileConversationItem[]>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  registerRunTarget: (runId: string, target: RunTarget) => void;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setHostSummary: React.Dispatch<React.SetStateAction<HostSummarySnapshot | null>>;
}

export async function resolveRemoteScheduleSavePayload(params: {
  input: Record<string, unknown>;
  supportsAutoSession?: boolean;
  hostCapabilities?: ReadonlySet<string>;
  createBotConversation?: (botId: string, title?: string) => Promise<MobileConversationItem | undefined>;
}): Promise<Record<string, unknown>> {
  const { input, supportsAutoSession, hostCapabilities, createBotConversation } = params;
  const wantsAutoSession =
    input.mode === 'bot' &&
    input.autoCreateSession === true &&
    !(typeof input.sessionId === 'string' && input.sessionId.trim());
  const capable =
    typeof supportsAutoSession === 'boolean'
      ? supportsAutoSession
      : Boolean(hostCapabilities?.has(SCHEDULE_AUTO_SESSION_CAPABILITY));
  if (!wantsAutoSession || capable) {
    return input;
  }
  const targetBotId = typeof input.targetId === 'string' ? input.targetId.trim() : '';
  if (!targetBotId || !createBotConversation) {
    throw new RemoteProtocolError('HOST_OFFLINE');
  }
  const created = await createBotConversation(
    targetBotId,
    resolveScheduleAutoSessionTitle(typeof input.name === 'string' ? input.name : undefined),
  );
  if (!created?.id) throw new RemoteProtocolError('HOST_OFFLINE');
  const { autoCreateSession: _ignored, ...rest } = input;
  return { ...rest, sessionId: created.id };
}

export function useFlowAndScheduleActions(deps: FlowAndScheduleActionDeps) {
  const {
    getActiveRpc,
    getHostCapabilities,
    createBotConversation,
    listBotConversations,
    flowCtrlRef,
    registerRunTarget,
    setFlows,
    setSchedules,
    setHostSummary,
  } = deps;

  const getFlow = useCallback(
    async (flowId: string) => {
      if (!flowCtrlRef.current) return null;
      return flowCtrlRef.current.getFlow(flowId);
    },
    [flowCtrlRef],
  );

  const getFlowDetail = useCallback(
    async (flowId: string) => {
      if (!flowCtrlRef.current) return null;
      return flowCtrlRef.current.getFlowDetail(flowId);
    },
    [flowCtrlRef],
  );

  const getFlowVersion = useCallback(
    async (flowId: string, version: number): Promise<MobileFlowSummary | null> => {
      if (!flowCtrlRef.current) return null;
      return flowCtrlRef.current.getFlowVersion(flowId, version);
    },
    [flowCtrlRef],
  );

  const attachFlowRun = useCallback(
    async (
      runId: string,
      flowId: string,
      snapshot?: { status?: string; text?: string; stepResults?: Record<string, unknown> },
    ): Promise<void> => {
      const rpc = getActiveRpc();
      if (!rpc || !runId) return;
      registerRunTarget(runId, { kind: 'flow', flowId });
      useRunStreamStore.getState().updateActiveRuns((prev) => ({
        ...prev,
        [runId]: prev[runId] ?? {
          runId,
          status: snapshot?.status ?? 'running',
          text: snapshot?.text ?? '',
          reasoningText: '',
          steps: [],
          ...(snapshot?.stepResults ? { stepResults: snapshot.stepResults as never } : {}),
          lastSeq: 0,
        },
      }));
      await rpc.subscribe([`run:${runId}`]).catch(() => {});
    },
    [getActiveRpc, registerRunTarget],
  );

  const startFlow = useCallback(
    async (
      flowId: string,
      input: Record<string, unknown> = {},
      fields?: readonly MobileFlowInputField[],
      options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
    ): Promise<string | undefined> => {
      const flowCtrl = requireOnlineHandle(flowCtrlRef.current);
      const res = await flowCtrl.startFlow({
        flowId,
        input,
        fields,
        fromStepId: options?.fromStepId,
        onlyStepId: options?.onlyStepId,
        modelOverride: options?.modelOverride,
      });
      if (res.runId) {
        registerRunTarget(res.runId, { kind: 'flow', flowId });
        useRunStreamStore.getState().updateActiveRuns((prev) => ({
          ...prev,
          [res.runId]: prev[res.runId] ?? {
            runId: res.runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      const rpc = getActiveRpc();
      if (rpc) {
        const sum = await rpc.invoke<HostSummarySnapshot>('remote.hostSummary', {}).catch(() => null);
        if (sum) setHostSummary(sum);
      }
      return res.runId;
    },
    [flowCtrlRef, getActiveRpc, registerRunTarget, setHostSummary],
  );

  const rerunFlow = useCallback(
    async (
      runId: string,
      flowId: string,
      options?: { fromStepId?: string; onlyStepId?: string; modelOverride?: Record<string, unknown> },
    ): Promise<string | undefined> => {
      if (!flowCtrlRef.current) return undefined;
      const res = await flowCtrlRef.current.rerun(runId, options);
      if (res?.runId) {
        registerRunTarget(res.runId, { kind: 'flow', flowId });
        useRunStreamStore.getState().updateActiveRuns((prev) => ({
          ...prev,
          [res.runId]: prev[res.runId] ?? {
            runId: res.runId,
            status: 'running',
            text: '',
            reasoningText: '',
            steps: [],
            lastSeq: 0,
          },
        }));
      }
      return res?.runId;
    },
    [flowCtrlRef, registerRunTarget],
  );

  const setFlowPaused = useCallback(
    async (flowId: string, expectedVersion: number, paused: boolean): Promise<MobileFlowSummary | undefined> => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await flowCtrlRef.current.setPaused(flowId, expectedVersion, paused);
      const overview = await flowCtrlRef.current.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
      return updated ?? undefined;
    },
    [flowCtrlRef, setFlows],
  );

  const applyFlowOps = useCallback(
    async (
      flowId: string,
      expectedVersion: number,
      ops: readonly FlowGraphOp[],
    ): Promise<MobileFlowSummary | undefined> => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      const updated = await flowCtrlRef.current.applyOps(flowId, expectedVersion, ops);
      const overview = await flowCtrlRef.current.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
      return updated ?? undefined;
    },
    [flowCtrlRef, setFlows],
  );

  const exportFlowFile = useCallback(
    async (flowId: string) => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      return flowCtrlRef.current.exportFile(flowId);
    },
    [flowCtrlRef],
  );

  const resumePausedFlowRun = useCallback(
    async (runId: string): Promise<void> => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      await flowCtrlRef.current.resumePausedRun(runId);
    },
    [flowCtrlRef],
  );

  const importFlowFile = useCallback(
    async (payload: Record<string, unknown>, name?: string) => {
      if (!flowCtrlRef.current) throw new RemoteProtocolError('HOST_OFFLINE');
      const res = await flowCtrlRef.current.importFile(payload, name);
      const overview = await flowCtrlRef.current.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
      return res;
    },
    [flowCtrlRef, setFlows],
  );

  const toggleSchedule = useCallback(
    async (rule: MobileScheduleSummary) => {
      if (!flowCtrlRef.current) return;
      await flowCtrlRef.current.setScheduleEnabled(rule.id, !rule.enabled, rule.version);
      const overview = await flowCtrlRef.current.listOverview();
      setSchedules(overview.schedules);
    },
    [flowCtrlRef, setSchedules],
  );

  const triggerScheduleNow = useCallback(
    async (
      scheduleId: string,
      expectedVersion?: number,
    ): Promise<{ runId?: string; sessionId?: string } | undefined> => {
      if (!flowCtrlRef.current) return undefined;
      const existingRule = useFlowStore.getState().schedules.find((item) => item.id === scheduleId);
      const resolvedVersion = typeof expectedVersion === 'number' ? expectedVersion : existingRule?.version;
      const res = await flowCtrlRef.current.runScheduleNow(scheduleId, resolvedVersion);
      if (!res) return undefined;
      const runId = res.runId ?? res.id;
      const sessionId = res.sessionId ?? res.request?.target?.sessionId ?? res.request?.sessionId;
      if (existingRule?.mode === 'bot' && existingRule.targetId && sessionId && sessionId !== existingRule.sessionId) {
        void flowCtrlRef.current
          .listOverview()
          .then((overview) => {
            if (overview) setSchedules(overview.schedules);
          })
          .catch(() => {});
        void listBotConversations?.(existingRule.targetId).catch(() => {});
      }
      return { runId, sessionId };
    },
    [flowCtrlRef, listBotConversations, setSchedules],
  );

  const runScheduleNow = useCallback(
    async (scheduleId: string, expectedVersion?: number): Promise<string | undefined> => {
      const res = await triggerScheduleNow(scheduleId, expectedVersion);
      return res?.runId;
    },
    [triggerScheduleNow],
  );

  const listScheduleOccurrences = useCallback(
    async (scheduleId: string, limit?: number): Promise<MobileScheduleOccurrence[]> => {
      if (!flowCtrlRef.current) return [];
      return flowCtrlRef.current.listScheduleOccurrences(scheduleId, limit);
    },
    [flowCtrlRef],
  );

  const listFlowTemplates = useCallback(async (): Promise<MobileFlowTemplate[]> => {
    const rpc = getActiveRpc();
    if (!rpc) return [];
    const language = useHostSessionStore.getState().language;
    const rows = await rpc.invoke<unknown[]>('flows.templates', {}).catch(() => []);
    return normalizeMobileFlowTemplates(rows, language);
  }, [getActiveRpc]);

  const saveFlow = useCallback(
    async (input: Record<string, unknown>): Promise<MobileFlowSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const saved = await rpc.invoke<MobileFlowSummary>('remote.flowSave', input);
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) {
        setFlows(overview.flows);
        setSchedules(overview.schedules);
      }
      return saved ? (normalizeMobileFlowList([saved])[0] ?? saved) : undefined;
    },
    [flowCtrlRef, getActiveRpc, setFlows, setSchedules],
  );

  const archiveFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowArchive', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [flowCtrlRef, getActiveRpc, setFlows],
  );

  const restoreFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowRestore', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [flowCtrlRef, getActiveRpc, setFlows],
  );

  const deleteFlow = useCallback(
    async (flowId: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.flowDelete', { flowId, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setFlows(overview.flows);
    },
    [flowCtrlRef, getActiveRpc, setFlows],
  );

  const previewSchedule = useCallback(
    async (timing: Record<string, unknown>): Promise<{ nextAt?: number; next: number[] }> => {
      const rpc = getActiveRpc();
      if (!rpc) return { next: [] };
      const res = await rpc.invoke<{ nextAt?: number; next?: number[] }>('schedules.preview', timing);
      return {
        nextAt: res?.nextAt,
        next: Array.isArray(res?.next) ? res.next : [],
      };
    },
    [getActiveRpc],
  );

  const saveSchedule = useCallback(
    async (input: Record<string, unknown>): Promise<MobileScheduleSummary | undefined> => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      const supportsAutoSession =
        typeof rpc.hasNegotiatedCapability === 'function'
          ? rpc.hasNegotiatedCapability(SCHEDULE_AUTO_SESSION_CAPABILITY)
          : undefined;
      const payload = await resolveRemoteScheduleSavePayload({
        input,
        supportsAutoSession,
        hostCapabilities: getHostCapabilities ? getHostCapabilities() : useHostSessionStore.getState().hostCapabilities,
        createBotConversation,
      });
      const saved = await rpc.invoke<MobileScheduleSummary>('remote.scheduleSave', payload);
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
      if (saved?.mode === 'bot' && saved.targetId && saved.sessionId) {
        void listBotConversations?.(saved.targetId).catch(() => {});
      }
      return saved;
    },
    [createBotConversation, flowCtrlRef, getActiveRpc, getHostCapabilities, listBotConversations, setSchedules],
  );

  const checkScheduleReadiness = useCallback(
    async (target: { kind: 'bot' | 'flow'; id: string }): Promise<MobileScheduleReadinessReport | null> => {
      const rpc = getActiveRpc();
      if (!rpc || !target.id) return null;
      try {
        const res = await rpc.invoke<MobileScheduleReadinessReport>('schedules.readiness', { target });
        return res && typeof res === 'object' && Array.isArray(res.blockers) ? res : null;
      } catch {
        // Older hosts or non-owner ACLs without `schedules.readiness` degrade gracefully.
        return null;
      }
    },
    [getActiveRpc],
  );

  const archiveSchedule = useCallback(
    async (id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('schedules.archive', { id, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
    },
    [flowCtrlRef, getActiveRpc, setSchedules],
  );

  const unarchiveSchedule = useCallback(
    async (id: string, expectedVersion: number, enable = false) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('schedules.unarchive', { id, expectedVersion, enable });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
    },
    [flowCtrlRef, getActiveRpc, setSchedules],
  );

  const deleteSchedule = useCallback(
    async (id: string, expectedVersion: number) => {
      const rpc = getActiveRpc();
      if (!rpc) throw new RemoteProtocolError('HOST_OFFLINE');
      await rpc.invoke('remote.scheduleDelete', { id, expectedVersion });
      const overview = await flowCtrlRef.current?.listOverview().catch(() => null);
      if (overview) setSchedules(overview.schedules);
    },
    [flowCtrlRef, getActiveRpc, setSchedules],
  );

  return useMemo(
    () => ({
      getFlow,
      getFlowDetail,
      getFlowVersion,
      attachFlowRun,
      startFlow,
      rerunFlow,
      setFlowPaused,
      applyFlowOps,
      exportFlowFile,
      importFlowFile,
      resumePausedFlowRun,
      toggleSchedule,
      triggerScheduleNow,
      runScheduleNow,
      listScheduleOccurrences,
      listFlowTemplates,
      saveFlow,
      archiveFlow,
      restoreFlow,
      deleteFlow,
      previewSchedule,
      saveSchedule,
      archiveSchedule,
      unarchiveSchedule,
      deleteSchedule,
      checkScheduleReadiness,
    }),
    [
      getFlow,
      getFlowDetail,
      getFlowVersion,
      attachFlowRun,
      startFlow,
      rerunFlow,
      setFlowPaused,
      applyFlowOps,
      exportFlowFile,
      importFlowFile,
      resumePausedFlowRun,
      toggleSchedule,
      triggerScheduleNow,
      runScheduleNow,
      listScheduleOccurrences,
      listFlowTemplates,
      saveFlow,
      archiveFlow,
      restoreFlow,
      deleteFlow,
      previewSchedule,
      saveSchedule,
      archiveSchedule,
      unarchiveSchedule,
      deleteSchedule,
      checkScheduleReadiness,
    ],
  );
}
