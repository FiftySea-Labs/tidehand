import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type Href, useRouter } from 'expo-router';
import { formatSemanticStepError } from '@tidehand/i18n';
import { useRemoteActions } from '../context/RemoteAppContext';
import type {
  MobileSubagentDiffPayload,
  MobileSubagentInspectPayload,
  MobileSubagentSheetItem,
} from '../features/bots/subagentStepMeta';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useModalStepBack } from '../features/navigation/useModalStepBack';
import { KeyboardAwareBottomSheet } from './KeyboardAwareBottomSheet';
import { Reicon } from './Reicon';

export function SubagentStepsList(props: {
  language: MobileLanguage;
  items: readonly MobileSubagentSheetItem[];
  onBeforeNavigate?: () => void;
  onSelectItem?: (item: MobileSubagentSheetItem) => void;
}) {
  const { theme } = useMobileTheme();
  const router = useRouter();
  const { cancelRun } = useRemoteActions();
  const [stoppingIds, setStoppingIds] = useState<Record<string, boolean>>({});

  async function handleStop(childRunId: string) {
    if (!childRunId || stoppingIds[childRunId]) return;
    setStoppingIds((prev) => ({ ...prev, [childRunId]: true }));
    try {
      await cancelRun(childRunId);
    } catch {
      // Child run may already have settled before the cancel RPC arrived.
    } finally {
      setStoppingIds((prev) => {
        const next = { ...prev };
        delete next[childRunId];
        return next;
      });
    }
  }

  return (
    <>
      {props.items.map((item, idx) => {
        const meta = item.subagent;
        const done = item.status === 'confirmed' || item.status === 'succeeded' || item.status === 'completed';
        const failed = item.status === 'failed' || item.status === 'error';
        const running = !done && !failed;
        const warn =
          Boolean(meta.waitingAttentionId) ||
          meta.worktreeState === 'conflict' ||
          meta.stepLimitReached ||
          meta.timedOut ||
          meta.deliveryCheckPassed === false;
        const dotColor = failed
          ? theme.colors.danger
          : warn
            ? theme.colors.warning
            : done
              ? theme.colors.success
              : theme.colors.accent;
        const parts: string[] = [];
        if (meta.mode === 'async') parts.push(tMobile(props.language, 'mobile.bots.subagent.background'));
        if (meta.readOnly) parts.push(tMobile(props.language, 'mobile.bots.subagent.readOnly'));
        if (meta.harnessKind) parts.push(meta.harnessKind);
        if (meta.modelId) parts.push(meta.modelId);
        if (meta.worktreeBranch) parts.push(`wt/${meta.worktreeBranch.replace(/^tidehand\//, '').slice(0, 18)}`);
        if (typeof meta.worktreeFilesChanged === 'number' && meta.worktreeFilesChanged > 0) {
          parts.push(`+${meta.worktreeInsertions ?? 0} -${meta.worktreeDeletions ?? 0}`);
        }
        if (meta.worktreeState === 'conflict') {
          parts.push(tMobile(props.language, 'mobile.bots.subagent.worktreeConflict'));
        } else if (meta.worktreeState === 'merged') {
          parts.push(tMobile(props.language, 'mobile.bots.subagent.worktreeMerged'));
        }
        if (typeof meta.stepsCount === 'number' && typeof meta.maxSteps === 'number' && meta.stepsCount > 0) {
          parts.push(
            tMobile(props.language, 'mobile.bots.subagent.stepsRatio', {
              steps: meta.stepsCount,
              max: meta.maxSteps,
            }),
          );
        }
        if (meta.waitingAttentionId) parts.push(tMobile(props.language, 'mobile.bots.subagent.waitingApproval'));
        if (meta.reworkAttempted) parts.push(tMobile(props.language, 'mobile.bots.subagent.reworked'));
        if (meta.deliveryCheckPassed === false)
          parts.push(tMobile(props.language, 'mobile.bots.subagent.deliveryFlagged'));
        if (meta.stepLimitReached) parts.push(tMobile(props.language, 'mobile.bots.subagent.partialBudget'));
        if (meta.timedOut) parts.push(tMobile(props.language, 'mobile.bots.subagent.timedOut'));
        const activity = meta.latestActivity || item.summary;

        return (
          <View
            key={item.id}
            style={[
              styles.row,
              idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : null,
            ]}
          >
            <View style={[styles.dot, { backgroundColor: dotColor }]} />
            <Pressable
              testID={`subagentRow.${meta.subagentId}`}
              accessibilityRole="button"
              onPress={() => {
                if (props.onSelectItem) {
                  props.onSelectItem(item);
                  return;
                }
                props.onBeforeNavigate?.();
                router.push(`/runs/${encodeURIComponent(meta.childRunId)}` as Href);
              }}
              style={styles.rowBody}
            >
              <View style={styles.rowTitleLine}>
                <Text style={[styles.roleText, { color: theme.colors.text }]} numberOfLines={1}>
                  {meta.role}
                </Text>
                <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={16} />
              </View>
              {parts.length > 0 ? (
                <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={2}>
                  {parts.join(' · ')}
                </Text>
              ) : null}
              {activity ? (
                <Text style={[styles.activityText, { color: theme.colors.muted }]} numberOfLines={2}>
                  {activity}
                </Text>
              ) : null}
              {item.error && !done ? (
                <Text style={[styles.errorText, { color: theme.colors.danger }]} numberOfLines={2}>
                  {formatSemanticStepError(item.error, item.errorDetail, props.language)}
                </Text>
              ) : null}
            </Pressable>
            {running && meta.childRunId ? (
              <Pressable
                onPress={() => void handleStop(meta.childRunId)}
                disabled={Boolean(stoppingIds[meta.childRunId])}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel={tMobile(props.language, 'mobile.bots.subagent.stop')}
                style={styles.stopBtn}
              >
                <Reicon name="x" color={theme.colors.dangerFg} size={14} boxSize={16} />
              </Pressable>
            ) : null}
          </View>
        );
      })}
    </>
  );
}

