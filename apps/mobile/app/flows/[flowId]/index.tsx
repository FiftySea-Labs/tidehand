import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
  type ListRenderItemInfo,
} from 'react-native';
import type { FlowGraphOp, FlowStepExecutionState } from '@tidehand/remote-protocol';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AttentionCard } from '../../../src/components/AttentionCard';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from '../../../src/components/ArtifactPreviewModal';
import { FlowDagCanvas } from '../../../src/components/FlowDagCanvas';
import { FlowEditorModal } from '../../../src/components/FlowEditorModal';
import { FlowNodeSheetModal } from '../../../src/components/FlowNodeSheetModal';
import { FlowDefinitionModal, FlowStructuredResultView } from '../../../src/components/FlowStructuredResult';
import { useKeyboardHeight } from '../../../src/components/KeyboardAwareBottomSheet';
import { Reicon } from '../../../src/components/Reicon';
import { RunActivityPanel } from '../../../src/components/RunActivityPanel';
import { ScheduleEditorModal } from '../../../src/components/ScheduleEditorModal';
import { UnifiedDiffModal } from '../../../src/components/TurnChangesAndDiff';
import { useRemoteActions } from '../../../src/context/RemoteAppContext';
import {
  useAttentionStore,
  useFlowLiveRun,
  useFlowStore,
  useHostSessionStore,
  useRosterStore,
} from '../../../src/stores/remoteStores';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../../../src/features/files/diffAndFilesStore';
import {
  buildInitialFlowInputValues,
  prepareFlowInputPayload,
  type MobileFlowInputField,
  type MobileFlowRunRecord,
  type MobileFlowSummary,
} from '../../../src/features/flows/flowStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../../../src/features/media/binaryUtils';
import {
  readPickedFileBytes,
  selectDocumentFile,
  selectPhotoFromLibrary,
} from '../../../src/features/media/pickerClient';
import {
  canEditSchedulesOnHost,
  canManageFlowsOnHost,
  canRunFlow,
  formatRemoteErrorMessage,
} from '../../../src/features/security/aclPermissions';
import { translateMobile, type MobileLanguage } from '../../../src/i18n';
import { useMobileTheme } from '../../../src/theme/ThemeProvider';

function formatRunStatusLabel(status: string, language: MobileLanguage): string {
  const key = status.toLowerCase();
  if (language === 'zh-CN') {
    if (key === 'succeeded' || key === 'completed' || key === 'done') return '成功';
    if (key === 'failed' || key === 'error') return '失败';
    if (key === 'running' || key === 'preparing') return '运行中';
    if (key === 'queued' || key === 'pending') return '排队中';
    if (key === 'cancelled' || key === 'canceled') return '已取消';
    return status;
  }
  if (key === 'succeeded' || key === 'completed' || key === 'done') return 'Succeeded';
  if (key === 'failed' || key === 'error') return 'Failed';
  if (key === 'running' || key === 'preparing') return 'Running';
  if (key === 'queued' || key === 'pending') return 'Queued';
  if (key === 'cancelled' || key === 'canceled') return 'Cancelled';
  return status;
}

function formatFieldErrorText(code: string, language: MobileLanguage): string {
  if (code === 'INVALID_NUMBER') {
    return language === 'zh-CN' ? '请输入有效数字' : 'Please enter a valid number';
  }
  if (code === 'INVALID_OPTION') {
    return language === 'zh-CN' ? '请选择有效选项' : 'Please select a valid option';
  }
  if (code === 'INVALID_JSON') {
    return language === 'zh-CN' ? 'JSON 格式不正确' : 'Invalid JSON syntax';
  }
  if (code === 'INVALID_ATTACHMENT') {
    return language === 'zh-CN' ? '请先上传有效文件' : 'Please upload a valid attachment';
  }
  return translateMobile(language, 'flowMissingField');
}

interface FormattedFlowHistoryItem {
  run: MobileFlowRunRecord;
  createdAtLabel: string;
  statusLabel: string;
  outputText?: string;
  isFirst: boolean;
  isLast: boolean;
}

