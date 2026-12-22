import { formatCompactTokens, formatSemanticStepError, formatSemanticStepLabel } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { FlowStepExecutionState, FlowStepKindShared } from '../../../../shared/flow-graph';
import type { ChildRunSummary, Run, RunStep } from '../../../../shared/host';
import { invoke } from '../../../app/host';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { ChoiceGroup } from '../../../ui/components';
import { Icon, type IconName } from '../../../ui/icons';
import { Status } from '../../../ui/live';
import { StreamingIndicator } from '../../../ui/StreamingIndicator';
import { formatBytes } from '../AttachmentPreviewModal';
import { MarkdownContent } from '../MarkdownContent';
import type { DeclaredFlowStep } from '../MessageSteps';
import { TraceWaterfall } from '../TraceWaterfall';
import { FlowMapProgressRail } from './FlowMapProgressRail';
import { formatCompactDuration, formatReadableToolName, isFailedRunStatus } from './run-detail-utils';

export type ToolReceiptRecord = {
  id: string;
  toolName: string;
  toolCallId?: string;
  status: string;
  error?: string;
  updatedAt?: number;
};

function stepKindIcon(kind: FlowStepKindShared | undefined): IconName {
  switch (kind) {
    case 'object_call':
      return 'chat';
    case 'tool':
      return 'terminal';
    case 'condition':
      return 'compass';
    case 'approval':
      return 'shield';
    case 'flow_call':
    case 'map':
      return 'layers';
    default:
      return 'checklist';
  }
}

/**
 * Unified, progressive-disclosure execution timeline shared by standalone Run Detail
 * and Flow Runs. Merges declared Flow DAG steps (with per-step output, branch, cache,
 * and typed answers), reasoning stream, deduplicated tool calls (with redacted I/O),
 * named child runs, and an interactive timing waterfall.
 */
