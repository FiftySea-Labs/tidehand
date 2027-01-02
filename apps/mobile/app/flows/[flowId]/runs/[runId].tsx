import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import {
  attentionMatchesScopedRuns,
  RemoteProtocolError,
  type FlowStepExecutionState,
} from '@tidehand/remote-protocol';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { goBackGuarded } from '../../../../src/features/navigation/safeNavigation';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  ArtifactPreviewModal,
  type MobileArtifactPreviewPayload,
} from '../../../../src/components/ArtifactPreviewModal';
import { InteractiveUiBlockCard } from '../../../../src/components/AttentionCard';
import { MobileInlineAttentionList } from '../../../../src/components/MobileReadonlyApprovalBar';
import { ModelPickerModal } from '../../../../src/components/BotModals';
import { FlowUnattendedBlockedBanner } from '../../../../src/components/flow-detail/FlowUnattendedBlockedBanner';
import type { MobileModelCatalog } from '../../../../src/features/bots/botChatStore';
import { FlowStructuredResultView } from '../../../../src/components/FlowStructuredResult';
import { FlowMapProgressSection } from '../../../../src/components/FlowMapProgressSection';
import { KeyboardAwareBottomSheet } from '../../../../src/components/KeyboardAwareBottomSheet';
import { confirmMobileTrustedMode } from '../../../../src/components/PermissionPolicyPicker';
import { Reicon } from '../../../../src/components/Reicon';
import { useAdaptiveLayout } from '../../../../src/components/ResponsiveLayout';
import { RunActivityPanel, type RunActivityStep } from '../../../../src/components/RunActivityPanel';
import { TurnChangesCard, UnifiedDiffModal } from '../../../../src/components/TurnChangesAndDiff';
import { useRemoteActions } from '../../../../src/context/RemoteAppContext';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../../src/features/files/diffAndFilesStore';
import {
  formatFlowCompactTokensLabel,
  formatFlowRunDuration,
  formatFlowRunStatusLabel,
  formatFlowRunTriggerLabel,
  isCancelledRunStatus,
  normalizeFlowHistorySteps,
  pickNonEmptyString,
  redactFlowRunInput,
  resolveFlowRunDisplayError,
} from '../../../../src/features/flows/flowRunDetailHelpers';
import { matchesAttentionUpgradeTarget } from '../../../../src/features/attention/trustUpgradeEligibility';
import {
  buildFlowPrivilegeSaveInput,
  extractUnattendedBlocked,
  resolveUnattendedBlockedUpgradeTarget,
} from '../../../../src/features/flows/flowPrivilegeHelpers';
import { flowRunDetailStyles as styles } from '../../../../src/features/flows/flowRunDetailStyles';
import type {
  MobileFlowHandoffLink,
  MobileFlowRunRecord,
  MobileFlowSummary,
} from '../../../../src/features/flows/flowStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../../../../src/features/media/binaryUtils';
import { getHostArtifactsDir } from '../../../../src/features/media/hostMediaCache';
import {
  canElevateRemotePrivilege,
  canManageFlowsOnHost,
  canRunFlow,
  canSelectFlowModel,
  formatRemoteErrorMessage,
} from '../../../../src/features/security/aclPermissions';
import { tMobile, translateMobile } from '../../../../src/i18n';
import {
  isRunStatusActive,
  useAttentionStore,
  useFlowLiveRun,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../../src/stores/remoteStores';
import { useMobileTheme } from '../../../../src/theme/ThemeProvider';

/**
 * Dedicated full-screen Flow Run Detail route (`/flows/[flowId]/runs/[runId]`).
 * Supports both live streaming execution and historical runs with per-step outputs,
 * structured results, artifacts, diffs, and Assistant/Group handoff with back-links.
 */
export default function FlowRunDetailScreen() {
  const { flowId, runId } = useLocalSearchParams<{ flowId: string; runId: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const adaptive = useAdaptiveLayout();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const groupChats = useRosterStore((s) => s.groupChats);
  const flows = useFlowStore((s) => s.flows);
  const liveRun = useFlowLiveRun(flowId);
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    getFlow,
    getFlowVersion,
    listModels,
    saveFlow,
    updateBot,
    inspectRunDetail,
    attachFlowRun,
    reconcileTerminalRun,
    rerunFlow,
    cancelRun,
    handoffFlowToBot,
    respondAttention,
    getAttentionFullPayload,
    cancelAttentionRequest,
    respondSwitchOffer,
    submitA2uiAction,
    listRunArtifacts,
    downloadArtifact,
    listTurnChanges,
    getTurnChangeDetail,
    applyTurnChangeAction,
  } = useRemoteActions();

  const cachedFlow = flows.find((f) => f.id === flowId) ?? null;
  const [flow, setFlow] = useState<MobileFlowSummary | null>(cachedFlow);
  const [historicalFlowDef, setHistoricalFlowDef] = useState<MobileFlowSummary | null>(null);
  const [historyRun, setHistoryRun] = useState<MobileFlowRunRecord | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [artifacts, setArtifacts] = useState<MobileArtifactRecord[]>([]);
  const [artifactProgress, setArtifactProgress] = useState<{ id: string; percent: number } | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);
  const [turnChanges, setTurnChanges] = useState<MobileTurnChangeSetSummary[]>([]);
  const [diffDetail, setDiffDetail] = useState<MobileTurnChangeSetDetail | null>(null);
  const [showDiffModal, setShowDiffModal] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [expandedStepId, setExpandedStepId] = useState<string | null>(null);
  const [showInputsModal, setShowInputsModal] = useState(false);
  const [showHandoffModal, setShowHandoffModal] = useState(false);
  const [handoffTargetKind, setHandoffTargetKind] = useState<'bot' | 'group'>('bot');
  const [handoffSessionMode, setHandoffSessionMode] = useState<'new' | 'latest'>('new');
  const [handoffNote, setHandoffNote] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [showTechDetails, setShowTechDetails] = useState(false);
  const [showRerunModelPicker, setShowRerunModelPicker] = useState(false);
  const [rerunSelectionDraft, setRerunSelectionDraft] = useState<Record<string, unknown> | undefined>(undefined);
  const [modelCatalog, setModelCatalog] = useState<MobileModelCatalog | null>(null);
  const loadSeqRef = useRef(0);

  const liveMatchesRun = Boolean(liveRun && liveRun.runId === runId);
  const historyIsTerminal = Boolean(historyRun && !isRunStatusActive(historyRun.status));
  const isViewingLive = Boolean(liveMatchesRun && !historyIsTerminal && isRunStatusActive(liveRun?.status));
  const currentStatus = isViewingLive
    ? liveRun!.status
    : (historyRun?.status ?? (liveMatchesRun ? liveRun!.status : 'pending'));
  const isActive = isRunStatusActive(currentStatus);
  const liveMatchesRunRef = useRef(liveMatchesRun);
  liveMatchesRunRef.current = liveMatchesRun;

  const loadRun = useCallback(async () => {
    if (!flowId || !runId) return;
    const seq = ++loadSeqRef.current;
    setRefreshing(true);
    try {
      // Load the target run directly via `runs.get` and the flow metadata via `flows.get`
      // so a large or failing `flows.history` list can never block single-run inspection.
      const [inspected, fetchedFlow] = await Promise.all([
        inspectRunDetail(runId, { throwOnError: true }),
        getFlow(flowId).catch(() => null),
      ]);
      if (seq !== loadSeqRef.current) return;

      const fallbackFlow = useFlowStore.getState().flows.find((f) => f.id === flowId) ?? null;
      const resolvedFlow = fetchedFlow ?? fallbackFlow;
      if (fetchedFlow) {
        setFlow(fetchedFlow);
      }

      let found: MobileFlowRunRecord | null = null;
      const exec = inspected?.request?.executor;
      if (inspected && (!exec || (exec.kind === 'flow' && exec.id === flowId))) {
        found = {
          id: inspected.id,
          status: inspected.status,
          lastSeq: inspected.lastSeq,
          createdAt: inspected.createdAt ?? inspected.startedAt ?? Date.now(),
          startedAt: inspected.startedAt,
          endedAt: inspected.endedAt,
          text: inspected.text,
          reasoning: inspected.reasoning,
          error: inspected.error,
          errorDetail: inspected.errorDetail,
          result: inspected.result,
          ...(Array.isArray(inspected.uiBlocks) && inspected.uiBlocks.length > 0
            ? { uiBlocks: inspected.uiBlocks }
            : {}),
          request: inspected.request,
          actualModel: inspected.actualModel,
          ...(inspected.usage ? { usage: inspected.usage } : {}),
          steps: inspected.steps,
        };
      }
      if (found) {
        setHistoryRun(found);
        setErrorBanner(null);
      } else if (!liveMatchesRunRef.current) {
        setErrorBanner(formatRemoteErrorMessage(new Error('NOT_FOUND'), language));
      }

      // Attach live streaming if active, or reconcile stale live stream state when already terminal.
      const fetchedStatus = found?.status ?? '';
      const fetchedIsActive = isRunStatusActive(fetchedStatus);
      if (fetchedIsActive) {
        await attachFlowRun(runId, flowId, {
          status: fetchedStatus,
          text: found?.text,
          stepResults:
            found?.result?.stepResults && typeof found.result.stepResults === 'object'
              ? (found.result.stepResults as Record<string, unknown>)
              : undefined,
        });
      } else if (found) {
        reconcileTerminalRun(runId, found);
      }

      // Load historical Flow definition snapshot if this run executed on an older version
      const runDefVersion =
        typeof found?.result?.definitionVersion === 'number' ? found.result.definitionVersion : undefined;
      if (runDefVersion && resolvedFlow && runDefVersion !== resolvedFlow.version) {
        const oldDef = await getFlowVersion(flowId, runDefVersion).catch(() => null);
        if (seq === loadSeqRef.current) setHistoricalFlowDef(oldDef);
      } else {
        setHistoricalFlowDef(null);
      }

      const [arts, changes] = await Promise.all([
        listRunArtifacts(runId).catch(() => []),
        listTurnChanges({ flowId }).catch(() => []),
      ]);
      if (seq !== loadSeqRef.current) return;
      setArtifacts(arts);
      setTurnChanges(changes.filter((c) => !c.runId || c.runId === runId));
    } catch (err) {
      if (seq === loadSeqRef.current) {
        setErrorBanner(formatRemoteErrorMessage(err, language));
      }
    } finally {
      if (seq === loadSeqRef.current) {
        setRefreshing(false);
      }
    }
  }, [
    flowId,
    runId,
    inspectRunDetail,
    getFlow,
    attachFlowRun,
    reconcileTerminalRun,
    getFlowVersion,
    listRunArtifacts,
    listTurnChanges,
    language,
  ]);

  useEffect(() => {
    void loadRun();
  }, [loadRun]);

  // Refresh once a live run settles into history
  useEffect(() => {
    if (liveMatchesRun && !isRunStatusActive(liveRun?.status)) {
      void loadRun();
    }
  }, [liveMatchesRun, liveRun?.status, loadRun]);

  const stepResults = useMemo<Record<string, FlowStepExecutionState>>(() => {
    if (isViewingLive && liveRun?.stepResults && typeof liveRun.stepResults === 'object') {
      return liveRun.stepResults;
    }
    const raw = historyRun?.result?.stepResults;
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      return raw as Record<string, FlowStepExecutionState>;
    }
    return {};
  }, [isViewingLive, liveRun?.stepResults, historyRun?.result]);

  const handoffLinks = useMemo<MobileFlowHandoffLink[]>(() => {
    const raw = historyRun?.result?.handoffs;
    return Array.isArray(raw) ? (raw as MobileFlowHandoffLink[]) : [];
  }, [historyRun?.result]);

  const pendingAttentions = useMemo(() => {
    const scopedRunIds = runId ? [runId] : [];
    return attentions.filter((a) => a.status === 'pending' && attentionMatchesScopedRuns(a, scopedRunIds));
  }, [attentions, runId]);

  const declaredSteps = (historicalFlowDef ?? flow)?.steps ?? [];
  const canExecuteFlow = Boolean(flowId && canRunFlow(effectiveAcl, flowId) && !flow?.archived);
  const canManageFlows = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const canElevate = canElevateRemotePrivilege(effectiveAcl, hostCapabilities);
  const canTrustFlow = Boolean(
    flow && !flow.archived && canManageFlows && canElevate && (flow.permissionPolicy ?? 'ask') !== 'trusted',
  );
  const unattendedBlocked = useMemo(
    () => extractUnattendedBlocked(historyRun?.result as Record<string, unknown> | undefined),
    [historyRun?.result],
  );
  const unattendedUpgradeTarget = useMemo(
    () =>
      resolveUnattendedBlockedUpgradeTarget({
        info: unattendedBlocked,
        canElevatePrivilege: canElevate,
        canManageFlows,
        parentFlow: flow,
        flows,
        bots,
      }),
    [unattendedBlocked, canElevate, canManageFlows, flow, flows, bots],
  );

  async function upgradeFlowToTrusted(target: MobileFlowSummary | null = flow): Promise<boolean> {
    if (!target || target.archived || !(await confirmMobileTrustedMode('flow', language))) return false;
    const updated = await saveFlow(
      buildFlowPrivilegeSaveInput(target, { permissionPolicy: 'trusted', confirmedHighRisk: true }),
    );
    if (updated && updated.id === flow?.id) setFlow(updated);
    return true;
  }

  async function handleTrustAndRerun() {
    if (actionBusy || !unattendedUpgradeTarget) return;
    setActionBusy(true);
    setErrorBanner(null);
    try {
      if (unattendedUpgradeTarget.kind === 'bot') {
        if (!(await confirmMobileTrustedMode('bot', language))) return;
        await updateBot(unattendedUpgradeTarget.bot.id, unattendedUpgradeTarget.bot.version, {
          permissionPolicy: 'trusted',
          confirmedHighRisk: true,
        });
      } else {
        if (!(await upgradeFlowToTrusted(unattendedUpgradeTarget.flow))) return;
      }
      if (canExecuteFlow && flowId && runId) {
        const nextRunId = await rerunFlow(runId, flowId);
        if (nextRunId) router.replace(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(nextRunId)}`);
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setActionBusy(false);
    }
  }
  const doneStepsCount = useMemo(() => {
    let count = 0;
    for (const st of Object.values(stepResults)) {
      if (st.status === 'succeeded' || st.status === 'cached' || st.status === 'skipped') count += 1;
    }
    return count;
  }, [stepResults]);

  const outputText = pickNonEmptyString(
    isViewingLive ? liveRun?.text : undefined,
    historyRun?.text,
    typeof historyRun?.result?.text === 'string' ? historyRun.result.text : undefined,
    liveMatchesRun ? liveRun?.text : undefined,
  );
  const activityReasoning = pickNonEmptyString(
    isViewingLive ? liveRun?.reasoningText : undefined,
    historyRun?.reasoning,
    liveMatchesRun ? liveRun?.reasoningText : undefined,
  );
  const activitySteps = useMemo<RunActivityStep[]>(() => {
    if (isViewingLive && liveRun?.steps.length) return liveRun.steps;
    const fromHistory = normalizeFlowHistorySteps(historyRun?.steps);
    if (fromHistory.length > 0) return fromHistory;
    return liveMatchesRun && liveRun?.steps.length ? liveRun.steps : [];
  }, [historyRun?.steps, isViewingLive, liveMatchesRun, liveRun?.steps]);
  const errorText = historyRun?.error ?? (liveMatchesRun ? liveRun?.error : undefined);
  const isCancelledRun = isCancelledRunStatus(currentStatus);
  const displayErrorText = resolveFlowRunDisplayError(currentStatus, errorText);
  const errorDetailObj =
    historyRun?.errorDetail && typeof historyRun.errorDetail === 'object'
      ? historyRun.errorDetail
      : liveMatchesRun && liveRun?.errorDetail && typeof liveRun.errorDetail === 'object'
        ? liveRun.errorDetail
        : undefined;
  const friendlyErrorMessage = displayErrorText ? formatRemoteErrorMessage({ code: displayErrorText }, language) : null;
  const inputJson = redactFlowRunInput(historyRun?.request?.input);
  const defVersion =
    typeof historyRun?.result?.definitionVersion === 'number'
      ? historyRun.result.definitionVersion
      : (flow?.version ?? 1);
  const durationLabel = formatFlowRunDuration(historyRun?.startedAt ?? historyRun?.createdAt, historyRun?.endedAt);
  const runTokensLabel = formatFlowCompactTokensLabel(historyRun?.usage?.totalTokens);

  const activeBots = useMemo(() => bots.filter((b) => !b.archived), [bots]);
  const activeGroups = useMemo(() => groupChats.filter((g) => !g.archived), [groupChats]);
  const effectiveHandoffKind: 'bot' | 'group' =
    activeBots.length === 0 && activeGroups.length > 0 ? 'group' : handoffTargetKind;

  async function handlePreviewArtifact(artifact: MobileArtifactRecord) {
    if (!runId) return;
    setArtifactProgress({ id: artifact.id, percent: 0 });
    try {
      const downloaded = await downloadArtifact(runId, artifact.id, (pct) =>
        setArtifactProgress({ id: artifact.id, percent: pct }),
      );
      const kind = classifyArtifactPreviewKind(downloaded.name, downloaded.mimeType);
      const dir = getHostArtifactsDir(activeHostId);
      let targetUri: string | undefined;
      if (dir) {
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
        const safeName = downloaded.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        targetUri = `${dir}${Date.now()}-${safeName}`;
        await FileSystem.writeAsStringAsync(targetUri, uint8ArrayToBase64(downloaded.bytes), {
          encoding: FileSystem.EncodingType.Base64,
        }).catch(() => {});
      }
      const text = kind === 'text' || kind === 'html' ? new TextDecoder().decode(downloaded.bytes) : undefined;
      setArtifactPreview({
        name: downloaded.name,
        mimeType: downloaded.mimeType,
        kind,
        text,
        localUri: targetUri,
      });
    } finally {
      setArtifactProgress(null);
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
    if (refreshed) setTurnChanges(refreshed.filter((c) => !c.runId || c.runId === runId));
    return res;
  }

  async function handleRerun(stepOptions?: {
    fromStepId?: string;
    onlyStepId?: string;
    modelOverride?: Record<string, unknown>;
  }) {
    if (!flowId || !runId || actionBusy || !canExecuteFlow) return;
    setActionBusy(true);
    setErrorBanner(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      const nextRunId = await rerunFlow(runId, flowId, stepOptions);
      if (nextRunId) {
        router.replace(`/flows/${encodeURIComponent(flowId)}/runs/${encodeURIComponent(nextRunId)}`);
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setActionBusy(false);
    }
  }

  async function handleHandoffTarget(targetId: string) {
    if (!runId || actionBusy) return;
    const kind = effectiveHandoffKind;
    setActionBusy(true);
    setErrorBanner(null);
    setShowHandoffModal(false);
    try {
      const res = await handoffFlowToBot(runId, targetId, {
        targetKind: kind,
        ...(kind === 'group' ? { groupChatId: targetId } : {}),
        sessionMode: handoffSessionMode,
        ...(handoffNote.trim() ? { note: handoffNote.trim() } : {}),
      });
      setHandoffNote('');
      if (kind === 'group') {
        router.push({
          pathname: '/groups/[groupId]',
          params: { groupId: targetId, ...(res?.sessionId ? { sessionId: res.sessionId } : {}) },
        });
      } else {
        router.push({
          pathname: '/bots/[botId]',
          params: { botId: targetId, ...(res?.sessionId ? { sessionId: res.sessionId } : {}) },
        });
      }
    } catch (err) {
      setErrorBanner(formatRemoteErrorMessage(err, language));
    } finally {
      setActionBusy(false);
    }
  }

  const statusTone =
    currentStatus === 'failed' || currentStatus === 'error'
      ? { bg: theme.colors.dangerBg, fg: theme.colors.dangerFg }
      : currentStatus === 'succeeded' || currentStatus === 'completed'
        ? { bg: theme.colors.successBg, fg: theme.colors.successFg }
        : currentStatus === 'waiting_approval' || currentStatus === 'waiting_input'
          ? { bg: theme.colors.warningBg, fg: theme.colors.warningFg }
          : isCancelledRun
            ? { bg: theme.colors.quiet, fg: theme.colors.muted }
            : { bg: theme.colors.accentWash, fg: theme.colors.accent };

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable
          onPress={() =>
            goBackGuarded(router, (flowId ? `/flows/${encodeURIComponent(flowId)}` : '/(tabs)/flows') as Href)
          }
          hitSlop={10}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'common.action.back')}
          testID="flowRunDetail.backButton"
          style={styles.iconBtn}
        >
          <Reicon name="back" color={theme.colors.text} size={18} />
        </Pressable>
        <View style={{ flex: 1, alignItems: 'center' }}>
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }} numberOfLines={1}>
            {tMobile(language, 'mobile.flows.runDetailTitle')}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
            {`${flow?.name ?? flowId ?? ''} · v${defVersion}`}
          </Text>
        </View>
        {inputJson ? (
          <Pressable onPress={() => setShowInputsModal(true)} hitSlop={8} style={styles.headerTextBtn}>
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
              {tMobile(language, 'mobile.flows.runInputs')}
            </Text>
          </Pressable>
        ) : (
          <View style={styles.iconBtn} />
        )}
      </View>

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
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void loadRun()} />}
      >
        {/* Status & Meta Row */}
        <View style={styles.rowBetween}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={[styles.statusPill, { backgroundColor: statusTone.bg }]}>
              <Text style={{ color: statusTone.fg, fontSize: 12, fontWeight: '600' }}>
                {formatFlowRunStatusLabel(currentStatus, language)}
              </Text>
            </View>
            <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontVariant: ['tabular-nums'] }}>
              {[formatFlowRunTriggerLabel(historyRun?.request?.trigger, language), durationLabel, runTokensLabel]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          </View>
          {historyRun?.createdAt ? (
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {new Date(historyRun.createdAt).toLocaleString()}
            </Text>
          ) : null}
        </View>

        {errorBanner || displayErrorText ? (
          <View
            style={[styles.card, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, gap: 10 }]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
              <View style={{ paddingTop: 2 }}>
                <Reicon name="alertCircle" color={theme.colors.dangerFg} size={17} boxSize={20} />
              </View>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', lineHeight: 19 }}>
                  {errorBanner ?? friendlyErrorMessage ?? displayErrorText}
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginTop: 2 }}>
                  {errorBanner ? (
                    <Pressable
                      onPress={() => void loadRun()}
                      hitSlop={6}
                      style={[
                        styles.retryChip,
                        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                        {tMobile(language, 'common.action.retry')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {displayErrorText ? (
                    <Pressable
                      onPress={() => setShowTechDetails((prev) => !prev)}
                      hitSlop={6}
                      style={{ alignSelf: 'flex-start' }}
                    >
                      <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                        {showTechDetails
                          ? `${tMobile(language, 'errors.turn.technicalDetails')} ▴`
                          : `${tMobile(language, 'errors.turn.technicalDetails')} ▾`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            </View>
            {showTechDetails && displayErrorText ? (
              <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                <Text
                  style={{
                    color: theme.colors.codeText,
                    fontFamily: theme.typography.fontMono,
                    fontSize: 11.5,
                    lineHeight: 17,
                  }}
                  selectable
                >
                  {[
                    `code: ${displayErrorText}`,
                    typeof errorDetailObj?.errRef === 'string' ? `ref: ${errorDetailObj.errRef}` : null,
                    typeof errorDetailObj?.reason === 'string' && errorDetailObj.reason !== displayErrorText
                      ? `reason: ${errorDetailObj.reason}`
                      : null,
                    typeof historyRun?.actualModel?.modelId === 'string'
                      ? `model: ${historyRun.actualModel.modelId}`
                      : null,
                  ]
                    .filter(Boolean)
                    .join('\n')}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {!isActive && unattendedBlocked ? (
          <FlowUnattendedBlockedBanner
            language={language}
            info={unattendedBlocked}
            canTrustAndRerun={Boolean(unattendedUpgradeTarget && canExecuteFlow)}
            busy={actionBusy}
            onTrustAndRerun={() => void handleTrustAndRerun()}
          />
        ) : null}

        <MobileInlineAttentionList
          allAttentions={attentions}
          pendingItems={pendingAttentions}
          resetKey={`${flowId}:${runId}`}
          language={language}
          compact
          onRespond={respondAttention}
          onLoadFullPayload={getAttentionFullPayload}
          onCancelRequest={cancelAttentionRequest}
          onRespondSwitchOffer={respondSwitchOffer}
          getUpgradeTrustedHandler={(item) =>
            canTrustFlow && flow && matchesAttentionUpgradeTarget(item.details, { kind: 'flow', id: flow.id })
              ? async () => {
                  const upgraded = await upgradeFlowToTrusted();
                  if (!upgraded) return;
                  try {
                    await respondAttention(item.id, 'allow', { confirmedHighRisk: true });
                  } catch (err) {
                    if (!(err instanceof RemoteProtocolError && err.code === 'ATTENTION_INACTIVE')) {
                      throw err;
                    }
                  }
                }
              : undefined
          }
        />

        {/* Live or historical reasoning & tool activity */}
        {activityReasoning || activitySteps.length > 0 ? (
          <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            <RunActivityPanel
              language={language}
              reasoningText={activityReasoning}
              steps={activitySteps}
              active={isActive}
              hasFinalText={Boolean(outputText?.trim())}
              runId={runId}
            />
          </View>
        ) : null}

        {/* Per-Step Progress & Outputs */}
        {declaredSteps.length > 0 && Object.keys(stepResults).length > 0 ? (
          <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
              {tMobile(language, 'mobile.flows.stepProgress', {
                done: doneStepsCount,
                total: declaredSteps.length,
              })}
            </Text>
            {declaredSteps.map((step, idx) => {
              const st = stepResults[step.id];
              const stepTokensLabel = formatFlowCompactTokensLabel(st?.usage?.totalTokens);
              const isOpen = expandedStepId === step.id;
              const toneColor =
                st?.status === 'failed'
                  ? theme.colors.dangerFg
                  : st?.status === 'succeeded' || st?.status === 'cached'
                    ? theme.colors.successFg
                    : st?.status === 'running'
                      ? theme.colors.accent
                      : theme.colors.muted;
              return (
                <View
                  key={step.id}
                  style={{
                    borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                    borderTopColor: theme.colors.border,
                    paddingTop: idx === 0 ? 0 : 10,
                    gap: 6,
                  }}
                >
                  <Pressable onPress={() => setExpandedStepId(isOpen ? null : step.id)} style={styles.rowBetween}>
                    <Text
                      style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500', flex: 1 }}
                      numberOfLines={1}
                    >
                      {`${idx + 1}. ${step.title?.trim() || step.id}`}
                    </Text>
                    <Text style={{ color: toneColor, fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] }}>
                      {st?.mapProgress
                        ? st.mapProgress.failed > 0
                          ? `${st.mapProgress.completed} / ${st.mapProgress.total} · ${tMobile(
                              language,
                              'mobile.flows.mapProgressFailed',
                              { failed: st.mapProgress.failed },
                            )}`
                          : `${st.mapProgress.completed} / ${st.mapProgress.total}`
                        : st
                          ? formatFlowRunStatusLabel(st.status, language)
                          : tMobile(language, 'mobile.flows.pending')}
                      {st?.durationMs !== undefined ? ` · ${Math.max(1, Math.round(st.durationMs / 1000))}s` : ''}
                      {stepTokensLabel ? ` · ${stepTokensLabel}` : ''}
                    </Text>
                  </Pressable>
                  {isOpen ? (
                    <View style={{ gap: 8 }}>
                      {st?.mapProgress ? (
                        <FlowMapProgressSection progress={st.mapProgress} language={language} />
                      ) : null}
                      {st?.error ? (
                        <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>{st.error}</Text>
                      ) : null}
                      {st?.typedAnswer && !st?.mapProgress ? (
                        <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                          <Text
                            style={{
                              color: theme.colors.codeText,
                              fontFamily: theme.typography.fontMono,
                              fontSize: 11.5,
                            }}
                          >
                            {JSON.stringify(st.typedAnswer, null, 2)}
                          </Text>
                        </View>
                      ) : null}
                      {st?.output && !st?.mapProgress ? (
                        <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
                          <Text style={{ color: theme.colors.codeText, fontSize: 12, lineHeight: 18 }}>
                            {st.output}
                          </Text>
                        </View>
                      ) : null}
                      {canExecuteFlow && !isActive && runId ? (
                        <View style={styles.chipRow}>
                          <Pressable
                            disabled={actionBusy}
                            onPress={() => void handleRerun({ fromStepId: step.id })}
                            style={[
                              styles.chip,
                              { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                            ]}
                          >
                            <Reicon name="play" color={theme.colors.text} size={12} boxSize={14} />
                            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                              {tMobile(language, 'mobile.flows.runFromHere')}
                            </Text>
                          </Pressable>
                          <Pressable
                            disabled={actionBusy}
                            onPress={() => void handleRerun({ onlyStepId: step.id })}
                            style={[
                              styles.chip,
                              { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                            ]}
                          >
                            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500' }}>
                              {tMobile(language, 'mobile.flows.runSolo')}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Result Output Surface */}
        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.flows.runResult')}
            </Text>
            {flow?.outputMode && flow.outputMode !== 'markdown' ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                {flow.outputMode.toUpperCase()}
              </Text>
            ) : null}
          </View>
          {outputText ? (
            <FlowStructuredResultView text={outputText} outputMode={flow?.outputMode} language={language} />
          ) : (
            <Text style={{ color: theme.colors.muted, fontSize: 13 }}>
              {isActive ? formatFlowRunStatusLabel(currentStatus, language) : '—'}
            </Text>
          )}
          {Array.isArray(historyRun?.uiBlocks) && historyRun.uiBlocks.length > 0 ? (
            <View style={{ gap: 10, marginTop: 8 }}>
              {historyRun.uiBlocks.map((block, idx) => (
                <InteractiveUiBlockCard
                  key={`flow-run-ui-${runId}-${idx}`}
                  block={block}
                  language={language}
                  runId={runId}
                  disabled={Boolean(flow?.archived) || isActive}
                  onSubmitA2ui={async (input) => {
                    await submitA2uiAction(input);
                    await loadRun();
                  }}
                />
              ))}
            </View>
          ) : null}
        </View>

        {/* Artifacts & Handoff Back-links */}
        {artifacts.length > 0 || handoffLinks.length > 0 ? (
          <View style={styles.chipRow}>
            {artifacts.map((art) => (
              <Pressable
                key={art.id}
                onPress={() => void handlePreviewArtifact(art)}
                style={[styles.chip, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
              >
                <Reicon name="fileText" color={theme.colors.muted} size={13} boxSize={16} />
                <Text style={{ color: theme.colors.text, fontSize: 12.5 }}>
                  {art.name}
                  {artifactProgress?.id === art.id ? ` (${artifactProgress.percent}%)` : ''}
                </Text>
              </Pressable>
            ))}
            {handoffLinks.map((link) => (
              <Pressable
                key={`${link.targetId}-${link.sessionId}-${link.createdAt}`}
                onPress={() => {
                  if (link.targetKind === 'group') {
                    router.push({
                      pathname: '/groups/[groupId]',
                      params: { groupId: link.targetId, sessionId: link.sessionId },
                    });
                  } else {
                    router.push({
                      pathname: '/bots/[botId]',
                      params: { botId: link.targetId, sessionId: link.sessionId },
                    });
                  }
                }}
                style={[styles.chip, { backgroundColor: theme.colors.accentWash, borderColor: theme.colors.accent }]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.flows.continuedIn', { targetName: link.targetName })}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.accent} size={13} boxSize={16} />
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Workspace File Diffs */}
        {turnChanges.length > 0 ? (
          <View style={{ gap: 8 }}>
            {turnChanges.map((cs) => (
              <TurnChangesCard
                key={cs.id}
                summary={cs}
                language={language}
                onOpenDiff={(id) => void handleOpenDiff(id)}
              />
            ))}
          </View>
        ) : null}
      </ScrollView>

      {/* Sticky Footer Actions — gated by ACL & archived state with safe-area clearance */}
      {canExecuteFlow || (!isActive && !flow?.archived && (activeBots.length > 0 || activeGroups.length > 0)) ? (
        <View
          style={[
            styles.footer,
            {
              backgroundColor: theme.colors.surface,
              borderTopColor: theme.colors.border,
              paddingBottom: Math.max(insets.bottom, 16),
            },
          ]}
        >
          {isActive && runId ? (
            canExecuteFlow ? (
              <Pressable
                onPress={() => void cancelRun(runId)}
                style={[styles.footerPrimaryBtn, { backgroundColor: theme.colors.text }]}
              >
                <Reicon name="stop" color={theme.colors.background} size={14} boxSize={18} />
                <Text style={{ color: theme.colors.background, fontSize: 14, fontWeight: '600' }}>
                  {translateMobile(language, 'chatStop')}
                </Text>
              </Pressable>
            ) : null
          ) : (
            <>
              {canExecuteFlow ? (
                <Pressable
                  disabled={actionBusy}
                  onPress={() => void handleRerun()}
                  style={[
                    styles.footerSoftBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                    {translateMobile(language, 'flowRerun')}
                  </Text>
                </Pressable>
              ) : null}
              {canExecuteFlow && canSelectFlowModel(effectiveAcl, flowId) ? (
                <Pressable
                  disabled={actionBusy}
                  onPress={() => {
                    if (!modelCatalog)
                      void listModels()
                        .then(setModelCatalog)
                        .catch(() => {});
                    setShowRerunModelPicker(true);
                  }}
                  style={[
                    styles.footerSoftBtn,
                    { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.flows.rerunWithModel')}
                  </Text>
                </Pressable>
              ) : null}
              {!flow?.archived && (activeBots.length > 0 || activeGroups.length > 0) ? (
                <Pressable
                  disabled={actionBusy}
                  onPress={() => setShowHandoffModal(true)}
                  style={[styles.footerPrimaryBtn, { backgroundColor: theme.colors.action }]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                    {translateMobile(language, 'flowHandoffBot')}
                  </Text>
                </Pressable>
              ) : null}
            </>
          )}
        </View>
      ) : null}

      {/* Redacted Inputs Sheet */}
      <KeyboardAwareBottomSheet
        visible={showInputsModal}
        onClose={() => setShowInputsModal(false)}
        maxHeightRatio={0.7}
      >
        <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
            {tMobile(language, 'mobile.flows.runInputs')}
          </Text>
          <Pressable onPress={() => setShowInputsModal(false)} hitSlop={8}>
            <Reicon name="x" color={theme.colors.muted} size={17} />
          </Pressable>
        </View>
        <ScrollView
          style={{ flexShrink: 1 }}
          contentContainerStyle={{ padding: 16, paddingBottom: Math.max(insets.bottom, 16) }}
          nestedScrollEnabled
          showsVerticalScrollIndicator
        >
          <View style={[styles.codeBox, { backgroundColor: theme.colors.codeBg }]}>
            <Text
              style={{
                color: theme.colors.codeText,
                fontFamily: theme.typography.fontMono,
                fontSize: 12,
                lineHeight: 18,
              }}
              selectable
            >
              {inputJson}
            </Text>
          </View>
        </ScrollView>
      </KeyboardAwareBottomSheet>

      {/* Assistant / Group Chat Handoff Sheet */}
      <KeyboardAwareBottomSheet
        visible={showHandoffModal}
        onClose={() => setShowHandoffModal(false)}
        maxHeightRatio={0.8}
      >
        <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
              {translateMobile(language, 'flowHandoffBot')}
            </Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
              {tMobile(language, 'mobile.flows.handoffDestination')}
            </Text>
          </View>
          <Pressable onPress={() => setShowHandoffModal(false)} hitSlop={8}>
            <Reicon name="x" color={theme.colors.muted} size={17} />
          </Pressable>
        </View>

        {activeBots.length > 0 && activeGroups.length > 0 ? (
          <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet, marginHorizontal: 14, marginTop: 10 }]}>
            {(
              [
                ['bot', tMobile(language, 'domain.nav.bot')],
                ['group', tMobile(language, 'mobile.flows.handoffGroupChat')],
              ] as const
            ).map(([kind, label]) => {
              const active = effectiveHandoffKind === kind;
              return (
                <Pressable
                  key={kind}
                  onPress={() => setHandoffTargetKind(kind)}
                  style={[styles.segItem, active ? { backgroundColor: theme.colors.surface } : null]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.text : theme.colors.muted,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet, marginHorizontal: 14, marginTop: 8 }]}>
          {(
            [
              ['new', tMobile(language, 'mobile.flows.newConversation')],
              ['latest', tMobile(language, 'mobile.flows.latestConversation')],
            ] as const
          ).map(([sm, label]) => {
            const active = handoffSessionMode === sm;
            return (
              <Pressable
                key={sm}
                onPress={() => setHandoffSessionMode(sm)}
                style={[styles.segItem, active ? { backgroundColor: theme.colors.surface } : null]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 12.5,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {label}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <View style={{ paddingHorizontal: 14, paddingTop: 10 }}>
          <TextInput
            value={handoffNote}
            onChangeText={setHandoffNote}
            placeholder={tMobile(language, 'mobile.flows.handoffNotePlaceholder')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.noteInput,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.border,
                color: theme.colors.text,
              },
            ]}
          />
        </View>

        <ScrollView
          style={{ flexShrink: 1, marginTop: 6 }}
          contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) }}
          nestedScrollEnabled
          keyboardShouldPersistTaps="handled"
        >
          {(effectiveHandoffKind === 'group' ? activeGroups : activeBots).map((target, idx) => (
            <Pressable
              key={target.id}
              onPress={() => void handleHandoffTarget(target.id)}
              style={[
                styles.sheetRow,
                {
                  borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                  borderTopColor: theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>{target.name}</Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
            </Pressable>
          ))}
        </ScrollView>
      </KeyboardAwareBottomSheet>

      <UnifiedDiffModal
        visible={showDiffModal}
        language={language}
        detail={diffDetail}
        loading={loadingDiff}
        onUndo={handleUndoDiff}
        onClose={() => setShowDiffModal(false)}
      />

      {artifactPreview ? (
        <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
      ) : null}

      <ModelPickerModal
        visible={showRerunModelPicker}
        language={language}
        catalog={modelCatalog}
        botSelection={rerunSelectionDraft ?? flow?.selection}
        excludeOptInEfforts
        onSelect={(selection, options) => {
          if (options?.keepOpen) {
            setRerunSelectionDraft(selection);
            return;
          }
          setRerunSelectionDraft(undefined);
          setShowRerunModelPicker(false);
          void handleRerun({ modelOverride: selection });
        }}
        onClose={() => {
          setRerunSelectionDraft(undefined);
          setShowRerunModelPicker(false);
        }}
      />
    </SafeAreaView>
  );
}
