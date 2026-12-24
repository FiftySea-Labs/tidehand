import { countNonEmptyStepNotes, getLatestStepNoteText, hasVisibleRunActivity } from '@tidehand/composer-kit';
import {
  extractLatestThinkingSnippet,
  formatCompactDuration,
  formatSemanticStepError,
  formatSemanticStepLabel,
  formatToolPreparingLabel,
} from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { FlowStepKindShared } from '../../../shared/flow-graph';
import type { Run, RunStep, RunStepNote } from '../../../shared/host';
import { invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
import { summarizeSettledStepCategories } from './step-rail-summary';
import { SubagentStepsGroup } from './SubagentStepsGroup';
import { SubagentWorktreeSummaryCard } from './SubagentWorktreeSummaryCard';
import {
  nextStepsOverrideOnToggle,
  resolveStepsOpenState,
  type StepsDisclosureOverride,
  shouldResetRunDisclosure,
} from './steps-disclosure';

export interface DeclaredFlowStep {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind?: FlowStepKindShared;
}

export interface StepOutcomeRecord {
  status: string;
  required: boolean;
  error?: string;
}

type StepTimelineEntry =
  | { kind: 'note'; id: string; text: string }
  | { kind: 'step'; id: string; step: RunStep }
  | { kind: 'subagent_group'; id: string; steps: RunStep[] };

function appendStepToTimeline(out: StepTimelineEntry[], step: RunStep): void {
  const batchId = step.kind === 'child_run' ? step.subagent?.batchId : undefined;
  if (batchId) {
    const existing = out.find(
      (entry): entry is Extract<StepTimelineEntry, { kind: 'subagent_group' }> =>
        entry.kind === 'subagent_group' && entry.id === `subagent-group:${batchId}`,
    );
    if (existing) {
      existing.steps.push(step);
      return;
    }
    out.push({ kind: 'subagent_group', id: `subagent-group:${batchId}`, steps: [step] });
    return;
  }
  out.push({ kind: 'step', id: `step:${step.id}`, step });
}

function buildStepTimeline(steps: readonly RunStep[], notes: readonly RunStepNote[]): StepTimelineEntry[] {
  const out: StepTimelineEntry[] = [];
  if (notes.length === 0) {
    for (const step of steps) appendStepToTimeline(out, step);
    return out;
  }
  const sortedNotes = [...notes].sort((a, b) => a.afterStepCount - b.afterStepCount || a.createdAt - b.createdAt);
  let noteIdx = 0;
  for (let i = 0; i < steps.length; i += 1) {
    while (noteIdx < sortedNotes.length && sortedNotes[noteIdx]!.afterStepCount <= i) {
      const note = sortedNotes[noteIdx++]!;
      const text = note.text.trim();
      if (text) out.push({ kind: 'note', id: `note:${note.id}`, text });
    }
    appendStepToTimeline(out, steps[i]!);
  }
  while (noteIdx < sortedNotes.length) {
    const note = sortedNotes[noteIdx++]!;
    const text = note.text.trim();
    if (text) out.push({ kind: 'note', id: `note:${note.id}`, text });
  }
  return out;
}

const formatDuration = (startedAt?: number, endedAt?: number): string => formatCompactDuration(startedAt, endedAt);

function declaredStepDotClass(status?: string): string {
  if (status === 'succeeded') return 'is-confirmed';
  if (status === 'failed') return 'is-failed';
  if (status === 'running') return 'is-running';
  return 'is-pending';
}

function runtimeStepDotClass(step: RunStep): string {
  if (step.status === 'confirmed') return 'is-confirmed';
  if (step.status === 'failed') return 'is-failed';
  if (step.status === 'running') return 'is-running';
  return 'is-pending';
}

/**
 * Compact reasoning and tool-step summary bar shared by BOT conversations and Flow runs.
 * Defaults to a single collapsed row with an inline rolling thinking/step ticker while live,
 * and exposes a single Run Details link at the trailing edge of the bar.
 */
export function MessageSteps(props: {
  run?: Run;
  active?: boolean;
  hasFinalText?: boolean;
  declaredSteps?: DeclaredFlowStep[];
  stepResults?: Record<string, StepOutcomeRecord>;
  defaultOpen?: boolean;
  hideRunDetailsLink?: boolean;
  onCollapse?: () => void;
}) {
  const { t, language } = usePreferences();
  const [userOverride, setUserOverride] = createSignal<StepsDisclosureOverride>(
    props.defaultOpen ? 'expanded' : 'auto',
  );
  const [pinnedToBottom, setPinnedToBottom] = createSignal(true);
  const [hasOverflow, setHasOverflow] = createSignal(false);
  const [tickerText, setTickerText] = createSignal('');
  const [tickerSeq, setTickerSeq] = createSignal(0);
  const [hydratedReasoning, setHydratedReasoning] = createSignal<{ runId: string; text: string }>();
  let tickerTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTickerSwapAt = 0;
  let reasoningScrollEl: HTMLDivElement | undefined;
  let rafId: number | undefined;
  let hydratingReasoningForRunId: string | undefined;
  let attemptedHydrationRunId: string | undefined;

  const reasoning = () => {
    const id = props.run?.id;
    const hydrated = hydratedReasoning();
    if (id && hydrated?.runId === id) return hydrated.text;
    return props.run?.reasoning?.trim() ?? '';
  };
  const steps = () => props.run?.steps ?? [];
  const stepNotes = () => props.run?.stepNotes ?? [];
  const nonEmptyStepNoteCount = () => countNonEmptyStepNotes(stepNotes());
  const timeline = createMemo(() => buildStepTimeline(steps(), stepNotes()));
  const declared = () => props.declaredSteps ?? [];
  const hasContent = () =>
    hasVisibleRunActivity({
      reasoning: props.run?.reasoning,
      steps: props.run?.steps,
      stepNotes: props.run?.stepNotes,
      declaredSteps: props.declaredSteps,
      toolPreparing: props.active ? props.run?.toolPreparing : undefined,
    });
  const duration = () => formatDuration(props.run?.startedAt ?? props.run?.createdAt, props.run?.endedAt);
  const isLiveThinking = () => Boolean(props.active) && reasoning().length > 0 && !props.hasFinalText;

  const open = createMemo(() =>
    resolveStepsOpenState({
      userOverride: userOverride(),
      isLiveThinking: isLiveThinking(),
    }),
  );

  // Notify parent scroll controller whenever an expanded reasoning/steps rail collapses
  // so near-bottom readers cleanly re-engage follow-tail after layout shrinks.
  let wasOpen = false;
  let collapseRafId: number | undefined;
  createEffect(open, (nextOpen) => {
    if (wasOpen && !nextOpen && props.onCollapse) {
      if (collapseRafId !== undefined) cancelAnimationFrame(collapseRafId);
      collapseRafId = requestAnimationFrame(() => {
        collapseRafId = undefined;
        props.onCollapse?.();
      });
    }
    wasOpen = nextOpen;
  });

  // Reset manual disclosure override only when switching away from a previous run ID.
  // Same-run streaming updates produce new `props.run` object references and must not
  // overwrite the user's explicit expand/collapse or scroll-pause state.
  const runId = createMemo(() => props.run?.id);
  let prevRunId: string | undefined = untrack(() => props.run?.id);

  createEffect(runId, (id) => {
    if (id === prevRunId) return;
    const shouldReset = shouldResetRunDisclosure(prevRunId, id);
    prevRunId = id;
    if (!shouldReset) return;
    hydratingReasoningForRunId = undefined;
    attemptedHydrationRunId = undefined;
    setHydratedReasoning(undefined);
    setUserOverride(props.defaultOpen ? 'expanded' : 'auto');
    setPinnedToBottom(true);
    setHasOverflow(false);
  });

  // Lazily hydrate full settled reasoning via `runs.get` only when the reader expands a
  // truncated `projection: 'chat'` run, keeping collapsed list payloads lightweight and
  // avoiding retry loops on failure or empty responses across subsequent `runs.list` refreshes.
  const hydrationTrigger = createMemo(() => {
    const id = props.run?.id;
    const isOpen = open();
    if (!isOpen) return '';
    if (!id || !props.run?.reasoningTruncated || props.active) return '';
    return id;
  });

  createEffect(hydrationTrigger, (id) => {
    if (!id) {
      if (!untrack(open)) attemptedHydrationRunId = undefined;
      return;
    }
    if (
      untrack(hydratedReasoning)?.runId === id ||
      hydratingReasoningForRunId === id ||
      attemptedHydrationRunId === id
    ) {
      return;
    }
    hydratingReasoningForRunId = id;
    attemptedHydrationRunId = id;
    void invoke<Run>('runs.get', { runId: id })
      .then((full) => {
        if (hydratingReasoningForRunId !== id) return;
        const text = full?.reasoning?.trim();
        if (text) setHydratedReasoning({ runId: id, text });
      })
      .catch(() => {
        // Keep showing the 2,000-char prefix if full hydration fails; collapsing & reopening retries once.
      })
      .finally(() => {
        if (hydratingReasoningForRunId === id) hydratingReasoningForRunId = undefined;
      });
  });

  createEffect(
    () => ({ len: reasoning().length, isOpen: open(), live: isLiveThinking() }),
    ({ isOpen, live }) => {
      if (!isOpen) return;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        const el = reasoningScrollEl;
        if (!el) return;
        const overflow = el.scrollHeight > el.clientHeight + 6;
        setHasOverflow(overflow);
        if (live && pinnedToBottom()) {
          el.scrollTop = el.scrollHeight;
        }
      });
      return () => {
        if (rafId !== undefined) {
          cancelAnimationFrame(rafId);
          rafId = undefined;
        }
      };
    },
  );

  const runningStep = createMemo(() => steps().find((step) => step.status === 'running'));
  const liveTickerCandidate = createMemo(() => {
    if (!props.active) return '';
    const preparing = props.run?.toolPreparing;
    if (preparing?.active) {
      const preparingLabel = formatToolPreparingLabel(preparing, language());
      if (preparingLabel) return preparingLabel;
    }
    const running = runningStep();
    const stepLabel = running ? formatSemanticStepLabel(running, language()) : undefined;
    const tickerSource = reasoning() || getLatestStepNoteText(stepNotes());
    return extractLatestThinkingSnippet(tickerSource, stepLabel);
  });

  createEffect(liveTickerCandidate, (next) => {
    if (!next) {
      if (tickerTimer) clearTimeout(tickerTimer);
      tickerTimer = undefined;
      setTickerText('');
      return;
    }
    const currentTicker = untrack(tickerText);
    if (next === currentTicker) return;
    const applySwap = () => {
      tickerTimer = undefined;
      lastTickerSwapAt = Date.now();
      setTickerText(next);
      setTickerSeq((n) => n + 1);
    };
    const elapsed = Date.now() - lastTickerSwapAt;
    if (!currentTicker || elapsed >= 380) {
      if (tickerTimer) clearTimeout(tickerTimer);
      applySwap();
    } else {
      if (tickerTimer) clearTimeout(tickerTimer);
      tickerTimer = setTimeout(applySwap, 380 - elapsed);
    }
  });

  onCleanup(() => {
    hydratingReasoningForRunId = undefined;
    if (rafId !== undefined) cancelAnimationFrame(rafId);
    if (collapseRafId !== undefined) cancelAnimationFrame(collapseRafId);
    if (tickerTimer) clearTimeout(tickerTimer);
  });

  function handleReasoningScroll(e: Event) {
    const el = e.currentTarget as HTMLDivElement;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setHasOverflow(el.scrollHeight > el.clientHeight + 6);
    if (distance > 24) {
      setPinnedToBottom(false);
    } else if (distance <= 12) {
      setPinnedToBottom(true);
    }
  }

  function jumpToLatestReasoning() {
    setPinnedToBottom(true);
    const el = reasoningScrollEl;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }

  function toggleOpen() {
    setUserOverride(nextStepsOverrideOnToggle(open()));
  }

  const summaryLabel = () => {
    const parts: string[] = [];
    if (reasoning()) {
      parts.push(
        props.active
          ? t('desktop.execution.thinking')
          : duration()
            ? t('desktop.execution.thoughtFor', { duration: duration() })
            : t('desktop.execution.thought'),
      );
    }
    if (steps().length > 0) {
      const running = runningStep();
      if (props.active && running) {
        if (!showInlineTicker()) {
          parts.push(formatSemanticStepLabel(running, language()));
        }
      } else {
        parts.push(t('desktop.execution.stepsCount', { count: steps().length }));
      }
    } else if (declared().length > 0) {
      parts.push(t('desktop.execution.plannedStepsCount', { count: declared().length }));
    } else if (nonEmptyStepNoteCount() > 0 && parts.length === 0) {
      parts.push(
        props.active
          ? t('desktop.execution.thinking')
          : t('desktop.execution.progressNotesCount', { count: nonEmptyStepNoteCount() }),
      );
    }
    if (!reasoning() && !props.active && duration()) {
      parts.push(duration());
    }
    return parts.join(' · ');
  };

  const settledSemanticHint = createMemo(() => {
    if (props.active || steps().length === 0) return undefined;
    const summary = summarizeSettledStepCategories(steps());
    if (summary.length === 0) return undefined;
    return summary
      .map(({ category, count }) => {
        if (category === 'read') return t('desktop.execution.stepCatRead', { count });
        if (category === 'edit') return t('desktop.execution.stepCatEdit', { count });
        if (category === 'shell') return t('desktop.execution.stepCatShell', { count });
        return t('desktop.execution.stepCatWeb', { count });
      })
      .join(' · ');
  });

  const hasExpandableBody = () =>
    reasoning().length > 0 || steps().length > 0 || declared().length > 0 || nonEmptyStepNoteCount() > 0;
  const effectiveOpen = () => hasExpandableBody() && open();
  const showInlineTicker = () => Boolean(props.active) && !effectiveOpen() && tickerText().length > 0;

  return (
    <Show when={hasContent()}>
      <div class={['message-steps', { 'is-active': props.active, 'is-open': effectiveOpen() }]}>
        <div class="message-steps-bar">
          <Show
            when={hasExpandableBody()}
            fallback={
              <div class="message-steps-toggle">
                <Show when={props.active} fallback={<span class="message-steps-summary">{summaryLabel()}</span>}>
                  <StreamingIndicator compact label={summaryLabel()} class="message-steps-live" />
                </Show>
                <Show when={settledSemanticHint()}>
                  {(hint) => <span class="message-steps-semantic-hint">· {hint()}</span>}
                </Show>
                <Show when={showInlineTicker()}>
                  <span class="message-steps-ticker" aria-live="polite">
                    <For each={[tickerSeq()]}>
                      {() => <span class="message-steps-ticker-line">{tickerText()}</span>}
                    </For>
                  </span>
                </Show>
              </div>
            }
          >
            <button
              type="button"
              class="message-steps-toggle"
              aria-expanded={effectiveOpen() ? 'true' : 'false'}
              onClick={toggleOpen}
            >
              <span class="message-steps-chevron" aria-hidden="true">
                <Icon name="next" size="xs" />
              </span>
              <Show when={props.active} fallback={<span class="message-steps-summary">{summaryLabel()}</span>}>
                <StreamingIndicator compact label={summaryLabel()} class="message-steps-live" />
              </Show>
              <Show when={settledSemanticHint()}>
                {(hint) => <span class="message-steps-semantic-hint">· {hint()}</span>}
              </Show>
              <Show when={showInlineTicker()}>
                <span class="message-steps-ticker" aria-live="polite">
                  <For each={[tickerSeq()]}>{() => <span class="message-steps-ticker-line">{tickerText()}</span>}</For>
                </span>
              </Show>
            </button>
          </Show>
          <Show when={props.run?.id && !props.hideRunDetailsLink}>
            <span class="message-steps-sep" aria-hidden="true">
              ·
            </span>
            <a class="message-steps-details-link" href={href(`runs/${props.run!.id}`)}>
              {t('desktop.base.runDetails')}
            </a>
          </Show>
        </div>
        <Show when={hasExpandableBody()}>
          <Collapse open={effectiveOpen()}>
            <div class="message-steps-body">
              <Show when={declared().length > 0}>
                <ul class="step-list step-list-declared">
                  <For each={declared()}>
                    {(item, index) => {
                      const outcome = () => props.stepResults?.[item.id];
                      const state = () => {
                        if (outcome()?.status) return outcome()!.status;
                        if (props.run?.status === 'succeeded') return 'succeeded';
                        if (props.active) return 'running';
                        return 'pending';
                      };
                      const cls = () =>
                        state() === 'succeeded' ? 'confirmed' : state() === 'failed' ? 'failed' : 'pending';
                      return (
                        <li class={`step-row step-${cls()}`}>
                          <span class={`step-status-dot ${declaredStepDotClass(state())}`} aria-hidden="true" />
                          <span class="step-copy">
                            <span class="step-row-head">
                              <strong>
                                {index() + 1}. {item.instruction}
                                <Show when={!item.required}>
                                  <span class="muted"> · {t('common.state.optional')}</span>
                                </Show>
                              </strong>
                            </span>
                            <Show when={outcome()?.error}>
                              <small class="step-error">{outcome()!.error}</small>
                            </Show>
                          </span>
                        </li>
                      );
                    }}
                  </For>
                </ul>
              </Show>
              <Show when={reasoning()}>
                <div class={['reasoning-rail-wrap', { 'is-live': isLiveThinking(), 'has-overflow': hasOverflow() }]}>
                  <div
                    ref={reasoningScrollEl}
                    class={['reasoning-rail', { 'is-live-rolling': isLiveThinking() }]}
                    onScroll={handleReasoningScroll}
                  >
                    <p class="live-wrap">{reasoning()}</p>
                  </div>
                  <Show when={isLiveThinking() && !pinnedToBottom() && hasOverflow()}>
                    <button
                      type="button"
                      class="reasoning-latest-pill"
                      onClick={jumpToLatestReasoning}
                      aria-label={t('desktop.nav.latest')}
                    >
                      <Icon name="down" size="xs" />
                      <span>{t('desktop.nav.latest')}</span>
                    </button>
                  </Show>
                </div>
              </Show>
              <Show when={timeline().length > 0}>
                <ul class="step-list">
                  <For each={timeline()} keyed={(entry) => entry.id}>
                    {(entryAccessor) => (
                      <Show
                        when={entryAccessor().kind === 'subagent_group'}
                        fallback={
                          <Show
                            when={entryAccessor().kind === 'step'}
                            fallback={
                              <li class="step-note-row">
                                <p class="step-note-text">
                                  {(() => {
                                    const e = entryAccessor();
                                    return e.kind === 'note' ? e.text : '';
                                  })()}
                                </p>
                              </li>
                            }
                          >
                            {(() => {
                              const e = entryAccessor();
                              const step = e.kind === 'step' ? e.step : undefined;
                              if (!step) return null;
                              return (
                                <li class={`step-row step-${step.status}`}>
                                  <span class={`step-status-dot ${runtimeStepDotClass(step)}`} aria-hidden="true" />
                                  <span class="step-copy">
                                    <span class="step-row-head">
                                      <strong>{formatSemanticStepLabel(step, language())}</strong>
                                      <Show when={step.startedAt && step.endedAt}>
                                        <span class="step-duration">
                                          {formatDuration(step.startedAt, step.endedAt)}
                                        </span>
                                      </Show>
                                    </span>
                                    <Show when={step.summary}>
                                      <small class="muted">{step.summary}</small>
                                    </Show>
                                    <Show when={step.error && step.status !== 'confirmed'}>
                                      <small class="step-error">
                                        {formatSemanticStepError(step.error, step.errorDetail, language())}
                                      </small>
                                    </Show>
                                  </span>
                                </li>
                              );
                            })()}
                          </Show>
                        }
                      >
                        {(() => {
                          const e = entryAccessor();
                          return e.kind === 'subagent_group' ? <SubagentStepsGroup steps={e.steps} /> : null;
                        })()}
                      </Show>
                    )}
                  </For>
                </ul>
              </Show>
            </div>
          </Collapse>
        </Show>
        <SubagentWorktreeSummaryCard steps={steps()} />
      </div>
    </Show>
  );
}
