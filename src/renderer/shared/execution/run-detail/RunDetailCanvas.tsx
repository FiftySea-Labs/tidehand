import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import type { HostErrorDetails } from '@tidehand/i18n';
import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, Show } from 'solid-js';
import type { RunLogsResponse } from '../../../../shared/diagnostics';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { AttachmentMeta, ChildRunSummary, ObjectRef, Run, TurnChangeSetSummary } from '../../../../shared/host';
import {
  activeRunStatuses,
  createHostAction,
  createHostQuery,
  HostFailure,
  invoke,
  refreshHostViews,
  requestId,
} from '../../../app/host';
import { go, href } from '../../../app/navigation';
import { useRemoteContext } from '../../../app/remote-context';
import type { Bot } from '../../../features/bots/live-types';
import type { Flow } from '../../../features/flows/live-types';
import { upgradeExecutorToTrusted } from '../../../features/operations/upgrade-executor-trusted';
import { formatCompactTokens } from '../../../features/usage/usage-format';
import { useI18n } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Status, timestamp } from '../../../ui/live';
import { toast } from '../../../ui/toast';
import { EntityAvatar } from '../../avatar/EntityAvatar';
import { runToAvatarSnapshot } from '../../avatar/live-state';
import type { A2uiUserAction, MessageCardActionMeta } from '../a2ui';
import type { ArtifactPreviewTarget } from '../AttachmentPreviewModal';
import { InlineAttentionCard } from '../InlineAttentionCard';
import { createSingleDocumentNavAdapter } from '../conversation-nav-adapter';
import { createConversationNavGuide } from '../createConversationNavGuide';
import { ReplyReadingCapsule } from '../ReplyReadingCapsule';
import { RunAuditDrawer } from './RunAuditDrawer';
import { RunDetailActionBar } from './RunDetailActionBar';
import { RunDetailModals } from './RunDetailModals';
import { RunDetailResultStage, type RunArtifactRow, type RunHandoffLink } from './RunDetailResultStage';
import { RunExecutionTimeline, type ToolReceiptRecord } from './RunExecutionTimeline';
import { RunFailureDiagnosis } from './RunFailureDiagnosis';
import {
  dispatchRunA2uiAction,
  exportRunMarkdownReport,
  resolveRunAvatarLiveState,
  type DispatchedRunA2uiReceipt,
} from './run-detail-actions';
import {
  buildFailureDiagnosisPrompt,
  findFailedStepAnchor,
  formatCompactDuration,
  formatModelCompact,
  formatRunTriggerLabel,
  getRunTotalTokens,
  isFailedRunStatus,
  resolveRunRetryStrategy,
} from './run-detail-utils';
import '../execution.css';
import './run-detail.css';

type Artifact = RunArtifactRow;
type HandoffLink = RunHandoffLink;

/**
 * Single-source-of-truth Editorial Run Detail canvas shared by standalone DesktopRuns
 * and embedded FlowRunViewport. Adapts section ordering and default disclosure states
 * across Succeeded, Failed, and Active/Waiting runs while keeping technical telemetry
 * and low-level logs calmly tucked into a collapsible bottom audit drawer.
 */