export function RunExecutionTimeline(props: {
  run: Run;
  active: boolean;
  declaredSteps?: DeclaredFlowStep[];
  stepResults?: Record<string, FlowStepExecutionState>;
  receipts?: ToolReceiptRecord[];
  children?: ChildRunSummary[];
  targetNamesById?: ReadonlyMap<string, string>;
  open: boolean;
  onToggleOpen: (open: boolean) => void;
  focusAnchor?: { key: string; nonce: number };
  onRunFromStep?: (stepId: string) => void;
  onRunSoloStep?: (stepId: string) => void;
  flowArchived?: boolean;
}) {
  const { t, language } = usePreferences();
  const [viewMode, setViewMode] = createSignal<'steps' | 'waterfall'>('steps');
  const [expandedKeys, setExpandedKeys] = createSignal<Record<string, boolean>>({});
  const [fullOutputKeys, setFullOutputKeys] = createSignal<Record<string, boolean>>({});
  const [reasoningOpen, setReasoningOpen] = createSignal(false);
  const [copiedKey, setCopiedKey] = createSignal<string>();
  const [earlierSteps, setEarlierSteps] = createSignal<RunStep[]>([]);
  const [earlierFrontOffset, setEarlierFrontOffset] = createSignal<number | undefined>(undefined);
  const [loadingEarlierSteps, setLoadingEarlierSteps] = createSignal(false);
  let containerRef: HTMLElement | undefined;

  const runId = createMemo(() => props.run.id);
  const declared = () => props.declaredSteps ?? [];
  const runtimeSteps = createMemo(() => props.run.steps ?? []);
  const reasoning = () => props.run.reasoning?.trim() ?? '';
  const childRuns = () => props.children ?? [];
  let autoExpandedFailed = false;
  let hasManualToggle = false;

  // Merge paginated earlier steps, inline `run.steps`, and any historical receipts not already covered.
  const unifiedToolSteps = createMemo(() => {
    const inlineSteps = runtimeSteps().filter((s) => s.kind !== 'child_run');
    const inlineById = new Map(inlineSteps.map((s) => [s.id, s]));
    const ordered: RunStep[] = [];
    const coveredIds = new Set<string>();
    for (const prev of earlierSteps()) {
      if (prev.kind === 'child_run' || coveredIds.has(prev.id)) continue;
      coveredIds.add(prev.id);
      ordered.push(inlineById.get(prev.id) ?? prev);
    }
    for (const step of inlineSteps) {
      if (coveredIds.has(step.id)) continue;
      coveredIds.add(step.id);
      ordered.push(step);
    }
    const extras: RunStep[] = [];
    for (const receipt of props.receipts ?? []) {
      if (coveredIds.has(receipt.id)) continue;
      coveredIds.add(receipt.id);
      extras.push({
        id: receipt.id,
        kind: 'tool',
        name: receipt.toolName,
        label: formatReadableToolName(receipt.toolName),
        status:
          receipt.status === 'confirmed'
            ? 'confirmed'
            : receipt.status === 'failed'
              ? 'failed'
              : receipt.status === 'unknown'
                ? 'unknown'
                : 'running',
        startedAt: receipt.updatedAt ?? props.run.startedAt ?? props.run.createdAt,
        endedAt: receipt.updatedAt,
        ...(receipt.error ? { error: receipt.error } : {}),
      });
    }
    return [...ordered, ...extras];
  });

  const currentFrontOffset = createMemo(() => {
    const explicit = earlierFrontOffset();
    if (explicit !== undefined) return Math.max(0, explicit);
    const total = props.run.totalStepCount ?? 0;
    const inlineCount = runtimeSteps().length;
    return total > inlineCount ? total - inlineCount : 0;
  });

  const missingEarlierCount = createMemo(() => currentFrontOffset());

  const loadEarlierSteps = async () => {
    const endExclusive = currentFrontOffset();
    if (loadingEarlierSteps() || endExclusive <= 0) return;
    const targetRunId = runId();
    const pageSize = 200;
    const nextOffset = Math.max(0, endExclusive - pageSize);
    const limit = endExclusive - nextOffset;
    setLoadingEarlierSteps(true);
    try {
      const page = await invoke<{ steps?: RunStep[]; hasMore?: boolean }>('runs.listAllSteps', {
        runId: targetRunId,
        offset: nextOffset,
        limit,
      });
      if (runId() === targetRunId && Array.isArray(page?.steps)) {
        const incoming = page.steps;
        setEarlierSteps((prev) => {
          if (prev.length === 0) return incoming;
          const seen = new Set(incoming.map((s) => s.id));
          const merged = [...incoming];
          for (const item of prev) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
        setEarlierFrontOffset(incoming.length === 0 ? 0 : nextOffset);
      }
    } catch {
      // Best-effort history expansion; keep inline steps visible.
    } finally {
      if (runId() === targetRunId) setLoadingEarlierSteps(false);
    }
  };

  // Reset local disclosure state only when switching runs, not on live same-run updates.
  createEffect(runId, (nextRunId, prevRunId) => {
    if (nextRunId === prevRunId) return;
    autoExpandedFailed = false;
    hasManualToggle = false;
    setViewMode('steps');
    setFullOutputKeys({});
    setReasoningOpen(false);
    setExpandedKeys({});
    setEarlierSteps([]);
    setEarlierFrontOffset(undefined);
    setLoadingEarlierSteps(false);
  });

  // Auto-expand the first failing step once per run when failure details become available
  // (supporting immediate failures, delayed remote `runs.get` steps, and running -> failed transitions)
  // without overriding manual expand/collapse toggles already made by the user.
  createEffect(
    () => {
      if (!isFailedRunStatus(props.run.status)) return undefined;
      const failedDeclared = declared().find((s) => props.stepResults?.[s.id]?.status === 'failed');
      const failedStep = unifiedToolSteps().find((s) => s.status === 'failed' || s.status === 'unknown');
      return {
        runId: runId(),
        declaredKey: failedDeclared ? `declared:${failedDeclared.id}` : undefined,
        stepKey: failedStep ? `step:${failedStep.id}` : undefined,
      };
    },
    (failed) => {
      if (!failed || autoExpandedFailed || hasManualToggle) return;
      if (!failed.declaredKey && !failed.stepKey) return;
      autoExpandedFailed = true;
      setExpandedKeys((prev) => ({
        ...prev,
        ...(failed.declaredKey ? { [failed.declaredKey]: true } : {}),
        ...(failed.stepKey ? { [failed.stepKey]: true } : {}),
      }));
    },
  );

  // React to explicit locate-step clicks from Failure Diagnosis banner or Waterfall lanes.
  const focusAnchor = createMemo(() => props.focusAnchor);
  createEffect(focusAnchor, (anchor, prevAnchor) => {
    if (!anchor || anchor === prevAnchor) return;
    hasManualToggle = true;
    setViewMode('steps');
    setExpandedKeys((prev) => ({ ...prev, [anchor.key]: true }));
    queueMicrotask(() => {
      const el = containerRef?.querySelector(`[data-step-anchor="${CSS.escape(anchor.key)}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  const hasWaterfallData = createMemo(
    () =>
      !props.active &&
      ((props.run.steps?.length ?? 0) > 0 ||
        props.run.timing?.durationMs !== undefined ||
        props.run.timing?.ttftMs !== undefined),
  );

  const hasAnyContent = createMemo(
    () =>
      declared().length > 0 ||
      unifiedToolSteps().length > 0 ||
      childRuns().length > 0 ||
      reasoning().length > 0 ||
      hasWaterfallData(),
  );

  const summaryText = createMemo(() => {
    const parts: string[] = [];
    if (declared().length > 0) {
      const results = props.stepResults;
      let done = 0;
      if (results) {
        for (const st of Object.values(results)) {
          if (st.status === 'succeeded' || st.status === 'cached' || st.status === 'skipped') done += 1;
        }
      } else if (props.run.status === 'succeeded') {
        done = declared().length;
      }
      parts.push(t('desktop.flows.stepsProgress', { done, total: declared().length }));
    }
    if (unifiedToolSteps().length > 0) {
      parts.push(t('desktop.operations.toolCountCompact', { count: unifiedToolSteps().length }));
    }
    if (childRuns().length > 0) {
      parts.push(t('desktop.operations.childRunCountCompact', { count: childRuns().length }));
    }
    if (parts.length === 0 && reasoning()) {
      parts.push(t('desktop.operations.reasoningProcess'));
    }
    return parts.join(' · ');
  });

  const durationText = () =>
    formatCompactDuration(props.run.startedAt ?? props.run.createdAt, props.run.endedAt, props.run.timing?.durationMs);

  const isFailed = () => isFailedRunStatus(props.run.status);

  function toggleRow(key: string) {
    hasManualToggle = true;
    setExpandedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  }

  async function copyText(key: string, text: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        if (copiedKey() === key) setCopiedKey(undefined);
      }, 1500);
    } catch {
      // Ignore clipboard error when unfocused.
    }
  }

  function handleSelectWaterfallStep(stepId: string) {
    const key = `step:${stepId}`;
    hasManualToggle = true;
    setViewMode('steps');
    setExpandedKeys((prev) => ({ ...prev, [key]: true }));
    queueMicrotask(() => {
      const el = containerRef?.querySelector(`[data-step-anchor="${CSS.escape(key)}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  return (
    <Show when={hasAnyContent()}>
      <section ref={containerRef} class="run-timeline-section" aria-label={t('desktop.flows.executionTrace')}>
        <button
          type="button"
          class="run-disclosure-strip"
          aria-expanded={props.open ? 'true' : 'false'}
          onClick={() => props.onToggleOpen(!props.open)}
        >
          <span class={['run-disclosure-strip-main', { 'is-live': props.active, 'is-failed': isFailed() }]}>
            <span
              class={[
                'run-strip-dot',
                { 'is-live': props.active, 'is-failed': isFailed(), 'is-ok': !props.active && !isFailed() },
              ]}
            />
            <Show
              when={props.active}
              fallback={
                <span class="run-disclosure-strip-label">
                  {t('desktop.operations.executionSummary', { summary: summaryText() })}
                </span>
              }
            >
              <StreamingIndicator
                compact
                label={t('desktop.operations.executionSummary', { summary: summaryText() })}
              />
            </Show>
          </span>
          <span class="run-disclosure-strip-trailing">
            <Show when={durationText() && !props.active}>
              <span class="run-strip-dur">{durationText()}</span>
            </Show>
            <span>{props.open ? t('desktop.operations.collapse') : t('desktop.operations.expand')}</span>
            <Icon name={props.open ? 'up' : 'down'} />
          </span>
        </button>

        <Show when={props.open}>
          <div class="run-timeline-body">
            <Show when={hasWaterfallData()}>
              <div class="run-timeline-toolbar">
                <ChoiceGroup<'steps' | 'waterfall'>
                  label={t('desktop.flows.executionTrace')}
                  value={viewMode()}
                  items={[
                    { value: 'steps', label: t('desktop.operations.stepsList') },
                    { value: 'waterfall', label: t('desktop.operations.waterfall') },
                  ]}
                  onChange={setViewMode}
                />
              </div>
            </Show>

            <Show
              when={viewMode() === 'waterfall' && hasWaterfallData()}
              fallback={
                <div class="run-timeline-stack">
                  {/* 1. Reasoning disclosure */}
                  <Show when={reasoning()}>
                    <div class="run-reasoning-card">
                      <button
                        type="button"
                        class="run-reasoning-toggle"
                        aria-expanded={reasoningOpen() ? 'true' : 'false'}
                        onClick={() => setReasoningOpen((v) => !v)}
                      >
                        <Icon name={reasoningOpen() ? 'down' : 'next'} />
                        <span>{t('desktop.operations.reasoningProcess')}</span>
                        <Show when={props.active}>
                          <span class="muted">· {t('desktop.execution.thinking')}</span>
                        </Show>
                      </button>
                      <Show when={reasoningOpen()}>
                        <div class="run-reasoning-body">
                          <p class="live-wrap">{reasoning()}</p>
                        </div>
                      </Show>
                    </div>
                  </Show>

                  {/* 2. Declared Flow DAG Steps (with per-step output, branch, cache, typed answer & quick debug) */}
                  <Show when={declared().length > 0}>
                    <div class="run-step-group">
                      <For each={declared()} keyed={(item) => item.id}>
                        {(item, index) => {
                          const anchorKey = () => `declared:${item().id}`;
                          const outcome = () => props.stepResults?.[item().id];
                          const state = () => {
                            if (outcome()?.status) return outcome()!.status;
                            if (props.run.status === 'succeeded') return 'succeeded';
                            if (props.active && !props.stepResults && index() === 0) return 'running';
                            return 'pending';
                          };
                          const isStepFailed = () => state() === 'failed';
                          const isStepCancelled = () => state() === 'cancelled';
                          const isStepRunning = () => state() === 'running' || state() === 'waiting_approval';
                          const isStepSkipped = () => state() === 'skipped' || state() === 'pending';
                          const stepTokens = () => {
                            const total = outcome()?.usage?.totalTokens;
                            return typeof total === 'number' && total > 0 ? total : undefined;
                          };
                          const expanded = () => Boolean(expandedKeys()[anchorKey()]);
                          const stepTitle = () => item().title?.trim() || item().instruction.trim();
                          const stepDur = () =>
                            formatCompactDuration(outcome()?.startedAt, outcome()?.endedAt, outcome()?.durationMs);
                          const hasDetail = () =>
                            Boolean(
                              outcome()?.mapProgress ||
                                outcome()?.output?.trim() ||
                                outcome()?.error ||
                                (outcome()?.typedAnswer && Object.keys(outcome()!.typedAnswer!).length > 0) ||
                                (item().title &&
                                  item().instruction.trim() &&
                                  item().title!.trim() !== item().instruction.trim()),
                            );
                          const outputText = () => outcome()?.output?.trim() ?? '';
                          const isLongOutput = () => outputText().length > 900;
                          const showFullOut = () => Boolean(fullOutputKeys()[anchorKey()]);

                          return (
                            <article
                              data-step-anchor={anchorKey()}
                              class={[
                                'run-step-card',
                                {
                                  'is-failed': isStepFailed(),
                                  'is-running': isStepRunning(),
                                  'is-muted': isStepSkipped() || isStepCancelled(),
                                  'is-focused': props.focusAnchor?.key === anchorKey(),
                                },
                              ]}
                            >
                              <button
                                type="button"
                                class="run-step-head"
                                aria-expanded={expanded() ? 'true' : 'false'}
                                onClick={() => toggleRow(anchorKey())}
                              >
                                <span class="run-step-head-left">
                                  <span
                                    class={[
                                      'run-step-dot',
                                      {
                                        'is-ok': state() === 'succeeded' || state() === 'cached',
                                        'is-failed': isStepFailed(),
                                        'is-live': isStepRunning(),
                                      },
                                    ]}
                                  />
                                  <span class="run-step-kind-icon">
                                    <Icon name={stepKindIcon(item().kind)} />
                                  </span>
                                  <span class="run-step-title">
                                    {index() + 1}. {stepTitle()}
                                  </span>
                                  <Show when={outcome()?.mapProgress}>
                                    {(mp) => (
                                      <span class="run-step-badge is-tabular">
                                        {mp().completed} / {mp().total}
                                        {mp().failed > 0
                                          ? ` · ${t('desktop.flows.mapProgressFailed', { failed: mp().failed })}`
                                          : ''}
                                      </span>
                                    )}
                                  </Show>
                                  <Show when={outcome()?.branch}>
                                    {(br) => (
                                      <span class="run-step-badge is-branch">
                                        {t('desktop.operations.branchTaken', {
                                          branch: br() === 'yes' ? t('common.state.yes') : t('common.state.no'),
                                        })}
                                      </span>
                                    )}
                                  </Show>
                                  <Show when={outcome()?.cached || state() === 'cached'}>
                                    <span class="run-step-badge">{t('desktop.execution.cached')}</span>
                                  </Show>
                                  <Show when={isStepCancelled()}>
                                    <span class="run-step-badge">{t('domain.status.cancelled')}</span>
                                  </Show>
                                  <Show when={typeof outcome()?.iteration === 'number' && outcome()!.iteration! > 1}>
                                    <span class="run-step-badge">
                                      {t('desktop.operations.iterationRound', { count: outcome()!.iteration! })}
                                    </span>
                                  </Show>
                                  <Show when={!item().required}>
                                    <span class="run-step-badge">{t('common.state.optional')}</span>
                                  </Show>
                                </span>
                                <span class="run-step-head-right">
                                  <Show when={stepTokens()}>
                                    {(tok) => (
                                      <span class="run-step-dur">
                                        {formatCompactTokens(tok(), {
                                          thousandDecimals: 'adaptive',
                                          millionDecimals: 'adaptive',
                                          zeroFallback: '0',
                                        })}{' '}
                                        tok
                                      </span>
                                    )}
                                  </Show>
                                  <Show
                                    when={stepDur()}
                                    fallback={
                                      isStepSkipped() ? (
                                        <span class="muted">{t('desktop.operations.stepNotRun')}</span>
                                      ) : null
                                    }
                                  >
                                    {(d) => <span class="run-step-dur">{d()}</span>}
                                  </Show>
                                  <Icon name={expanded() ? 'up' : 'down'} />
                                </span>
                              </button>

                              <Show when={outcome()?.mapProgress?.total ? outcome()!.mapProgress : undefined}>
                                {(mp) => (
                                  <div class="flow-map-hairline-track is-step-edge" aria-hidden="true">
                                    <div
                                      class={['flow-map-hairline-fill', { 'has-failures': mp().failed > 0 }]}
                                      style={{
                                        width: `${Math.min(100, Math.max(0, Math.round((mp().completed / mp().total) * 100)))}%`,
                                      }}
                                    />
                                  </div>
                                )}
                              </Show>

                              <Show when={expanded()}>
                                <div class="run-step-detail">
                                  <Show when={outcome()?.mapProgress}>
                                    {(mp) => <FlowMapProgressRail progress={mp()} showHairline={false} />}
                                  </Show>
                                  <Show
                                    when={
                                      item().title &&
                                      item().instruction.trim() &&
                                      item().title!.trim() !== item().instruction.trim()
                                    }
                                  >
                                    <p class="run-step-instruction muted">{item().instruction}</p>
                                  </Show>

                                  <Show when={outcome()?.error}>
                                    <div class="run-step-error-box">
                                      <div class="run-io-head">
                                        <span class="run-io-label is-danger">{t('desktop.operations.stepError')}</span>
                                        <button
                                          type="button"
                                          class="text-link run-mini-link"
                                          onClick={() => void copyText(`${anchorKey()}:err`, outcome()!.error!)}
                                        >
                                          {copiedKey() === `${anchorKey()}:err`
                                            ? t('common.action.copied')
                                            : t('common.action.copy')}
                                        </button>
                                      </div>
                                      <pre class="run-code-mini is-danger">{outcome()!.error}</pre>
                                    </div>
                                  </Show>

                                  <Show
                                    when={outcome()?.typedAnswer && Object.keys(outcome()!.typedAnswer!).length > 0}
                                  >
                                    <div class="run-io-block">
                                      <div class="run-io-head">
                                        <span class="run-io-label">{t('desktop.operations.typedAnswer')}</span>
                                      </div>
                                      <pre class="run-code-mini">{JSON.stringify(outcome()!.typedAnswer, null, 2)}</pre>
                                    </div>
                                  </Show>

                                  <Show when={outputText()}>
                                    <div class="run-io-block">
                                      <div class="run-io-head">
                                        <span class="run-io-label">{t('desktop.operations.stepOutput')}</span>
                                        <div class="run-io-head-actions">
                                          <Show when={isLongOutput()}>
                                            <button
                                              type="button"
                                              class="text-link run-mini-link"
                                              onClick={() =>
                                                setFullOutputKeys((prev) => ({
                                                  ...prev,
                                                  [anchorKey()]: !prev[anchorKey()],
                                                }))
                                              }
                                            >
                                              {showFullOut()
                                                ? t('desktop.operations.collapseOutput')
                                                : t('desktop.operations.viewFullOutput')}
                                            </button>
                                          </Show>
                                          <button
                                            type="button"
                                            class="text-link run-mini-link"
                                            onClick={() => void copyText(`${anchorKey()}:out`, outputText())}
                                          >
                                            {copiedKey() === `${anchorKey()}:out`
                                              ? t('common.action.copied')
                                              : t('common.action.copy')}
                                          </button>
                                        </div>
                                      </div>
                                      <div class="run-step-md-output">
                                        <MarkdownContent
                                          text={
                                            isLongOutput() && !showFullOut()
                                              ? `${outputText().slice(0, 900)}…`
                                              : outputText()
                                          }
                                          disabled
                                        />
                                      </div>
                                    </div>
                                  </Show>

                                  <Show when={!hasDetail()}>
                                    <p class="muted run-step-empty">{t('desktop.operations.noStepDetail')}</p>
                                  </Show>

                                  <Show
                                    when={
                                      !props.active &&
                                      !props.flowArchived &&
                                      (props.onRunFromStep || props.onRunSoloStep)
                                    }
                                  >
                                    <div class="run-step-inline-actions">
                                      <Show when={props.onRunFromStep}>
                                        <button
                                          type="button"
                                          class="run-step-action-pill"
                                          onClick={() => props.onRunFromStep?.(item().id)}
                                        >
                                          <Icon name="play" />
                                          <span>{t('desktop.operations.runFromHere')}</span>
                                        </button>
                                      </Show>
                                      <Show when={props.onRunSoloStep}>
                                        <button
                                          type="button"
                                          class="run-step-action-pill"
                                          onClick={() => props.onRunSoloStep?.(item().id)}
                                        >
                                          <span>{t('desktop.operations.runSoloStep')}</span>
                                        </button>
                                      </Show>
                                    </div>
                                  </Show>
                                </div>
                              </Show>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </Show>

                  {/* 3. Unified Tool & Memory Calls (deduplicated Run.steps + tools.receipts) */}
                  <Show when={unifiedToolSteps().length > 0}>
                    <div class="run-step-group">
                      <Show when={missingEarlierCount() > 0}>
                        <button
                          type="button"
                          class="text-link run-mini-link"
                          disabled={loadingEarlierSteps()}
                          onClick={() => void loadEarlierSteps()}
                        >
                          {loadingEarlierSteps()
                            ? t('desktop.operations.loadingEarlierSteps')
                            : t('desktop.operations.loadEarlierSteps', { count: missingEarlierCount() })}
                        </button>
                      </Show>
                      <For each={unifiedToolSteps()} keyed={(step) => step.id}>
                        {(step) => {
                          const anchorKey = () => `step:${step().id}`;
                          const expanded = () => Boolean(expandedKeys()[anchorKey()]);
                          const isStepFailed = () => step().status === 'failed' || step().status === 'unknown';
                          const isStepRunning = () => step().status === 'running';
                          const stepDur = () => formatCompactDuration(step().startedAt, step().endedAt);
                          const inputText = () => step().inputPreview || step().summary || '';
                          const outputText = () => step().outputPreview || '';
                          const hasBothIo = () => Boolean(inputText() && (outputText() || step().error));
                          const showFullOut = () => Boolean(fullOutputKeys()[anchorKey()]);
                          const isLongOut = () => outputText().length > 720;

                          return (
                            <article
                              data-step-anchor={anchorKey()}
                              class={[
                                'run-step-card',
                                {
                                  'is-failed': isStepFailed(),
                                  'is-running': isStepRunning(),
                                  'is-focused': props.focusAnchor?.key === anchorKey(),
                                },
                              ]}
                            >
                              <button
                                type="button"
                                class="run-step-head"
                                aria-expanded={expanded() ? 'true' : 'false'}
                                onClick={() => toggleRow(anchorKey())}
                              >
                                <span class="run-step-head-left">
                                  <span
                                    class={[
                                      'run-step-dot',
                                      {
                                        'is-ok': step().status === 'confirmed',
                                        'is-failed': isStepFailed(),
                                        'is-live': isStepRunning(),
                                      },
                                    ]}
                                  />
                                  <span class="run-step-title">
                                    {formatSemanticStepLabel(step(), language()) || formatReadableToolName(step().name)}
                                  </span>
                                  <Show when={step().summary && !expanded()}>
                                    <span class="run-step-param">{step().summary}</span>
                                  </Show>
                                </span>
                                <span class="run-step-head-right">
                                  <Show when={stepDur()}>{(d) => <span class="run-step-dur">{d()}</span>}</Show>
                                  <Icon name={expanded() ? 'up' : 'down'} />
                                </span>
                              </button>

                              <Show when={expanded()}>
                                <div class="run-step-detail">
                                  <div class={['run-io-layout', { 'is-two-col': hasBothIo() }]}>
                                    <Show when={inputText()}>
                                      <div class="run-io-block">
                                        <div class="run-io-head">
                                          <span class="run-io-label">{t('desktop.operations.stepInput')}</span>
                                          <button
                                            type="button"
                                            class="text-link run-mini-link"
                                            onClick={() => void copyText(`${anchorKey()}:in`, inputText())}
                                          >
                                            {copiedKey() === `${anchorKey()}:in`
                                              ? t('common.action.copied')
                                              : t('common.action.copy')}
                                          </button>
                                        </div>
                                        <pre class="run-code-mini run-code-bounded">{inputText()}</pre>
                                      </div>
                                    </Show>

                                    <Show when={step().error}>
                                      <div class="run-io-block">
                                        <div class="run-io-head">
                                          <span class="run-io-label is-danger">
                                            {t('desktop.operations.stepError')}
                                          </span>
                                          <button
                                            type="button"
                                            class="text-link run-mini-link"
                                            onClick={() =>
                                              void copyText(
                                                `${anchorKey()}:err`,
                                                formatSemanticStepError(step().error, step().errorDetail, language()),
                                              )
                                            }
                                          >
                                            {copiedKey() === `${anchorKey()}:err`
                                              ? t('common.action.copied')
                                              : t('common.action.copy')}
                                          </button>
                                        </div>
                                        <pre class="run-code-mini is-danger">
                                          {formatSemanticStepError(step().error, step().errorDetail, language())}
                                        </pre>
                                      </div>
                                    </Show>

                                    <Show when={!step().error && outputText()}>
                                      <div class="run-io-block">
                                        <div class="run-io-head">
                                          <span class="run-io-label">
                                            {t('desktop.operations.stepOutput')}
                                            <Show
                                              when={step().outputTruncated && typeof step().outputBytes === 'number'}
                                            >
                                              {' · '}
                                              {t('desktop.operations.outputTruncatedBytes', {
                                                size: formatBytes(step().outputBytes!),
                                              })}
                                            </Show>
                                          </span>
                                          <div class="run-io-head-actions">
                                            <Show when={isLongOut()}>
                                              <button
                                                type="button"
                                                class="text-link run-mini-link"
                                                onClick={() =>
                                                  setFullOutputKeys((prev) => ({
                                                    ...prev,
                                                    [anchorKey()]: !prev[anchorKey()],
                                                  }))
                                                }
                                              >
                                                {showFullOut()
                                                  ? t('desktop.operations.collapseOutput')
                                                  : t('desktop.operations.viewFullOutput')}
                                              </button>
                                            </Show>
                                            <button
                                              type="button"
                                              class="text-link run-mini-link"
                                              onClick={() => void copyText(`${anchorKey()}:out`, outputText())}
                                            >
                                              {copiedKey() === `${anchorKey()}:out`
                                                ? t('common.action.copied')
                                                : t('common.action.copy')}
                                            </button>
                                          </div>
                                        </div>
                                        <pre class="run-code-mini run-code-bounded">
                                          {isLongOut() && !showFullOut()
                                            ? `${outputText().slice(0, 720)}…`
                                            : outputText()}
                                        </pre>
                                      </div>
                                    </Show>
                                  </div>

                                  <Show when={!inputText() && !outputText() && !step().error}>
                                    <p class="muted run-step-empty">{t('desktop.operations.noStepDetail')}</p>
                                  </Show>
                                </div>
                              </Show>
                            </article>
                          );
                        }}
                      </For>
                    </div>
                  </Show>

                  {/* 4. Named Child Runs / Delegations */}
                  <Show when={childRuns().length > 0}>
                    <div class="run-step-group">
                      <For each={childRuns()} keyed={(child) => child.id}>
                        {(child) => {
                          const targetName = () =>
                            child().targetName ||
                            props.targetNamesById?.get(child().target.id) ||
                            (child().required
                              ? t('desktop.operations.requiredChildRun')
                              : t('desktop.operations.optionalChildRun'));
                          const dur = () =>
                            typeof child().durationMs === 'number'
                              ? formatCompactDuration(undefined, undefined, child().durationMs)
                              : '';
                          const childStatus = () => (child().needsVerification ? 'unknown' : child().status);
                          return (
                            <a class="run-child-card" href={href(`runs/${child().childRunId}`)}>
                              <div class="run-step-head">
                                <span class="run-step-head-left">
                                  <Icon name={child().target.kind === 'flow' ? 'checklist' : 'sparkles'} />
                                  <span class="run-step-title">{targetName()}</span>
                                  <Show when={child().childKind === 'subagent' && child().toolProfile}>
                                    <span class="muted">· {child().toolProfile}</span>
                                  </Show>
                                  <Status value={childStatus()} />
                                  <Show when={!child().required}>
                                    <span class="run-step-badge">{t('common.state.optional')}</span>
                                  </Show>
                                </span>
                                <span class="run-step-head-right">
                                  <Show when={dur()}>{(d) => <span class="run-step-dur">{d()}</span>}</Show>
                                  <span class="run-child-inspect">{t('desktop.operations.viewChildRun')}</span>
                                  <Icon name="next" />
                                </span>
                              </div>
                              <Show when={child().error || child().resultExcerpt}>
                                <p
                                  class={[
                                    'run-child-excerpt',
                                    { 'is-error': Boolean(child().error && !child().resultExcerpt) },
                                  ]}
                                >
                                  {child().resultExcerpt || child().error}
                                </p>
                              </Show>
                            </a>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </div>
              }
            >
              <TraceWaterfall run={props.run} embedded onSelectStep={handleSelectWaterfallStep} />
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}
