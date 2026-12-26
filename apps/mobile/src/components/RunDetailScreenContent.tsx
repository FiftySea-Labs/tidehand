import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { hasVisibleRunActivity } from '@tidehand/composer-kit';
import { RemoteProtocolError } from '@tidehand/remote-protocol';
import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { type Href, useRouter } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { useRemoteActions } from '../context/RemoteAppContext';
import { mobileToast } from './toast';
import type {
  MobileArtifactRecord,
  MobileTurnChangeSetDetail,
  MobileTurnChangeSetSummary,
} from '../features/files/diffAndFilesStore';
import { classifyArtifactPreviewKind, uint8ArrayToBase64 } from '../features/media/binaryUtils';
import {
  buildClientRunMarkdown,
  canCancelMobileRun,
  formatCompactRunDuration,
  formatCompactRunTime,
  formatMobileActualModel,
  formatMobileRunStatusLabel,
  formatMobileRunTriggerLabel,
  isActiveRunStatus,
  isFailedRunStatus,
  resolveRunStatusTone,
  type MobileRunChildRecord,
  type MobileRunDetail,
  type MobileRunEventRecord,
} from '../features/runs/runHistoryStore';
import { canUndoBotTurnChanges, formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile } from '../i18n';
import { useAttentionStore, useFlowStore, useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from './ArtifactPreviewModal';
import { MobileInlineAttentionList } from './MobileReadonlyApprovalBar';
import { MobileBotAvatar, MobileFlowAvatar } from './EntityAvatar';
import { Reicon } from './Reicon';
import { RichMessageContent } from './RichMessageContent';
import { RunActivityPanel } from './RunActivityPanel';
import { RunDetailErrorCard } from './RunDetailErrorCard';
import { TurnChangesCard, UnifiedDiffModal } from './TurnChangesAndDiff';

const ACTIVE_DETAIL_POLL_MS = 3_500;

export interface RunDetailScreenContentProps {
  runId: string;
  horizontalPadding?: number;
  maxWidth?: number;
  onBackToList?: () => void;
}

/**
 * Unified mobile Run Detail canvas backing `/runs/[runId]`.
 * Displays run identity, status/metrics, live or historical reasoning & tool steps
 * (with paginated `runs.listAllSteps` and expandable step I/O previews), delegated
 * child runs (`runs.children` with recursive drill-down), result / L2 error card,
 * inline pending approvals, workspace changes diff + undo, artifacts, and lazy
 * technical events (`runs.events`).
 */
export const RunDetailScreenContent = React.memo(function RunDetailScreenContent(props: RunDetailScreenContentProps) {
  const { runId, horizontalPadding = 16, maxWidth, onBackToList } = props;
  const router = useRouter();
  const isFocused = useIsFocused();
  const { theme } = useMobileTheme();

  const { language, effectiveAcl, connectionState } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      effectiveAcl: s.effectiveAcl,
      connectionState: s.connectionState,
    })),
  );
  const isOnline = connectionState.kind === 'online';

  const bots = useRosterStore((s) => s.bots);
  const groupChats = useRosterStore((s) => s.groupChats);
  const flows = useFlowStore((s) => s.flows);
  const attentions = useAttentionStore((s) => s.attentions);

  const {
    getRunDetail,
    listRunChildren,
    listRunEvents,
    listAllRunSteps,
    cancelRun,
    exportFlowRunMarkdown,
    listTurnChanges,
    getTurnChangeDetail,
    applyTurnChangeAction,
    listRunArtifacts,
    downloadArtifact,
    respondAttention,
    getAttentionFullPayload,
    cancelAttentionRequest,
  } = useRemoteActions();

  const [detail, setDetail] = useState<MobileRunDetail | null>(null);
  const [children, setChildren] = useState<MobileRunChildRecord[]>([]);
  const [artifacts, setArtifacts] = useState<MobileArtifactRecord[]>([]);
  const [turnChanges, setTurnChanges] = useState<MobileTurnChangeSetSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  // Paginated earlier steps & expandable step I/O preview state
  const [earlierSteps, setEarlierSteps] = useState<NonNullable<MobileRunDetail['steps']>>([]);
  const [earlierFrontOffset, setEarlierFrontOffset] = useState<number | undefined>(undefined);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});

  // Lazy technical events state
  const [showTechEvents, setShowTechEvents] = useState(false);
  const [events, setEvents] = useState<MobileRunEventRecord[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [eventsLoadedForRun, setEventsLoadedForRun] = useState<string | null>(null);

  // Diff & Artifact preview modals
  const [showDiffModal, setShowDiffModal] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffDetail, setDiffDetail] = useState<MobileTurnChangeSetDetail | null>(null);
  const [artifactPreview, setArtifactPreview] = useState<MobileArtifactPreviewPayload | null>(null);
  const [downloadingArtifactId, setDownloadingArtifactId] = useState<string | null>(null);

  const activeRunIdRef = useRef(runId);
  activeRunIdRef.current = runId;

  const flashToast = useCallback((message: string) => {
    mobileToast.success(message);
  }, []);

  const botsById = useMemo(() => new Map((Array.isArray(bots) ? bots : []).map((b) => [b.id, b])), [bots]);
  const flowsById = useMemo(() => new Map((Array.isArray(flows) ? flows : []).map((f) => [f.id, f])), [flows]);
  const groupsById = useMemo(
    () => new Map((Array.isArray(groupChats) ? groupChats : []).map((g) => [g.id, g])),
    [groupChats],
  );

  const loadAll = useCallback(
    async (mode: 'initial' | 'refresh' | 'silent') => {
      if (!runId) return;
      if (!isOnline) {
        if (mode === 'initial') setLoading(false);
        return;
      }
      if (mode === 'initial') {
        setLoading(true);
        setNotFound(false);
      }
      if (mode === 'refresh') setRefreshing(true);
      setErrorText(null);
      try {
        const fetched = await getRunDetail(runId, { throwOnError: true });
        if (activeRunIdRef.current !== runId) return;
        if (!fetched) {
          setNotFound(true);
          setDetail(null);
          return;
        }
        setDetail(fetched);
        setNotFound(false);

        const [childRows, artifactRows] = await Promise.all([
          listRunChildren(runId).catch(() => [] as MobileRunChildRecord[]),
          listRunArtifacts(runId).catch(() => [] as MobileArtifactRecord[]),
        ]);
        if (activeRunIdRef.current !== runId) return;
        setChildren(childRows);
        setArtifacts(artifactRows);

        const execKind = fetched.request?.executor?.kind;
        const execId = fetched.request?.executor?.id;
        const sessionId = fetched.request?.target?.sessionId;
        if (execKind === 'flow' && execId) {
          const changes = await listTurnChanges({ flowId: execId, runId }).catch(
            () => [] as MobileTurnChangeSetSummary[],
          );
          if (activeRunIdRef.current === runId) {
            setTurnChanges(changes.filter((c) => !c.runId || c.runId === runId));
          }
        } else if (execKind === 'bot' && execId && sessionId) {
          const changes = await listTurnChanges({ botId: execId, sessionId }).catch(
            () => [] as MobileTurnChangeSetSummary[],
          );
          if (activeRunIdRef.current === runId) {
            setTurnChanges(changes.filter((c) => c.runId === runId));
          }
        } else {
          setTurnChanges([]);
        }
      } catch (err) {
        if (activeRunIdRef.current !== runId) return;
        const msg = formatRemoteErrorMessage(err, language);
        if (err instanceof Error && /RUN_NOT_FOUND|NOT_FOUND/i.test(err.message)) {
          setNotFound(true);
          setDetail(null);
        } else {
          setErrorText(msg);
        }
      } finally {
        if (activeRunIdRef.current === runId) {
          if (mode === 'initial') setLoading(false);
          if (mode === 'refresh') setRefreshing(false);
        }
      }
    },
    [getRunDetail, isOnline, language, listRunArtifacts, listRunChildren, listTurnChanges, runId],
  );

  // Reset per-run ephemeral UI state ONLY when runId changes (never on lang/online flips).
  useEffect(() => {
    setDetail(null);
    setChildren([]);
    setArtifacts([]);
    setTurnChanges([]);
    setNotFound(false);
    setErrorText(null);
    setEarlierSteps([]);
    setEarlierFrontOffset(undefined);
    setExpandedStepIds({});
    setShowTechEvents(false);
    setEvents([]);
    setEventsLoadedForRun(null);
  }, [runId]);

  useEffect(() => {
    void loadAll('initial');
  }, [loadAll]);

  // Poll active runs only while focused and online.
  const isRunActive = isActiveRunStatus(detail?.status);
  useEffect(() => {
    if (!isFocused || !isOnline || !isRunActive) return;
    const timer = setInterval(() => {
      void loadAll('silent');
    }, ACTIVE_DETAIL_POLL_MS);
    return () => clearInterval(timer);
  }, [isFocused, isOnline, isRunActive, loadAll]);

  // Lazy-load raw status events when technical section opens.
  useEffect(() => {
    if (!showTechEvents || !isOnline || eventsLoadedForRun === runId) return;
    let cancelled = false;
    setLoadingEvents(true);
    void listRunEvents(runId, { limit: 120 })
      .then((rows) => {
        if (!cancelled && activeRunIdRef.current === runId) {
          setEvents(rows);
          setEventsLoadedForRun(runId);
        }
      })
      .finally(() => {
        if (!cancelled && activeRunIdRef.current === runId) {
          setLoadingEvents(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [eventsLoadedForRun, isOnline, listRunEvents, runId, showTechEvents]);

  const execKind = detail?.request?.executor?.kind;
  const execId = detail?.request?.executor?.id ?? '';
  const isFlow = execKind === 'flow';
  const groupChatId = detail?.request?.target?.groupChatId;
  const sessionId = detail?.request?.target?.sessionId;

  const executorName = useMemo(() => {
    if (isFlow) return flowsById.get(execId)?.name ?? (execId || 'Flow');
    if (groupChatId) {
      const botName = botsById.get(execId)?.name ?? execId;
      const groupName = groupsById.get(groupChatId)?.name;
      return groupName ? `${botName} · ${groupName}` : botName || 'BOT';
    }
    return botsById.get(execId)?.name ?? (execId || 'BOT');
  }, [botsById, execId, flowsById, groupChatId, groupsById, isFlow]);

  const pendingAttentionsForRun = useMemo(
    () => attentions.filter((a) => a.runId === runId && a.status === 'pending'),
    [attentions, runId],
  );

  // Merge paginated earlier steps with inline detail steps.
  const mergedSteps = useMemo(() => {
    const inline = detail?.steps ?? [];
    const inlineById = new Map(inline.map((s) => [s.id, s]));
    const ordered: NonNullable<MobileRunDetail['steps']> = [];
    const seen = new Set<string>();
    for (const prev of earlierSteps) {
      if (seen.has(prev.id)) continue;
      seen.add(prev.id);
      ordered.push(inlineById.get(prev.id) ?? prev);
    }
    for (const item of inline) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      ordered.push(item);
    }
    return ordered;
  }, [detail?.steps, earlierSteps]);

  const currentFrontOffset =
    earlierFrontOffset !== undefined
      ? Math.max(0, earlierFrontOffset)
      : Math.max(0, (detail?.totalStepCount ?? 0) - (detail?.steps?.length ?? 0));

  const handleLoadEarlierSteps = useCallback(async () => {
    if (!listAllRunSteps || loadingEarlier || currentFrontOffset <= 0) return;
    const targetRunId = runId;
    const nextOffset = Math.max(0, currentFrontOffset - 100);
    const limit = currentFrontOffset - nextOffset;
    setLoadingEarlier(true);
    try {
      const page = await listAllRunSteps(targetRunId, { offset: nextOffset, limit });
      if (activeRunIdRef.current !== targetRunId || !page?.steps) return;
      setEarlierSteps((prev) => {
        const seen = new Set(page.steps.map((s) => s.id));
        return [...page.steps, ...prev.filter((s) => !seen.has(s.id))];
      });
      setEarlierFrontOffset(page.steps.length === 0 ? 0 : nextOffset);
    } finally {
      if (activeRunIdRef.current === targetRunId) setLoadingEarlier(false);
    }
  }, [currentFrontOffset, listAllRunSteps, loadingEarlier, runId]);

  const handleStop = useCallback(async () => {
    if (!detail || cancelling) return;
    setCancelling(true);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {
          // Best-effort haptic feedback
        });
      }
      await cancelRun(detail.id);
      await loadAll('silent');
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.runs.detailTitle'), formatRemoteErrorMessage(err, language));
    } finally {
      setCancelling(false);
    }
  }, [cancelRun, cancelling, detail, language, loadAll]);

  const handleExportMarkdown = useCallback(async () => {
    if (!detail) return;
    try {
      let markdown = '';
      if (isFlow) {
        const exported = await exportFlowRunMarkdown(detail.id, true);
        if (exported?.markdown) markdown = exported.markdown;
      }
      if (!markdown) {
        markdown = buildClientRunMarkdown(detail, executorName, children, language);
      }
      try {
        await Share.share({ message: markdown, title: executorName });
      } catch {
        // Fallback to clipboard when native share sheet is dismissed or unavailable
        await Clipboard.setStringAsync(markdown);
        flashToast(tMobile(language, 'mobile.runs.exportedClipboard'));
      }
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.runs.exportMarkdown'), formatRemoteErrorMessage(err, language));
    }
  }, [children, detail, executorName, exportFlowRunMarkdown, flashToast, isFlow, language]);

  const handleOpenSource = useCallback(() => {
    if (!detail) return;
    if (isFlow && execId) {
      router.push(`/flows/${encodeURIComponent(execId)}` as Href);
      return;
    }
    if (groupChatId) {
      router.push(`/groups/${encodeURIComponent(groupChatId)}` as Href);
      return;
    }
    if (execId) {
      const qs = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      router.push(`/bots/${encodeURIComponent(execId)}${qs}` as Href);
    }
  }, [detail, execId, groupChatId, isFlow, router, sessionId]);

  const handleOpenDiff = useCallback(
    async (changeSetId: string) => {
      if (!detail || !execId) return;
      const targetRunId = runId;
      setShowDiffModal(true);
      setLoadingDiff(true);
      setDiffDetail(null);
      try {
        const payload = isFlow
          ? await getTurnChangeDetail({ flowId: execId, changeSetId })
          : sessionId
            ? await getTurnChangeDetail({ botId: execId, sessionId, changeSetId })
            : null;
        if (activeRunIdRef.current !== targetRunId) return;
        setDiffDetail(payload);
      } catch {
        // Keep modal open with null detail so empty/error fallback renders cleanly
        if (activeRunIdRef.current === targetRunId) setDiffDetail(null);
      } finally {
        if (activeRunIdRef.current === targetRunId) setLoadingDiff(false);
      }
    },
    [detail, execId, getTurnChangeDetail, isFlow, runId, sessionId],
  );

  const allowUndoChanges = isFlow ? effectiveAcl?.isOwner !== false : canUndoBotTurnChanges(effectiveAcl, execId);

  const handleUndoDiff = useCallback(
    async (changeSetId: string) => {
      if (!detail || !execId || !allowUndoChanges) return { ok: false };
      if (isFlow) {
        const res = await applyTurnChangeAction({
          flowId: execId,
          changeSetId,
          action: 'undo',
          confirmedHighRisk: true,
        });
        await loadAll('silent');
        return res;
      }
      if (!sessionId) return { ok: false };
      const res = await applyTurnChangeAction({
        botId: execId,
        sessionId,
        changeSetId,
        action: 'undo',
        confirmedHighRisk: true,
      });
      await loadAll('silent');
      return res;
    },
    [allowUndoChanges, applyTurnChangeAction, detail, execId, isFlow, loadAll, sessionId],
  );

  const handlePreviewArtifact = useCallback(
    async (art: MobileArtifactRecord) => {
      if (downloadingArtifactId) return;
      const targetRunId = runId;
      setDownloadingArtifactId(art.id);
      try {
        const downloaded = await downloadArtifact(targetRunId, art.id);
        if (activeRunIdRef.current !== targetRunId) return;
        const kind = classifyArtifactPreviewKind(downloaded.name || art.name, downloaded.mimeType || art.mimeType);
        const cacheDir = FileSystem.cacheDirectory ?? '';
        const safeName = (downloaded.name || art.name || `artifact-${art.id}`).replace(/[^A-Za-z0-9._-]/g, '_');
        const localUri = cacheDir ? `${cacheDir}run-art-${art.id}-${safeName}` : undefined;
        if (localUri) {
          await FileSystem.writeAsStringAsync(localUri, uint8ArrayToBase64(downloaded.bytes), {
            encoding: FileSystem.EncodingType.Base64,
          });
        }
        if (activeRunIdRef.current !== targetRunId) return;
        const text = kind === 'text' || kind === 'html' ? new TextDecoder().decode(downloaded.bytes) : undefined;
        setArtifactPreview({
          name: downloaded.name || art.name,
          mimeType: downloaded.mimeType || art.mimeType || 'application/octet-stream',
          kind,
          text,
          localUri,
        });
      } catch (err) {
        if (activeRunIdRef.current === targetRunId) {
          Alert.alert(tMobile(language, 'mobile.runs.detailTitle'), formatRemoteErrorMessage(err, language));
        }
      } finally {
        if (activeRunIdRef.current === targetRunId) setDownloadingArtifactId(null);
      }
    },
    [downloadArtifact, downloadingArtifactId, language, runId],
  );

  if (loading && !detail) {
    return (
      <View style={styles.center}>
        <ActivityIndicator color={theme.colors.accent} />
      </View>
    );
  }

  if (notFound || !detail) {
    const emptyMsg =
      errorText ??
      (!isOnline
        ? formatRemoteErrorMessage(new RemoteProtocolError('HOST_OFFLINE'), language)
        : tMobile(language, 'mobile.runs.notFound'));
    return (
      <View style={styles.center}>
        <Reicon name="activity" color={theme.colors.muted} size={28} boxSize={36} />
        <Text style={{ color: theme.colors.muted, fontSize: 14, textAlign: 'center', marginTop: 10 }}>{emptyMsg}</Text>
        {onBackToList ? (
          <Pressable
            onPress={onBackToList}
            style={[styles.neutralBtn, { backgroundColor: theme.colors.ctaNeutral, marginTop: 16 }]}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
              {tMobile(language, 'mobile.runs.backToList')}
            </Text>
          </Pressable>
        ) : null}
      </View>
    );
  }

  const tone = resolveRunStatusTone(detail.status);
  const dotColor =
    tone === 'success'
      ? theme.colors.success
      : tone === 'danger'
        ? theme.colors.danger
        : tone === 'warning'
          ? theme.colors.warning
          : tone === 'live'
            ? theme.colors.accent
            : theme.colors.muted;
  const durationLabel = formatCompactRunDuration(detail.timing?.durationMs, detail.startedAt, detail.endedAt);
  const timeLabel = formatCompactRunTime(detail.startedAt ?? detail.createdAt, language);
  const canStop = canCancelMobileRun(detail, effectiveAcl, isOnline);
  const hasDisplayError = Boolean(detail.error?.trim() || detail.errorDetail?.message?.trim());
  const stepsForPanel = mergedSteps.map((s, idx) => ({
    id: s.id || `step-${idx}`,
    title: s.label ?? s.title ?? s.name ?? 'Step',
    status: s.status,
    summary: s.summary ?? s.error,
  }));
  const stepsWithIo = mergedSteps.filter((s) => Boolean(s.inputPreview || s.outputPreview));
  const sourceLabel = isFlow
    ? tMobile(language, 'mobile.runs.openSourceFlow')
    : groupChatId
      ? tMobile(language, 'mobile.runs.openSourceGroup')
      : tMobile(language, 'mobile.runs.openSourceConversation');

  return (
    <>
      <ScrollView
        style={styles.scroll}
        contentContainerStyle={[
          styles.content,
          {
            paddingHorizontal: horizontalPadding,
            ...(maxWidth ? { maxWidth, width: '100%', alignSelf: 'center' as const } : {}),
          },
        ]}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => void loadAll('refresh')}
            tintColor={theme.colors.accent}
          />
        }
      >
        {/* Identity & Metrics Header */}
        <View style={styles.identityBlock}>
          <View style={styles.identityRow}>
            {isFlow ? (
              <MobileFlowAvatar
                flow={flowsById.get(execId) ?? { id: execId || detail.id, name: executorName }}
                size={36}
                cutoutColor={theme.colors.background}
              />
            ) : (
              <MobileBotAvatar
                bot={botsById.get(execId) ?? { id: execId || detail.id, name: executorName }}
                size={36}
                cutoutColor={theme.colors.background}
              />
            )}
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={[styles.titleText, { color: theme.colors.text }]} numberOfLines={1}>
                  {executorName}
                </Text>
                <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500' }}>
                  {formatMobileRunStatusLabel(detail.status, language)}
                </Text>
              </View>
              <Text style={[styles.metaSub, { color: theme.colors.muted }]} numberOfLines={2}>
                {[
                  formatMobileRunTriggerLabel(detail.request?.trigger, language),
                  timeLabel,
                  durationLabel,
                  formatMobileActualModel(detail.actualModel),
                  detail.usage?.totalTokens ? `${detail.usage.totalTokens.toLocaleString()} tok` : null,
                  typeof detail.usage?.reportedCostUsd === 'number'
                    ? `$${detail.usage.reportedCostUsd.toFixed(4)}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </Text>
            </View>
          </View>

          {/* Compact Action Row */}
          <View style={styles.actionRow}>
            {canStop ? (
              <Pressable
                testID="runDetail.stopBtn"
                onPress={() => void handleStop()}
                disabled={cancelling}
                style={[
                  styles.neutralBtn,
                  { backgroundColor: theme.colors.ctaNeutral, opacity: cancelling ? 0.55 : 1 },
                ]}
              >
                <Reicon name="stop" color={theme.colors.onCtaNeutral} size={13} boxSize={16} />
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.runs.stopRun')}
                </Text>
              </Pressable>
            ) : null}

            {isFlow && execId ? (
              <Pressable
                testID="runDetail.openFlowRunBtn"
                onPress={() =>
                  router.push(`/flows/${encodeURIComponent(execId)}/runs/${encodeURIComponent(detail.id)}` as Href)
                }
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
                ]}
              >
                <Reicon name="flows" color={theme.colors.text} size={14} boxSize={16} />
                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }}>
                  {tMobile(language, 'mobile.runs.openFlowRunView')}
                </Text>
              </Pressable>
            ) : null}

            {execId ? (
              <Pressable
                testID="runDetail.openSourceBtn"
                onPress={handleOpenSource}
                style={[
                  styles.secondaryBtn,
                  { borderColor: theme.colors.border, backgroundColor: theme.colors.surface },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }}>{sourceLabel}</Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={14} />
              </Pressable>
            ) : null}

            <Pressable
              testID="runDetail.exportBtn"
              onPress={() => void handleExportMarkdown()}
              style={[styles.secondaryBtn, { borderColor: theme.colors.border, backgroundColor: theme.colors.surface }]}
            >
              <Reicon name="share" color={theme.colors.text} size={13} boxSize={16} />
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '500' }}>
                {tMobile(language, 'mobile.runs.exportMarkdown')}
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Inline Pending Approvals for this Run */}
        <MobileInlineAttentionList
          allAttentions={attentions}
          pendingItems={pendingAttentionsForRun}
          resetKey={runId}
          language={language}
          onRespond={async (id, decision, opts) => {
            await respondAttention(id, decision, opts);
            await loadAll('silent');
          }}
          onLoadFullPayload={getAttentionFullPayload}
          onCancelRequest={async (id) => {
            const res = await cancelAttentionRequest(id);
            await loadAll('silent');
            return res;
          }}
        />

        {/* L2 Failure Card */}
        {isFailedRunStatus(detail.status) && hasDisplayError ? (
          <RunDetailErrorCard
            error={detail.error}
            errorDetail={detail.errorDetail}
            language={language}
            onCopied={flashToast}
          />
        ) : null}

        {/* L1 Reasoning & Tool Steps Rail */}
        {hasVisibleRunActivity({
          reasoning: detail.reasoning,
          steps: stepsForPanel,
          stepNotes: detail.stepNotes,
        }) ? (
          <View style={styles.section}>
            <View style={styles.sectionHeaderRow}>
              <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.runs.stepsTitle')}
              </Text>
              {mergedSteps.length > 0 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                  {tMobile(language, 'mobile.runs.stepsCount', {
                    count: Math.max(mergedSteps.length, detail.totalStepCount ?? 0),
                  })}
                </Text>
              ) : null}
            </View>

            {currentFrontOffset > 0 && listAllRunSteps ? (
              <Pressable onPress={() => void handleLoadEarlierSteps()} disabled={loadingEarlier} hitSlop={6}>
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '500' }}>
                  {loadingEarlier
                    ? tMobile(language, 'mobile.bots.loadingEarlierSteps')
                    : tMobile(language, 'mobile.bots.loadEarlierSteps', { count: currentFrontOffset })}
                </Text>
              </Pressable>
            ) : null}

            {hasVisibleRunActivity({
              reasoning: detail.reasoning,
              steps: stepsWithIo.length === 0 ? stepsForPanel : [],
              stepNotes: detail.stepNotes,
            }) ? (
              <RunActivityPanel
                language={language}
                reasoningText={detail.reasoning ?? ''}
                steps={stepsWithIo.length === 0 ? stepsForPanel : []}
                stepNotes={detail.stepNotes}
                stepOffset={currentFrontOffset}
                runId={detail.id}
              />
            ) : null}

            {/* Expandable Step I/O Preview Rows */}
            {stepsWithIo.length > 0 ? (
              <View style={[styles.l1Rail, { borderLeftColor: theme.colors.border }]}>
                {stepsWithIo.map((step) => {
                  const open = Boolean(expandedStepIds[step.id]);
                  const label = step.label || step.title || step.name || 'Step';
                  return (
                    <View key={step.id} style={styles.stepIoItem}>
                      <Pressable
                        onPress={() => setExpandedStepIds((prev) => ({ ...prev, [step.id]: !prev[step.id] }))}
                        style={styles.stepIoHeader}
                      >
                        <Text
                          style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '500', flex: 1 }}
                          numberOfLines={1}
                        >
                          {label}
                        </Text>
                        <Reicon
                          name={open ? 'chevronDown' : 'chevronRight'}
                          color={theme.colors.muted}
                          size={12}
                          boxSize={14}
                        />
                      </Pressable>
                      {open ? (
                        <View style={styles.stepIoBody}>
                          {step.inputPreview ? (
                            <Text
                              style={[
                                styles.monoSnippet,
                                { color: theme.colors.textSecondary, backgroundColor: theme.colors.quiet },
                              ]}
                            >
                              {`${tMobile(language, 'mobile.runs.stepInput')}: ${step.inputPreview}`}
                            </Text>
                          ) : null}
                          {step.outputPreview ? (
                            <Text
                              style={[
                                styles.monoSnippet,
                                { color: theme.colors.textSecondary, backgroundColor: theme.colors.quiet },
                              ]}
                            >
                              {`${tMobile(language, 'mobile.runs.stepOutput')}: ${step.outputPreview}`}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* L1 Delegated Child Runs Rail (`runs.children`) */}
        {children.length > 0 ? (
          <View style={styles.section} testID="runDetail.childrenSection">
            <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.childRunsTitle', { count: children.length })}
            </Text>
            <View style={[styles.l1Rail, { borderLeftColor: theme.colors.border }]}>
              {children.map((child) => {
                const cTone = resolveRunStatusTone(child.status);
                const cDot =
                  cTone === 'success'
                    ? theme.colors.success
                    : cTone === 'danger'
                      ? theme.colors.danger
                      : cTone === 'warning'
                        ? theme.colors.warning
                        : cTone === 'live'
                          ? theme.colors.accent
                          : theme.colors.muted;
                const cDur = formatCompactRunDuration(child.durationMs);
                const cSummary = child.error || child.resultExcerpt;
                return (
                  <Pressable
                    key={child.id}
                    testID={`runDetail.child.${child.childRunId}`}
                    onPress={() => router.push(`/runs/${encodeURIComponent(child.childRunId)}` as Href)}
                    style={({ pressed }) => [
                      styles.childRow,
                      { backgroundColor: pressed ? theme.colors.quiet : 'transparent' },
                    ]}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                        <View style={[styles.statusDot, { backgroundColor: cDot }]} />
                        <Text
                          style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600', flexShrink: 1 }}
                          numberOfLines={1}
                        >
                          {child.targetName || child.target.id}
                        </Text>
                        <Text style={{ color: theme.colors.muted, fontSize: 12, fontVariant: ['tabular-nums'] }}>
                          {[formatMobileRunStatusLabel(child.status, language), cDur].filter(Boolean).join(' · ')}
                        </Text>
                      </View>
                      {cSummary ? (
                        <Text
                          style={{
                            color: child.error ? theme.colors.dangerFg : theme.colors.textSecondary,
                            fontSize: 12.5,
                            lineHeight: 17,
                          }}
                          numberOfLines={2}
                        >
                          {cSummary}
                        </Text>
                      ) : null}
                    </View>
                    <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Result Output */}
        {detail.text?.trim() ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.resultTitle')}
            </Text>
            <RichMessageContent text={detail.text} language={language} />
          </View>
        ) : null}

        {/* Workspace File Changes */}
        {turnChanges.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.changesTitle')}
            </Text>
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

        {/* Artifacts */}
        {artifacts.length > 0 ? (
          <View style={styles.section}>
            <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
              {tMobile(language, 'mobile.runs.artifactsTitle', { count: artifacts.length })}
            </Text>
            <View
              style={[
                styles.l2Card,
                { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border, padding: 0 },
              ]}
            >
              {artifacts.map((art, idx) => (
                <Pressable
                  key={art.id}
                  onPress={() => void handlePreviewArtifact(art)}
                  disabled={downloadingArtifactId === art.id}
                  style={[
                    styles.artifactRow,
                    {
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: theme.colors.border,
                    },
                  ]}
                >
                  <Reicon name="fileText" color={theme.colors.textSecondary} size={15} boxSize={18} />
                  <Text style={{ color: theme.colors.text, fontSize: 13.5, flex: 1 }} numberOfLines={1}>
                    {art.name}
                  </Text>
                  {downloadingArtifactId === art.id ? (
                    <ActivityIndicator size="small" color={theme.colors.accent} />
                  ) : (
                    <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
                  )}
                </Pressable>
              ))}
            </View>
          </View>
        ) : null}

        {/* Lazy Technical Details & Status Events */}
        <View style={[styles.section, styles.techSection, { borderTopColor: theme.colors.border }]}>
          <Pressable
            testID="runDetail.techToggle"
            onPress={() => setShowTechEvents((v) => !v)}
            style={styles.sectionHeaderRow}
          >
            <Text style={[styles.sectionTitle, { color: theme.colors.muted }]}>
              {detail.wrapUpNudges && detail.wrapUpNudges.length > 0
                ? `${tMobile(language, 'mobile.runs.technicalTitle')} · ${tMobile(language, 'mobile.runs.pacingAdvisory')}`
                : tMobile(language, 'mobile.runs.technicalTitle')}
            </Text>
            <Reicon
              name={showTechEvents ? 'chevronDown' : 'chevronRight'}
              color={theme.colors.muted}
              size={14}
              boxSize={16}
            />
          </Pressable>

          {showTechEvents ? (
            <View style={[styles.l1Rail, { borderLeftColor: theme.colors.border, gap: 8 }]}>
              <View style={styles.sectionHeaderRow}>
                <Text
                  style={{
                    color: theme.colors.textSecondary,
                    fontSize: 12,
                    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
                  }}
                  numberOfLines={1}
                >
                  {detail.id}
                </Text>
                <Pressable
                  onPress={() => {
                    void Clipboard.setStringAsync(detail.id).then(() => {
                      flashToast(tMobile(language, 'mobile.runs.copiedRunId'));
                    });
                  }}
                  hitSlop={6}
                >
                  <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.runs.copyRunId')}
                  </Text>
                </Pressable>
              </View>

              {detail.wrapUpNudges && detail.wrapUpNudges.length > 0 ? (
                <View style={{ gap: 4 }} testID="runDetail.pacingAdvisory">
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.runs.pacingAdvisory')}
                  </Text>
                  {detail.wrapUpNudges.map((nudge, idx) => {
                    const tierLabel =
                      nudge.tier === 'final'
                        ? tMobile(language, 'mobile.runs.pacingTierFinal')
                        : tMobile(language, 'mobile.runs.pacingTierSoft');
                    const elapsedLabel = formatCompactRunDuration(nudge.elapsedMs) || '0s';
                    return (
                      <Text
                        key={`${nudge.tier}-${nudge.rawWaves}-${idx}`}
                        style={{
                          color: theme.colors.textSecondary,
                          fontSize: 12,
                          lineHeight: 17,
                          fontVariant: ['tabular-nums'],
                        }}
                      >
                        {tMobile(language, 'mobile.runs.pacingAdvisoryEntry', {
                          tier: tierLabel,
                          effectiveWaves: nudge.effectiveWaves,
                          rawWaves: nudge.rawWaves,
                          effectiveCalls: nudge.effectiveCalls,
                          elapsed: elapsedLabel,
                        })}
                      </Text>
                    );
                  })}
                </View>
              ) : null}

              {loadingEvents ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                  {tMobile(language, 'mobile.runs.loadingEvents')}
                </Text>
              ) : events.length === 0 ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12.5 }}>
                  {tMobile(language, 'mobile.runs.noEvents')}
                </Text>
              ) : (
                events.slice(-40).map((ev) => (
                  <View key={`${ev.seq}-${ev.type}`} style={styles.eventRow}>
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                      #{ev.seq}
                    </Text>
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
                      {ev.type}
                    </Text>
                    <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
                      {formatCompactRunTime(ev.createdAt ?? ev.at, language)}
                    </Text>
                  </View>
                ))
              )}
            </View>
          ) : null}
        </View>
      </ScrollView>

      <UnifiedDiffModal
        visible={showDiffModal}
        loading={loadingDiff}
        detail={diffDetail}
        language={language}
        onUndo={allowUndoChanges ? handleUndoDiff : undefined}
        onClose={() => setShowDiffModal(false)}
      />

      <ArtifactPreviewModal payload={artifactPreview} language={language} onClose={() => setArtifactPreview(null)} />
    </>
  );
});

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
  },
  content: {
    paddingTop: 12,
    paddingBottom: 44,
    gap: 18,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 28,
  },
  identityBlock: {
    gap: 12,
  },
  identityRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  titleText: {
    fontSize: 17,
    fontWeight: '700',
    flexShrink: 1,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    flexShrink: 0,
  },
  metaSub: {
    fontSize: 12.5,
    lineHeight: 17,
    fontVariant: ['tabular-nums'],
  },
  actionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  neutralBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  l2Card: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 12,
  },
  l1Rail: {
    borderLeftWidth: 1.5,
    paddingLeft: 12,
    gap: 6,
  },
  section: {
    gap: 8,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  stepIoItem: {
    gap: 4,
    paddingVertical: 2,
  },
  stepIoHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 3,
  },
  stepIoBody: {
    gap: 6,
    paddingBottom: 4,
  },
  monoSnippet: {
    fontSize: 11.5,
    lineHeight: 16,
    padding: 8,
    borderRadius: 8,
    overflow: 'hidden',
    fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
  },
  childRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 7,
    paddingHorizontal: 6,
    borderRadius: 10,
  },
  artifactRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
  },
  techSection: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 14,
  },
  eventRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 2,
  },
});