const FlowHistoryRow = React.memo(function FlowHistoryRow(props: {
  entry: FormattedFlowHistoryItem;
  expanded: boolean;
  outputMode?: MobileFlowSummary['outputMode'];
  artifacts?: MobileArtifactRecord[];
  artifactDownloadProgress: { artifactId: string; percent: number } | null;
  hasBots: boolean;
  language: MobileLanguage;
  onToggleExpand: (runId: string) => void;
  onPreviewArtifact: (runId: string, artifact: MobileArtifactRecord) => void;
  onRerun: (runId: string) => void;
  onHandoff: (runId: string) => void;
}) {
  const { theme } = useMobileTheme();
  const {
    entry,
    expanded,
    outputMode,
    artifacts,
    artifactDownloadProgress,
    hasBots,
    language,
    onToggleExpand,
    onPreviewArtifact,
    onRerun,
    onHandoff,
  } = props;
  const { run, createdAtLabel, statusLabel, outputText, isFirst, isLast } = entry;

  return (
    <View
      style={[
        styles.historyItem,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderLeftWidth: StyleSheet.hairlineWidth,
          borderRightWidth: StyleSheet.hairlineWidth,
          borderTopWidth: StyleSheet.hairlineWidth,
          borderBottomWidth: isLast ? StyleSheet.hairlineWidth : 0,
          borderTopLeftRadius: isFirst ? 20 : 0,
          borderTopRightRadius: isFirst ? 20 : 0,
          borderBottomLeftRadius: isLast ? 20 : 0,
          borderBottomRightRadius: isLast ? 20 : 0,
          borderCurve: 'continuous',
        },
      ]}
    >
      <Pressable onPress={() => onToggleExpand(run.id)} style={styles.rowBetween}>
        <View style={{ flex: 1, gap: 2 }}>
          <Text
            style={{
              color:
                run.status === 'failed' || run.status === 'error'
                  ? theme.colors.dangerFg
                  : run.status === 'succeeded' || run.status === 'completed'
                    ? theme.colors.successFg
                    : theme.colors.text,
              fontSize: 14,
              fontWeight: '600',
            }}
          >
            {statusLabel}
          </Text>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{createdAtLabel}</Text>
        </View>
        <Reicon name="chevronDown" color={theme.colors.muted} size={15} boxSize={18} />
      </Pressable>

      {expanded ? (
        <View style={{ gap: 12, marginTop: 10 }}>
          {outputText ? (
            <FlowStructuredResultView text={outputText} outputMode={outputMode} language={language} />
          ) : null}
          {artifacts && artifacts.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {translateMobile(language, 'artifactsTitle')}
              </Text>
              <View style={styles.optionRow}>
                {artifacts.map((art) => (
                  <Pressable
                    key={art.id}
                    onPress={() => onPreviewArtifact(run.id, art)}
                    style={[
                      styles.optionChip,
                      { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 12.5 }}>
                      {art.name}
                      {artifactDownloadProgress?.artifactId === art.id ? ` (${artifactDownloadProgress.percent}%)` : ''}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}
          <View style={styles.actionsRow}>
            <Pressable
              onPress={() => onRerun(run.id)}
              style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                {translateMobile(language, 'flowRerun')}
              </Text>
            </Pressable>
            {hasBots ? (
              <Pressable
                onPress={() => onHandoff(run.id)}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>
                  {translateMobile(language, 'flowHandoffBot')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
});

/**
 * Flow detail, canonical Desktop-aligned dynamic `inputFields` + `inputPresets` trigger,
 * live step monitor, structured Table/JSON result view, version definition modal,
 * run history, rerun, and BOT handoff view (M11 + Phase 0 BUG-1 fix).
 */
export default function FlowDetailScreen() {
  const { flowId, runId: linkedRunId } = useLocalSearchParams<{ flowId: string; runId?: string }>();
  const router = useRouter();
  const { theme } = useMobileTheme();
  const language = useHostSessionStore((s) => s.language);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const bots = useRosterStore((s) => s.bots);
  const flows = useFlowStore((s) => s.flows);
  const liveRun = useFlowLiveRun(flowId);
  const attentions = useAttentionStore((s) => s.attentions);
  const {
    getFlowDetail,
    getFlowVersion,
    listFlowTemplates,
    saveFlow,
    archiveFlow,
    previewSchedule,
    saveSchedule,
    startFlow,
    rerunFlow,
    setFlowPaused,
    applyFlowOps,
    exportFlowFile,
    cancelRun,
    handoffFlowToBot,
    respondAttention,
    respondSwitchOffer,
    uploadAttachment,
    listTurnChanges,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
  } = useRemoteActions();

  const cachedFlow = flows.find((t) => t.id === flowId);
  const canExecuteFlow = canRunFlow(effectiveAcl, flowId);
  const allowManageFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const allowCreateSchedule = canEditSchedulesOnHost(effectiveAcl, hostCapabilities);
  const [flow, setFlow] = useState<MobileFlowSummary | null>(cachedFlow ?? null);
  const [history, setHistory] = useState<MobileFlowRunRecord[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [seededFlowKey, setSeededFlowKey] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [uploadingFieldName, setUploadingFieldName] = useState<string | null>(null);
  const [uploadedNamesByField, setUploadedNamesByField] = useState<Record<string, Array<{ id: string; name: string }>>>(
    {},
  );
  const [expandedRunId, setExpandedRunId] = useState<string | null>(linkedRunId ?? null);
  const [handoffRunId, setHandoffRunId] = useState<string | null>(null);
  const [artifactsByRun, setArtifactsByRun] = useState<Record<string, MobileArtifactRecord[]>>({});
  const [artifactDownloadProgress, setArtifactDownloadProgress] = useState<{
    artifactId: string;
    percent: number;
  } | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);
  const [showDefinitionModal, setShowDefinitionModal] = useState(false);
  const [handoffSessionMode, setHandoffSessionMode] = useState<'new' | 'latest'>('new');
  const [showMoreMenu, setShowMoreMenu] = useState(false);
  const [showEditFlow, setShowEditFlow] = useState(false);
  const [showAddSchedule, setShowAddSchedule] = useState(false);
  const [viewMode, setViewMode] = useState<'canvas' | 'runs'>('canvas');
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);
  const [canvasBusy, setCanvasBusy] = useState(false);
  const [canvasInteracting, setCanvasInteracting] = useState(false);
  const [flowTurnChanges, setFlowTurnChanges] = useState<MobileTurnChangeSetSummary[]>([]);
  const [diffDetail, setDiffDetail] = useState<MobileTurnChangeSetDetail | null>(null);
  const [showDiffModal, setShowDiffModal] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const requestedArtifactRunIdsRef = useRef<Set<string>>(new Set());
  const keyboardHeight = useKeyboardHeight(
    !showDefinitionModal &&
      !showEditFlow &&
      !showAddSchedule &&
      !showMoreMenu &&
      !showDiffModal &&
      !handoffRunId &&
      !selectedStepId,
  );
  const scheduleNextModal = useCallback((openNext: () => void) => {
    if (Platform.OS === 'ios') {
      setTimeout(openNext, 220);
    } else {
      openNext();
    }
  }, []);

  const isLiveRunning =
    liveRun?.status === 'running' || liveRun?.status === 'queued' || liveRun?.status === 'preparing';
  const isLiveActive = isLiveRunning || liveRun?.status === 'waiting_approval' || liveRun?.status === 'waiting_input';

  const loadDetail = useCallback(async () => {
    if (!flowId) return;
    setRefreshing(true);
    try {
      const detail = await getFlowDetail(flowId);
      if (detail) {
        setFlow(detail.flow);
        setHistory(detail.history);
      }
      const changes = await listTurnChanges({ flowId }).catch(() => []);
      setFlowTurnChanges(changes);
    } catch {
      // Retain cached summary when offline.
    } finally {
      setRefreshing(false);
    }
  }, [getFlowDetail, flowId, listTurnChanges]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail]);

  const inputFields = flow?.inputFields ?? [];
  const inputPresets = flow?.inputPresets ?? [];

  // Seed default field values once per flow + version without clobbering user edits.
  useEffect(() => {
    if (!flow) return;
    const key = `${flow.id}:${flow.version}`;
    if (seededFlowKey === key) return;
    setSeededFlowKey(key);
    setFormValues(buildInitialFlowInputValues(flow.inputFields ?? []));
    setFieldErrors({});
  }, [flow, seededFlowKey]);

  // Auto-expand the history run referenced by a push notification deep link (`runId`).
  useEffect(() => {
    if (!linkedRunId) return;
    setExpandedRunId(linkedRunId);
    if (!requestedArtifactRunIdsRef.current.has(linkedRunId)) {
      requestedArtifactRunIdsRef.current.add(linkedRunId);
      void listRunArtifacts(linkedRunId)
        .then((list) => setArtifactsByRun((prev) => ({ ...prev, [linkedRunId]: list })))
        .catch(() => {
          requestedArtifactRunIdsRef.current.delete(linkedRunId);
        });
    }
  }, [linkedRunId, listRunArtifacts]);

  // Refresh history once an active run settles.
  useEffect(() => {
    if (liveRun && !isLiveActive) {
      void loadDetail();
      if (!requestedArtifactRunIdsRef.current.has(liveRun.runId)) {
        requestedArtifactRunIdsRef.current.add(liveRun.runId);
        void listRunArtifacts(liveRun.runId)
          .then((list) => setArtifactsByRun((prev) => ({ ...prev, [liveRun.runId]: list })))
          .catch(() => {
            requestedArtifactRunIdsRef.current.delete(liveRun.runId);
          });
      }
    }
  }, [isLiveActive, liveRun, loadDetail, listRunArtifacts]);

  const toggleRunExpanded = useCallback(
    async (runId: string) => {
      setExpandedRunId((prev) => (prev === runId ? null : runId));
      if (!requestedArtifactRunIdsRef.current.has(runId)) {
        requestedArtifactRunIdsRef.current.add(runId);
        const list = await listRunArtifacts(runId).catch(() => {
          requestedArtifactRunIdsRef.current.delete(runId);
          return [];
        });
        setArtifactsByRun((prev) => ({ ...prev, [runId]: list }));
      }
    },
    [listRunArtifacts],
  );

  async function handlePreviewArtifact(runId: string, artifact: MobileArtifactRecord) {
    setArtifactDownloadProgress({ artifactId: artifact.id, percent: 0 });
    try {
      const downloaded = await downloadArtifact(runId, artifact.id, (pct) =>
        setArtifactDownloadProgress({ artifactId: artifact.id, percent: pct }),
      );
      const kind = classifyArtifactPreviewKind(downloaded.name, downloaded.mimeType);
      const dir = `${FileSystem.cacheDirectory ?? ''}tidehand-artifacts/`;
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
      const safeName = downloaded.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const targetUri = `${dir}${Date.now()}-${safeName}`;
      await FileSystem.writeAsStringAsync(targetUri, uint8ArrayToBase64(downloaded.bytes), {
        encoding: FileSystem.EncodingType.Base64,
      }).catch(() => {});
      const text = kind === 'text' || kind === 'html' ? new TextDecoder().decode(downloaded.bytes) : undefined;
      setArtifactPreview({
        name: downloaded.name,
        mimeType: downloaded.mimeType,
        kind,
        text,
        localUri: targetUri,
      });
    } finally {
      setArtifactDownloadProgress(null);
    }
  }

  async function handlePickFieldFile(field: MobileFlowInputField) {
    if (!flowId || uploadingFieldName) return;
    setSubmitError(null);
    try {
      const picked = field.type === 'image' ? await selectPhotoFromLibrary() : await selectDocumentFile();
      if (!picked) return;
      setUploadingFieldName(field.name);
      const bytes = await readPickedFileBytes(picked.uri);
      const uploaded = await uploadAttachment(
        { kind: 'flow', id: flowId },
        { name: picked.name, mimeType: picked.mimeType, bytes },
      );
      if (field.multiple) {
        const nextList = [...(uploadedNamesByField[field.name] ?? []), { id: uploaded.id, name: uploaded.name }];
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
        setFormValues((prev) => ({ ...prev, [field.name]: nextList.map((item) => item.id) }));
      } else {
        setUploadedNamesByField((prev) => ({ ...prev, [field.name]: [{ id: uploaded.id, name: uploaded.name }] }));
        setFormValues((prev) => ({ ...prev, [field.name]: uploaded.id }));
      }
      setFieldErrors((prev) => {
        if (!(field.name in prev)) return prev;
        const next = { ...prev };
        delete next[field.name];
        return next;
      });
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, language));
    } finally {
      setUploadingFieldName(null);
    }
  }

  function removeUploadedFieldFile(field: MobileFlowInputField, attachmentId: string) {
    const nextList = (uploadedNamesByField[field.name] ?? []).filter((item) => item.id !== attachmentId);
    setUploadedNamesByField((prev) => ({ ...prev, [field.name]: nextList }));
    setFormValues((prev) => ({
      ...prev,
      [field.name]: field.multiple ? nextList.map((item) => item.id) : (nextList[0]?.id ?? ''),
    }));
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

  const pendingFlowAttentions = useMemo(() => {
    return attentions.filter(
      (item) =>
        item.status === 'pending' &&
        ((liveRun?.runId && item.runId === liveRun.runId) || item.details?.flowId === flowId),
    );
  }, [attentions, liveRun?.runId, flowId]);

  async function handleStart(options?: { fromStepId?: string; onlyStepId?: string }) {
    if (!flowId || submitting) return;
    const { payload, errors } = prepareFlowInputPayload(inputFields, formValues);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;

    setSubmitting(true);
    setSubmitError(null);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      await startFlow(flowId, payload, inputFields, options);
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, language));
    } finally {
      setSubmitting(false);
    }
  }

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

  async function handleApplyGraphOps(ops: readonly FlowGraphOp[]) {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setSubmitError(null);
    try {
      const updated = await applyFlowOps(flow.id, flow.version, ops);
      if (updated) setFlow(updated);
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, language));
      throw err;
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleTogglePaused() {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setSubmitError(null);
    try {
      const updated = await setFlowPaused(flow.id, flow.version, !flow.paused);
      if (updated) setFlow(updated);
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, language));
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleExportFlow() {
    if (!flow || canvasBusy) return;
    setCanvasBusy(true);
    setSubmitError(null);
    try {
      const bundle = await exportFlowFile(flow.id);
      if (bundle) {
        await Share.share({
          title: `${flow.name}.flow.json`,
          message: JSON.stringify(bundle, null, 2),
        });
      }
    } catch (err) {
      setSubmitError(formatRemoteErrorMessage(err, language));
    } finally {
      setCanvasBusy(false);
    }
  }

  async function handleAddCanvasStep() {
    if (!flow || canvasBusy) return;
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
        kind: 'instruction',
        title: language === 'zh-CN' ? `步骤 ${stepNum}` : `Step ${stepNum}`,
        instruction: language === 'zh-CN' ? '描述该步骤需要完成的任务' : 'Describe what this step should do',
        required: true,
      },
      ...(shouldConnect && lastStep
        ? [{ op: 'connect' as const, from: lastStep.id, to: 'new_step', ...(branch ? { branch } : {}) }]
        : []),
      { op: 'tidy' },
    ];
    await handleApplyGraphOps(ops).catch(() => {});
  }

  async function handleHandoffSelect(botId: string) {
    if (!handoffRunId) return;
    const runId = handoffRunId;
    setHandoffRunId(null);
    const res = await handoffFlowToBot(runId, botId, { sessionMode: handoffSessionMode }).catch(() => undefined);
    router.push({
      pathname: '/bots/[botId]',
      params: { botId, ...(res?.sessionId ? { sessionId: res.sessionId } : {}) },
    });
  }

  const formattedHistory = useMemo<FormattedFlowHistoryItem[]>(
    () =>
      history.map((run, idx) => ({
        run,
        createdAtLabel: new Date(run.createdAt).toLocaleString(),
        statusLabel: formatRunStatusLabel(run.status, language),
        outputText: run.text ?? (typeof run.result?.text === 'string' ? run.result.text : undefined) ?? run.error,
        isFirst: idx === 0,
        isLast: idx === history.length - 1,
      })),
    [history, language],
  );

  const handleRerunHistory = useCallback(
    (runId: string) => {
      if (flowId) void rerunFlow(runId, flowId);
    },
    [flowId, rerunFlow],
  );

  const renderHistoryItem = useCallback(
    ({ item }: ListRenderItemInfo<FormattedFlowHistoryItem>) => (
      <FlowHistoryRow
        entry={item}
        expanded={expandedRunId === item.run.id}
        outputMode={flow?.outputMode}
        artifacts={artifactsByRun[item.run.id]}
        artifactDownloadProgress={artifactDownloadProgress}
        hasBots={bots.length > 0}
        language={language}
        onToggleExpand={(runId) => void toggleRunExpanded(runId)}
        onPreviewArtifact={(runId, art) => void handlePreviewArtifact(runId, art)}
        onRerun={handleRerunHistory}
        onHandoff={setHandoffRunId}
      />
    ),
    [
      artifactDownloadProgress,
      artifactsByRun,
      bots.length,
      expandedRunId,
      flow?.outputMode,
      handleRerunHistory,
      language,
      toggleRunExpanded,
    ],
  );

  const historyKeyExtractor = useCallback((item: FormattedFlowHistoryItem) => item.run.id, []);

  const listHeader = (
    <View style={{ gap: 18, marginBottom: 10 }}>
      {flow?.goal ? (
        <Text style={{ color: theme.colors.textSecondary, fontSize: theme.typography.base + 0.5, lineHeight: 22 }}>
          {flow.goal}
        </Text>
      ) : null}

      {/* Segmented Canvas / Runs switcher + Paused badge */}
      <View style={styles.rowBetween}>
        <View style={[styles.segmentedWrap, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
          {(['canvas', 'runs'] as const).map((tab) => {
            const active = viewMode === tab;
            return (
              <Pressable
                key={tab}
                onPress={() => setViewMode(tab)}
                style={[styles.segmentedBtn, active ? { backgroundColor: theme.colors.raised } : null]}
              >
                <Text
                  style={{
                    color: active ? theme.colors.text : theme.colors.muted,
                    fontSize: 13,
                    fontWeight: active ? '600' : '500',
                  }}
                >
                  {tab === 'canvas'
                    ? language === 'zh-CN'
                      ? '画布'
                      : 'Canvas'
                    : language === 'zh-CN'
                      ? '运行记录'
                      : 'Runs'}
                </Text>
              </Pressable>
            );
          })}
        </View>
        {flow?.paused ? (
          <View style={[styles.pausedPill, { backgroundColor: theme.colors.warningBg }]}>
            <Text style={{ color: theme.colors.warningFg, fontSize: 12, fontWeight: '600' }}>
              {language === 'zh-CN' ? '已暂停' : 'Paused'}
            </Text>
          </View>
        ) : null}
      </View>

      {viewMode === 'canvas' && flow && (flow.steps?.length ?? 0) > 0 ? (
        <FlowDagCanvas
          flow={flow}
          language={language}
          stepResults={latestStepResults}
          selectedStepId={selectedStepId ?? undefined}
          canEdit={allowManageFlow}
          busy={canvasBusy}
          onInteractionChange={setCanvasInteracting}
          onSelectStep={(step) => setSelectedStepId(step.id)}
          onAddStep={() => void handleAddCanvasStep()}
          onTidy={() => void handleApplyGraphOps([{ op: 'tidy' }]).catch(() => {})}
          onTogglePaused={() => void handleTogglePaused()}
          onExport={() => void handleExportFlow()}
        />
      ) : null}

      {/* Dynamic inputFields + inputPresets form (BUG-1 fixed) */}
      {inputFields.length > 0 ? (
        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
            {translateMobile(language, 'flowInputsTitle')}
          </Text>

          {inputPresets.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                {language === 'zh-CN' ? '预设参数' : 'Presets'}
              </Text>
              <View style={styles.optionRow}>
                {inputPresets.map((preset) => (
                  <Pressable
                    key={preset.id}
                    onPress={() => {
                      setFormValues((prev) => ({ ...prev, ...preset.values }));
                      setFieldErrors({});
                    }}
                    style={[
                      styles.optionChip,
                      { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '500' }}>{preset.name}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : null}

          {inputFields.map((field) => {
            const err = fieldErrors[field.name];
            const value = formValues[field.name];
            const uploadedItems = uploadedNamesByField[field.name] ?? [];

            return (
              <View key={field.name} style={{ gap: 6 }}>
                <View style={styles.rowBetween}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500', flex: 1 }}>
                    {field.label}
                    {field.required ? ' *' : ''}
                  </Text>
                  {field.type === 'json' ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>JSON</Text>
                  ) : null}
                </View>

                {field.description ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}>{field.description}</Text>
                ) : null}

                {field.type === 'boolean' ? (
                  <Switch
                    value={Boolean(value)}
                    onValueChange={(v) => setFormValues((prev) => ({ ...prev, [field.name]: v }))}
                    trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                  />
                ) : field.type === 'select' && field.options?.length ? (
                  <View style={styles.optionRow}>
                    {field.options.map((opt) => {
                      const selectedList = Array.isArray(value) ? value.map(String) : [];
                      const active = field.multiple ? selectedList.includes(opt) : value === opt;
                      return (
                        <Pressable
                          key={opt}
                          onPress={() => {
                            setFormValues((prev) => {
                              if (field.multiple) {
                                const cur = Array.isArray(prev[field.name]) ? (prev[field.name] as string[]) : [];
                                const next = cur.includes(opt) ? cur.filter((x) => x !== opt) : [...cur, opt];
                                return { ...prev, [field.name]: next };
                              }
                              return { ...prev, [field.name]: opt };
                            });
                          }}
                          style={[
                            styles.optionChip,
                            {
                              backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                              borderColor: active ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 13 }}>
                            {opt}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : field.type === 'file' || field.type === 'image' ? (
                  <View style={{ gap: 8 }}>
                    <Pressable
                      disabled={uploadingFieldName === field.name}
                      onPress={() => void handlePickFieldFile(field)}
                      style={[
                        styles.secondaryBtn,
                        {
                          alignSelf: 'flex-start',
                          backgroundColor: theme.colors.quiet,
                          borderRadius: theme.radius.pill,
                          borderWidth: StyleSheet.hairlineWidth,
                          borderColor: err ? theme.colors.danger : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                        {uploadingFieldName === field.name
                          ? language === 'zh-CN'
                            ? '上传中…'
                            : 'Uploading…'
                          : field.type === 'image'
                            ? language === 'zh-CN'
                              ? '+ 选择图片'
                              : '+ Pick image'
                            : language === 'zh-CN'
                              ? '+ 选择文件'
                              : '+ Pick file'}
                      </Text>
                    </Pressable>
                    {uploadedItems.length > 0 ? (
                      <View style={styles.optionRow}>
                        {uploadedItems.map((item) => (
                          <View
                            key={item.id}
                            style={[
                              styles.optionChip,
                              {
                                flexDirection: 'row',
                                alignItems: 'center',
                                gap: 6,
                                backgroundColor: theme.colors.selected,
                                borderColor: theme.colors.border,
                              },
                            ]}
                          >
                            <Text style={{ color: theme.colors.text, fontSize: 12.5 }} numberOfLines={1}>
                              {item.name}
                            </Text>
                            <Pressable onPress={() => removeUploadedFieldFile(field, item.id)} hitSlop={6}>
                              <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
                            </Pressable>
                          </View>
                        ))}
                      </View>
                    ) : null}
                  </View>
                ) : (
                  <TextInput
                    value={
                      value === undefined || value === null
                        ? ''
                        : typeof value === 'object'
                          ? JSON.stringify(value, null, 2)
                          : String(value)
                    }
                    onChangeText={(t) => setFormValues((prev) => ({ ...prev, [field.name]: t }))}
                    keyboardType={field.type === 'number' ? 'numeric' : 'default'}
                    multiline={field.type === 'textarea' || field.type === 'json'}
                    autoCapitalize={field.type === 'json' || field.type === 'directory' ? 'none' : 'sentences'}
                    autoCorrect={field.type !== 'json' && field.type !== 'directory'}
                    placeholder={
                      field.placeholder ??
                      (field.type === 'directory'
                        ? language === 'zh-CN'
                          ? '输入主机上的目录路径（如 ~/Projects/app）'
                          : 'Host directory path (e.g. ~/Projects/app)'
                        : field.type === 'json'
                          ? '{ }'
                          : undefined)
                    }
                    placeholderTextColor={theme.colors.muted}
                    style={[
                      styles.inputBox,
                      {
                        backgroundColor: theme.colors.background,
                        borderColor: err ? theme.colors.danger : theme.colors.fieldBorder,
                        color: theme.colors.text,
                        minHeight: field.type === 'textarea' || field.type === 'json' ? 92 : 42,
                        fontFamily:
                          field.type === 'json' || field.type === 'directory' ? theme.typography.fontMono : undefined,
                        textAlignVertical: field.type === 'textarea' || field.type === 'json' ? 'top' : 'center',
                      },
                    ]}
                  />
                )}

                {err ? (
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 12 }}>
                    {formatFieldErrorText(err, language)}
                  </Text>
                ) : null}
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Primary execution controls */}
      {submitError ? (
        <View style={[styles.card, { backgroundColor: theme.colors.dangerBg, borderColor: theme.colors.danger }]}>
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13 }}>{submitError}</Text>
        </View>
      ) : null}
      <View style={styles.actionsRow}>
        {isLiveActive && liveRun ? (
          <Pressable
            onPress={() => void cancelRun(liveRun.runId)}
            style={[styles.primaryBtn, { backgroundColor: theme.colors.text, borderRadius: theme.radius.pill }]}
          >
            <Reicon name="stop" color={theme.colors.background} size={14} boxSize={18} />
            <Text style={{ color: theme.colors.background, fontSize: 14.5, fontWeight: '600' }}>
              {translateMobile(language, 'chatStop')}
            </Text>
          </Pressable>
        ) : canExecuteFlow ? (
          <Pressable
            disabled={submitting || Boolean(uploadingFieldName)}
            onPress={() => {
              setSubmitError(null);
              void handleStart().catch((err) => setSubmitError(formatRemoteErrorMessage(err, language)));
            }}
            style={[
              styles.primaryBtn,
              {
                backgroundColor: theme.colors.action,
                borderRadius: theme.radius.pill,
                opacity: submitting || uploadingFieldName ? 0.6 : 1,
              },
            ]}
          >
            <Reicon name="play" color={theme.colors.onAction} size={14} boxSize={18} />
            <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
              {translateMobile(language, 'flowRunNow')}
            </Text>
          </Pressable>
        ) : (
          <View style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 13, fontWeight: '500' }}>
              {language === 'zh-CN' ? '当前共享权限仅支持查看此流程' : 'View-only access to this flow'}
            </Text>
          </View>
        )}
      </View>

      {/* Live run monitor */}
      {liveRun ? (
        <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
          <View style={styles.rowBetween}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
              {translateMobile(language, 'flowLiveRunTitle')}
            </Text>
            <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>{liveRun.status}</Text>
          </View>
          <RunActivityPanel language={language} reasoningText={liveRun.reasoningText} steps={liveRun.steps} />
          {liveRun.text ? (
            <FlowStructuredResultView text={liveRun.text} outputMode={flow?.outputMode} language={language} />
          ) : null}
          {!isLiveActive ? (
            <View style={styles.actionsRow}>
              <Pressable
                onPress={() => flowId && void rerunFlow(liveRun.runId, flowId)}
                style={[styles.secondaryBtn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                  {translateMobile(language, 'flowRerun')}
                </Text>
              </Pressable>
              {bots.length > 0 ? (
                <Pressable
                  onPress={() => setHandoffRunId(liveRun.runId)}
                  style={[
                    styles.secondaryBtn,
                    { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                    {translateMobile(language, 'flowHandoffBot')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {pendingFlowAttentions.map((item) => (
        <AttentionCard
          key={item.id}
          item={item}
          language={language}
          compact
          onRespond={respondAttention}
          onRespondSwitchOffer={respondSwitchOffer}
        />
      ))}

      <Text style={{ color: theme.colors.muted, fontSize: 12.5, fontWeight: '600', paddingHorizontal: 4 }}>
        {translateMobile(language, 'flowHistoryTitle')}
      </Text>
    </View>
  );

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top']}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Pressable onPress={() => router.back()} hitSlop={10} style={styles.backBtn}>
          <Reicon name="back" color={theme.colors.text} size={18} />
        </Pressable>
        <Text style={{ color: theme.colors.text, fontSize: 16.5, fontWeight: '600', flex: 1 }} numberOfLines={1}>
          {flow?.name ?? flowId ?? translateMobile(language, 'tabFlows')}
        </Text>
        <Pressable
          onPress={() => {
            if (allowManageFlow || allowCreateSchedule) {
              setShowMoreMenu(true);
            } else {
              setShowDefinitionModal(true);
            }
          }}
          hitSlop={10}
          style={styles.backBtn}
          accessibilityLabel={language === 'zh-CN' ? '更多流程操作' : 'More flow actions'}
          testID="flow.definitionButton"
        >
          <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
        </Pressable>
      </View>

      <FlatList
        data={formattedHistory}
        keyExtractor={historyKeyExtractor}
        renderItem={renderHistoryItem}
        ListHeaderComponent={listHeader}
        ListEmptyComponent={
          <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.muted, fontSize: 13.5 }}>
              {translateMobile(language, 'flowNoHistory')}
            </Text>
          </View>
        }
        scrollEnabled={!canvasInteracting}
        initialNumToRender={10}
        maxToRenderPerBatch={8}
        windowSize={7}
        removeClippedSubviews={Platform.OS === 'android'}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
        contentContainerStyle={{ padding: 20, paddingBottom: 40 + keyboardHeight }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void loadDetail()} />}
      />

      {/* BOT picker modal for flows.handoffToBot */}
      {handoffRunId ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setHandoffRunId(null)}>
          <Pressable style={styles.backdrop} onPress={() => setHandoffRunId(null)}>
            <Pressable
              onPress={() => {}}
              style={[styles.sheet, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
                <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
                  {translateMobile(language, 'flowHandoffBot')}
                </Text>
                <Pressable onPress={() => setHandoffRunId(null)} hitSlop={8}>
                  <Reicon name="x" color={theme.colors.muted} size={17} />
                </Pressable>
              </View>
              <View
                style={{
                  flexDirection: 'row',
                  padding: 3,
                  borderRadius: 10,
                  marginHorizontal: 14,
                  marginTop: 10,
                  marginBottom: 4,
                  backgroundColor: theme.colors.quiet,
                }}
              >
                {(
                  [
                    ['new', language === 'zh-CN' ? '新建对话' : 'New conversation'],
                    ['latest', language === 'zh-CN' ? '追加到最近对话' : 'Latest conversation'],
                  ] as const
                ).map(([sm, label]) => {
                  const active = handoffSessionMode === sm;
                  return (
                    <Pressable
                      key={sm}
                      onPress={() => setHandoffSessionMode(sm)}
                      style={{
                        flex: 1,
                        alignItems: 'center',
                        paddingVertical: 7,
                        borderRadius: 8,
                        backgroundColor: active ? theme.colors.surface : 'transparent',
                      }}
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
              <ScrollView style={{ maxHeight: 320 }}>
                {bots.map((b, idx) => (
                  <Pressable
                    key={b.id}
                    onPress={() => void handleHandoffSelect(b.id)}
                    style={[
                      styles.sheetRow,
                      {
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>{b.name}</Text>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                  </Pressable>
                ))}
              </ScrollView>
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}

      {showDefinitionModal ? (
        <FlowDefinitionModal
          visible={showDefinitionModal}
          language={language}
          flow={flow}
          turnChanges={flowTurnChanges}
          onLoadVersion={getFlowVersion}
          onOpenDiff={(changeSetId) => void handleOpenDiff(changeSetId)}
          onClose={() => setShowDefinitionModal(false)}
        />
      ) : null}

      {showMoreMenu ? (
        <Modal visible transparent animationType="fade" onRequestClose={() => setShowMoreMenu(false)}>
          <Pressable style={styles.backdrop} onPress={() => setShowMoreMenu(false)}>
            <Pressable
              onPress={() => {}}
              style={[styles.sheet, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Pressable
                onPress={() => {
                  setShowMoreMenu(false);
                  scheduleNextModal(() => setShowDefinitionModal(true));
                }}
                style={styles.sheetRow}
              >
                <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                  {language === 'zh-CN' ? '查看流程定义与版本' : 'View definition & versions'}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
              </Pressable>
              {allowManageFlow ? (
                <>
                  <Pressable
                    onPress={() => {
                      setShowMoreMenu(false);
                      void handleTogglePaused();
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {flow?.paused
                        ? language === 'zh-CN'
                          ? '恢复此流程'
                          : 'Resume Flow'
                        : language === 'zh-CN'
                          ? '暂停此流程'
                          : 'Pause Flow'}
                    </Text>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setShowMoreMenu(false);
                      void handleExportFlow();
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {language === 'zh-CN' ? '导出 .flow.json' : 'Export .flow.json'}
                    </Text>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                  </Pressable>
                  <Pressable
                    onPress={() => {
                      setShowMoreMenu(false);
                      scheduleNextModal(() => setShowEditFlow(true));
                    }}
                    style={[
                      styles.sheetRow,
                      { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                      {language === 'zh-CN' ? '编辑或归档此流程' : 'Edit or archive Flow'}
                    </Text>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                  </Pressable>
                </>
              ) : null}
              {allowCreateSchedule && flowId ? (
                <Pressable
                  onPress={() => {
                    setShowMoreMenu(false);
                    scheduleNextModal(() => setShowAddSchedule(true));
                  }}
                  style={[
                    styles.sheetRow,
                    { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
                    {language === 'zh-CN' ? '为此流程添加定时' : 'Add schedule for this Flow'}
                  </Text>
                  <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
                </Pressable>
              ) : null}
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}

      {selectedStep ? (
        <FlowNodeSheetModal
          visible={Boolean(selectedStep)}
          language={language}
          flow={flow}
          step={selectedStep}
          stepState={latestStepResults?.[selectedStep.id]}
          bots={bots}
          flows={flows}
          canRun={canExecuteFlow}
          canEdit={allowManageFlow}
          onRunFromStep={(stepId) => void handleStart({ fromStepId: stepId })}
          onRunSoloStep={(stepId) => void handleStart({ onlyStepId: stepId })}
          onApplyOps={handleApplyGraphOps}
          onClose={() => setSelectedStepId(null)}
        />
      ) : null}

      {showEditFlow ? (
        <FlowEditorModal
          visible={showEditFlow}
          language={language}
          mode="edit"
          flow={flow}
          onLoadTemplates={listFlowTemplates}
          onSaveFlow={saveFlow}
          onArchiveFlow={archiveFlow}
          onSaved={(updated) => setFlow(updated)}
          onArchived={() => router.back()}
          onClose={() => setShowEditFlow(false)}
        />
      ) : null}

      {showAddSchedule ? (
        <ScheduleEditorModal
          visible={showAddSchedule}
          language={language}
          bots={bots}
          flows={flows}
          defaultTarget={flowId ? { mode: 'flow', targetId: flowId } : undefined}
          onPreview={previewSchedule}
          onSave={saveSchedule}
          onClose={() => setShowAddSchedule(false)}
        />
      ) : null}

      {showDiffModal ? (
        <UnifiedDiffModal
          visible={showDiffModal}
          language={language}
          detail={diffDetail}
          loading={loadingDiff}
          onUndo={handleUndoDiff}
          onClose={() => setShowDiffModal(false)}
        />
      ) : null}

      {artifactPreview ? (
        <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
      ) : null}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  backBtn: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
    borderCurve: 'continuous',
    padding: 16,
    gap: 12,
  },
  optionRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  optionChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  inputBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
  },
  actionsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  secondaryBtn: {
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  rowBetween: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  segmentedWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 3,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 2,
  },
  segmentedBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
  },
  pausedPill: {
    paddingHorizontal: 12,
    paddingVertical: 5,
    borderRadius: 999,
  },
  historyList: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  historyItem: {
    paddingHorizontal: 16,
    paddingVertical: 14,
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
  },
});
