import type React from 'react';
import { useCallback, useEffect, useRef } from 'react';
import type { ConnectionState, EffectiveAclView } from '@tidehand/remote-protocol';
import { createAttentionController, type MobileAttentionItem } from '../../features/attention/attentionStore';
import {
  createBotChatController,
  type MobileActiveRunStream,
  type MobileBotSummary,
  type MobileChatMessage,
  type MobileConversationItem,
} from '../../features/bots/botChatStore';
import { createDemoRpcHandle, type DemoRpcHandle } from '../../features/demo/demoEngine';
import { DEMO_HOST_ID } from '../../features/demo/demoFixtures';
import {
  createFlowController,
  type MobileFlowGroup,
  type MobileFlowSummary,
  type MobileScheduleSummary,
} from '../../features/flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../../features/groups/groupChatStore';
import type { MobileProjectSummary } from '../../features/projects/projectClient';
import { tMobile, type MobileLanguage } from '../../i18n';
import {
  type createStreamBatcher,
  isRunStatusActive,
  useAttentionStore,
  useRunStreamStore,
  type WorkspaceHydrationState,
} from '../../stores/remoteStores';
import type { PairedHostCredential } from '../../transport/secureStore';
import type { ClearWorkspaceViewOptions } from './clearWorkspaceView';
import type { CrossHostAttentionItem, HostSummarySnapshot, QueuedSessionRun, RunTarget } from './types';

export interface DemoModeControllerDeps {
  languageRef: React.MutableRefObject<MobileLanguage>;
  activeHostRef: React.MutableRefObject<PairedHostCredential | null>;
  demoModeRef: React.MutableRefObject<boolean>;
  setDemoMode: React.Dispatch<React.SetStateAction<boolean>>;
  hydrationStateRef: React.MutableRefObject<WorkspaceHydrationState>;
  chatCtrlRef: React.MutableRefObject<ReturnType<typeof createBotChatController> | null>;
  chatCtrlHostIdRef?: React.MutableRefObject<string | null>;
  flowCtrlRef: React.MutableRefObject<ReturnType<typeof createFlowController> | null>;
  attentionCtrlsByHostRef: React.MutableRefObject<Map<string, ReturnType<typeof createAttentionController>>>;
  runTargetRef: React.MutableRefObject<Map<string, RunTarget>>;
  streamBatcherRef: React.MutableRefObject<ReturnType<typeof createStreamBatcher<MobileActiveRunStream>> | null>;
  clearActiveWorkspaceView: (options?: ClearWorkspaceViewOptions) => void;
  clearRunTarget: (runId: string) => void;
  removeQueuedRun: (runId: string) => void;
  setProjectedSessionMessages: (sessionId: string, incoming: readonly MobileChatMessage[]) => void;
  setBots: React.Dispatch<React.SetStateAction<MobileBotSummary[]>>;
  setBotGroups: React.Dispatch<React.SetStateAction<MobileBotGroup[]>>;
  setFlowGroups: React.Dispatch<React.SetStateAction<MobileFlowGroup[]>>;
  setSidebarPrefs: React.Dispatch<React.SetStateAction<MobileSidebarPrefs | null>>;
  setGroupChats: React.Dispatch<React.SetStateAction<MobileGroupChat[]>>;
  setProjects?: React.Dispatch<React.SetStateAction<MobileProjectSummary[]>>;
  setGroupSessionsByChat: React.Dispatch<React.SetStateAction<Record<string, MobileGroupSession[]>>>;
  setGroupMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileGroupMessage[]>>>;
  setConversationsByBot: React.Dispatch<React.SetStateAction<Record<string, MobileConversationItem[]>>>;
  setMessagesBySession: React.Dispatch<React.SetStateAction<Record<string, MobileChatMessage[]>>>;
  setHasMoreBySession: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setQueuedBySession: React.Dispatch<React.SetStateAction<Record<string, QueuedSessionRun[]>>>;
  setFlows: React.Dispatch<React.SetStateAction<MobileFlowSummary[]>>;
  setSchedules: React.Dispatch<React.SetStateAction<MobileScheduleSummary[]>>;
  setAttentions: React.Dispatch<React.SetStateAction<MobileAttentionItem[]>>;
  setAllPendingAttentions: React.Dispatch<React.SetStateAction<CrossHostAttentionItem[]>>;
  setEffectiveAcl: React.Dispatch<React.SetStateAction<EffectiveAclView | null>>;
  setHostCapabilities: React.Dispatch<React.SetStateAction<ReadonlySet<string>>>;
  setHostSummary: React.Dispatch<React.SetStateAction<HostSummarySnapshot | null>>;
  setConnectionState: React.Dispatch<React.SetStateAction<ConnectionState>>;
  setHydrationState: React.Dispatch<React.SetStateAction<WorkspaceHydrationState>>;
}

const DEMO_HOST_CAPABILITIES: ReadonlySet<string> = new Set([
  'unified-inbox-v1',
  'sessions-hub-v1',
  'usage-v1',
  'capabilities-manage-v1',
  'settings-overview-v1',
  'flows',
  'schedules',
  'schedule-end-time-v1',
  'approval-run-scope-v1',
  'projects-v1',
]);