export function RunDetailCanvas(props: {
  run: Run;
  mode: 'standalone' | 'embedded';
  executorName: string;
  bot?: Bot;
  flow?: Flow;
  targetNamesById?: ReadonlyMap<string, string>;
  onSelectRun?: (runId: string) => void;
  onRerun?: (run: Run) => void;
  onHandoff?: (run: Run) => void;
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
  onNotice?: (text: string) => void;
  scrollStage?: HTMLElement;
  scrollContainer?: HTMLElement;
}) {
  const { t, language, formatError } = useI18n();
  const remote = useRemoteContext();
  const action = createHostAction();

  const [copied, setCopied] = createSignal(false);
  const [moreOpen, setMoreOpen] = createSignal(false);
  const [diagBundleOpen, setDiagBundleOpen] = createSignal(false);
  const [diagnoseModalOpen, setDiagnoseModalOpen] = createSignal(false);
  const [handoffModalOpen, setHandoffModalOpen] = createSignal(false);
  const [timelineOverride, setTimelineOverride] = createSignal<boolean | undefined>(undefined);
  const [auditOpen, setAuditOpen] = createSignal(false);
  const [logFilter, setLogFilter] = createSignal<'all' | 'errors'>('all');
  const [focusAnchor, setFocusAnchor] = createSignal<{ key: string; nonce: number }>();
  const [confirmUpgradeBlocked, setConfirmUpgradeBlocked] = createSignal<{
    executor: ObjectRef;
    executorName: string;
    canRetry: boolean;
  }>();
  const [dispatchedA2ui, setDispatchedA2ui] = createSignal<DispatchedRunA2uiReceipt>();
  const activeDispatchedA2ui = () => {
    const d = dispatchedA2ui();
    return d && d.runId === props.run.id ? d : undefined;
  };
  const [previewArtifact, setPreviewArtifact] = createSignal<ArtifactPreviewTarget>();
  const [previewAttachment, setPreviewAttachment] = createSignal<AttachmentMeta>();
  const [inspectDiff, setInspectDiff] = createSignal<{ changeSet: TurnChangeSetSummary; initialFile?: string }>();
  const [resultEl, setResultEl] = createSignal<HTMLDivElement>();

  let moreMenuRef: HTMLDivElement | undefined;
  let auditAnchorRef: HTMLDivElement | undefined;

  function emitNotice(text: string) {
    if (props.onNotice) {
      props.onNotice(text);
      return;
    }
    toast.success(text);
  }

  const runId = createMemo(() => props.run.id);

  // Reset per-run UI disclosure state only when switching to a different run, not on streaming deltas.
  createEffect(runId, (nextRunId, prevRunId) => {
    if (nextRunId === prevRunId) return;
    action.clearError();
    setCopied(false);
    setMoreOpen(false);
    setTimelineOverride(undefined);
    setAuditOpen(false);
    setLogFilter('all');
    setFocusAnchor(undefined);
  });

  // Close overflow menu on outside pointerdown or Escape.
  createEffect(
    () => moreOpen(),
    (open) => {
      if (!open) return;
      const onPointerDown = (event: PointerEvent) => {
        if (moreMenuRef && !moreMenuRef.contains(event.target as Node)) setMoreOpen(false);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') setMoreOpen(false);
      };
      window.addEventListener('pointerdown', onPointerDown);
      window.addEventListener('keydown', onKeyDown);
      return () => {
        window.removeEventListener('pointerdown', onPointerDown);
        window.removeEventListener('keydown', onKeyDown);
      };
    },
  );

  const isActive = createMemo(() => activeRunStatuses.has(props.run.status));
  const isFailed = () => isFailedRunStatus(props.run.status);
  const isFlowRun = () => props.run.request.executor.kind === 'flow';
  const executorId = () => props.run.request.executor.id;

  const readingGuide = createConversationNavGuide({
    sessionKey: runId,
    turns: () => [],
    refreshKey: () => `${isActive() ? '1' : `0:${props.run.text?.length ?? 0}`}:${resultEl() ? '1' : '0'}`,
    adapter: createSingleDocumentNavAdapter({
      getElement: () => (isActive() ? null : resultEl()),
      getDocumentId: runId,
    }),
  });

  createEffect(
    () => ({ stage: props.scrollStage, scroller: props.scrollContainer }),
    ({ stage, scroller }) => {
      readingGuide.bindStage(stage);
      readingGuide.bindScroller(scroller);
    },
  );

  const defVersion = () =>
    typeof props.run.result?.definitionVersion === 'number' ? props.run.result.definitionVersion : props.flow?.version;

  const historicalDef = createHostQuery<Flow>('flows.version', () =>
    isFlowRun() && props.flow && defVersion() !== undefined && defVersion() !== props.flow.version
      ? { flowId: props.flow.id, version: defVersion() }
      : undefined,
  );

  const artifacts = createHostQuery<Artifact[]>('artifacts.list', () => ({ runId: runId() }), true);
  const receipts = createHostQuery<ToolReceiptRecord[]>(
    'tools.receipts',
    () => (remote.isRemote() ? undefined : { runId: runId() }),
    true,
  );
  const childRuns = createHostQuery<ChildRunSummary[]>('runs.children', () => ({ runId: runId() }), true);
  const runLogs = createHostQuery<RunLogsResponse>(
    'diagnostics.queryRunLogs',
    () => (remote.isRemote() ? undefined : { runId: runId(), limit: 100 }),
    true,
  );

  const runChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () => {
      if (isActive()) return undefined;
      if (isFlowRun() && (props.flow?.allowWorkspaceWrite || typeof props.run.result?.changeSetId === 'string')) {
        return { flowId: executorId(), runId: runId() };
      }
      if (!isFlowRun() && props.run.request.target.sessionId && typeof props.run.result?.changeSetId === 'string') {
        return { botId: executorId(), sessionId: props.run.request.target.sessionId };
      }
      return undefined;
    },
    true,
  );

  const matchingChanges = createMemo(() => (runChanges.data() ?? []).filter((cs) => cs.runId === runId()));

  const declaredSteps = () => (isFlowRun() ? (historicalDef.data() ?? props.flow)?.steps : undefined);
  const stepResults = () => props.run.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;
  const uiBlocks = () => props.run.uiBlocks ?? [];

  const resultAttachments = (): AttachmentMeta[] => {
    const raw = props.run.result?.attachments;
    return Array.isArray(raw) ? (raw as AttachmentMeta[]) : [];
  };

  const handoffLinks = (): HandoffLink[] => {
    const raw = props.run.result?.handoffs;
    return Array.isArray(raw) ? (raw as HandoffLink[]) : [];
  };

  const browserAuthRequired = () => {
    const raw = props.run.result?.browserAuthRequired;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.profileKey !== 'string' || typeof rec.profileName !== 'string') return undefined;
    return {
      profileKey: rec.profileKey,
      profileName: rec.profileName,
      url: typeof rec.url === 'string' ? rec.url : undefined,
      domain: typeof rec.domain === 'string' ? rec.domain : undefined,
    };
  };

  const unattendedBlocked = () => {
    const raw = props.run.result?.unattendedBlocked;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.toolName !== 'string') return undefined;
    const rawExec = rec.executor;
    const executor =
      rawExec &&
      typeof rawExec === 'object' &&
      !Array.isArray(rawExec) &&
      ((rawExec as Record<string, unknown>).kind === 'bot' || (rawExec as Record<string, unknown>).kind === 'flow') &&
      typeof (rawExec as Record<string, unknown>).id === 'string'
        ? ({
            kind: (rawExec as Record<string, unknown>).kind as 'bot' | 'flow',
            id: (rawExec as Record<string, unknown>).id as string,
          } satisfies ObjectRef)
        : undefined;
    return {
      toolName: rec.toolName,
      reason: typeof rec.reason === 'string' ? rec.reason : '',
      domain: typeof rec.domain === 'string' ? rec.domain : undefined,
      profileKey: typeof rec.profileKey === 'string' ? rec.profileKey : undefined,
      profileName: typeof rec.profileName === 'string' ? rec.profileName : undefined,
      executor,
      executorName:
        typeof rec.executorName === 'string' && rec.executorName.trim() ? rec.executorName.trim() : undefined,
      canUpgradeToTrusted: typeof rec.canUpgradeToTrusted === 'boolean' ? rec.canUpgradeToTrusted : undefined,
    };
  };

  function handleOpenBrowserForSignIn(profileKey: string, profileName: string, url?: string) {
    void action.execute(
      () => invoke('browser.openWindow', { profileKey, ...(url ? { url } : {}) }),
      () => emitNotice(t('desktop.operations.openedBrowserProfileNotice', { profile: profileName })),
    );
  }

  async function runScheduleRetry(targetScheduleId: string): Promise<string | undefined> {
    const list = await invoke<{ rules?: Array<{ id: string; version: number }> }>('schedules.list', {});
    const rule = list?.rules?.find((r) => r.id === targetScheduleId);
    if (!rule) throw new HostFailure('SCHEDULE_NOT_FOUND');
    const retried = await invoke<{ runId?: string; id?: string }>('schedules.runNow', {
      id: rule.id,
      expectedVersion: rule.version,
      requestId: requestId(),
    });
    return retried?.runId ?? retried?.id;
  }

  function handleConfirmUpgradeBlockedExecutor() {
    const target = confirmUpgradeBlocked();
    if (!target || action.pending()) return;
    setConfirmUpgradeBlocked(undefined);
    const strategy = target.canRetry ? retryStrategy() : undefined;
    void action.execute(
      async () => {
        await upgradeExecutorToTrusted(target.executor, { isRemote: remote.isRemote() });
        if (!strategy || strategy.kind === 'custom') return undefined;
        if (strategy.kind === 'schedule') {
          return runScheduleRetry(strategy.scheduleId);
        }
        if (strategy.kind === 'flow') {
          const retried = await invoke<{ runId?: string }>('flows.rerun', { runId: props.run.id });
          return retried?.runId;
        }
        const retried = await invoke<{ runId?: string }>('conversations.retry', {
          botId: strategy.botId,
          runId: props.run.id,
          requestId: requestId(),
        });
        return retried?.runId;
      },
      (newRunId) => {
        refreshHostViews();
        emitNotice(t('desktop.operations.switchedExecutorToTrustedNotice', { name: target.executorName }));
        if (newRunId) {
          if (props.onSelectRun) props.onSelectRun(newRunId);
          else go(`runs/${newRunId}`);
        } else if (strategy?.kind === 'custom') {
          props.onRerun?.(props.run);
        }
      },
    );
  }

  const failedStepAnchor = createMemo(() =>
    isFailed() ? findFailedStepAnchor(props.run, declaredSteps(), stepResults()) : undefined,
  );

  const logsList = () => runLogs.data()?.records ?? [];
  const errorLogCount = createMemo(() => logsList().filter((r) => r.level === 'error' || r.level === 'warn').length);

  // Auto-open execution timeline for active runs AND failed/interrupted runs; collapse for succeeded runs.
  const timelineOpen = () => timelineOverride() ?? (isActive() || isFailed());

  const durationText = () =>
    formatCompactDuration(props.run.startedAt ?? props.run.createdAt, props.run.endedAt, props.run.timing?.durationMs);
  const modelCompact = () => formatModelCompact(props.run.actualModel);
  const totalTokens = () => getRunTotalTokens(props.run);
  const subagentMetaSummary = createMemo(() => {
    const origin = props.run.request.origin;
    if (!origin || origin.ephemeralSubagent !== true) return [] as string[];
    const parts: string[] = [];
    const role = typeof origin.subagentRole === 'string' ? origin.subagentRole.trim() : '';
    if (role) parts.push(role);
    const preset = typeof origin.subagentPreset === 'string' ? origin.subagentPreset.trim() : '';
    if (preset) parts.push(preset);
    const cfg = origin.subagentConfig as Record<string, unknown> | undefined;
    const toolProfile = typeof cfg?.toolProfile === 'string' ? cfg.toolProfile.trim() : '';
    if (toolProfile) parts.push(toolProfile);
    const maxSteps = typeof origin.subagentMaxSteps === 'number' ? origin.subagentMaxSteps : undefined;
    if (maxSteps !== undefined) {
      const usedSteps = props.run.totalStepCount ?? props.run.steps?.length ?? 0;
      parts.push(t('desktop.execution.subagent.stepsRatio', { steps: usedSteps, max: maxSteps }));
    }
    return parts;
  });

  const sessionUrl = () => {
    const target = props.run.request.target;
    if (props.run.request.trigger === 'group_message' && target.groupChatId) {
      return target.groupSessionId
        ? `groups/${target.groupChatId}/${target.groupSessionId}`
        : `groups/${target.groupChatId}`;
    }
    if (props.run.request.executor.kind === 'bot' && target.sessionId) {
      return `bots/${executorId()}/${target.sessionId}`;
    }
    return undefined;
  };

  const entityUrl = () => {
    if (isFlowRun()) return `flows/${executorId()}`;
    return sessionUrl() ?? `bots/${executorId()}`;
  };

  const scheduleId = () => {
    const trigger = props.run.request.trigger;
    if (trigger !== 'schedule' && trigger !== 'schedule_trial') return undefined;
    const raw = props.run.request.origin?.scheduleId;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  };

  const retryStrategy = createMemo(() =>
    resolveRunRetryStrategy({
      run: props.run,
      isActive: isActive(),
      hasCustomRerun: Boolean(props.onRerun),
      botArchived: props.bot?.archived,
      flowArchived: props.flow?.archived,
    }),
  );

  const canAutoRerunAfterTrust = () => Boolean(retryStrategy());

  const canRetryDirectly = () => Boolean(retryStrategy());

  const canHandoffToBot = () =>
    !isActive() && isFlowRun() && !props.flow?.archived && (Boolean(props.onHandoff) || Boolean(props.flow));

  const hasResultOutput = () =>
    Boolean(
      props.run.text?.trim() ||
        props.run.result?.structured !== undefined ||
        uiBlocks().length > 0 ||
        matchingChanges().length > 0 ||
        resultAttachments().length > 0 ||
        (artifacts.data()?.length ?? 0) > 0,
    );

  const diagnosisPrompt = createMemo(() => {
    const formatted = formatError(props.run.error, props.run.errorDetail as HostErrorDetails | undefined);
    const anchor = failedStepAnchor();
    let failedStepError: string | undefined;
    if (anchor?.kind === 'declared') {
      const id = anchor.key.slice('declared:'.length);
      failedStepError = stepResults()?.[id]?.error;
    } else if (anchor?.kind === 'step') {
      const id = anchor.key.slice('step:'.length);
      const st = (props.run.steps ?? []).find((s) => s.id === id);
      failedStepError = st?.errorDetail || st?.error;
    }
    return buildFailureDiagnosisPrompt({
      t,
      executorName: props.executorName,
      executorKind: props.run.request.executor.kind,
      run: props.run,
      humanError: formatted.message,
      failedStepLabel: anchor?.label,
      failedStepError,
      errorLogs: logsList().filter((r) => r.level === 'error' || r.level === 'warn'),
    });
  });

  async function copyContent() {
    const content =
      props.run.text?.trim() ||
      (props.run.result?.structured !== undefined ? JSON.stringify(props.run.result.structured, null, 2) : '') ||
      (isFailed() ? diagnosisPrompt() : '') ||
      (props.run.result ? JSON.stringify(props.run.result, null, 2) : '');
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failure when unfocused.
    }
  }

  function handleStop() {
    void action.execute(() => invoke('runs.cancel', { runId: props.run.id }), refreshHostViews);
  }

  function handleRetry() {
    const strategy = retryStrategy();
    if (!strategy) return;

    if (strategy.kind === 'custom') {
      props.onRerun?.(props.run);
      return;
    }

    if (strategy.kind === 'flow') {
      go(`flows/${executorId()}/reuse/${props.run.id}`);
      return;
    }

    if (strategy.kind === 'schedule') {
      void action.execute(
        () => runScheduleRetry(strategy.scheduleId),
        (newRunId) => {
          refreshHostViews();
          if (newRunId) {
            if (props.onSelectRun) props.onSelectRun(newRunId);
            else go(`runs/${newRunId}`);
          }
        },
      );
      return;
    }

    void action.execute(
      () =>
        invoke<{ runId: string }>('conversations.retry', {
          botId: strategy.botId,
          runId: props.run.id,
          requestId: requestId(),
        }),
      (res) => {
        refreshHostViews();
        if (res?.runId) {
          if (props.onSelectRun) props.onSelectRun(res.runId);
          else go(`runs/${res.runId}`);
        }
      },
    );
  }

  function handleHandoffClick() {
    if (props.onHandoff) {
      props.onHandoff(props.run);
      return;
    }
    setHandoffModalOpen(true);
  }

  function handleExportMarkdown() {
    setMoreOpen(false);
    void action.execute(async () => {
      const outcome = await exportRunMarkdownReport({
        run: props.run,
        isFlowRun: isFlowRun(),
        executorName: props.executorName,
        startedAtLabel: timestamp(props.run.startedAt ?? props.run.createdAt, language()),
        durationText: durationText(),
        modelCompact: modelCompact(),
        invoke,
        writeClipboard: (text) => navigator.clipboard?.writeText(text) ?? Promise.resolve(),
      });
      if (outcome.destination === 'file') {
        emitNotice(t('desktop.bots.exported', { fileName: outcome.fileName }));
      } else {
        emitNotice(t('desktop.flows.copiedMarkdownReportToClipboard'));
      }
    });
  }

  function handleSaveResultFile() {
    setMoreOpen(false);
    void action.execute(
      () => invoke('artifacts.saveResult', { runId: props.run.id }),
      () => {
        artifacts.refresh();
        emitNotice(t('desktop.flows.savedResultFile'));
      },
    );
  }

  async function handleA2uiAction(
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) {
    const isGroupRoute = props.run.request.trigger === 'group_message' && Boolean(props.run.request.target.groupChatId);
    if (!isGroupRoute && props.run.request.executor.kind === 'bot' && props.bot?.archived) {
      throw new HostFailure('BOT_ARCHIVED');
    }
    const outcome = await dispatchRunA2uiAction({
      run: props.run,
      executorName: props.executorName,
      targetNamesById: props.targetNamesById,
      act,
      summary,
      blockId,
      cardAction,
      displayText,
      requestId: requestId(),
      invoke,
    });
    refreshHostViews();
    if (outcome.kind === 'recorded') {
      emitNotice(t('desktop.flows.recordedAction', { summary }));
      return;
    }
    setDispatchedA2ui(outcome.receipt);
    props.onNotice?.(t('desktop.execution.cardSentToSession', { name: outcome.receipt.targetName }));
  }

  function handleLocateFailedStep(key: string) {
    setTimelineOverride(true);
    setFocusAnchor({ key, nonce: Date.now() });
  }

  function handleViewErrorLogs() {
    setAuditOpen(true);
    setLogFilter(errorLogCount() > 0 ? 'errors' : 'all');
    queueMicrotask(() => {
      auditAnchorRef?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  const avatarState = () => runToAvatarSnapshot(props.run, { selected: true }).status;
  const avatarLiveState = () => resolveRunAvatarLiveState(avatarState());

  const canSaveResultArtifact = () =>
    !isActive() &&
    ['succeeded', 'partial'].includes(props.run.status) &&
    Boolean(props.run.text?.trim()) &&
    !(artifacts.data() ?? []).some((a) => a.name === 'result.txt');

  const resultSection = () => (
    <RunDetailResultStage
      run={props.run}
      flow={props.flow}
      bot={props.bot}
      isFlowRun={isFlowRun()}
      executorId={executorId()}
      executorName={props.executorName}
      isActive={isActive()}
      isFailed={isFailed()}
      hasResultOutput={hasResultOutput()}
      uiBlocks={uiBlocks()}
      activeDispatchedA2ui={activeDispatchedA2ui()}
      matchingChanges={matchingChanges()}
      resultAttachments={resultAttachments()}
      artifacts={artifacts.data() ?? []}
      handoffLinks={handoffLinks()}
      onResultRef={setResultEl}
      onA2uiAction={handleA2uiAction}
      onSelectRun={props.onSelectRun}
      onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
      onPreviewAttachment={setPreviewAttachment}
      onPreviewArtifact={setPreviewArtifact}
      onNotice={emitNotice}
    />
  );

  const actionsCluster = () => (
    <RunDetailActionBar
      run={props.run}
      mode={props.mode}
      isActive={isActive()}
      isFailed={isFailed()}
      isRemote={remote.isRemote()}
      actionPending={action.pending()}
      copied={copied()}
      canHandoffToBot={canHandoffToBot()}
      canRetryDirectly={canRetryDirectly()}
      canSaveResultArtifact={canSaveResultArtifact()}
      moreOpen={moreOpen()}
      onMoreMenuRef={(el) => {
        moreMenuRef = el;
      }}
      onToggleMore={() => setMoreOpen((v) => !v)}
      onCloseMore={() => setMoreOpen(false)}
      onStop={handleStop}
      onCopy={() => void copyContent()}
      onRetry={handleRetry}
      onHandoff={handleHandoffClick}
      onDiagnose={() => setDiagnoseModalOpen(true)}
      onExportMarkdown={handleExportMarkdown}
      onSaveResultFile={handleSaveResultFile}
      onExportDiagnostics={() => setDiagBundleOpen(true)}
    />
  );

  return (
    <>
      <section class="run-canvas" aria-label={t('desktop.base.runDetails')}>
        {/* Header: Identity + State-adaptive Actions + Single quiet summary line */}
        <header class="run-canvas-header">
          <Show when={props.mode === 'standalone'}>
            <div class="run-canvas-head-row1">
              <div class="run-canvas-identity">
                <EntityAvatar
                  entity={isFlowRun() ? 'flow' : 'bot'}
                  config={
                    isFlowRun()
                      ? resolveFlowAvatar(props.flow ?? { id: executorId() })
                      : resolveBotAvatar(props.bot ?? { id: executorId() })
                  }
                  name={props.executorName}
                  size="sm"
                  state={avatarLiveState()}
                />
                <a class="run-canvas-title" href={href(entityUrl())}>
                  {props.executorName}
                </a>
                <Show when={props.run.request.parentRunId}>
                  {(parentId) => (
                    <a class="run-ctx-chip" href={href(`runs/${parentId()}`)}>
                      <Icon name="back" />
                      <span>{t('desktop.operations.fromParentRun')}</span>
                    </a>
                  )}
                </Show>
              </div>
              {actionsCluster()}
            </div>
          </Show>

          <div class="run-canvas-summary-row">
            <div class="run-canvas-summary-meta">
              <Status value={props.run.status} />
              <Show when={isFlowRun() && defVersion() !== undefined}>
                <span class="muted">v{defVersion()}</span>
              </Show>
              <span class="muted">· {formatRunTriggerLabel(props.run.request.trigger, t)}</span>
              <Show when={subagentMetaSummary().length > 0}>
                <span class="muted run-tabular">· {subagentMetaSummary().join(' · ')}</span>
              </Show>
              <span class="muted">· {timestamp(props.run.startedAt ?? props.run.createdAt, language())}</span>
              <Show when={durationText()}>{(dur) => <span class="muted run-tabular">· {dur()}</span>}</Show>
              <Show when={modelCompact()}>
                {(m) => (
                  <span class="muted run-model-pill" title={m()}>
                    · {m()}
                  </span>
                )}
              </Show>
              <Show when={totalTokens()}>
                {(tok) => <span class="muted run-tabular">· {formatCompactTokens(tok())} tok</span>}
              </Show>
            </div>

            <Show
              when={props.mode === 'embedded'}
              fallback={
                <div class="run-canvas-ctx-links">
                  <Show when={sessionUrl()}>
                    {(url) => (
                      <a class="run-ctx-chip" href={href(url())}>
                        <span>{t('desktop.base.session')}</span>
                        <Icon name="next" />
                      </a>
                    )}
                  </Show>
                  <Show when={isFlowRun()}>
                    <a class="run-ctx-chip" href={href(`flows/${executorId()}`)}>
                      <span>{t('desktop.base.definition')}</span>
                      <Icon name="next" />
                    </a>
                  </Show>
                  <Show when={scheduleId()}>
                    {(sid) => (
                      <a class="run-ctx-chip" href={href(`schedules/${sid()}`)}>
                        <span>{t('desktop.base.schedules')}</span>
                        <Icon name="next" />
                      </a>
                    )}
                  </Show>
                </div>
              }
            >
              {actionsCluster()}
            </Show>
          </div>
        </header>

        <ErrorNotice error={action.error()} />

        {/* State-adaptive top slot: Inline Attention Card (in-place approval/input) */}
        <InlineAttentionCard
          runs={[props.run]}
          executorKind={props.run.request.executor.kind}
          bot={props.bot}
          flow={props.flow}
        />

        {/* Verification warning */}
        <Show when={props.run.needsVerification}>
          <p class="run-quiet-banner is-warning" role="status">
            <Icon name="shield" />
            <span>{t('desktop.operations.checkTheRecordedOutcomeBefore')}</span>
          </p>
        </Show>

        {/* Browser sign-in expiry recovery banner for unattended runs */}
        <Show when={!isActive() && browserAuthRequired()}>
          {(auth) => (
            <div class="run-quiet-banner is-warning is-actionable" role="status">
              <div class="run-quiet-banner-copy">
                <Icon name="globe" />
                <span>
                  {auth().domain
                    ? t('desktop.operations.browserAuthRequiredNoticeWithDomain', {
                        domain: auth().domain!,
                        profile: auth().profileName,
                      })
                    : t('desktop.operations.browserAuthRequiredNotice', { profile: auth().profileName })}
                </span>
              </div>
              <Show when={!remote.isRemote()}>
                <button
                  type="button"
                  class="run-diag-pill-link"
                  disabled={action.pending()}
                  onClick={() => handleOpenBrowserForSignIn(auth().profileKey, auth().profileName, auth().url)}
                >
                  <Icon name="globe" />
                  <span>{t('desktop.operations.openBrowserProfileToSignIn', { profile: auth().profileName })}</span>
                </button>
              </Show>
            </div>
          )}
        </Show>

        {/* Unattended fast-fail approval block banner */}
        <Show when={!isActive() && unattendedBlocked()}>
          {(blocked) => {
            const targetExec = () => blocked().executor;
            const targetName = () => blocked().executorName ?? props.executorName;
            const differsFromRunExecutor = () => {
              const exec = targetExec();
              return Boolean(
                exec && (exec.kind !== props.run.request.executor.kind || exec.id !== props.run.request.executor.id),
              );
            };
            const upgradeTarget = (): { executor: ObjectRef; executorName: string } | undefined => {
              if (!remote.canElevatePrivilege()) return undefined;
              if (blocked().canUpgradeToTrusted === false) return undefined;
              const exec = targetExec();
              if (blocked().canUpgradeToTrusted === true && exec) {
                return { executor: exec, executorName: targetName() };
              }
              if (blocked().canUpgradeToTrusted === undefined) {
                if (
                  props.flow &&
                  !props.flow.archived &&
                  (props.flow.permissionPolicy ?? 'workspace_auto') !== 'trusted'
                ) {
                  return { executor: { kind: 'flow', id: props.flow.id }, executorName: props.flow.name };
                }
                if (
                  props.bot &&
                  !props.bot.archived &&
                  (props.bot.permissionPolicy ?? 'workspace_auto') !== 'trusted'
                ) {
                  return { executor: { kind: 'bot', id: props.bot.id }, executorName: props.bot.name };
                }
              }
              return undefined;
            };
            const canRetryAfterUpgrade = () => canAutoRerunAfterTrust();
            const toolDisplay = () =>
              blocked().domain ? `${blocked().toolName} · ${blocked().domain!}` : blocked().toolName;
            return (
              <div class="run-quiet-banner is-warning is-actionable" role="status">
                <div class="run-quiet-banner-copy">
                  <Icon name="shield" />
                  <span>
                    {differsFromRunExecutor()
                      ? t('desktop.operations.unattendedApprovalBlockedByExecutorNotice', {
                          name: targetName(),
                          tool: toolDisplay(),
                        })
                      : blocked().domain
                        ? t('desktop.operations.unattendedApprovalBlockedNoticeWithDomain', {
                            tool: blocked().toolName,
                            domain: blocked().domain!,
                          })
                        : t('desktop.operations.unattendedApprovalBlockedNotice', { tool: blocked().toolName })}
                  </span>
                </div>
                <Show
                  when={!remote.isRemote() && blocked().profileKey && blocked().profileName && !browserAuthRequired()}
                >
                  <button
                    type="button"
                    class="run-diag-pill-link"
                    disabled={action.pending()}
                    onClick={() => handleOpenBrowserForSignIn(blocked().profileKey!, blocked().profileName!)}
                  >
                    <Icon name="globe" />
                    <span>
                      {t('desktop.operations.openBrowserProfileToSignIn', { profile: blocked().profileName! })}
                    </span>
                  </button>
                </Show>
                <Show when={upgradeTarget()}>
                  {(target) => (
                    <button
                      type="button"
                      class="run-diag-pill-link"
                      disabled={action.pending()}
                      onClick={() =>
                        setConfirmUpgradeBlocked({
                          executor: target().executor,
                          executorName: target().executorName,
                          canRetry: canRetryAfterUpgrade(),
                        })
                      }
                    >
                      <Icon name="shield" />
                      <span>
                        {canRetryAfterUpgrade()
                          ? t('desktop.operations.switchExecutorToTrustedAndRetry', { name: target().executorName })
                          : t('desktop.operations.switchExecutorToTrusted', { name: target().executorName })}
                      </span>
                    </button>
                  )}
                </Show>
              </div>
            );
          }}
        </Show>

        {/* Quiet 0-Token skip / No-update banner */}
        <Show
          when={props.run.result?.preRunSkipped === true}
          fallback={
            <Show when={props.run.result?.noUpdate === true}>
              <p class="run-quiet-banner" role="status">
                <Icon name="check" />
                <span>
                  {t('desktop.flows.noSubstantiveUpdateRecordedCompletion')}
                  <Show when={typeof props.run.result?.noUpdateReason === 'string'}>
                    {' · '}
                    {props.run.result!.noUpdateReason as string}
                  </Show>
                </span>
              </p>
            </Show>
          }
        >
          <p class="run-quiet-banner" role="status">
            <Icon name="check" />
            <span>
              {t('desktop.flows.preRunGuardSkippedModel')}
              <Show when={typeof props.run.result?.noUpdateReason === 'string'}>
                {' · '}
                {props.run.result!.noUpdateReason as string}
              </Show>
            </span>
          </p>
        </Show>

        {/* Failed state: Diagnosis banner first, then auto-expanded timeline, then any partial output */}
        <Show when={isFailed()}>
          <RunFailureDiagnosis
            run={props.run}
            failedStep={failedStepAnchor()}
            logCount={logsList().length}
            errorLogCount={errorLogCount()}
            showModelSettings={!remote.isRemote()}
            onLocateFailedStep={handleLocateFailedStep}
            onViewErrorLogs={handleViewErrorLogs}
            onSwitched={(id) => {
              if (props.onSelectRun) props.onSelectRun(id);
              else go(`runs/${id}`);
            }}
          />
        </Show>

        {/* Adaptive body ordering: Result-first on Succeeded/Partial; Timeline-first on Active/Failed */}
        <Show
          when={!isActive() && !isFailed()}
          fallback={
            <>
              <Show when={props.run.result?.preRunSkipped !== true}>
                <RunExecutionTimeline
                  run={props.run}
                  active={isActive()}
                  declaredSteps={declaredSteps()}
                  stepResults={stepResults()}
                  receipts={receipts.data()}
                  children={childRuns.data()}
                  targetNamesById={props.targetNamesById}
                  open={timelineOpen()}
                  onToggleOpen={setTimelineOverride}
                  focusAnchor={focusAnchor()}
                  onRunFromStep={props.onRunFromStep}
                  onRunSoloStep={props.onRunSoloStep}
                  flowArchived={props.flow?.archived}
                />
              </Show>
              {resultSection()}
            </>
          }
        >
          {resultSection()}
          <Show when={props.run.result?.preRunSkipped !== true}>
            <RunExecutionTimeline
              run={props.run}
              active={false}
              declaredSteps={declaredSteps()}
              stepResults={stepResults()}
              receipts={receipts.data()}
              children={childRuns.data()}
              targetNamesById={props.targetNamesById}
              open={timelineOpen()}
              onToggleOpen={setTimelineOverride}
              focusAnchor={focusAnchor()}
              onRunFromStep={props.onRunFromStep}
              onRunSoloStep={props.onRunSoloStep}
              flowArchived={props.flow?.archived}
            />
          </Show>
        </Show>

        {/* Bottom collapsible Technical & Audit drawer (always collapsed by default) */}
        <div ref={auditAnchorRef}>
          <RunAuditDrawer
            run={props.run}
            open={auditOpen()}
            onToggle={setAuditOpen}
            logs={logsList()}
            logFilter={logFilter()}
            onLogFilterChange={setLogFilter}
            canExportDiagnostics={!remote.isRemote()}
            onExportDiagnostics={() => setDiagBundleOpen(true)}
          />
        </div>
      </section>

      <Show when={props.scrollStage}>
        {(stage) => (
          <Portal mount={stage()}>
            <ReplyReadingCapsule guide={readingGuide} variant="report" />
          </Portal>
        )}
      </Show>

      <Show when={confirmUpgradeBlocked()}>
        {(target) => (
          <Modal
            title={t('desktop.operations.scheduleReadinessUpgradeConfirmTitle', { name: target().executorName })}
            onClose={() => setConfirmUpgradeBlocked(undefined)}
          >
            <div class="live-stack">
              <p>
                {target().executor.kind === 'flow'
                  ? t('attention.ui.switchFlowTrustedConfirmBody', { name: target().executorName })
                  : t('attention.ui.switchTrustedConfirmBody')}
              </p>
              <div class="dialog-footer-actions">
                <Action onClick={() => setConfirmUpgradeBlocked(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action danger disabled={action.pending()} onClick={handleConfirmUpgradeBlockedExecutor}>
                  {target().canRetry
                    ? t('desktop.operations.scheduleReadinessUpgradeAndRetryConfirmAction')
                    : t('desktop.operations.scheduleReadinessUpgradeConfirmAction')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>

      <RunDetailModals
        run={props.run}
        flow={props.flow}
        isFlowRun={isFlowRun()}
        executorId={executorId()}
        previewArtifact={previewArtifact()}
        onClosePreviewArtifact={() => setPreviewArtifact(undefined)}
        previewAttachment={previewAttachment()}
        onClosePreviewAttachment={() => setPreviewAttachment(undefined)}
        inspectDiff={inspectDiff()}
        onCloseInspectDiff={() => setInspectDiff(undefined)}
        diagBundleOpen={diagBundleOpen()}
        onCloseDiagBundle={() => setDiagBundleOpen(false)}
        diagnoseModalOpen={diagnoseModalOpen()}
        diagnosisPrompt={diagnosisPrompt()}
        onCloseDiagnoseModal={() => setDiagnoseModalOpen(false)}
        handoffModalOpen={handoffModalOpen()}
        onCloseHandoffModal={() => setHandoffModalOpen(false)}
      />
    </>
  );
}
