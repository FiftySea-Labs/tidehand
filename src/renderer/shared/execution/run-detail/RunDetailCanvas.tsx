import { resolveBotAvatar, resolveFlowAvatar } from '@tidehand/avatar-kit';
import type { HostErrorDetails } from '@tidehand/i18n';
import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { RunLogsResponse } from '../../../../shared/diagnostics';
import type { FlowStepExecutionState } from '../../../../shared/flow-graph';
import type { AttachmentMeta, ChildRunSummary, Run, TurnChangeSetSummary } from '../../../../shared/host';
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
import { FeedbackBundleModal } from '../../../features/diagnostics/FeedbackBundleModal';
import { FlowHandoffModal } from '../../../features/flows/FlowHandoffModal';
import type { Flow } from '../../../features/flows/live-types';
import { formatCompactTokens } from '../../../features/usage/usage-format';
import { useI18n } from '../../../i18n/preferences';
import { Action, IconButton } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { ErrorNotice, Status, timestamp } from '../../../ui/live';
import { EntityAvatar } from '../../avatar/EntityAvatar';
import { runToAvatarSnapshot } from '../../avatar/live-state';
import { formatA2uiActionMessage, type A2uiUserAction } from '../a2ui';
import { A2uiCard } from '../A2uiCard';
import { MobileActionsCard } from '../MobileActionsCard';
import { ProactiveFeedbackCard } from '../ProactiveFeedbackCard';
import { AttachmentPreviewModal, formatBytes, type ArtifactPreviewTarget } from '../AttachmentPreviewModal';
import { HtmlArtifactFrame } from '../HtmlArtifactFrame';
import { ImageGenerationBlock } from '../ImageGenerationBlock';
import { InlineAttentionCard } from '../InlineAttentionCard';
import { MarkdownContent } from '../MarkdownContent';
import { McpAppFrame } from '../McpAppFrame';
import { StructuredResultView } from '../StructuredResultView';
import { createSingleDocumentNavAdapter } from '../conversation-nav-adapter';
import { createConversationNavGuide } from '../createConversationNavGuide';
import { ReplyReadingCapsule } from '../ReplyReadingCapsule';
import { TurnChangesCard } from '../TurnChangesCard';
import { TurnDiffModal } from '../TurnDiffModal';
import { RunAuditDrawer } from './RunAuditDrawer';
import { RunDiagnoseModal } from './RunDiagnoseModal';
import { RunExecutionTimeline, type ToolReceiptRecord } from './RunExecutionTimeline';
import { RunFailureDiagnosis } from './RunFailureDiagnosis';
import {
  buildFailureDiagnosisPrompt,
  findFailedStepAnchor,
  formatCompactDuration,
  formatModelCompact,
  formatRunTriggerLabel,
  getRunTotalTokens,
  isFailedRunStatus,
} from './run-detail-utils';
import '../execution.css';
import './run-detail.css';

type Artifact = { id: string; runId: string; name?: string; fileName?: string; label?: string; bytes?: number };

