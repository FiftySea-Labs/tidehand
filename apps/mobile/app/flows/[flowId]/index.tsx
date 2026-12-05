import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import {
  formatRemoteScheduleHuman,
  type FlowGraphOp,
  type FlowStepExecutionState,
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
import { FlowDagCanvas } from '../../../src/components/FlowDagCanvas';
import { FlowEditorModal } from '../../../src/components/FlowEditorModal';
import { FlowNodeSheetModal } from '../../../src/components/FlowNodeSheetModal';
import { FlowRunInputSheet } from '../../../src/components/FlowRunInputSheet';
import { FlowDefinitionModal } from '../../../src/components/FlowStructuredResult';
import { FlowSuggestionReviewSheet } from '../../../src/components/FlowSuggestionReviewSheet';
import { FlowVerticalPipeline } from '../../../src/components/FlowVerticalPipeline';
import { KeyboardAwareBottomSheet } from '../../../src/components/KeyboardAwareBottomSheet';
import { Reicon } from '../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../src/components/ResponsiveLayout';
import { ScheduleEditorModal } from '../../../src/components/ScheduleEditorModal';
import { UnifiedDiffModal } from '../../../src/components/TurnChangesAndDiff';
import { WebhookSummarySection } from '../../../src/components/WebhookSummarySection';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import type {
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import {
  parseMobileFlowOptimizationFromRecord,
  type MobileFlowOptimizationView,
} from '../../../src/features/flows/flowRetrospective';
import type {
  MobileFlowRunRecord,
  MobileFlowSummary,
  MobileScheduleSummary,
} from '../../../src/features/flows/flowStore';
import { createModalTransitionController } from '../../../src/features/ui/modalTransition';
import {
  canEditSchedulesOnHost,
  canManageFlowsOnHost,
  canManageSchedules,
  canRunFlow,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../../../src/features/security/aclPermissions';
import { tMobile, translateMobile, type MobileLanguage } from '../../../src/i18n';
import {
  isRunStatusActive,
  useAttentionStore,
  useFlowLiveRun,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

type RunFilter = 'all' | 'active' | 'attention';

const STEP_KIND_CHOICES: readonly FlowStepKindShared[] = [
  'instruction',
  'object_call',
  'tool',
  'condition',
  'approval',
  'flow_call',
];

function formatRunStatusLabel(status: string, language: MobileLanguage): string {
  const key = status.toLowerCase();
  if (key === 'succeeded' || key === 'completed' || key === 'done') return tMobile(language, 'domain.status.succeeded');
  if (key === 'failed' || key === 'error') return tMobile(language, 'domain.status.failed');
  if (key === 'running' || key === 'preparing') return tMobile(language, 'domain.status.running');
  if (key === 'queued' || key === 'pending') return tMobile(language, 'domain.status.queued');
  if (key === 'cancelled' || key === 'canceled') return tMobile(language, 'domain.status.cancelled');
  if (key === 'waiting_approval' || key === 'waiting_input') return tMobile(language, 'mobile.flows.approval2');
  return status;
}

function formatTriggerLabel(trigger: string | undefined, language: MobileLanguage): string {
  if (trigger === 'schedule' || trigger === 'schedule_trial') return tMobile(language, 'mobile.flows.triggerScheduled');
  if (trigger === 'object_call') return tMobile(language, 'mobile.flows.triggerBotCall');
  return tMobile(language, 'mobile.flows.triggerManual');
}

function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return '';
  const seconds = Math.max(1, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function summarizeInput(input: Record<string, unknown> | undefined): string {
  if (!input) return '';
  return Object.entries(input)
    .filter(
      ([key, value]) =>
        value !== undefined && value !== null && value !== '' && !/token|password|secret|key|credential/i.test(key),
    )
    .slice(0, 2)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
    .slice(0, 56);
}

function stepKindLabel(kind: FlowStepKindShared, lang: MobileLanguage): string {
  switch (kind) {
    case 'object_call':
      return tMobile(lang, 'domain.nav.bot');
    case 'flow_call':
      return tMobile(lang, 'mobile.flows.subFlow2');
    case 'tool':
      return tMobile(lang, 'mobile.flows.tool');
    case 'condition':
      return tMobile(lang, 'mobile.flows.condition');
    case 'approval':
      return tMobile(lang, 'mobile.flows.approval3');
    default:
      return tMobile(lang, 'mobile.flows.step5');
  }
}

/**
 * Redesigned Mobile Flow Detail screen:
 * - Clean Header (`←`, Title + `vN · N steps`, `▶ Run` / `■ Stop`, `···`)
 * - Truly mutually exclusive `Flow | Runs` tabs
 * - `Flow` tab: Goal, interactive Inputs & Flow Schedules chips, portrait-native Vertical Step Pipeline
 *   with a one-tap toggle to full-viewport pinch-zoomable Topology Graph, and 6-kind step creator
 * - `Runs` tab: Filterable history list drilling down into dedicated `/flows/[flowId]/runs/[runId]`
 * - Parameterized runs open an on-demand `FlowRunInputSheet` instead of clogging the overview screen
 */
export default function FlowDetailScreen() {
  const { flowId, runId: linkedRunId } = useLocalSearchParams<{ flowId: string; runId?: string }>();
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const shell = useTabletShell();
  useSplitDetailRoot();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const schedules = useFlowStore((s) => s.schedules);
  const liveRun = useFlowLiveRun(flowId);
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    getFlowDetail,
    getFlowVersion,
    listFlowTemplates,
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

  const cachedFlow = flows.find((t) => t.id === flowId);
  const [flow, setFlow] = useState<MobileFlowSummary | null>(cachedFlow ?? null);
  const isArchived = flow?.archived === true;
  const ownerAccess = isOwnerAcl(effectiveAcl);
  const webhooksSupported = ownerAccess && hostCapabilities.has('webhook-remote-v1');
  const [flowWebhooks, setFlowWebhooks] = useState<InboundWebhookSummary[]>([]);
  const [webhookRelayStatus, setWebhookRelayStatus] = useState<WebhookRelayStatusSummary | null>(null);
  const canExecuteFlow = canRunFlow(effectiveAcl, flowId) && !isArchived;
  const allowManageFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities) && !isArchived;
  const allowEditSchedule = canEditSchedulesOnHost(effectiveAcl, hostCapabilities) && !isArchived;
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
  const [showSuggestionSheet, setShowSuggestionSheet] = useState(false);
  const [retroToast, setRetroToast] = useState<{
    message: string;
    undoToken?: string;
    canRerun?: boolean;
  } | null>(null);
  const retroToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showRetroToast = useCallback((message: string, options?: { undoToken?: string; canRerun?: boolean }) => {
    if (retroToastTimerRef.current) clearTimeout(retroToastTimerRef.current);
    setRetroToast({ message, undoToken: options?.undoToken, canRerun: options?.canRerun });
    retroToastTimerRef.current = setTimeout(() => {
      retroToastTimerRef.current = null;
      setRetroToast(null);
    }, 5_000);
  }, []);
  const insets = useSafeAreaInsets();
  const flowSchedulesTransitionRef = useRef(createModalTransitionController());
  const addStepTransitionRef = useRef(createModalTransitionController());
  useEffect(
    () => () => {
      flowSchedulesTransitionRef.current.cancel();
      addStepTransitionRef.current.cancel();
      if (retroToastTimerRef.current) clearTimeout(retroToastTimerRef.current);
    },
    [],
  );

  const isLiveRunning =
    liveRun?.status === 'running' || liveRun?.status === 'queued' || liveRun?.status === 'preparing';
  const isLiveActive = isLiveRunning || liveRun?.status === 'waiting_approval' || liveRun?.status === 'waiting_input';

  const liveRunIdRef = useRef<string | undefined>(liveRun?.runId);
  liveRunIdRef.current = liveRun?.runId;

  const loadDetail = useCallback(async () => {
    if (!flowId) return;
    setRefreshing(true);
    try {
      const detail = await getFlowDetail(flowId);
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
      setFlowTurnChanges(changes);
      if (webhooksSupported) {
        const [hooksList, relaySt] = await Promise.all([
          listWebhooks().catch(() => []),
          getWebhookRelayStatus().catch(() => null),
        ]);
        setFlowWebhooks(hooksList.filter((w) => w.target.kind === 'flow' && w.target.id === flowId));
        setWebhookRelayStatus(relaySt);
      } else {
        setFlowWebhooks([]);
        setWebhookRelayStatus(null);
      }
      if (retroSupported) {
        const retro = await listFlowRetrospective(flowId).catch(() => ({ items: [], inFlight: false }));
        const latestPending = retro.items.find((s) => s.status === 'pending');
        setPendingSuggestion(
          latestPending
            ? parseMobileFlowOptimizationFromRecord(latestPending, {
                flowName: detail?.flow.name ?? flow?.name ?? '',
              })
            : null,
        );
        setRetroRunning(Boolean(retro.inFlight));
      } else {
        setPendingSuggestion(null);
        setRetroRunning(false);
      }
    } catch (err) {
      setHistoryError(formatRemoteErrorMessage(err, language));
    } finally {
      setRefreshing(false);
    }
  }, [
    getFlowDetail,
    flowId,
    flow?.name,
    language,
    reconcileTerminalRun,
    listTurnChanges,
    webhooksSupported,
    listWebhooks,
    getWebhookRelayStatus,
    retroSupported,
    listFlowRetrospective,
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
    if (!flowId || retroRunning) return;
    setRetroRunning(true);
    try {
      const res = await triggerFlowRetrospective(flowId);
      if (res.kind === 'queued' || res.kind === 'stage_a') {
        showRetroToast(tMobile(language, 'mobile.flows.analysisQueued'));
      }
      if (res.kind === 'stage_a') {
        setRetroRunning(false);
      }
      await loadDetail();
    } catch (err) {
      setRetroRunning(false);
      setErrorBanner(formatRemoteErrorMessage(err, language));
    }
  }, [flowId, language, loadDetail, retroRunning, showRetroToast, triggerFlowRetrospective]);

  useEffect(() => {
    if (liveRun && !isLiveActive) {
      void loadDetail();
    }
  }, [isLiveActive, liveRun, loadDetail]);

  const flowSchedules = useMemo(
    () => (Array.isArray(schedules) ? schedules.filter((s) => s.mode === 'flow' && s.targetId === flowId) : []),
    [schedules, flowId],
  );

  const pendingFlowAttentions = useMemo(
    () =>
      attentions.filter(
        (item) =>
          item.status === 'pending' &&
          ((liveRun?.runId && item.runId === liveRun.runId) || item.details?.flowId === flowId),
      ),
    [attentions, liveRun?.runId, flowId],
  );

  const latestStepResults = useMemo<Record<string, FlowStepExecutionState> | undefined>(() => {
    if (isLiveActive && liveRun?.stepResults && typeof liveRun.stepResults === 'object') {
      return liveRun.stepResults;
    }
    const first = history[0]?.result?.stepResults;
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      return first as Record<string, FlowStepExecutionState>;
    }
    return undefined;
  }, [history, isLiveActive, liveRun?.stepResults]);

  const selectedStep = useMemo(
    () => (selectedStepId ? ((flow?.steps ?? []).find((s) => s.id === selectedStepId) ?? null) : null),
    [flow?.steps, selectedStepId],
  );

  const filteredRuns = useMemo(() => {
    return history.filter((run) => {
      if (runFilter === 'active') {
        return ['running', 'queued', 'preparing', 'waiting_approval', 'waiting_input'].includes(run.status);
      }
      if (runFilter === 'attention') {
        return ['failed', 'error', 'partial', 'interrupted', 'cancelled', 'waiting_approval', 'waiting_input'].includes(
          run.status,
        );
      }
      return true;
    });
  }, [history, runFilter]);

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
    const prevIds = new Set((flow.steps ?? []).map((s) => s.id));
    const stepNum = (flow.steps?.length ?? 0) + 1;
    const lastStep = flow.steps?.[flow.steps.length - 1];
    const isDualBranchSource = lastStep?.kind === 'condition' || lastStep?.kind === 'approval';
    let branch: 'yes' | 'no' | undefined;
    let shouldConnect = Boolean(lastStep);
    if (lastStep && isDualBranchSource) {
      const existingOut = (flow.edges ?? []).filter((e) => e.from === lastStep.id);
      const hasYes = existingOut.some((e) => e.branch === 'yes') || Boolean(lastStep.onTrueStepId);
      const hasNo = existingOut.some((e) => e.branch === 'no') || Boolean(lastStep.onFalseStepId);
      if (!hasYes) branch = 'yes';
      else if (!hasNo) branch = 'no';
      else shouldConnect = false;
    }
    const ops: FlowGraphOp[] = [
      {
        op: 'add',
        ref: 'new_step',
        kind,
        title: `${stepKindLabel(kind, language)} ${stepNum}`,
        instruction: tMobile(language, 'mobile.flows.describeWhatThisStepShould'),
        required: true,
        ...(kind === 'condition' ? { conditionExpr: 'score >= 80' } : {}),
        ...(kind === 'approval' ? { approvalPrompt: tMobile(language, 'mobile.flows.approvalPrompt') } : {}),
      },
      ...(shouldConnect && lastStep
        ? [{ op: 'connect' as const, from: lastStep.id, to: 'new_step', ...(branch ? { branch } : {}) }]
        : []),
      { op: 'tidy' },
    ];
    setCanvasBusy(true);
    setErrorBanner(null);
    try {
      const updated = await applyFlowOps(flow.id, flow.version, ops);
      if (updated) {
        setFlow(updated);
        const created = (updated.steps ?? []).find((s) => !prevIds.has(s.id));
        if (created) {
          setSelectedStepId(created.id);
        }
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setCanvasBusy(false);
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

  const renderRunItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileFlowRunRecord>) => {
      const isFirst = index === 0;
      const isLast = index === filteredRuns.length - 1;
      const dur = formatDuration(item.startedAt ?? item.createdAt, item.endedAt);
      const ver = typeof item.result?.definitionVersion === 'number' ? `v${item.result.definitionVersion}` : null;
      const inputPreview = summarizeInput(item.request?.input);
      const statusColor =
        item.status === 'failed' || item.status === 'error'
          ? theme.colors.dangerFg
          : item.status === 'succeeded' || item.status === 'completed'
            ? theme.colors.successFg
            : item.status === 'waiting_approval' || item.status === 'waiting_input'
              ? theme.colors.warningFg
              : theme.colors.accent;
      return (
        <Pressable
          onPress={() => openRunDetail(item.id)}
          style={({ pressed }) => [
            styles.runRow,
            {
              backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
              borderColor: theme.colors.border,
              borderLeftWidth: StyleSheet.hairlineWidth,
              borderRightWidth: StyleSheet.hairlineWidth,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
              borderTopLeftRadius: isFirst ? 18 : 0,
              borderTopRightRadius: isFirst ? 18 : 0,
              borderBottomLeftRadius: isLast ? 18 : 0,
              borderBottomRightRadius: isLast ? 18 : 0,
              borderCurve: 'continuous',
            },
          ]}
        >
          <View style={{ flex: 1, gap: 4 }}>
            <View style={styles.rowBetween}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flex: 1 }}>
                <Text style={{ color: statusColor, fontSize: 14, fontWeight: '600' }}>
                  {formatRunStatusLabel(item.status, language)}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                  · {formatTriggerLabel(item.request?.trigger, language)}
                </Text>
              </View>
              {dur ? <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{dur}</Text> : null}
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
              {[new Date(item.createdAt).toLocaleString(), ver, inputPreview].filter(Boolean).join(' · ')}
            </Text>
          </View>
          <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
        </Pressable>
      );
    },
    [filteredRuns.length, language, openRunDetail, theme],
  );

  const stepCount = flow?.steps?.length ?? 0;
  const inputCount = flow?.inputFields?.length ?? 0;

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top']}>
      {/* Unified Header with Primary Run/Stop CTA */}
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() => {
            if (shell.geometry.showRail) {
              shell.toggleSidebar();
            } else {
              router.back();
            }
          }}
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={
            shell.geometry.showRail ? tMobile(language, 'mobile.base.tabletToggleSidebar') : undefined
          }
          style={styles.iconBtn}
        >
          <Reicon name={shell.geometry.showRail ? 'sidebar' : 'back'} color={theme.colors.text} size={18} />
        </Pressable>
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700' }} numberOfLines={1}>
            {flow?.name ?? flowId ?? translateMobile(language, 'tabFlows')}
          </Text>
          <Text style={{ color: flow?.paused ? theme.colors.warningFg : theme.colors.muted, fontSize: 11.5 }}>
            {flow?.paused
              ? `${tMobile(language, 'common.state.paused')} · v${flow.version}`
              : `v${flow?.version ?? 1} · ${tMobile(language, 'mobile.flows.stepsShort', { count: stepCount })}`}
          </Text>
        </View>

        {isLiveActive && liveRun ? (
          <Pressable
            onPress={() => void cancelRun(liveRun.runId)}
            style={[styles.headerRunBtn, { backgroundColor: theme.colors.text }]}
          >
            <Reicon name="stop" color={theme.colors.background} size={12} boxSize={15} />
            <Text style={{ color: theme.colors.background, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(language, 'chatStop')}
            </Text>
          </Pressable>
        ) : canExecuteFlow ? (
          <Pressable
            disabled={submitting}
            onPress={() => void launchRun()}
            style={[styles.headerRunBtn, { backgroundColor: theme.colors.action, opacity: submitting ? 0.55 : 1 }]}
          >
            <Reicon name="play" color={theme.colors.onAction} size={12} boxSize={15} />
            <Text style={{ color: theme.colors.onAction, fontSize: 12.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.flows.run')}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          onPress={() => {
            if (allowManageFlow || allowEditSchedule) {
              setShowMoreMenu(true);
            } else {
              setShowDefinitionModal(true);
            }
          }}
          hitSlop={10}
          style={styles.iconBtn}
          accessibilityLabel={tMobile(language, 'mobile.flows.moreFlowActions')}
          testID="flow.definitionButton"
        >
          <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
        </Pressable>
      </View>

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
            const showLiveDot = tab === 'runs' && (isLiveActive || pendingFlowAttentions.length > 0);
            return (
              <Pressable
                key={tab}
                onPress={() => {
                  setActiveTab(tab);
                  if (tab === 'runs' && (historyError || history.length === 0)) {
                    void loadDetail();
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
            contentContainerStyle={[
              styles.scrollBody,
              adaptive.isWide
                ? {
                    width: '100%',
                    maxWidth: adaptive.detailMaxWidth,
                    alignSelf: 'center',
                    paddingHorizontal: adaptive.horizontalPadding,
                  }
                : null,
            ]}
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

            {flow?.goal ? (
              <Text style={{ color: theme.colors.textSecondary, fontSize: theme.typography.base, lineHeight: 22 }}>
                {flow.goal}
              </Text>
            ) : null}

            {/* Interactive Metadata Chips: Inputs, Schedules, Output Mode */}
            <View style={styles.metaChipRow}>
              {inputCount > 0 ? (
                <Pressable
                  onPress={() => {
                    if (allowManageFlow) setShowEditFlow(true);
                    else setShowDefinitionModal(true);
                  }}
                  style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontWeight: '500' }}>
                    {tMobile(language, 'mobile.flows.inputsCount', { count: inputCount })}
                  </Text>
                </Pressable>
              ) : null}

              <Pressable
                onPress={() => setShowFlowSchedules(true)}
                style={[
                  styles.metaChip,
                  {
                    backgroundColor: flowSchedules.length > 0 ? theme.colors.accentWash : theme.colors.quiet,
                    borderColor: flowSchedules.length > 0 ? theme.colors.accent : theme.colors.border,
                  },
                ]}
              >
                <Reicon
                  name="clock"
                  color={flowSchedules.length > 0 ? theme.colors.accent : theme.colors.muted}
                  size={12}
                  boxSize={15}
                />
                <Text
                  style={{
                    color: flowSchedules.length > 0 ? theme.colors.accent : theme.colors.textSecondary,
                    fontSize: 12,
                    fontWeight: '600',
                  }}
                >
                  {flowSchedules.length > 0
                    ? tMobile(language, 'mobile.flows.schedulesCount', { count: flowSchedules.length })
                    : tMobile(language, 'mobile.flows.noSchedulesYet')}
                </Text>
              </Pressable>

              {flow?.outputMode ? (
                <View
                  style={[styles.metaChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                    {flow.outputMode.toUpperCase()}
                  </Text>
                </View>
              ) : null}
            </View>

            {flowWebhooks.length > 0 ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.bots.webhooks')}
                </Text>
                <WebhookSummarySection
                  language={language}
                  webhooks={flowWebhooks}
                  relayStatus={webhookRelayStatus}
                  canManage={webhooksSupported && !isArchived}
                  onToggleEnabled={async (id, enabled) => {
                    const updated = await setWebhookEnabled(id, enabled);
                    if (updated) {
                      setFlowWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                    }
                  }}
                  onRotateUrl={async (id) => {
                    const updated = await rotateWebhookUrl(id);
                    if (updated) {
                      setFlowWebhooks((prev) => prev.map((w) => (w.id === id ? updated : w)));
                    }
                  }}
                />
              </View>
            ) : null}

            {/* Steps Header + List/Graph Toggle */}
            <View style={styles.rowBetween}>
              <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'mobile.flows.steps2', { count: stepCount })}
              </Text>
              {stepCount > 0 ? (
                <Pressable
                  onPress={() => setDiagramMode('graph')}
                  style={[styles.modeChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.flows.viewGraph')}
                  </Text>
                </Pressable>
              ) : null}
            </View>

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
        /* TAB 2: RUNS HISTORY (Dedicated drill-down list) */
        <FlatList
          data={filteredRuns}
          keyExtractor={(item) => item.id}
          renderItem={renderRunItem}
          ListHeaderComponent={
            <View style={{ gap: 12, marginBottom: 12 }}>
              {pendingSuggestion ? (
                <Pressable
                  onPress={() => setShowSuggestionSheet(true)}
                  style={[styles.retroStrip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <View style={[styles.retroDot, { backgroundColor: theme.colors.info }]} />
                  <Text
                    style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500', flex: 1 }}
                    numberOfLines={1}
                  >
                    {tMobile(language, 'mobile.flows.suggestionStrip', {
                      version: pendingSuggestion.baseFlowVersion,
                      title: pendingSuggestion.title,
                    })}
                  </Text>
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.flows.reviewSuggestion')}
                  </Text>
                </Pressable>
              ) : retroRunning ? (
                <View
                  style={[styles.retroStrip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <View style={[styles.retroDot, { backgroundColor: theme.colors.info }]} />
                  <Text style={{ color: theme.colors.muted, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
                    {tMobile(language, 'mobile.flows.analyzingFailures')}
                  </Text>
                </View>
              ) : null}
              {history.length > 0 ? (
                <View style={styles.metaChipRow}>
                  {(['all', 'active', 'attention'] as const).map((f) => {
                    const active = runFilter === f;
                    const labelKey =
                      f === 'all'
                        ? 'mobile.flows.filterAll'
                        : f === 'active'
                          ? 'mobile.flows.filterActive'
                          : 'mobile.flows.filterAttention';
                    return (
                      <Pressable
                        key={f}
                        onPress={() => setRunFilter(f)}
                        style={[
                          styles.metaChip,
                          {
                            backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                            borderColor: active ? theme.colors.accent : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={{
                            color: active ? theme.colors.accent : theme.colors.textSecondary,
                            fontSize: 12.5,
                            fontWeight: active ? '600' : '500',
                          }}
                        >
                          {tMobile(language, labelKey)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
            </View>
          }
          ListEmptyComponent={
            <View
              style={[
                styles.emptyCard,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, gap: 10 },
              ]}
            >
              <Text style={{ color: historyError ? theme.colors.dangerFg : theme.colors.muted, fontSize: 13.5 }}>
                {historyError ?? translateMobile(language, 'flowNoHistory')}
              </Text>
              {historyError ? (
                <Pressable
                  onPress={() => void loadDetail()}
                  style={[styles.modeChip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                    {tMobile(language, 'common.action.retry')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          }
          contentContainerStyle={[
            styles.scrollBody,
            adaptive.isWide
              ? {
                  width: '100%',
                  maxWidth: adaptive.detailMaxWidth,
                  alignSelf: 'center',
                  paddingHorizontal: adaptive.horizontalPadding,
                }
              : null,
          ]}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void loadDetail()} />}
        />
      )}

      {/* 6-Kind Step Type Picker Sheet */}
      <KeyboardAwareBottomSheet
        visible={showAddStepKind}
        onClose={() => setShowAddStepKind(false)}
        onDismiss={() => addStepTransitionRef.current.notifyDismissed()}
        maxHeightRatio={0.75}
      >
        <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
            {tMobile(language, 'mobile.flows.chooseStepKind')}
          </Text>
          <Pressable onPress={() => setShowAddStepKind(false)} hitSlop={8}>
            <Reicon name="x" color={theme.colors.muted} size={17} />
          </Pressable>
        </View>
        <ScrollView
          style={{ flexShrink: 1 }}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) }}
          nestedScrollEnabled
        >
          {STEP_KIND_CHOICES.map((kind, idx) => (
            <Pressable
              key={kind}
              onPress={() => void handleCreateStepOfKind(kind)}
              style={[
                styles.sheetRow,
                {
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                {stepKindLabel(kind, language)}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          ))}
        </ScrollView>
      </KeyboardAwareBottomSheet>

      {/* Flow-Scoped Schedules Sheet */}
      <KeyboardAwareBottomSheet
        visible={showFlowSchedules}
        onClose={() => setShowFlowSchedules(false)}
        onDismiss={() => flowSchedulesTransitionRef.current.notifyDismissed()}
        maxHeightRatio={0.75}
      >
        <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
            {tMobile(language, 'mobile.flows.flowSchedules')}
          </Text>
          <Pressable onPress={() => setShowFlowSchedules(false)} hitSlop={8}>
            <Reicon name="x" color={theme.colors.muted} size={17} />
          </Pressable>
        </View>
        <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
          {flowSchedules.length === 0 ? (
            <View style={{ padding: 18 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
                {translateMobile(language, 'emptySchedules')}
              </Text>
            </View>
          ) : (
            flowSchedules.map((rule, idx) => (
              <View
                key={rule.id}
                style={[
                  styles.sheetRow,
                  {
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                  },
                ]}
              >
                <Pressable
                  style={{ flex: 1, gap: 3 }}
                  onPress={() => {
                    if (!allowEditSchedule) return;
                    setShowFlowSchedules(false);
                    setEditingSchedule(rule);
                    flowSchedulesTransitionRef.current.scheduleAfterDismiss(() => setShowScheduleEditor(true));
                  }}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>{rule.name}</Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                    {formatRemoteScheduleHuman(rule, language)}
                  </Text>
                </Pressable>
                <Switch
                  value={rule.enabled}
                  disabled={!allowToggleSchedule}
                  onValueChange={() => void toggleSchedule(rule).catch(() => {})}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                />
              </View>
            ))
          )}
        </ScrollView>
        {allowEditSchedule ? (
          <View
            style={{
              padding: 14,
              paddingBottom: Math.max(insets.bottom, 14),
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: theme.colors.border,
            }}
          >
            <Pressable
              onPress={() => {
                setShowFlowSchedules(false);
                setEditingSchedule(null);
                flowSchedulesTransitionRef.current.scheduleAfterDismiss(() => setShowScheduleEditor(true));
              }}
              style={[styles.primarySheetBtn, { backgroundColor: theme.colors.action }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 14, fontWeight: '600' }}>
                + {tMobile(language, 'mobile.flows.addScheduleForThisFlow')}
              </Text>
            </Pressable>
          </View>
        ) : null}
      </KeyboardAwareBottomSheet>

      {/* On-Demand Parameterized Run Sheet */}
      <FlowRunInputSheet
        visible={showRunInputSheet}
        language={language}
        flow={flow}
        stepOptions={runStepOptions}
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
        items={[
          {
            key: 'definition',
            icon: 'fileText',
            label: tMobile(language, 'mobile.flows.viewDefinitionVersions'),
            onPress: () => setShowDefinitionModal(true),
          },
          ...(allowManageFlow
            ? [
                ...(retroSupported && hasFailedRunOnCurrentVersion && !pendingSuggestion
                  ? [
                      {
                        key: 'analyze-failures',
                        icon: 'sparkles' as const,
                        label: retroRunning
                          ? tMobile(language, 'mobile.flows.analyzingFailures')
                          : tMobile(language, 'mobile.flows.analyzeFailures'),
                        onPress: () => void handleTriggerRetrospective(),
                      },
                    ]
                  : []),
                {
                  key: 'edit',
                  icon: 'sliders' as const,
                  label: tMobile(language, 'mobile.flows.editOrArchiveFlow'),
                  onPress: () => setShowEditFlow(true),
                },
                {
                  key: 'pause',
                  icon: (flow?.paused ? 'play' : 'stop') as 'play' | 'stop',
                  label: flow?.paused
                    ? tMobile(language, 'mobile.flows.resumeFlow')
                    : tMobile(language, 'mobile.flows.pauseFlow'),
                  onPress: () => void handleTogglePaused(),
                },
                {
                  key: 'export',
                  icon: 'copy' as const,
                  label: tMobile(language, 'mobile.flows.exportFlowJson'),
                  onPress: () => void handleExportFlow(),
                },
              ]
            : []),
          ...(allowEditSchedule && flowId
            ? [
                {
                  key: 'schedule',
                  icon: 'clock' as const,
                  label: tMobile(language, 'mobile.flows.addScheduleForThisFlow'),
                  onPress: () => {
                    setEditingSchedule(null);
                    setShowScheduleEditor(true);
                  },
                },
              ]
            : []),
        ]}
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
                const updated = await rollbackFlowVersion({
                  flowId: flow.id,
                  targetVersion,
                  expectedVersion: flow.version,
                });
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

      {retroToast ? (
        <View
          style={[
            styles.retroToastBar,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              bottom: Math.max(insets.bottom, 16) + 12,
            },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 13, flex: 1 }}>{retroToast.message}</Text>
          {retroToast.canRerun ? (
            <Pressable
              onPress={() => {
                setRetroToast(null);
                void launchRun();
              }}
              style={[styles.retroToastBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'inbox.flowOpt.runNow')}
              </Text>
            </Pressable>
          ) : null}
          {retroToast.undoToken ? (
            <Pressable
              onPress={async () => {
                const token = retroToast.undoToken!;
                setRetroToast(null);
                try {
                  const res = await undoFlowOptimization(token);
                  if (res.flow) setFlow(res.flow);
                  void loadDetail();
                } catch (err) {
                  setErrorBanner(formatRemoteErrorMessage(err, language));
                }
              }}
              style={[styles.retroToastBtn, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
            >
              <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                {tMobile(language, 'inbox.action.undo')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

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
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
        onArchiveFlow={archiveFlow}
        onDeleteFlow={deleteFlow}
        onSaved={(updated) => setFlow(updated)}
        onArchived={() => router.back()}
        onDeleted={() => router.back()}
        onClose={() => setShowEditFlow(false)}
      />

      <ScheduleEditorModal
        visible={showScheduleEditor}
        language={language}
        rule={editingSchedule}
        bots={bots}
        flows={activeFlows}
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

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  iconBtn: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerRunBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 13,
    height: 32,
    borderRadius: 999,
  },
  segBarWrap: {
    paddingHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 6,
  },
  segmentedTrack: {
    flexDirection: 'row',
    padding: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  segmentedBtn: {
    flex: 1,
    height: 32,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  scrollBody: {
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 36,
    gap: 14,
  },
  graphModeWrap: {
    flex: 1,
    paddingHorizontal: 18,
    paddingTop: 10,
    paddingBottom: 20,
    gap: 10,
  },
  noticeCard: {
    padding: 12,
    borderRadius: 12,
  },
  liveBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  metaChipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  metaChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  modeChip: {
    paddingHorizontal: 11,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  runRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  emptyCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    padding: 18,
    alignItems: 'center',
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
    justifyContent: 'flex-end',
    padding: 16,
  },
  sheet: {
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  sheetRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 15,
    gap: 12,
  },
  primarySheetBtn: {
    height: 42,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retroStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  retroDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  retroToastBar: {
    position: 'absolute',
    left: 16,
    right: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  retroToastBtn: {
    minHeight: 32,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
