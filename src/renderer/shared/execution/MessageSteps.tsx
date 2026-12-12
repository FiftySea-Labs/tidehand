import { formatCompactDuration } from '@tidehand/i18n';
import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import type { FlowStepKindShared } from '../../../shared/flow-graph';
import type { Run, RunStep, RunStepNote } from '../../../shared/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Collapse } from '../../ui/Collapse';
import { Icon } from '../../ui/icons';
import { StreamingIndicator } from '../../ui/StreamingIndicator';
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

type StepTimelineEntry = { kind: 'note'; id: string; text: string } | { kind: 'step'; id: string; step: RunStep };

function buildStepTimeline(steps: readonly RunStep[], notes: readonly RunStepNote[]): StepTimelineEntry[] {
  if (notes.length === 0) {
    return steps.map((step) => ({ kind: 'step', id: `step:${step.id}`, step }));
  }
  const sortedNotes = [...notes].sort((a, b) => a.afterStepCount - b.afterStepCount || a.createdAt - b.createdAt);
  const out: StepTimelineEntry[] = [];
  let noteIdx = 0;
  for (let i = 0; i < steps.length; i += 1) {
    while (noteIdx < sortedNotes.length && sortedNotes[noteIdx]!.afterStepCount <= i) {
      const note = sortedNotes[noteIdx++]!;
      const text = note.text.trim();
      if (text) out.push({ kind: 'note', id: `note:${note.id}`, text });
    }
    const step = steps[i]!;
    out.push({ kind: 'step', id: `step:${step.id}`, step });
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

function formatStepError(error: string | undefined, errorDetail: string | undefined, t: DesktopTranslate): string {
  if (!error) return '';
  let label = error;
  switch (error) {
    case 'INVALID_FIELD':
      label = t('desktop.execution.invalidParameter');
      break;
    case 'FLOW_INPUT_REQUIRED':
      label = t('desktop.execution.missingRequiredInput');
      break;
    case 'INVALID_FLOW_INPUT':
      label = t('desktop.execution.invalidFlowInput');
      break;
    case 'MCP_INVALID_TOOL_INPUT':
      label = t('domain.status.MCP_INVALID_TOOL_INPUT');
      break;
    case 'TOOL_APPROVAL_DENIED':
      label = t('desktop.execution.approvalDeclined');
      break;
    case 'TOOL_PERMISSION_REQUIRED':
      label = t('desktop.execution.permissionRequired');
      break;
    case 'RESOURCE_OUT_OF_SCOPE':
      label = t('desktop.execution.pathOutsideAllowedScope');
      break;
    case 'SENSITIVE_PATH_BLOCKED':
      label = t('desktop.execution.protectedPathBlocked');
      break;
    case 'WORKSPACE_NOT_BOUND':
      label = t('desktop.execution.workspaceNotBound');
      break;
    case 'EDIT_TARGET_NOT_FOUND':
      label = t('desktop.execution.targetTextNotFound');
      break;
    case 'INVALID_DIRECTORY':
      label = t('desktop.execution.invalidDirectory');
      break;
    case 'OBJECT_CALL_CYCLE':
      label = t('desktop.execution.callCycleBlocked');
      break;
    case 'OBJECT_CALL_DEPTH':
      label = t('desktop.execution.maxCallDepthExceeded');
      break;
    default:
      break;
  }
  return errorDetail ? `${label} · ${errorDetail}` : label;
}

/**
 * Compact reasoning and tool-step summary bar shared by BOT conversations and Flow runs.
 * Optionally renders declared Flow step completion progress alongside live tool/child steps.
 */
export function MessageSteps(props: {
  run?: Run;
  active?: boolean;
  hasFinalText?: boolean;
  declaredSteps?: DeclaredFlowStep[];
  stepResults?: Record<string, StepOutcomeRecord>;
  defaultOpen?: boolean;
}) {
  const { t } = usePreferences();
  const [userOverride, setUserOverride] = createSignal<StepsDisclosureOverride>(
    props.defaultOpen ? 'expanded' : 'auto',
  );
  const [pinnedToBottom, setPinnedToBottom] = createSignal(true);
  const [hasOverflow, setHasOverflow] = createSignal(false);
  let reasoningScrollEl: HTMLDivElement | undefined;
  let rafId: number | undefined;

  const reasoning = () => props.run?.reasoning?.trim() ?? '';
  const steps = () => props.run?.steps ?? [];
  const stepNotes = () => props.run?.stepNotes ?? [];
  const timeline = createMemo(() => buildStepTimeline(steps(), stepNotes()));
  const declared = () => props.declaredSteps ?? [];
  const hasContent = () =>
    reasoning().length > 0 || steps().length > 0 || stepNotes().length > 0 || declared().length > 0;
  const duration = () => formatDuration(props.run?.startedAt ?? props.run?.createdAt, props.run?.endedAt);
  const isLiveThinking = () => Boolean(props.active) && reasoning().length > 0 && !props.hasFinalText;

  const open = createMemo(() =>
    resolveStepsOpenState({
      userOverride: userOverride(),
      isLiveThinking: isLiveThinking(),
    }),
  );

  // Reset manual disclosure override only when switching away from a previous run ID.
  // Same-run streaming updates produce new `props.run` object references and must not
  // overwrite the user's explicit expand/collapse or scroll-pause state.
  const runId = createMemo(() => props.run?.id);
  let prevRunId: string | undefined = props.run?.id;

  createEffect(runId, (id) => {
    if (id === prevRunId) return;
    const shouldReset = shouldResetRunDisclosure(prevRunId, id);
    prevRunId = id;
    if (!shouldReset) return;
    setUserOverride(props.defaultOpen ? 'expanded' : 'auto');
    setPinnedToBottom(true);
    setHasOverflow(false);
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

  onCleanup(() => {
    if (rafId !== undefined) cancelAnimationFrame(rafId);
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
      const running = steps().find((step) => step.status === 'running');
      if (props.active && running) {
        parts.push(running.label);
      } else {
        parts.push(t('desktop.execution.stepsCount', { count: steps().length }));
      }
    } else if (declared().length > 0) {
      parts.push(t('desktop.execution.plannedStepsCount', { count: declared().length }));
    } else if (stepNotes().length > 0 && parts.length === 0) {
      parts.push(
        props.active
          ? t('desktop.execution.thinking')
          : t('desktop.execution.progressNotesCount', { count: stepNotes().length }),
      );
    }
    if (!reasoning() && !props.active && duration()) {
      parts.push(duration());
    }
    return parts.join(' · ');
  };

  return (
    <Show when={hasContent()}>
      <div class={['message-steps', { 'is-active': props.active, 'is-open': open() }]}>
        <button
          type="button"
          class="message-steps-toggle"
          aria-expanded={open() ? 'true' : 'false'}
          onClick={toggleOpen}
        >
          <span class="message-steps-chevron" aria-hidden="true">
            <Icon name="next" size="xs" />
          </span>
          <Show when={props.active} fallback={<span class="message-steps-summary">{summaryLabel()}</span>}>
            <StreamingIndicator compact label={summaryLabel()} class="message-steps-live" />
          </Show>
        </button>
        <Collapse open={open()}>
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
                                <strong>{step.label}</strong>
                                <Show when={step.startedAt && step.endedAt}>
                                  <span class="step-duration">{formatDuration(step.startedAt, step.endedAt)}</span>
                                </Show>
                              </span>
                              <Show when={step.summary}>
                                <small class="muted">{step.summary}</small>
                              </Show>
                              <Show when={step.error && step.status !== 'confirmed'}>
                                <small class="step-error">{formatStepError(step.error, step.errorDetail, t)}</small>
                              </Show>
                            </span>
                          </li>
                        );
                      })()}
                    </Show>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={props.run?.id}>
              <a class="message-meta-link" href={href(`runs/${props.run!.id}`)}>
                {t('desktop.base.runDetails')}
              </a>
            </Show>
          </div>
        </Collapse>
      </div>
    </Show>
  );
}