const MOBILE_TERMINAL = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted', 'completed']);
const MAX_MOBILE_TRANSIENT_ERRORS = 3;

export function SubagentStepsSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  items: readonly MobileSubagentSheetItem[];
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const {
    inspectSubagent,
    getSubagentDiff,
    mergeSubagentWorktree,
    cleanupSubagentWorktree,
    cancelRun,
    respondAttention,
  } = useRemoteActions();
  const [selected, setSelected] = useState<MobileSubagentSheetItem | null>(null);
  const [detail, setDetail] = useState<MobileSubagentInspectPayload | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<{ code?: string; retryable: boolean } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [decidingAttention, setDecidingAttention] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffPayload, setDiffPayload] = useState<MobileSubagentDiffPayload | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [mergeStrategy, setMergeStrategy] = useState<'squash' | 'merge'>('squash');
  const [discardArmed, setDiscardArmed] = useState(false);
  const [worktreeBusy, setWorktreeBusy] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const [worktreeOverrides, setWorktreeOverrides] = useState<
    Record<string, { state: string; conflictFiles?: string[] }>
  >({});

  useEffect(() => {
    if (!props.visible) {
      setSelected(null);
      setDetail(null);
      setDetailError(null);
      setDiffOpen(false);
      setDiffPayload(null);
      setMergeStrategy('squash');
      setDiscardArmed(false);
      setWorktreeError(null);
      setWorktreeOverrides({});
      return;
    }
    if (!selected) {
      setDetail(null);
      setDetailError(null);
      setDiffOpen(false);
      setDiffPayload(null);
      setMergeStrategy('squash');
      setDiscardArmed(false);
      setWorktreeError(null);
      return;
    }
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveErrors = 0;
    const childRunId = selected.subagent.childRunId;

    const load = async (initial: boolean) => {
      if (initial) {
        setLoadingDetail(true);
        setDetailError(null);
      }
      const res = await inspectSubagent(childRunId);
      if (cancelled) return;
      if (initial) setLoadingDetail(false);
      if (!res.ok) {
        consecutiveErrors += 1;
        if (!res.retryable || consecutiveErrors >= MAX_MOBILE_TRANSIENT_ERRORS) {
          setDetailError({ code: res.code, retryable: res.retryable });
          return;
        }
        pollTimer = setTimeout(() => void load(false), Math.min(5_000, 1_500 * consecutiveErrors));
        return;
      }
      consecutiveErrors = 0;
      setDetailError(null);
      setDetail(res.data);
      const st = res.data.run?.status ?? res.data.execution?.status;
      if (!st || !MOBILE_TERMINAL.has(st)) {
        pollTimer = setTimeout(() => void load(false), 1_500);
      }
    };
    void load(true);
    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [inspectSubagent, props.visible, retryNonce, selected]);

  async function handleAttentionDecision(attentionId: string, decision: 'allow' | 'deny') {
    if (decidingAttention) return;
    setDecidingAttention(true);
    try {
      await respondAttention(attentionId, decision);
      setRetryNonce((n) => n + 1);
    } catch {
      // Allow user to retry or open full run view.
    } finally {
      setDecidingAttention(false);
    }
  }

  async function handleToggleDiff() {
    if (!selected) return;
    if (diffOpen) {
      setDiffOpen(false);
      return;
    }
    setDiffOpen(true);
    if (diffPayload && diffPayload.childRunId === selected.subagent.childRunId) return;
    setLoadingDiff(true);
    setWorktreeError(null);
    try {
      const res = await getSubagentDiff({
        childRunId: selected.subagent.childRunId,
        subagentId: selected.subagent.subagentId,
      });
      setDiffPayload(res);
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setWorktreeError(
        code
          ? formatSemanticStepError(code, undefined, props.language)
          : tMobile(props.language, 'mobile.bots.subagent.worktreeActionFailed'),
      );
    } finally {
      setLoadingDiff(false);
    }
  }

  async function handleMergeWorktree() {
    if (!selected || worktreeBusy) return;
    setDiscardArmed(false);
    setWorktreeBusy(true);
    setWorktreeError(null);
    try {
      const res = await mergeSubagentWorktree({
        childRunId: selected.subagent.childRunId,
        subagentId: selected.subagent.subagentId,
        strategy: mergeStrategy,
      });
      setDetail((prev) =>
        prev?.execution ? { ...prev, execution: { ...prev.execution, worktree: res.worktree } } : prev,
      );
      setWorktreeOverrides((prev) => {
        const next = {
          ...prev,
          [selected.subagent.subagentId]: {
            state: res.worktree.state,
            conflictFiles: res.worktree.conflictFiles,
          },
        };
        for (const sib of res.siblings ?? []) {
          next[sib.subagentId] = {
            state: sib.state,
            conflictFiles: sib.conflictFiles,
          };
        }
        return next;
      });
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setWorktreeError(
        code
          ? formatSemanticStepError(code, undefined, props.language)
          : tMobile(props.language, 'mobile.bots.subagent.worktreeActionFailed'),
      );
    } finally {
      setWorktreeBusy(false);
    }
  }

  async function handleCleanupWorktree(mode: 'retain_branch' | 'discard') {
    if (!selected || worktreeBusy) return;
    setDiscardArmed(false);
    setWorktreeBusy(true);
    setWorktreeError(null);
    try {
      const res = await cleanupSubagentWorktree({
        childRunId: selected.subagent.childRunId,
        subagentId: selected.subagent.subagentId,
        mode,
        ...(mode === 'discard' ? { force: true } : {}),
      });
      setDetail((prev) =>
        prev?.execution ? { ...prev, execution: { ...prev.execution, worktree: res.worktree } } : prev,
      );
      setWorktreeOverrides((prev) => ({
        ...prev,
        [selected.subagent.subagentId]: {
          state: res.worktree.state,
          conflictFiles: res.worktree.conflictFiles,
        },
      }));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setWorktreeError(
        code
          ? formatSemanticStepError(code, undefined, props.language)
          : tMobile(props.language, 'mobile.bots.subagent.worktreeActionFailed'),
      );
    } finally {
      setWorktreeBusy(false);
    }
  }

  const displayItems = props.items.map((item) => {
    const ov = worktreeOverrides[item.subagent.subagentId];
    if (!ov) return item;
    return {
      ...item,
      subagent: {
        ...item.subagent,
        worktreeState: ov.state,
        worktreeCanCleanMerge: ov.state !== 'conflict',
        ...(ov.conflictFiles
          ? { worktreeConflictCount: ov.conflictFiles.length, worktreeConflictFiles: ov.conflictFiles }
          : {}),
      },
    };
  });

  const activeStatus = detail?.run?.status ?? detail?.execution?.status ?? selected?.status ?? 'running';
  const activeRunning = !MOBILE_TERMINAL.has(activeStatus);
  const selectedMetaParts: string[] = [];
  if (selected) {
    const harness = detail?.execution?.harnessKind || selected.subagent.harnessKind;
    const model = detail?.execution?.modelId || detail?.run?.actualModel?.modelId || selected.subagent.modelId;
    if (harness) selectedMetaParts.push(harness);
    if (model) selectedMetaParts.push(model);
    if (detail?.execution?.readOnly || selected.subagent.readOnly) {
      selectedMetaParts.push(tMobile(props.language, 'mobile.bots.subagent.readOnly'));
    }
    if (
      typeof selected.subagent.stepsCount === 'number' &&
      typeof selected.subagent.maxSteps === 'number' &&
      selected.subagent.stepsCount > 0
    ) {
      selectedMetaParts.push(
        tMobile(props.language, 'mobile.bots.subagent.stepsRatio', {
          steps: selected.subagent.stepsCount,
          max: selected.subagent.maxSteps,
        }),
      );
    }
  }

  const handleSubagentRequestClose = useModalStepBack({
    canStepBack: Boolean(selected),
    onStepBack: () => setSelected(null),
    onClose: props.onClose,
  });

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onRequestClose={handleSubagentRequestClose}
      maxHeightRatio={0.74}
      maxWidth={560}
      testID="subagentStepsSheet"
    >
      <View style={[styles.sheetBody, { paddingBottom: Math.max(20, insets.bottom + 12) }]}>
        <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
        <View style={styles.header}>
          {selected ? (
            <Pressable
              onPress={() => setSelected(null)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(props.language, 'mobile.bots.subagent.back')}
              style={styles.backBtn}
            >
              <Reicon name="chevronLeft" color={theme.colors.muted} size={15} boxSize={18} />
              <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
                {selected.subagent.role}
              </Text>
            </Pressable>
          ) : (
            <Text style={[styles.title, { color: theme.colors.text }]}>
              {tMobile(props.language, 'mobile.bots.subagent.sheetTitle')}
            </Text>
          )}
          <View style={styles.headerRight}>
            {selected ? (
              <Pressable
                onPress={() => {
                  const targetRunId = selected.subagent.childRunId;
                  props.onClose();
                  router.push(`/runs/${encodeURIComponent(targetRunId)}` as Href);
                }}
                hitSlop={8}
                accessibilityRole="button"
                style={styles.linkBtn}
              >
                <Text style={[styles.linkText, { color: theme.colors.muted }]}>
                  {tMobile(props.language, 'mobile.bots.subagent.openFullRun')}
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              onPress={props.onClose}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(props.language, 'common.action.close')}
            >
              <Reicon name="x" color={theme.colors.muted} size={16} boxSize={20} />
            </Pressable>
          </View>
        </View>
        <ScrollView style={styles.list} showsVerticalScrollIndicator={false}>
          {selected ? (
            <View style={styles.detailWrap}>
              {selectedMetaParts.length > 0 ? (
                <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={2}>
                  {selectedMetaParts.join(' · ')}
                </Text>
              ) : null}
              {loadingDetail && !detail && !detailError ? (
                <Text style={[styles.metaText, { color: theme.colors.muted }]}>
                  {tMobile(props.language, 'mobile.bots.subagent.loading')}
                </Text>
              ) : (
                <>
                  {detailError ? (
                    <View style={[styles.errorNoticeBlock, { borderLeftColor: theme.colors.warning }]}>
                      <Text style={[styles.activityText, { color: theme.colors.text }]}>
                        {tMobile(props.language, 'mobile.bots.subagent.loadFailed')}
                        {detailError.code ? ` · ${detailError.code}` : ''}
                      </Text>
                      {detailError.retryable ? (
                        <Pressable onPress={() => setRetryNonce((n) => n + 1)} hitSlop={8}>
                          <Text style={[styles.linkText, { color: theme.colors.accent }]}>
                            {tMobile(props.language, 'mobile.bots.subagent.retry')}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  ) : null}
                  {detail?.pendingAttention ? (
                    <View
                      style={[
                        styles.attentionCard,
                        { backgroundColor: theme.colors.surfaceL3, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={[styles.roleText, { color: theme.colors.text }]}>
                        {detail.pendingAttention.title ||
                          tMobile(props.language, 'mobile.bots.subagent.waitingApproval')}
                      </Text>
                      {detail.pendingAttention.summary ? (
                        <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={3}>
                          {detail.pendingAttention.summary}
                        </Text>
                      ) : null}
                      <View style={styles.attentionActions}>
                        <Pressable
                          disabled={decidingAttention}
                          onPress={() => void handleAttentionDecision(detail.pendingAttention!.id, 'allow')}
                          accessibilityRole="button"
                          style={[styles.attentionPrimaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                        >
                          <Text style={[styles.attentionPrimaryText, { color: theme.colors.onCtaNeutral }]}>
                            {tMobile(props.language, 'mobile.bots.subagent.allow')}
                          </Text>
                        </Pressable>
                        <Pressable
                          disabled={decidingAttention}
                          onPress={() => void handleAttentionDecision(detail.pendingAttention!.id, 'deny')}
                          accessibilityRole="button"
                          style={[styles.attentionSecondaryBtn, { borderColor: theme.colors.border }]}
                        >
                          <Text style={[styles.linkText, { color: theme.colors.text }]}>
                            {tMobile(props.language, 'mobile.bots.subagent.deny')}
                          </Text>
                        </Pressable>
                      </View>
                    </View>
                  ) : null}
                  {detail?.execution?.worktree && detail.execution.worktree.state !== 'cleaned_empty' ? (
                    <View
                      style={[
                        styles.worktreeCard,
                        { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
                      ]}
                    >
                      <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                        {tMobile(props.language, 'mobile.bots.subagent.worktreeHeading')}
                      </Text>
                      <Text style={[styles.metaText, { color: theme.colors.text }]} numberOfLines={2}>
                        {`wt/${detail.execution.worktree.branch.replace(/^tidehand\//, '')} · +${detail.execution.worktree.insertions} -${detail.execution.worktree.deletions} · ${
                          detail.execution.worktree.state === 'merged'
                            ? tMobile(props.language, 'mobile.bots.subagent.worktreeMerged')
                            : detail.execution.worktree.state === 'conflict'
                              ? tMobile(props.language, 'mobile.bots.subagent.worktreeConflict')
                              : detail.execution.worktree.state === 'retained'
                                ? tMobile(props.language, 'mobile.bots.subagent.worktreeRetained')
                                : detail.execution.worktree.state === 'discarded'
                                  ? tMobile(props.language, 'mobile.bots.subagent.worktreeDiscarded')
                                  : tMobile(props.language, 'mobile.bots.subagent.worktreeReady')
                        }`}
                      </Text>
                      {detail.execution.worktree.state === 'conflict' &&
                      (detail.execution.worktree.conflictFiles?.length ?? 0) > 0 ? (
                        <Text
                          style={[
                            styles.receiptText,
                            { color: theme.colors.warning, borderLeftColor: theme.colors.warning },
                          ]}
                        >
                          {detail.execution.worktree.conflictFiles!.join(', ')}
                        </Text>
                      ) : null}
                      {worktreeError ? (
                        <Text style={[styles.errorText, { color: theme.colors.danger }]}>{worktreeError}</Text>
                      ) : null}
                      {detail.execution.worktree.state === 'ready_to_merge' ||
                      detail.execution.worktree.state === 'retained' ? (
                        <View style={styles.strategyRow}>
                          <Pressable
                            testID="subagentWorktree.strategySquash"
                            disabled={worktreeBusy}
                            onPress={() => setMergeStrategy('squash')}
                            accessibilityRole="button"
                            style={[
                              styles.strategyChip,
                              {
                                borderColor: mergeStrategy === 'squash' ? theme.colors.text : theme.colors.border,
                                backgroundColor: mergeStrategy === 'squash' ? theme.colors.surface : 'transparent',
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.metaText,
                                {
                                  color: mergeStrategy === 'squash' ? theme.colors.text : theme.colors.muted,
                                  fontWeight: mergeStrategy === 'squash' ? '600' : '400',
                                },
                              ]}
                            >
                              {tMobile(props.language, 'mobile.bots.subagent.worktreeStrategySquash')}
                            </Text>
                          </Pressable>
                          <Pressable
                            testID="subagentWorktree.strategyMerge"
                            disabled={worktreeBusy}
                            onPress={() => setMergeStrategy('merge')}
                            accessibilityRole="button"
                            style={[
                              styles.strategyChip,
                              {
                                borderColor: mergeStrategy === 'merge' ? theme.colors.text : theme.colors.border,
                                backgroundColor: mergeStrategy === 'merge' ? theme.colors.surface : 'transparent',
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.metaText,
                                {
                                  color: mergeStrategy === 'merge' ? theme.colors.text : theme.colors.muted,
                                  fontWeight: mergeStrategy === 'merge' ? '600' : '400',
                                },
                              ]}
                            >
                              {tMobile(props.language, 'mobile.bots.subagent.worktreeStrategyMerge')}
                            </Text>
                          </Pressable>
                        </View>
                      ) : null}
                      <View style={styles.attentionActions}>
                        {detail.execution.worktree.state === 'ready_to_merge' ||
                        detail.execution.worktree.state === 'retained' ? (
                          <Pressable
                            testID="subagentWorktree.mergeBtn"
                            disabled={worktreeBusy}
                            onPress={() => void handleMergeWorktree()}
                            accessibilityRole="button"
                            style={[styles.attentionPrimaryBtn, { backgroundColor: theme.colors.ctaNeutral }]}
                          >
                            <Text style={[styles.attentionPrimaryText, { color: theme.colors.onCtaNeutral }]}>
                              {worktreeBusy
                                ? tMobile(props.language, 'mobile.bots.subagent.worktreeMerging')
                                : tMobile(props.language, 'mobile.bots.subagent.worktreeMerge')}
                            </Text>
                          </Pressable>
                        ) : null}
                        {detail.execution.worktree.state !== 'discarded' ? (
                          <Pressable
                            testID="subagentWorktree.diffBtn"
                            onPress={() => void handleToggleDiff()}
                            accessibilityRole="button"
                            style={[styles.attentionSecondaryBtn, { borderColor: theme.colors.border }]}
                          >
                            <Text style={[styles.linkText, { color: theme.colors.text }]}>
                              {diffOpen
                                ? tMobile(props.language, 'mobile.bots.subagent.worktreeHideDiff')
                                : tMobile(props.language, 'mobile.bots.subagent.worktreeViewDiff')}
                            </Text>
                          </Pressable>
                        ) : null}
                        {detail.execution.worktree.state === 'ready_to_merge' ||
                        detail.execution.worktree.state === 'conflict' ? (
                          <Pressable
                            disabled={worktreeBusy}
                            onPress={() => void handleCleanupWorktree('retain_branch')}
                            accessibilityRole="button"
                            style={styles.linkBtn}
                          >
                            <Text style={[styles.linkText, { color: theme.colors.muted }]}>
                              {tMobile(props.language, 'mobile.bots.subagent.worktreeKeepBranch')}
                            </Text>
                          </Pressable>
                        ) : null}
                        {detail.execution.worktree.state === 'ready_to_merge' ||
                        detail.execution.worktree.state === 'conflict' ||
                        detail.execution.worktree.state === 'retained' ? (
                          discardArmed ? (
                            <>
                              <Pressable
                                testID="subagentWorktree.confirmDiscardBtn"
                                disabled={worktreeBusy}
                                onPress={() => void handleCleanupWorktree('discard')}
                                accessibilityRole="button"
                                style={[styles.attentionSecondaryBtn, { borderColor: theme.colors.dangerBorderSoft }]}
                              >
                                <Text style={[styles.linkText, { color: theme.colors.dangerFg }]}>
                                  {tMobile(props.language, 'mobile.bots.subagent.worktreeConfirmDiscard')}
                                </Text>
                              </Pressable>
                              <Pressable
                                disabled={worktreeBusy}
                                onPress={() => setDiscardArmed(false)}
                                accessibilityRole="button"
                                style={styles.linkBtn}
                              >
                                <Text style={[styles.linkText, { color: theme.colors.muted }]}>
                                  {tMobile(props.language, 'mobile.bots.subagent.worktreeCancelDiscard')}
                                </Text>
                              </Pressable>
                            </>
                          ) : (
                            <Pressable
                              testID="subagentWorktree.discardBtn"
                              disabled={worktreeBusy}
                              onPress={() => setDiscardArmed(true)}
                              accessibilityRole="button"
                              style={styles.linkBtn}
                            >
                              <Text style={[styles.linkText, { color: theme.colors.dangerFg }]}>
                                {tMobile(props.language, 'mobile.bots.subagent.worktreeDiscard')}
                              </Text>
                            </Pressable>
                          )
                        ) : null}
                      </View>
                      {diffOpen ? (
                        <View
                          style={[
                            styles.diffPreviewBox,
                            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
                          ]}
                        >
                          <Text style={[styles.diffCodeText, { color: theme.colors.text }]} numberOfLines={24}>
                            {loadingDiff
                              ? tMobile(props.language, 'mobile.bots.subagent.loading')
                              : diffPayload?.diff?.trim() || '—'}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                  {detail?.execution?.deliveryCheck ? (
                    <Text
                      style={[
                        styles.receiptText,
                        {
                          color: detail.execution.deliveryCheck.passed ? theme.colors.muted : theme.colors.warning,
                          borderLeftColor: detail.execution.deliveryCheck.passed
                            ? theme.colors.border
                            : theme.colors.warning,
                        },
                      ]}
                    >
                      {detail.execution.deliveryCheck.passed
                        ? tMobile(props.language, 'mobile.bots.subagent.deliveryPassed')
                        : detail.execution.deliveryCheck.summaryLine}
                    </Text>
                  ) : null}
                  {activeRunning ? (
                    <Pressable
                      onPress={() => void cancelRun(selected.subagent.childRunId).catch(() => {})}
                      style={styles.detailStopBtn}
                    >
                      <Text style={[styles.errorText, { color: theme.colors.dangerFg }]}>
                        {tMobile(props.language, 'mobile.bots.subagent.stop')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {(detail?.run?.steps?.length ?? 0) > 0 ? (
                    <View style={styles.sectionBlock}>
                      <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                        {tMobile(props.language, 'mobile.bots.subagent.stepsHeading')}
                      </Text>
                      {detail!.run!.steps.map((step) => (
                        <View key={step.id} style={styles.detailStepRow}>
                          <Text style={[styles.activityText, { color: theme.colors.text }]} numberOfLines={2}>
                            {step.label || step.name}
                          </Text>
                          {step.summary ? (
                            <Text style={[styles.metaText, { color: theme.colors.muted }]} numberOfLines={2}>
                              {step.summary}
                            </Text>
                          ) : null}
                        </View>
                      ))}
                    </View>
                  ) : null}
                  {detail?.run?.text?.trim() || detail?.execution?.resultExcerpt ? (
                    <View style={styles.sectionBlock}>
                      <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
                        {tMobile(props.language, 'mobile.bots.subagent.outputHeading')}
                      </Text>
                      <Text style={[styles.activityText, { color: theme.colors.text }]}>
                        {detail?.run?.text?.trim() || detail?.execution?.resultExcerpt}
                      </Text>
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : (
            <SubagentStepsList
              language={props.language}
              items={displayItems}
              onBeforeNavigate={props.onClose}
              onSelectItem={(item) => setSelected(item)}
            />
          )}
        </ScrollView>
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetBody: {
    paddingHorizontal: 18,
    paddingTop: 10,
  },
  grabber: {
    width: 34,
    height: 4,
    borderRadius: 999,
    alignSelf: 'center',
    marginBottom: 12,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  list: {
    flexGrow: 0,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 11,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginTop: 6,
  },
  rowBody: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  roleText: {
    fontSize: 14,
    fontWeight: '600',
    flex: 1,
  },
  metaText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  activityText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  errorText: {
    fontSize: 12,
    lineHeight: 17,
  },
  stopBtn: {
    paddingTop: 2,
    paddingLeft: 4,
  },
  backBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    flex: 1,
    marginRight: 8,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  linkBtn: {
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  linkText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  detailWrap: {
    gap: 12,
    paddingVertical: 4,
  },
  receiptText: {
    fontSize: 12.5,
    lineHeight: 18,
    borderLeftWidth: 2,
    paddingLeft: 8,
  },
  detailStopBtn: {
    alignSelf: 'flex-start',
    paddingVertical: 2,
  },
  sectionBlock: {
    gap: 6,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  detailStepRow: {
    gap: 2,
    paddingVertical: 3,
  },
  errorNoticeBlock: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    gap: 6,
  },
  attentionCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 20,
    padding: 14,
    gap: 8,
  },
  attentionActions: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 2,
  },
  attentionPrimaryBtn: {
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  attentionPrimaryText: {
    fontSize: 13,
    fontWeight: '600',
  },
  attentionSecondaryBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  worktreeCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
    gap: 8,
  },
  strategyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  strategyChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  diffPreviewBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    padding: 10,
  },
  diffCodeText: {
    fontSize: 11,
    lineHeight: 16,
    fontFamily: 'Courier',
  },
});