type HandoffLink = {
  targetKind: 'bot' | 'group';
  targetId: string;
  targetName: string;
  sessionId: string;
  createdAt: number;
};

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
  const [localNotice, setLocalNotice] = createSignal<string>();
  const [dispatchedA2ui, setDispatchedA2ui] = createSignal<{
    runId: string;
    targetPath: string;
    targetName: string;
    followUpRunId?: string;
    summary: string;
  }>();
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
    setLocalNotice(text);
    setTimeout(() => {
      if (localNotice() === text) setLocalNotice(undefined);
    }, 2600);
  }

  const runId = createMemo(() => props.run.id);

  // Reset per-run UI disclosure state only when switching to a different run, not on streaming deltas.
  createEffect(runId, (nextRunId, prevRunId) => {
    if (nextRunId === prevRunId) return;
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
    refreshKey: () => `${isActive() ? '1' : '0'}:${props.run.text?.length ?? 0}:${resultEl() ? '1' : '0'}`,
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
    return {
      toolName: rec.toolName,
      reason: typeof rec.reason === 'string' ? rec.reason : '',
      domain: typeof rec.domain === 'string' ? rec.domain : undefined,
      profileKey: typeof rec.profileKey === 'string' ? rec.profileKey : undefined,
      profileName: typeof rec.profileName === 'string' ? rec.profileName : undefined,
    };
  };

  function handleOpenBrowserForSignIn(profileKey: string, profileName: string, url?: string) {
    void action.execute(
      () => invoke('browser.openWindow', { profileKey, ...(url ? { url } : {}) }),
      () => emitNotice(t('desktop.operations.openedBrowserProfileNotice', { profile: profileName })),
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

  const scheduleId = () =>
    typeof props.run.request.origin?.scheduleId === 'string'
      ? (props.run.request.origin.scheduleId as string)
      : undefined;

  const canRetryDirectly = () => {
    if (isActive()) return false;
    if (isFlowRun()) return !props.flow?.archived;
    return Boolean(props.run.request.target.sessionId && !props.bot?.archived);
  };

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
    if (props.onRerun) {
      props.onRerun(props.run);
      return;
    }
    if (isFlowRun()) {
      go(`flows/${executorId()}/reuse/${props.run.id}`);
      return;
    }
    if (props.run.request.target.sessionId) {
      void action.execute(
        () =>
          invoke<{ runId: string }>('conversations.retry', {
            botId: executorId(),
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
      if (isFlowRun()) {
        const data = await invoke<{ fileName: string; markdown: string }>('flows.exportMarkdown', {
          runId: props.run.id,
          includeSteps: true,
        });
        const saved = await invoke<{ saved: boolean }>('files.saveText', {
          defaultName: data.fileName,
          content: data.markdown,
        }).catch(() => ({ saved: false }));
        if (saved.saved) {
          emitNotice(t('desktop.bots.exported', { fileName: data.fileName }));
        } else {
          await navigator.clipboard?.writeText(data.markdown).catch(() => {});
          emitNotice(t('desktop.flows.copiedMarkdownReportToClipboard'));
        }
        return;
      }
      const markdown = [
        `# ${props.executorName}`,
        '',
        `- Status: ${props.run.status}`,
        `- Started: ${timestamp(props.run.startedAt ?? props.run.createdAt, language())}`,
        ...(durationText() ? [`- Duration: ${durationText()}`] : []),
        ...(modelCompact() ? [`- Model: ${modelCompact()}`] : []),
        '',
        props.run.text?.trim() ||
          (props.run.result ? `\`\`\`json\n${JSON.stringify(props.run.result, null, 2)}\n\`\`\`` : ''),
      ].join('\n');
      const fileName = `run-${props.run.id.slice(0, 12)}.md`;
      const saved = await invoke<{ saved: boolean }>('files.saveText', {
        defaultName: fileName,
        content: markdown,
      }).catch(() => ({ saved: false }));
      if (saved.saved) {
        emitNotice(t('desktop.bots.exported', { fileName }));
      } else {
        await navigator.clipboard?.writeText(markdown).catch(() => {});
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

  async function handleA2uiAction(act: A2uiUserAction, summary: string, blockId: string) {
    const payload = formatA2uiActionMessage(summary, act);
    const req = props.run.request;

    if (req.trigger === 'group_message' && req.target.groupChatId) {
      const groupChatId = req.target.groupChatId;
      const groupSessionId = req.target.groupSessionId;
      const sent = await invoke<{ groupSessionId?: string }>('groupChats.send', {
        groupChatId,
        ...(groupSessionId ? { groupSessionId } : {}),
        requestId: requestId(),
        text: payload,
      });
      if (!blockId.startsWith('md-a2ui-')) {
        await invoke('mcpApps.recordA2uiAction', {
          runId: props.run.id,
          blockId,
          actionName: act.name,
          summary,
          values: act.context,
        }).catch(() => {});
      }
      const resolvedGroupSessionId = sent?.groupSessionId ?? groupSessionId;
      const groupTargetName = props.targetNamesById?.get(groupChatId) ?? props.executorName;
      setDispatchedA2ui({
        runId: props.run.id,
        targetPath: resolvedGroupSessionId
          ? `groups/${groupChatId}/${resolvedGroupSessionId}`
          : `groups/${groupChatId}`,
        targetName: groupTargetName,
        summary,
      });
      refreshHostViews();
      props.onNotice?.(t('desktop.execution.cardSentToSession', { name: groupTargetName }));
      return;
    }

    if (req.executor.kind === 'bot') {
      if (props.bot?.archived) {
        throw new HostFailure('BOT_ARCHIVED');
      }
      const botId = req.executor.id;
      const targetSessionId = req.target.sessionId;
      const sent = await invoke<{ sessionId?: string; runId?: string }>('conversations.send', {
        botId,
        ...(targetSessionId ? { sessionId: targetSessionId } : {}),
        requestId: requestId(),
        text: payload,
      });
      if (!blockId.startsWith('md-a2ui-')) {
        await invoke('mcpApps.recordA2uiAction', {
          runId: props.run.id,
          blockId,
          actionName: act.name,
          summary,
          values: act.context,
        }).catch(() => {});
      }
      const resolvedSessionId = sent?.sessionId ?? targetSessionId;
      setDispatchedA2ui({
        runId: props.run.id,
        targetPath: resolvedSessionId ? `bots/${botId}/${resolvedSessionId}` : `bots/${botId}`,
        targetName: props.executorName,
        followUpRunId: sent?.runId,
        summary,
      });
      refreshHostViews();
      props.onNotice?.(t('desktop.execution.cardSentToSession', { name: props.executorName }));
      return;
    }

    if (!blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        runId: props.run.id,
        blockId,
        actionName: act.name,
        summary,
        values: act.context,
      });
    }
    refreshHostViews();
    emitNotice(t('desktop.flows.recordedAction', { summary }));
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
  const avatarLiveState = () => {
    const s = avatarState();
    if (s === 'running' || s === 'preparing' || s === 'dispatching') return 'working' as const;
    if (s === 'waiting_approval' || s === 'waiting_input') return 'waiting' as const;
    if (s === 'failed' || s === 'interrupted') return 'error' as const;
    return 'idle' as const;
  };

  const canSaveResultArtifact = () =>
    !isActive() &&
    ['succeeded', 'partial'].includes(props.run.status) &&
    Boolean(props.run.text?.trim()) &&
    !(artifacts.data() ?? []).some((a) => a.name === 'result.txt');

  const resultSection = () => (
    <Show when={props.run.result?.preRunSkipped !== true || Boolean(props.run.text?.trim())}>
      <Show when={!isFailed() || hasResultOutput()}>
        <div ref={setResultEl} class="run-editorial-result">
          <Show when={isFailed() && hasResultOutput()}>
            <div class="run-partial-label muted">{t('desktop.operations.partialOutputBeforeFailure')}</div>
          </Show>

          <Show
            when={
              props.run.text?.trim() ||
              props.run.result?.structured !== undefined ||
              uiBlocks().length > 0 ||
              (!isFlowRun() && props.run.result && Object.keys(props.run.result).length > 0)
            }
            fallback={
              <Show when={isActive()}>
                <div class="run-result-placeholder">
                  <Status value={props.run.status} />
                  <span class="muted">{t('desktop.flows.runningWithIsolatedContext')}</span>
                </div>
              </Show>
            }
          >
            <Show
              when={props.run.result?.structured !== undefined && !isActive()}
              fallback={
                <>
                  <Show when={props.run.text?.trim()}>
                    <MarkdownContent
                      text={props.run.text}
                      scopeKey={props.run.id}
                      streaming={isActive()}
                      disabled={Boolean(props.flow?.archived || props.bot?.archived) || isActive()}
                      onA2uiAction={handleA2uiAction}
                    />
                  </Show>
                  <Show when={!props.run.text?.trim() && props.run.result && !isActive()}>
                    <pre class="run-code-mini run-code-bounded">{JSON.stringify(props.run.result, null, 2)}</pre>
                  </Show>
                </>
              }
            >
              <StructuredResultView
                data={props.run.result!.structured}
                rawText={props.run.text}
                preferredView={props.flow?.outputMode === 'json' ? 'json' : 'table'}
                filePrefix={props.executorName}
                scopeKey={props.run.id}
                disabled={Boolean(props.flow?.archived || props.bot?.archived) || isActive()}
                onA2uiAction={handleA2uiAction}
                onNotice={emitNotice}
              />
            </Show>

            <Show when={uiBlocks().length > 0}>
              <div class="message-ui-blocks run-ui-blocks">
                <For each={uiBlocks()}>
                  {(block) =>
                    block.kind === 'mcp_app' ? (
                      <McpAppFrame executor={props.run.request.executor} runId={props.run.id} block={block} />
                    ) : block.kind === 'html_artifact' ? (
                      <HtmlArtifactFrame
                        title={block.title}
                        html={block.html}
                        initialHeight={block.height}
                        defaultView="preview"
                      />
                    ) : block.kind === 'image_generation' ? (
                      <ImageGenerationBlock block={block} owner={props.run.request.executor} />
                    ) : block.kind === 'mobile_actions' ? (
                      <MobileActionsCard block={block} onNotice={emitNotice} />
                    ) : block.kind === 'proactive_feedback' ? (
                      <ProactiveFeedbackCard block={block} disabled onNotice={emitNotice} />
                    ) : (
                      <A2uiCard
                        block={block}
                        scopeKey={props.run.id}
                        disabled={Boolean(props.flow?.archived || props.bot?.archived) || isActive()}
                        onAction={handleA2uiAction}
                      />
                    )
                  }
                </For>
              </div>
            </Show>

            <Show when={activeDispatchedA2ui()}>
              {(receipt) => (
                <div class="run-a2ui-dispatched" role="status" data-testid="run-a2ui-dispatched">
                  <span class="run-a2ui-dispatched-copy">
                    <Icon name="check" size="sm" />
                    <span>{t('desktop.execution.cardSentToSession', { name: receipt().targetName })}</span>
                  </span>
                  <span class="run-a2ui-dispatched-links">
                    <a class="run-ctx-chip" href={href(receipt().targetPath)}>
                      <span>{t('desktop.execution.openSession')}</span>
                      <Icon name="next" size="xs" />
                    </a>
                    <Show when={receipt().followUpRunId}>
                      {(nextRunId) => (
                        <a
                          class="run-ctx-chip"
                          href={href(`runs/${nextRunId()}`)}
                          onClick={(e) => {
                            if (props.onSelectRun) {
                              e.preventDefault();
                              props.onSelectRun(nextRunId());
                            }
                          }}
                        >
                          <span>{t('desktop.execution.openFollowUpRun')}</span>
                          <Icon name="next" size="xs" />
                        </a>
                      )}
                    </Show>
                  </span>
                </div>
              )}
            </Show>
          </Show>

          <Show when={matchingChanges().length > 0}>
            <For each={matchingChanges()}>
              {(changeSet) => (
                <TurnChangesCard
                  flowId={isFlowRun() ? executorId() : undefined}
                  botId={!isFlowRun() ? executorId() : undefined}
                  changeSet={changeSet}
                  disabled={Boolean(props.flow?.archived || props.bot?.archived) || isActive()}
                  onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
                />
              )}
            </For>
          </Show>

          <Show when={(artifacts.data()?.length ?? 0) > 0 || resultAttachments().length > 0}>
            <div class="run-chips-bar">
              <For each={resultAttachments()}>
                {(att) => (
                  <button type="button" class="attachment-chip" onClick={() => setPreviewAttachment(att)}>
                    <Icon name={att.kind === 'image' ? 'eye' : 'file'} />
                    <span class="attachment-chip-name">{att.name}</span>
                    <small class="muted">{formatBytes(att.bytes)}</small>
                  </button>
                )}
              </For>
              <For each={artifacts.data()}>
                {(artifact) => {
                  const label = () => artifact.name ?? artifact.fileName ?? artifact.label ?? artifact.id;
                  return (
                    <button
                      type="button"
                      class="attachment-chip"
                      onClick={() =>
                        setPreviewArtifact({
                          id: artifact.id,
                          runId: props.run.id,
                          name: label(),
                          bytes: artifact.bytes,
                        })
                      }
                    >
                      <Icon name="file" />
                      <span class="attachment-chip-name">{label()}</span>
                      <Show when={typeof artifact.bytes === 'number'}>
                        <small class="muted">{formatBytes(artifact.bytes!)}</small>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={handoffLinks().length > 0}>
            <div class="run-chips-bar">
              <For each={handoffLinks()}>
                {(link) => (
                  <a
                    class="attachment-chip"
                    href={href(
                      link.targetKind === 'group'
                        ? `groups/${link.targetId}/${link.sessionId}`
                        : `bots/${link.targetId}/${link.sessionId}`,
                    )}
                  >
                    <Icon name="chat" />
                    <span class="attachment-chip-name">
                      {t('desktop.flows.continuedIn', { targetName: link.targetName })}
                    </span>
                    <Icon name="next" />
                  </a>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );

  const actionsCluster = () => (
    <div class="run-head-actions">
      <Show
        when={!isActive()}
        fallback={
          <Action icon="close" disabled={props.run.status === 'cancelling' || action.pending()} onClick={handleStop}>
            {props.run.status === 'cancelling' ? t('desktop.flows.stopping') : t('desktop.flows.stopRun')}
          </Action>
        }
      >
        <Show
          when={isFailed()}
          fallback={
            <>
              <Action
                icon={copied() ? 'check' : 'copy'}
                disabled={!props.run.text && !props.run.result}
                onClick={() => void copyContent()}
              >
                {copied() ? t('common.action.copied') : t('common.action.copy')}
              </Action>
              <Show
                when={canHandoffToBot()}
                fallback={
                  <Show when={canRetryDirectly()}>
                    <Action icon="refresh" disabled={action.pending()} onClick={handleRetry}>
                      {action.pending() ? t('desktop.operations.retrying') : t('desktop.flows.runAgain')}
                    </Action>
                  </Show>
                }
              >
                <Action primary icon="chat" onClick={handleHandoffClick}>
                  {t('desktop.flows.continueInBot')}
                </Action>
              </Show>
            </>
          }
        >
          <Show when={canRetryDirectly()}>
            <Action primary icon="refresh" disabled={action.pending()} onClick={handleRetry}>
              {action.pending() ? t('desktop.operations.retrying') : t('desktop.operations.retryRun')}
            </Action>
          </Show>
          <Action icon="chat" onClick={() => setDiagnoseModalOpen(true)}>
            {t('desktop.operations.diagnoseWithBot')}
          </Action>
        </Show>
      </Show>

      <div ref={moreMenuRef} class="run-more-wrap">
        <IconButton
          class="outlined"
          icon="more"
          label={t('desktop.operations.moreActions')}
          aria-expanded={moreOpen() ? 'true' : 'false'}
          onClick={() => setMoreOpen((v) => !v)}
        />
        <Show when={moreOpen()}>
          <div class="run-more-menu" role="menu">
            <Show when={!isActive() && canRetryDirectly() && !isFailed() && canHandoffToBot()}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  setMoreOpen(false);
                  handleRetry();
                }}
              >
                <Icon name="refresh" />
                <span>{t('desktop.flows.runAgain')}</span>
              </button>
            </Show>
            <Show when={isFailed() && (props.run.error || props.run.errorDetail?.protocolMessage)}>
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  setMoreOpen(false);
                  void copyContent();
                }}
              >
                <Icon name="copy" />
                <span>{t('desktop.operations.copyErrorDetails')}</span>
              </button>
            </Show>
            <Show when={!isActive() && (props.run.text || props.run.result)}>
              <button type="button" role="menuitem" class="nav-link" onClick={handleExportMarkdown}>
                <Icon name="upload" />
                <span>{t('common.action.export')} Markdown</span>
              </button>
            </Show>
            <Show when={canSaveResultArtifact()}>
              <button type="button" role="menuitem" class="nav-link" onClick={handleSaveResultFile}>
                <Icon name="file" />
                <span>{t('desktop.operations.saveResultFile')}</span>
              </button>
            </Show>
            <Show when={props.mode === 'embedded'}>
              <a
                role="menuitem"
                class="nav-link"
                href={href(`runs/${props.run.id}`)}
                onClick={() => setMoreOpen(false)}
              >
                <Icon name="terminal" />
                <span>{t('desktop.operations.openFullRunPage')}</span>
              </a>
            </Show>
            <Show when={!remote.isRemote()}>
              <div class="run-more-divider" />
              <button
                type="button"
                role="menuitem"
                class="nav-link"
                onClick={() => {
                  setMoreOpen(false);
                  setDiagBundleOpen(true);
                }}
              >
                <Icon name="shield" />
                <span>{t('desktop.operations.exportDiagnostics')}</span>
              </button>
            </Show>
          </div>
        </Show>
      </div>
    </div>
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

        <Show when={localNotice()}>
          {(msg) => (
            <div class="run-inline-toast" role="status">
              {msg()}
            </div>
          )}
        </Show>

        <ErrorNotice error={action.error()} />

        {/* State-adaptive top slot: Inline Attention Card (in-place approval/input) */}
        <InlineAttentionCard runs={[props.run]} executorKind={props.run.request.executor.kind} bot={props.bot} />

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
          {(blocked) => (
            <div class="run-quiet-banner is-warning is-actionable" role="status">
              <div class="run-quiet-banner-copy">
                <Icon name="shield" />
                <span>
                  {blocked().domain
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
                  <span>{t('desktop.operations.openBrowserProfileToSignIn', { profile: blocked().profileName! })}</span>
                </button>
              </Show>
            </div>
          )}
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

      <Show when={previewArtifact()} keyed>
        {(item) => <AttachmentPreviewModal artifact={item} onClose={() => setPreviewArtifact(undefined)} />}
      </Show>

      <Show when={previewAttachment()} keyed>
        {(att) => (
          <AttachmentPreviewModal
            owner={props.run.request.executor}
            attachment={att}
            onClose={() => setPreviewAttachment(undefined)}
          />
        )}
      </Show>

      <Show when={inspectDiff()} keyed>
        {(target) => (
          <TurnDiffModal
            flowId={isFlowRun() ? executorId() : undefined}
            botId={!isFlowRun() ? executorId() : undefined}
            changeSet={target.changeSet}
            initialFile={target.initialFile}
            onClose={() => setInspectDiff(undefined)}
          />
        )}
      </Show>

      <Show when={diagBundleOpen()}>
        <FeedbackBundleModal
          mode="run"
          runId={props.run.id}
          errorRef={props.run.errorDetail?.errRef}
          desktop
          onClose={() => setDiagBundleOpen(false)}
        />
      </Show>

      <Show when={diagnoseModalOpen()}>
        <RunDiagnoseModal
          defaultBotId={!isFlowRun() ? executorId() : undefined}
          prompt={diagnosisPrompt()}
          onClose={() => setDiagnoseModalOpen(false)}
        />
      </Show>

      <Show when={handoffModalOpen() && props.flow}>
        {(flow) => <FlowHandoffModal flow={flow()} run={props.run} onClose={() => setHandoffModalOpen(false)} />}
      </Show>
    </>
  );
}