/**
 * Encapsulates the strictly in-memory Mobile Demo Mode lifecycle so `RemoteAppContext`
 * stays cohesive while preserving zero persistence pollution when exploring without a Mac.
 */
export function useDemoModeController(deps: DemoModeControllerDeps) {
  const {
    languageRef,
    activeHostRef,
    demoModeRef,
    setDemoMode,
    hydrationStateRef,
    chatCtrlRef,
    chatCtrlHostIdRef,
    flowCtrlRef,
    attentionCtrlsByHostRef,
    runTargetRef,
    streamBatcherRef,
    clearActiveWorkspaceView,
    clearRunTarget,
    removeQueuedRun,
    setProjectedSessionMessages,
    setBots,
    setBotGroups,
    setFlowGroups,
    setSidebarPrefs,
    setGroupChats,
    setProjects,
    setGroupSessionsByChat,
    setGroupMessagesBySession,
    setConversationsByBot,
    setMessagesBySession,
    setHasMoreBySession,
    setQueuedBySession,
    setFlows,
    setSchedules,
    setAttentions,
    setAllPendingAttentions,
    setEffectiveAcl,
    setHostCapabilities,
    setHostSummary,
    setConnectionState,
    setHydrationState,
  } = deps;

  const demoHandleRef = useRef<DemoRpcHandle | null>(null);
  const demoTopicUnsubRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      demoTopicUnsubRef.current?.();
      demoTopicUnsubRef.current = null;
      demoHandleRef.current?.close();
      demoHandleRef.current = null;
    };
  }, []);

  const applyDemoFixturesToView = useCallback(
    (handle: DemoRpcHandle) => {
      const fixtures = handle.getFixtures();
      const demoAlias = tMobile(languageRef.current, 'mobile.demo.hostAlias');
      setBots(fixtures.bots);
      setBotGroups(fixtures.botGroups);
      setFlowGroups(fixtures.flowGroups);
      setSidebarPrefs(fixtures.sidebarPrefs);
      setGroupChats(fixtures.groupChats);
      setProjects?.(fixtures.projects);
      setGroupSessionsByChat(fixtures.groupSessionsByChat);
      setGroupMessagesBySession(fixtures.groupMessagesBySession);
      setConversationsByBot(fixtures.conversationsByBot);
      setMessagesBySession(fixtures.messagesBySession);
      setHasMoreBySession({});
      setQueuedBySession({});
      setFlows(fixtures.flows);
      setSchedules(fixtures.schedules);
      setAttentions(fixtures.attentions);
      setAllPendingAttentions(
        fixtures.attentions
          .filter((a) => a.status === 'pending')
          .map((a) => ({ ...a, hostId: DEMO_HOST_ID, hostAlias: demoAlias })),
      );
      useAttentionStore.getState().syncUnifiedInbox(DEMO_HOST_ID, handle.getInboxSnapshot(), DEMO_HOST_ID);
      setEffectiveAcl(fixtures.effectiveAcl);
      setHostCapabilities(DEMO_HOST_CAPABILITIES);
      setHostSummary(fixtures.hostSummary);
      setConnectionState({ kind: 'online', route: 'lan', connectedAt: Date.now() });
      setHydrationState('live');
      hydrationStateRef.current = 'live';
    },
    [
      hydrationStateRef,
      languageRef,
      setAllPendingAttentions,
      setAttentions,
      setBotGroups,
      setBots,
      setConnectionState,
      setConversationsByBot,
      setEffectiveAcl,
      setFlowGroups,
      setFlows,
      setGroupChats,
      setGroupMessagesBySession,
      setGroupSessionsByChat,
      setHasMoreBySession,
      setHostCapabilities,
      setHostSummary,
      setHydrationState,
      setMessagesBySession,
      setProjects,
      setQueuedBySession,
      setSchedules,
      setSidebarPrefs,
    ],
  );

  const exitDemoMode = useCallback(() => {
    demoTopicUnsubRef.current?.();
    demoTopicUnsubRef.current = null;
    demoHandleRef.current?.close();
    demoHandleRef.current = null;
    attentionCtrlsByHostRef.current.delete(DEMO_HOST_ID);
    if (!demoModeRef.current) return;
    demoModeRef.current = false;
    setDemoMode(false);
    clearActiveWorkspaceView({
      nextConnectionState: activeHostRef.current ? undefined : { kind: 'unpaired' },
    });
    useAttentionStore.getState().syncUnifiedInbox(DEMO_HOST_ID, null, activeHostRef.current?.hostId);
    setAllPendingAttentions([]);
  }, [
    activeHostRef,
    attentionCtrlsByHostRef,
    clearActiveWorkspaceView,
    demoModeRef,
    setAllPendingAttentions,
    setDemoMode,
  ]);

  const enterDemoMode = useCallback(() => {
    demoTopicUnsubRef.current?.();
    demoTopicUnsubRef.current = null;
    demoHandleRef.current?.close();
    demoHandleRef.current = null;

    const handle = createDemoRpcHandle(languageRef.current);
    demoHandleRef.current = handle;
    demoModeRef.current = true;
    setDemoMode(true);

    const chatCtrl = createBotChatController(handle.rpc);
    const flowCtrl = createFlowController(handle.rpc);
    const attCtrl = createAttentionController(handle.rpc);

    chatCtrlRef.current?.dispose();
    chatCtrlRef.current = chatCtrl;
    if (chatCtrlHostIdRef) chatCtrlHostIdRef.current = DEMO_HOST_ID;
    flowCtrlRef.current = flowCtrl;
    attentionCtrlsByHostRef.current.set(DEMO_HOST_ID, attCtrl);

    chatCtrl.subscribe((caughtUpRunId) => {
      if (!caughtUpRunId || !demoModeRef.current) return;
      const snap = chatCtrl.getActiveRun(caughtUpRunId);
      if (!snap) return;
      const isSettled = snap.endedAt !== undefined || !isRunStatusActive(snap.status);
      streamBatcherRef.current?.enqueue(caughtUpRunId, snap, isSettled);
    });

    demoTopicUnsubRef.current = handle.rpc.onTopicEvent((ev) => {
      if (!demoModeRef.current || demoHandleRef.current !== handle) return;
      const fixtures = handle.getFixtures();
      const demoAlias = tMobile(languageRef.current, 'mobile.demo.hostAlias');

      if (ev.topic === 'attention:inbox') {
        void attCtrl
          .sync()
          .then(() => {
            if (!demoModeRef.current) return;
            const list = attCtrl.listAll();
            setAttentions(list);
            setAllPendingAttentions(
              list
                .filter((a) => a.status === 'pending')
                .map((a) => ({ ...a, hostId: DEMO_HOST_ID, hostAlias: demoAlias })),
            );
            useAttentionStore.getState().syncUnifiedInbox(DEMO_HOST_ID, handle.getInboxSnapshot(), DEMO_HOST_ID);
            const latestFixtures = handle.getFixtures();
            setMessagesBySession({ ...latestFixtures.messagesBySession });
            setBots([...latestFixtures.bots]);
            setHostSummary(latestFixtures.hostSummary);
          })
          .catch(() => {});
        return;
      }

      if (ev.topic === 'flows:overview') {
        setFlows([...fixtures.flows]);
        setSchedules([...fixtures.schedules]);
        useRunStreamStore.getState().reconcileActiveFlowRuns(fixtures.flows);
        return;
      }

      if (ev.topic.startsWith('group:')) {
        setGroupMessagesBySession({ ...fixtures.groupMessagesBySession });
        return;
      }

      if (!ev.topic.startsWith('run:')) return;
      const runId = ev.topic.slice(4);
      const snap = chatCtrl.getActiveRun(runId);
      const isSettledEvent = ev.type === 'settled' || ev.type === 'run.settled';
      if (snap) {
        streamBatcherRef.current?.enqueue(runId, snap, isSettledEvent);
      }
      if (isSettledEvent) {
        useRunStreamStore.getState().removeActiveEntityRunByRunId(runId);
        removeQueuedRun(runId);
        const target = runTargetRef.current.get(runId);
        clearRunTarget(runId);
        if (target?.kind === 'bot') {
          const msgs = fixtures.messagesBySession[target.sessionId] ?? [];
          setProjectedSessionMessages(target.sessionId, msgs);
          setBots([...fixtures.bots]);
        } else if (target?.kind === 'flow') {
          setFlows([...fixtures.flows]);
          useRunStreamStore.getState().reconcileActiveFlowRuns(fixtures.flows);
        } else if (target?.kind === 'group') {
          setGroupMessagesBySession({ ...fixtures.groupMessagesBySession });
        }
        setHostSummary(fixtures.hostSummary);
      }
    });

    void attCtrl.sync().catch(() => {});
    applyDemoFixturesToView(handle);
  }, [
    applyDemoFixturesToView,
    attentionCtrlsByHostRef,
    chatCtrlHostIdRef,
    chatCtrlRef,
    clearRunTarget,
    demoModeRef,
    flowCtrlRef,
    languageRef,
    removeQueuedRun,
    runTargetRef,
    setAllPendingAttentions,
    setAttentions,
    setBots,
    setDemoMode,
    setFlows,
    setGroupMessagesBySession,
    setHostSummary,
    setMessagesBySession,
    setProjectedSessionMessages,
    setSchedules,
    streamBatcherRef,
  ]);

  const syncDemoLanguage = useCallback(
    (next: MobileLanguage) => {
      if (demoModeRef.current && demoHandleRef.current) {
        demoHandleRef.current.setLanguage(next);
        applyDemoFixturesToView(demoHandleRef.current);
      }
    },
    [applyDemoFixturesToView, demoModeRef],
  );

  return {
    demoHandleRef,
    enterDemoMode,
    exitDemoMode,
    syncDemoLanguage,
  };
}
