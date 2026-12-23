import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, RefreshControl, ScrollView, Share, Text, View } from 'react-native';
import {
  attentionMatchesScopedRuns,
  type FlowGraphOp,
  type FlowStepKindShared,
  type InboundWebhookSummary,
  type WebhookRelayStatusSummary,
} from '@tidehand/remote-protocol';
import * as Haptics from 'expo-haptics';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSplitDetailRoot, useTabletAutoCollapse, useTabletShell } from '../../../src/components/AdaptiveTabletShell';
import { AnchoredHeaderMenu } from '../../../src/components/AnchoredHeaderMenu';
import { AttentionCard } from '../../../src/components/AttentionCard';
import { FlowAddStepSheet } from '../../../src/components/flow-detail/FlowAddStepSheet';
import { FlowArchivedBanner } from '../../../src/components/flow-detail/FlowArchivedBanner';
import { FlowDetailHeader } from '../../../src/components/flow-detail/FlowDetailHeader';
import { FlowOverviewMetaSection } from '../../../src/components/flow-detail/FlowOverviewMetaSection';
import { FlowRunsTab } from '../../../src/components/flow-detail/FlowRunsTab';
import { mobileToast } from '../../../src/components/toast';
import { FlowSchedulesSheet } from '../../../src/components/flow-detail/FlowSchedulesSheet';
import { flowDetailStyles as styles } from '../../../src/components/flow-detail/flowDetailStyles';
import { FlowDagCanvas } from '../../../src/components/FlowDagCanvas';
import { FlowEditorModal } from '../../../src/components/FlowEditorModal';
import { FlowNodeSheetModal } from '../../../src/components/FlowNodeSheetModal';
import { FlowRunInputSheet } from '../../../src/components/FlowRunInputSheet';
import { FlowDefinitionModal } from '../../../src/components/FlowStructuredResult';
import { FlowSuggestionReviewSheet } from '../../../src/components/FlowSuggestionReviewSheet';
import { FlowVerticalPipeline } from '../../../src/components/FlowVerticalPipeline';
import {
  FlowPermissionSheet,
  type FlowPrivilegeSheetMode,
} from '../../../src/components/flow-detail/FlowPermissionSheet';
import { resolveEffectiveModelSelection } from '../../../src/features/bots/modelSelection';
import type { MobileModelCatalog } from '../../../src/features/bots/botChatStore';
import { normalizeMobileExecutorPolicy } from '../../../src/features/flows/flowPrivilegeHelpers';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { ScheduleEditorModal } from '../../../src/components/ScheduleEditorModal';
import { UnifiedDiffModal } from '../../../src/components/TurnChangesAndDiff';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type {
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import { flowWithOverviewAvatar } from '../../../src/features/avatar/preview';
import { matchesAttentionUpgradeTarget } from '../../../src/features/attention/trustUpgradeEligibility';
import {
  buildAddStepGraphOps,
  buildFlowDetailMenuItems,
  filterFlowRuns,
  formatRunStatusLabel,
  resolveFlowNotifyGuardLabel,
  resolveLatestFlowStepResults,
  type RunFilter,
} from '../../../src/features/flows/flow-detail-helpers';
import {
  runFlowRollbackWithConfirmation,
  runFlowUpgradeTrustedAndAllow,
} from '../../../src/features/flows/flowPrivilegeActions';
import {
  parseMobileFlowOptimizationFromRecord,
  type MobileFlowOptimizationView,
  type MobileFlowRetrospectiveFailure,
} from '../../../src/features/flows/flowRetrospective';
import type {
  MobileFlowRunRecord,
  MobileFlowSummary,
  MobileScheduleSummary,
} from '../../../src/features/flows/flowStore';
import { canCancelMobileRun } from '../../../src/features/runs/runHistoryStore';
import {
  canEditSchedulesOnHost,
  canElevateRemotePrivilege,
  canManageFlowsOnHost,
  canManageSchedules,
  canRunFlow,
  canSelectFlowModel,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
import { tMobile, translateMobile } from '../../../src/i18n';
import {
  isRunStatusActive,
  useAttentionStore,
  useChatStore,
  useFlowLiveRun,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

/** Mobile Flow Detail screen (`Flow | Runs` split tabs, pipeline/DAG toggle, and run history). */
export default function FlowDetailScreen() {
  const { flowId, runId: linkedRunId } = useLocalSearchParams<{ flowId: string; runId?: string }>();
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  useSplitDetailRoot();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const connectionState = useHostSessionStore((s) => s.connectionState);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const schedules = useFlowStore((s) => s.schedules);
  const sessionsByBot = useChatStore((s) => s.conversationsByBot);
  const liveRun = useFlowLiveRun(flowId);
  const attentions = useAttentionStore((s) => s.attentions);
  const unifiedInboxGeneratedAt = useAttentionStore((s) => s.unifiedInbox?.generatedAt);
  const {
    getFlowDetail,
    getFlowVersion,
    listFlowTemplates,
    listModels,
    listBotConversations,
    saveFlow,
    archiveFlow,
    deleteFlow,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
    toggleSchedule,
    startFlow,
    setFlowPaused,
    applyFlowOps,
    exportFlowFile,
    cancelRun,
    resumePausedFlowRun,
    reconcileTerminalRun,
    respondAttention,
    getAttentionFullPayload,
    respondSwitchOffer,
    uploadAttachment,
    listTurnChanges,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listWebhooks,
    getWebhookRelayStatus,
    setWebhookEnabled,
    rotateWebhookUrl,
    listFlowRetrospective,
    triggerFlowRetrospective,
    applyFlowOptimization,
    dismissFlowOptimization,
    undoFlowOptimization,
    handoffFlowOptimizationToBot,
    rollbackFlowVersion,
  } = useRemoteActions();

  const editorSessions = useMemo(() => {
    const out = [];
    for (const list of Object.values(sessionsByBot)) {
      if (Array.isArray(list)) out.push(...list);
    }
    return out;
  }, [sessionsByBot]);

  const cachedFlow = flows.find((t) => t.id === flowId);
  const [flow, setFlow] = useState<MobileFlowSummary | null>(cachedFlow ?? null);
  const displayFlow = flowWithOverviewAvatar(flow, cachedFlow);
  const isArchived = flow?.archived === true;
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const webhooksSupported = ownerAccess && hostCapabilities.has('webhook-remote-v1');
  const [flowWebhooks, setFlowWebhooks] = useState<InboundWebhookSummary[]>([]);
  const [webhookRelayStatus, setWebhookRelayStatus] = useState<WebhookRelayStatusSummary | null>(null);
  const canExecuteFlow = canRunFlow(effectiveAcl, flowId) && !isArchived;
  const allowSelectFlowModel = canSelectFlowModel(effectiveAcl, flowId) && !isArchived;
  const allowManageFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities) && !isArchived;
  const allowElevatePrivilege = canElevateRemotePrivilege(effectiveAcl, hostCapabilities) && !isArchived;
  const allowEditSchedule =
    canEditSchedulesOnHost(effectiveAcl, hostCapabilities) && (ownerAccess || canExecuteFlow) && !isArchived;
  const allowToggleSchedule = canManageSchedules(effectiveAcl) && !isArchived;
  const [history, setHistory] = useState<MobileFlowRunRecord[]>([]);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const lastFocusRefreshRef = useRef(0);
  const [activeTab, setActiveTab] = useState<'flow' | 'runs'>('flow');
  const [diagramMode, setDiagramMode] = useState<'pipeline' | 'graph'>('pipeline');
  useTabletAutoCollapse('flow-dag', activeTab === 'flow' && diagramMode === 'graph');
  const [runFilter, setRunFilter] = useState<RunFilter>('all');
  const [submitting, setSubmitting] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [canvasBusy, setCanvasBusy] = useState(false);
  const [showAddStepKind, setShowAddStepKind] = useState(false);
  const [showRunInputSheet, setShowRunInputSheet] = useState(false);
  const [runStepOptions, setRunStepOptions] = useState<{ fromStepId?: string; onlyStepId?: string } | undefined>();
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showDefinitionModal, setShowDefinitionModal] = useState(false);
  const [showEditFlow, setShowEditFlow] = useState(false);
  const [privilegeSheet, setPrivilegeSheet] = useState<FlowPrivilegeSheetMode>('none');
  const [modelCatalog, setModelCatalog] = useState<MobileModelCatalog | null>(null);
  const [showFlowSchedules, setShowFlowSchedules] = useState(false);
  const [showScheduleEditor, setShowScheduleEditor] = useState(false);
  const [editingSchedule, setEditingSchedule] = useState<MobileScheduleSummary | null>(null);
  const [flowTurnChanges, setFlowTurnChanges] = useState<MobileTurnChangeSetSummary[]>([]);
  const [diffDetail, setDiffDetail] = useState<MobileTurnChangeSetDetail | null>(null);
  const [showDiffModal, setShowDiffModal] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const retroSupported = ownerAccess && hostCapabilities.has('unified-inbox-v1') && !isArchived;
  const [pendingSuggestion, setPendingSuggestion] = useState<MobileFlowOptimizationView | null>(null);
  const [retroRunning, setRetroRunning] = useState(false);
  const [retroPollingActive, setRetroPollingActive] = useState(false);
  const [lastRetroFailure, setLastRetroFailure] = useState<MobileFlowRetrospectiveFailure | null>(null);
  const retroSeqRef = useRef(0);
  const triggerInFlightRef = useRef(false);
  const pollErrorCountRef = useRef(0);
  const lastInboxGeneratedAtRef = useRef<number | undefined>(unifiedInboxGeneratedAt);
  const [showSuggestionSheet, setShowSuggestionSheet] = useState(false);
  const launchRunRef = useRef<() => void>(() => {});
  const loadDetailRef = useRef<() => void>(() => {});
  const showRetroToast = useCallback(
    (message: string, options?: { undoToken?: string; canRerun?: boolean }) => {
      mobileToast.show(message, {
        id: 'flow-retro',
        tone: 'success',
        duration: 5_000,
        ...(options?.canRerun
          ? {
              secondaryAction: {
                label: tMobile(language, 'inbox.flowOpt.runNow'),
                onPress: () => {
                  if (unmountedRef.current) return;
                  launchRunRef.current();
                },
              },
            }
          : {}),
        ...(options?.undoToken
          ? {
              action: {
                label: tMobile(language, 'inbox.action.undo'),
                icon: 'undo',
                accent: true,
                onPress: () => {
                  if (unmountedRef.current) return;
                  const token = options.undoToken!;
                  void (async () => {
                    try {
                      const res = await undoFlowOptimization(token);
                      if (unmountedRef.current) return;
                      if (res.flow) setFlow(res.flow);
                      loadDetailRef.current();
                    } catch (err) {
                      if (unmountedRef.current) return;
                      setErrorBanner(formatRemoteErrorMessage(err, language));
                    }
                  })();
                },
              },
            }
          : {}),
      });
    },
    [language, undoFlowOptimization],
  );
  const insets = useSafeAreaInsets();
  const unmountedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const flowSchedulesTransitionRef = useRef(createModalTransitionController());
  const addStepTransitionRef = useRef(createModalTransitionController());
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      flowSchedulesTransitionRef.current.cancel();
      addStepTransitionRef.current.cancel();
      mobileToast.dismiss('flow-retro', { immediate: true });
    };
  }, []);

  const isLiveRunning =
    liveRun?.status === 'running' || liveRun?.status === 'queued' || liveRun?.status === 'preparing';
  const isLiveActive = isLiveRunning || liveRun?.status === 'waiting_approval' || liveRun?.status === 'waiting_input';

  const liveRunIdRef = useRef<string | undefined>(liveRun?.runId);
  liveRunIdRef.current = liveRun?.runId;
  const flowNameRef = useRef<string | undefined>(flow?.name);
  flowNameRef.current = flow?.name;

  // Reset retrospective state immediately when switching between Flows (e.g. iPad split detail).
  useEffect(() => {
    retroSeqRef.current += 1;
    triggerInFlightRef.current = false;
    pollErrorCountRef.current = 0;
    setPendingSuggestion(null);
    setRetroRunning(false);
    setRetroPollingActive(false);
    setLastRetroFailure(null);
  }, [flowId]);

  const refreshRetrospective = useCallback(
    async (overrideFlowName?: string, opts?: { fromPoll?: boolean }) => {
      if (!flowId || !retroSupported) {
        setPendingSuggestion(null);
        setRetroRunning(false);
        setRetroPollingActive(false);
        setLastRetroFailure(null);
        return;
      }
      const seq = ++retroSeqRef.current;
      const retro = await listFlowRetrospective(flowId);
      if (unmountedRef.current || retroSeqRef.current !== seq) return;
      if (retro.fetchFailed) {
        if (opts?.fromPoll) {
          pollErrorCountRef.current += 1;
          if (pollErrorCountRef.current >= 5) {
            pollErrorCountRef.current = 0;
            setRetroRunning(false);
            setRetroPollingActive(false);
          }
        }
        return;
      }
      pollErrorCountRef.current = 0;
      const latestPending = retro.items.find((s) => s.status === 'pending');
      setPendingSuggestion(
        latestPending
          ? parseMobileFlowOptimizationFromRecord(latestPending, {
              flowName: overrideFlowName ?? flowNameRef.current ?? '',
            })
          : null,
      );
      const inFlight = Boolean(retro.inFlight);
      setRetroRunning(inFlight);
      setRetroPollingActive(inFlight);
      setLastRetroFailure(!latestPending && retro.lastFailure ? retro.lastFailure : null);
    },
    [flowId, listFlowRetrospective, retroSupported],
  );

  const loadDetail = useCallback(async () => {
    if (!flowId) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => !unmountedRef.current && loadSeqRef.current === seq;
    setRefreshing(true);
    try {
      const detail = await getFlowDetail(flowId);
      if (!isCurrent()) return;
      if (detail) {
        setFlow(detail.flow);
        if (detail.historyError) {
          setHistoryError(formatRemoteErrorMessage(detail.historyError, language));
        } else {
          setHistory(detail.history);
          setHistoryError(null);
          const currentLiveRunId = liveRunIdRef.current;
          const matchingRun = currentLiveRunId ? detail.history.find((r) => r.id === currentLiveRunId) : undefined;
          if (matchingRun && !isRunStatusActive(matchingRun.status)) {
            reconcileTerminalRun(matchingRun.id, matchingRun);
          }
        }
      }
      const changes = await listTurnChanges({ flowId }).catch(() => []);
      if (!isCurrent()) return;
      setFlowTurnChanges(changes);
      if (webhooksSupported) {
        const [hooksList, relaySt] = await Promise.all([
          listWebhooks().catch(() => []),
          getWebhookRelayStatus().catch(() => null),
        ]);
        if (!isCurrent()) return;
        setFlowWebhooks(hooksList.filter((w) => w.target.kind === 'flow' && w.target.id === flowId));
        setWebhookRelayStatus(relaySt);
      } else {
        setFlowWebhooks([]);
        setWebhookRelayStatus(null);
      }
      await refreshRetrospective(detail?.flow.name);
    } catch (err) {
      if (!isCurrent()) return;
      setHistoryError(formatRemoteErrorMessage(err, language));
    } finally {
      if (isCurrent()) setRefreshing(false);
    }
  }, [
    getFlowDetail,
    flowId,
    language,
    reconcileTerminalRun,
    listTurnChanges,
    webhooksSupported,
    listWebhooks,
    getWebhookRelayStatus,
    refreshRetrospective,
  ]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  useFocusEffect(
    useCallback(() => {
      const now = Date.now();
      if (now - lastFocusRefreshRef.current < 1500) return;
      lastFocusRefreshRef.current = now;
      void loadDetail();
    }, [loadDetail]),
  );

  // Deep link to a specific run navigates cleanly once to dedicated Run Detail screen
  const consumedLinkedRunRef = useRef<string | null>(null);
  useEffect(() => {
    if (linkedRunId && flowId && consumedLinkedRunRef.current !== linkedRunId) {
      consumedLinkedRunRef.current = linkedRunId;
      router.push(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(linkedRunId)}`);
    }
  }, [linkedRunId, flowId, router]);

  const activeFlows = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const hasFailedRunOnCurrentVersion = useMemo(
    () =>
      history.some((r) => {
        const st = r.status.toLowerCase();
        const failedLike =
          st === 'failed' ||
          st === 'error' ||
          st === 'partial' ||
          st === 'interrupted' ||
          Boolean(r.result?.browserAuthRequired) ||
          Boolean(r.result?.unattendedBlocked);
        if (!failedLike) return false;
        const ver = typeof r.result?.definitionVersion === 'number' ? r.result.definitionVersion : undefined;
        return !flow?.version || !ver || ver === flow.version;
      }),
    [history, flow?.version],
  );

  const handleTriggerRetrospective = useCallback(async () => {
    if (!flowId || retroRunning || triggerInFlightRef.current) return;
    triggerInFlightRef.current = true;
    pollErrorCountRef.current = 0;
    setLastRetroFailure(null);
    setRetroRunning(true);
    setActiveTab('runs');
    try {
      const res = await triggerFlowRetrospective(flowId);
      if (res.kind === 'queued' || res.kind === 'stage_a') {
        showRetroToast(tMobile(language, 'mobile.flows.analysisQueued'));
      }
      if (res.kind === 'stage_a') {
        setRetroRunning(false);
        setRetroPollingActive(false);
      } else if (res.kind === 'queued') {
        setRetroPollingActive(true);
      }
      await refreshRetrospective();
    } catch (err) {
      setRetroRunning(false);
      setRetroPollingActive(false);
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      triggerInFlightRef.current = false;
    }
  }, [flowId, language, refreshRetrospective, retroRunning, showRetroToast, triggerFlowRetrospective]);

  // Poll lightweight retrospective status while an analysis run is confirmed in flight.
  useEffect(() => {
    if (!retroPollingActive || !retroSupported || !flowId) return;
    const timer = setInterval(() => {
      if (triggerInFlightRef.current) return;
      void refreshRetrospective(undefined, { fromPoll: true });
    }, 2_500);
    return () => clearInterval(timer);
  }, [flowId, refreshRetrospective, retroPollingActive, retroSupported]);

  // Refresh immediately when a *new* Unified Inbox snapshot arrives while analysis is running.
  useEffect(() => {
    const prev = lastInboxGeneratedAtRef.current;
    lastInboxGeneratedAtRef.current = unifiedInboxGeneratedAt;
    if (!retroPollingActive || !retroSupported || !flowId || triggerInFlightRef.current) return;
    if (!unifiedInboxGeneratedAt || unifiedInboxGeneratedAt === prev) return;
    void refreshRetrospective(undefined, { fromPoll: true });
  }, [flowId, refreshRetrospective, retroPollingActive, retroSupported, unifiedInboxGeneratedAt]);

  useEffect(() => {
    if (liveRun && !isLiveActive) {
      void loadDetail();
    }
  }, [isLiveActive, liveRun, loadDetail]);

  const flowSchedules = useMemo(
    () => (Array.isArray(schedules) ? schedules.filter((s) => s.mode === 'flow' && s.targetId === flowId) : []),
    [schedules, flowId],
  );

  const pendingFlowAttentions = useMemo(() => {
    const scopedRunIds = new Set<string>();
    if (liveRun?.runId) scopedRunIds.add(liveRun.runId);
    for (const h of history) {
      if (h.id) scopedRunIds.add(h.id);
    }
    return attentions.filter(
      (item) =>
        item.status === 'pending' &&
        (attentionMatchesScopedRuns(item, scopedRunIds, { flowId }) || item.details?.flowId === flowId),
    );
  }, [attentions, history, liveRun?.runId, flowId]);

  const latestStepResults = useMemo(
    () => resolveLatestFlowStepResults(isLiveActive, liveRun?.stepResults, history),
    [history, isLiveActive, liveRun?.stepResults],
  );

  const selectedStep = useMemo(
    () => (selectedStepId ? ((flow?.steps ?? []).find((s) => s.id === selectedStepId) ?? null) : null),
    [flow?.steps, selectedStepId],
  );

  const filteredRuns = useMemo(() => filterFlowRuns(history, runFilter), [history, runFilter]);

  const wideContainerStyle = useMemo(
    () =>
      adaptive.isWide
        ? {
            width: '100%' as const,
            maxWidth: adaptive.detailMaxWidth,
            alignSelf: 'center' as const,
            paddingHorizontal: adaptive.horizontalPadding,
          }
        : null,
    [adaptive.detailMaxWidth, adaptive.horizontalPadding, adaptive.isWide],
  );

  const openRunDetail = useCallback(
    (runId: string) => {
      if (!flowId) return;
      router.push(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(runId)}`);
    },
    [flowId, router],
  );

  async function launchRun(options?: { fromStepId?: string; onlyStepId?: string }) {
    if (!flow || !flowId || submitting) return;
    const hasFields = (flow.inputFields?.length ?? 0) > 0;
    const hasPresets = (flow.inputPresets?.length ?? 0) > 0;
    if (hasFields || hasPresets) {
      setRunStepOptions(options);
      setShowRunInputSheet(true);
      return;
    }
    setSubmitting(true);
    setErrorBanner(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      const runId = await startFlow(flowId, {}, [], options);
      if (runId) openRunDetail(runId);
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setSubmitting(false);
    }
  }

  launchRunRef.current = () => {
    void launchRun();
  };
  loadDetailRef.current = () => {
    void loadDetail();
  };

  async function handleApplyGraphOps(ops: readonly FlowGraphOp[]) {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setErrorBanner(null);
    try {
      const updated = await applyFlowOps(flow.id, flow.version, ops);
      if (updated) setFlow(updated);
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
      throw err;
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleCreateStepOfKind(kind: FlowStepKindShared) {
    setShowAddStepKind(false);
    if (!flow || canvasBusy) return;
    let addStepDismissed = false;
    let pendingCreatedStepId: string | null = null;
    addStepTransitionRef.current.scheduleAfterDismiss(() => {
      addStepDismissed = true;
      if (pendingCreatedStepId && !unmountedRef.current) {
        setSelectedStepId(pendingCreatedStepId);
        pendingCreatedStepId = null;
      }
    });
    const prevIds = new Set((flow.steps ?? []).map((s) => s.id));
    const ops = buildAddStepGraphOps({
      steps: flow.steps,
      edges: flow.edges,
      kind,
      language,
    });
    setCanvasBusy(true);
    setErrorBanner(null);
    try {
      const updated = await applyFlowOps(flow.id, flow.version, ops);
      if (updated && !unmountedRef.current) {
        setFlow(updated);
        const created = (updated.steps ?? []).find((s) => !prevIds.has(s.id));
        if (created) {
          if (addStepDismissed) {
            setSelectedStepId(created.id);
          } else {
            pendingCreatedStepId = created.id;
          }
        }
      }
    } catch (err) {
      if (!unmountedRef.current) setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      if (!unmountedRef.current) setCanvasBusy(false);
    }
  }

  async function handleTogglePaused() {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setErrorBanner(null);
    try {
      const updated = await setFlowPaused(flow.id, flow.version, !flow.paused);
      if (updated) setFlow(updated);
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleExportFlow() {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setErrorBanner(null);
    try {
      const bundle = await exportFlowFile(flow.id);
      if (bundle) {
        await Share.share({
          title: `${flow.name}.flow.json`,
          message: JSON.stringify(bundle, null, 2),
        });
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleOpenDiff(changeSetId: string) {
    if (!flowId) return;
    setShowDiffModal(true);
    setLoadingDiff(true);
    setDiffDetail(null);
    try {
      const detail = await getTurnChangeDetail({ flowId, changeSetId });
      setDiffDetail(detail);
    } catch {
      setDiffDetail(null);
    } finally {
      setLoadingDiff(false);
    }
  }

  async function handleUndoDiff(changeSetId: string) {
    if (!flowId) return { ok: false };
    const res = await applyTurnChangeAction({
      flowId,
      changeSetId,
      action: 'undo',
      confirmedHighRisk: true,
    });
    const refreshed = await listTurnChanges({ flowId }).catch(() => null);
    if (refreshed) setFlowTurnChanges(refreshed);
    return res;
  }

  const stepCount = flow?.steps?.length ?? 0;
  const inputCount = flow?.inputFields?.length ?? 0;

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <FlowDetailHeader
        language={language}
        flow={displayFlow}
        flowId={flowId}
        stepCount={stepCount}
        showRail={shell.geometry.showRail}
        isLiveActive={isLiveActive}
        liveRunId={liveRun?.runId}
        canExecuteFlow={canExecuteFlow}
        submitting={submitting}
        onPressLeading={() => {
          if (shell.geometry.showRail) shell.toggleSidebar();
          else router.back();
        }}
        onPressStop={(rid) => void cancelRun(rid)}
        onPressRun={() => void launchRun()}
        onPressMore={() => {
          if (allowManageFlow || allowEditSchedule) setShowMoreMenu(true);
          else setShowDefinitionModal(true);
        }}
      />

      {isArchived && flow ? (
        <FlowArchivedBanner
          flow={flow}
          language={language}
          canRestore={ownerAccess}
          onRestored={() => void loadDetail()}
          onError={setErrorBanner}
        />
      ) : null}
      {/* Mutually Exclusive Segmented Switcher: Flow | Runs */}
      <View
        style={[
          styles.segBarWrap,
          adaptive.isWide ? { width: '100%', maxWidth: adaptive.detailMaxWidth, alignSelf: 'center' } : null,
        ]}
      >
        <View
          style={[styles.segmentedTrack, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
        >
          {(['flow', 'runs'] as const).map((tab) => {
            const active = activeTab === tab;
            const showLiveDot =
              tab === 'runs' &&
              (isLiveActive ||
                pendingFlowAttentions.length > 0 ||
                retroRunning ||
                Boolean(pendingSuggestion) ||
                Boolean(lastRetroFailure));
            return (
              <Pressable
                key={tab}
                onPress={() => {
                  setActiveTab(tab);
                  if (tab === 'runs') {
                    if (historyError || history.length === 0) {
                      void loadDetail();
                    } else if (retroSupported) {
                      void refreshRetrospective();
                    }
                  }
                }}
                style={[styles.segmentedBtn, active ? { backgroundColor: theme.colors.surface } : null]}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 13.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {tab === 'flow'
                      ? tMobile(language, 'mobile.flows.flowDefinition')
                      : `${tMobile(language, 'mobile.flows.runHistory')}${history.length > 0 ? ` · ${history.length}` : ''}`}
                  </Text>
                  {showLiveDot ? <View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} /> : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      </View>

      {errorBanner ? (
        <View style={{ paddingHorizontal: 18, paddingBottom: 8 }}>
          <View style={[styles.noticeCard, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 12.5 }}>{errorBanner}</Text>
          </View>
        </View>
      ) : null}

      {/* TAB 1: FLOW DEFINITION (Vertical Pipeline default + optional Full-Viewport Topology Graph) */}
      {activeTab === 'flow' ? (
        diagramMode === 'graph' && flow && stepCount > 0 ? (
          <View style={styles.graphModeWrap}>
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.flows.steps2', { count: stepCount })}
              </Text>
              <Pressable
                onPress={() => setDiagramMode('pipeline')}
                style={[styles.modeChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.flows.viewList')}
                </Text>
              </Pressable>
            </View>
            <FlowDagCanvas
              flow={flow}
              language={language}
              stepResults={latestStepResults}
              selectedStepId={selectedStepId ?? undefined}
              canEdit={allowManageFlow}
              busy={canvasBusy}
              fullViewport
              onSelectStep={(step) => setSelectedStepId(step.id)}
              onAddStep={() => setShowAddStepKind(true)}
              onTidy={() => void handleApplyGraphOps([{ op: 'tidy' }]).catch(() => {})}
            />
          </View>
        ) : (
          <ScrollView
            contentContainerStyle={[styles.scrollBody, wideContainerStyle]}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void loadDetail()} />}
          >
            {pendingFlowAttentions.map((item) => (
              <AttentionCard
                key={item.id}
                item={item}
                language={language}
                compact
                onRespond={respondAttention}
                onLoadFullPayload={getAttentionFullPayload}
                onRespondSwitchOffer={respondSwitchOffer}
                onUpgradeTrusted={
                  allowManageFlow &&
                  allowElevatePrivilege &&
                  flow &&
                  (flow.permissionPolicy ?? 'workspace_auto') !== 'trusted' &&
                  matchesAttentionUpgradeTarget(item.details, { kind: 'flow', id: flow.id })
                    ? () =>
                        runFlowUpgradeTrustedAndAllow({
                          flow,
                          attentionId: item.id,
                          language,
                          saveFlow,
                          respondAttention,
                          onUpdatedFlow: setFlow,
                        }).then(() => {})
                    : undefined
                }
              />
            ))}

            {isLiveActive && liveRun ? (
              <Pressable
                onPress={() => openRunDetail(liveRun.runId)}
                style={[
                  styles.liveBanner,
                  { backgroundColor: theme.colors.accentWash, borderColor: theme.colors.accent },
                ]}
              >
                <View style={[styles.liveDot, { backgroundColor: theme.colors.accent }]} />
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600', flex: 1 }}>
                  {`${translateMobile(language, 'flowLiveRunTitle')} · ${formatRunStatusLabel(liveRun.status, language)}`}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.accent} size={15} boxSize={18} />
              </Pressable>
            ) : null}

            <FlowOverviewMetaSection
              language={language}
              goal={flow?.goal}
              inputCount={inputCount}
              scheduleCount={flowSchedules.length}
              outputMode={flow?.outputMode}
              permissionPolicy={normalizeMobileExecutorPolicy('flow', flow?.permissionPolicy)}
              modelLabel={
                flow?.selection
                  ? resolveEffectiveModelSelection({ botSelection: flow.selection, catalog: modelCatalog, language })
                      .label
                  : tMobile(language, 'mobile.flows.followWorkspaceDefault')
              }
              canChangeModel={allowManageFlow}
              onPressModel={
                allowManageFlow
                  ? () => {
                      if (!modelCatalog)
                        void listModels()
                          .then(setModelCatalog)
                          .catch(() => {});
                      setPrivilegeSheet('model');
                    }
                  : undefined
              }
              hasActiveGuard={Boolean(flow?.preRunGuard && flow.preRunGuard.mode !== 'none')}
              notifyGuardSummary={resolveFlowNotifyGuardLabel(flow, language)}
              onPressNotifyGuard={allowManageFlow ? () => setPrivilegeSheet('notifyGuard') : undefined}
              workspaceLabel={flow?.workspaceLabel}
              canChangePermission={allowManageFlow}
              onPressCapabilities={allowManageFlow ? () => setPrivilegeSheet('capabilities') : undefined}
              stepCount={stepCount}
              webhooks={flowWebhooks}
              webhookRelayStatus={webhookRelayStatus}
              canManageWebhooks={webhooksSupported && !isArchived}
              onPressInputs={() => {
                if (allowManageFlow) setShowEditFlow(true);
                else setShowDefinitionModal(true);
              }}
              onPressSchedules={() => setShowFlowSchedules(true)}
              onPressPermission={() => setPrivilegeSheet('permission')}
              onPressViewGraph={() => setDiagramMode('graph')}
              onToggleWebhookEnabled={async (id, enabled) => {
                const updated = await setWebhookEnabled(id, enabled);
                if (updated) {
                  setFlowWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                }
              }}
              onRotateWebhookUrl={async (id) => {
                const updated = await rotateWebhookUrl(id);
                if (updated) {
                  setFlowWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                }
              }}
            />

            {flow ? (
              <FlowVerticalPipeline
                flow={flow}
                language={language}
                stepResults={latestStepResults}
                canEdit={allowManageFlow}
                busy={canvasBusy}
                onSelectStep={(step) => setSelectedStepId(step.id)}
                onAddStep={() => setShowAddStepKind(true)}
              />
            ) : null}
          </ScrollView>
        )
      ) : (
        <FlowRunsTab
          language={language}
          historyCount={history.length}
          allRuns={history}
          filteredRuns={filteredRuns}
          runFilter={runFilter}
          onChangeRunFilter={setRunFilter}
          pendingSuggestion={pendingSuggestion}
          retroRunning={retroRunning}
          lastRetroFailure={lastRetroFailure}
          onOpenSuggestionSheet={() => setShowSuggestionSheet(true)}
          onRetryRetrospective={() => void handleTriggerRetrospective()}
          onResumePausedRun={resumePausedFlowRun}
          onCancelQueuedRun={cancelRun}
          canManageQueuedRun={(qRun) =>
            canCancelMobileRun(
              {
                status: qRun.status,
                request: {
                  executor: { kind: 'flow', id: flowId ?? '' },
                  origin: (qRun.request as { origin?: { principalId?: string } } | undefined)?.origin,
                },
              },
              effectiveAcl,
              connectionState.kind === 'online',
            )
          }
          historyError={historyError}
          refreshing={refreshing}
          onRefresh={() => void loadDetail()}
          onOpenRunDetail={openRunDetail}
          wideContainerStyle={wideContainerStyle}
        />
      )}

      {/* 6-Kind Step Type Picker Sheet */}
      <FlowAddStepSheet
        visible={showAddStepKind}
        language={language}
        bottomInset={insets.bottom}
        onSelectKind={(kind) => void handleCreateStepOfKind(kind)}
        onClose={() => setShowAddStepKind(false)}
        onDismiss={() => addStepTransitionRef.current.notifyDismissed()}
      />

      {/* Flow-Scoped Schedules Sheet */}
      <FlowSchedulesSheet
        visible={showFlowSchedules}
        language={language}
        bottomInset={insets.bottom}
        schedules={flowSchedules}
        allowEditSchedule={allowEditSchedule}
        allowToggleSchedule={allowToggleSchedule}
        isArchived={isArchived}
        canExecuteFlow={canExecuteFlow}
        onEditSchedule={(rule) => {
          setShowFlowSchedules(false);
          setEditingSchedule(rule);
          flowSchedulesTransitionRef.current.scheduleAfterDismiss(() => setShowScheduleEditor(true));
        }}
        onToggleSchedule={(rule) => void toggleSchedule(rule).catch(() => {})}
        onAddSchedule={() => {
          setShowFlowSchedules(false);
          setEditingSchedule(null);
          flowSchedulesTransitionRef.current.scheduleAfterDismiss(() => setShowScheduleEditor(true));
        }}
        onClose={() => setShowFlowSchedules(false)}
        onDismiss={() => flowSchedulesTransitionRef.current.notifyDismissed()}
      />

      {/* On-Demand Parameterized Run Sheet */}
      <FlowRunInputSheet
        visible={showRunInputSheet}
        language={language}
        flow={flow}
        stepOptions={runStepOptions}
        canSelectModel={allowSelectFlowModel}
        modelCatalog={modelCatalog}
        onLoadModels={listModels}
        onUploadAttachment={uploadAttachment}
        onStartFlow={startFlow}
        onStarted={openRunDetail}
        onClose={() => {
          setShowRunInputSheet(false);
          setRunStepOptions(undefined);
        }}
      />

      <AnchoredHeaderMenu
        visible={showMoreMenu}
        topOffset={insets.top + 52}
        items={buildFlowDetailMenuItems({
          language,
          paused: Boolean(flow?.paused),
          allowManageFlow,
          allowEditSchedule,
          canRunWithModel: canExecuteFlow && allowSelectFlowModel,
          hasFlowId: Boolean(flowId),
          retroSupported,
          hasFailedRunOnCurrentVersion,
          hasPendingSuggestion: Boolean(pendingSuggestion),
          retroRunning,
          onViewDefinition: () => setShowDefinitionModal(true),
          onRunWithModel: () => {
            setRunStepOptions(undefined);
            setShowRunInputSheet(true);
          },
          onTriggerRetrospective: () => void handleTriggerRetrospective(),
          onEditFlow: () => setShowEditFlow(true),
          onTogglePaused: () => void handleTogglePaused(),
          onExportFlow: () => void handleExportFlow(),
          onAddSchedule: () => {
            setEditingSchedule(null);
            setShowScheduleEditor(true);
          },
        })}
        onClose={() => setShowMoreMenu(false)}
        testID="flow.headerMoreMenu"
      />

      <FlowDefinitionModal
        visible={showDefinitionModal}
        language={language}
        flow={flow}
        turnChanges={flowTurnChanges}
        onLoadVersion={getFlowVersion}
        onRollbackVersion={
          allowManageFlow && flow
            ? async (targetVersion) => {
                const updated = await runFlowRollbackWithConfirmation({
                  flow,
                  targetVersion,
                  language,
                  rollbackFlowVersion,
                });
                if (!updated) return;
                setFlow(updated);
                showRetroToast(tMobile(language, 'mobile.flows.restoredVersionToast', { version: updated.version }));
                void loadDetail();
              }
            : undefined
        }
        onOpenDiff={(changeSetId) => void handleOpenDiff(changeSetId)}
        onClose={() => setShowDefinitionModal(false)}
      />

      <FlowSuggestionReviewSheet
        visible={showSuggestionSheet && Boolean(pendingSuggestion)}
        language={language}
        view={pendingSuggestion}
        bots={bots.filter((b) => !b.archived).map((b) => ({ id: b.id, name: b.name }))}
        onApply={async (view) => {
          const res = await applyFlowOptimization({
            suggestionId: view.suggestionId,
            expectedFlowVersion: view.baseFlowVersion,
          });
          if (res.flow) setFlow(res.flow);
          setPendingSuggestion(null);
          const nextVer = res.flow?.version ?? view.baseFlowVersion + 1;
          showRetroToast(tMobile(language, 'inbox.flowOpt.appliedToast', { name: view.flowName, version: nextVer }), {
            undoToken: res.undoToken,
            canRerun: canExecuteFlow,
          });
          void loadDetail();
        }}
        onDismiss={async (view) => {
          const res = await dismissFlowOptimization(view.suggestionId);
          setPendingSuggestion(null);
          showRetroToast(tMobile(language, 'inbox.batch.doneSummary', { count: 1 }), {
            undoToken: res.undoToken,
          });
          void loadDetail();
        }}
        onHandoffToBot={async (view, botId) => {
          const res = await handoffFlowOptimizationToBot({
            suggestionId: view.suggestionId,
            botId,
            sessionMode: 'new',
          });
          setPendingSuggestion(null);
          if (res?.botId) {
            router.push(
              res.sessionId
                ? `/bots/${encodeURIComponent(res.botId)}?sessionId=${encodeURIComponent(res.sessionId)}`
                : `/bots/${encodeURIComponent(res.botId)}`,
            );
          }
        }}
        onOpenRun={(fid, rid) => {
          router.push(`/flows/${encodeURIComponent(fid)}/runs/${encodeURIComponent(rid)}`);
        }}
        onClose={() => setShowSuggestionSheet(false)}
      />

      <FlowNodeSheetModal
        visible={Boolean(selectedStep)}
        language={language}
        flow={flow}
        step={selectedStep}
        stepState={selectedStep ? latestStepResults?.[selectedStep.id] : undefined}
        bots={bots}
        flows={activeFlows}
        canRun={canExecuteFlow}
        canEdit={allowManageFlow}
        onRunFromStep={(stepId) => void launchRun({ fromStepId: stepId })}
        onRunSoloStep={(stepId) => void launchRun({ onlyStepId: stepId })}
        onApplyOps={handleApplyGraphOps}
        onClose={() => setSelectedStepId(null)}
      />

      <FlowEditorModal
        visible={showEditFlow}
        language={language}
        mode="edit"
        flow={flow}
        currentAvatar={displayFlow?.avatar}
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
        onArchiveFlow={archiveFlow}
        onDeleteFlow={deleteFlow}
        onSaved={(updated) => setFlow(updated)}
        onArchived={() => router.back()}
        onDeleted={() => router.back()}
        onClose={() => setShowEditFlow(false)}
      />

      <FlowPermissionSheet
        mode={privilegeSheet}
        language={language}
        flow={flow}
        canElevate={allowElevatePrivilege}
        canEdit={allowManageFlow}
        modelCatalog={modelCatalog}
        saveFlow={saveFlow}
        onUpdated={setFlow}
        onClose={() => setPrivilegeSheet('none')}
      />

      <ScheduleEditorModal
        visible={showScheduleEditor}
        language={language}
        rule={editingSchedule}
        bots={bots}
        flows={activeFlows}
        sessions={editorSessions}
        onLoadBotSessions={listBotConversations}
        defaultTarget={flowId ? { mode: 'flow', targetId: flowId } : undefined}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={deleteSchedule}
        onClose={() => {
          setShowScheduleEditor(false);
          setEditingSchedule(null);
        }}
      />

      <UnifiedDiffModal
        visible={showDiffModal}
        language={language}
        detail={diffDetail}
        loading={loadingDiff}
        onUndo={handleUndoDiff}
        onClose={() => setShowDiffModal(false)}
      />
    </SafeAreaView>
  );
}
