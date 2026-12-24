import { formatCompactDuration, formatSemanticStepError } from '@tidehand/i18n';
import { createSignal, For, Show } from 'solid-js';
import type { RunStep } from '../../../shared/host';
import { invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { openSubagentDrilldown } from './subagent-drilldown-store';
import { formatShortWorktreeBranch } from './SubagentWorktreeSummaryCard';

function subagentDotClass(step: RunStep): string {
  if (step.subagent?.waitingAttentionId || step.subagent?.worktreeState === 'conflict') return 'is-warning';
  if (step.status === 'running') return 'is-running';
  if (step.status === 'failed') return 'is-failed';
  if (step.subagent?.stepLimitReached || step.subagent?.timedOut || step.subagent?.deliveryCheckPassed === false) {
    return 'is-warning';
  }
  if (step.status === 'confirmed') return 'is-confirmed';
  return 'is-pending';
}

export interface SubagentStepsGroupProps {
  readonly steps: readonly RunStep[];
}

/**
 * Calm L1 inline rail grouping sibling ephemeral subagent steps inside `MessageSteps`.
 * Zero nested card boxes: dot-separated secondary metadata, single-line activity preview,
 * hover/focus Run Details link and running stop button.
 */
export function SubagentStepsGroup(props: SubagentStepsGroupProps) {
  const { t, language } = usePreferences();
  const [stoppingIds, setStoppingIds] = createSignal<Record<string, boolean>>({});

  const runningCount = () => props.steps.filter((s) => s.status === 'running').length;
  const groupTitle = () => {
    const running = runningCount();
    const total = props.steps.length;
    if (running > 0) {
      if (total > running) {
        return t('desktop.execution.subagent.runningOfTotal', { running, total });
      }
      return t('desktop.execution.subagent.running', { count: running });
    }
    return t('desktop.execution.subagent.completed', { count: total });
  };

  async function handleStop(childRunId: string) {
    if (stoppingIds()[childRunId]) return;
    setStoppingIds((prev) => ({ ...prev, [childRunId]: true }));
    try {
      await invoke('runs.cancel', { runId: childRunId });
    } catch {
      // Child run may already have settled before the cancel IPC arrived.
    } finally {
      setStoppingIds((prev) => {
        const next = { ...prev };
        delete next[childRunId];
        return next;
      });
    }
  }

  return (
    <li class="subagent-group">
      <div class="subagent-group-head">
        <Icon name="sparkles" size="sm" />
        <span class="subagent-group-title">{groupTitle()}</span>
      </div>
      <ul class="subagent-group-list">
        <For each={props.steps}>
          {(step) => {
            const meta = () => step.subagent;
            const dur = () => formatCompactDuration(step.startedAt, step.endedAt);
            const metaParts = () => {
              const m = meta();
              if (!m) return [] as string[];
              const parts: string[] = [];
              if (m.mode === 'async') parts.push(t('desktop.execution.subagent.background'));
              if (m.readOnly) parts.push(t('desktop.execution.subagent.readOnly'));
              if (m.harnessKind) parts.push(m.harnessKind);
              if (m.modelId) parts.push(m.modelId);
              if (m.worktreeBranch) parts.push(formatShortWorktreeBranch(m.worktreeBranch));
              if (typeof m.worktreeFilesChanged === 'number' && m.worktreeFilesChanged > 0) {
                parts.push(`+${m.worktreeInsertions ?? 0} -${m.worktreeDeletions ?? 0}`);
              }
              if (m.worktreeState === 'conflict') {
                parts.push(
                  t('desktop.execution.subagent.worktreeConflict', {
                    count: Math.max(1, m.worktreeConflictCount ?? 1),
                  }),
                );
              } else if (m.worktreeState === 'merged') {
                parts.push(t('desktop.execution.subagent.worktreeMerged'));
              }
              if (typeof m.stepsCount === 'number' && typeof m.maxSteps === 'number' && m.stepsCount > 0) {
                parts.push(t('desktop.execution.subagent.stepsRatio', { steps: m.stepsCount, max: m.maxSteps }));
              }
              if (m.waitingAttentionId) parts.push(t('desktop.execution.subagent.waitingApproval'));
              if (m.reworkAttempted) parts.push(t('desktop.execution.subagent.reworked'));
              if (m.deliveryCheckPassed === false) parts.push(t('desktop.execution.subagent.deliveryFlagged'));
              if (m.stepLimitReached) parts.push(t('desktop.execution.subagent.partialBudget'));
              if (m.timedOut) parts.push(t('desktop.execution.subagent.timedOut'));
              const d = dur();
              if (d) parts.push(d);
              return parts;
            };
            const activity = () => meta()?.latestActivity || step.summary;
            const childRunId = () => meta()?.childRunId ?? '';

            return (
              <li class={`step-row subagent-item step-${step.status}`}>
                <span class={`step-status-dot ${subagentDotClass(step)}`} aria-hidden="true" />
                <span class="step-copy">
                  <span class="step-row-head subagent-item-head">
                    <span class="subagent-item-title-wrap">
                      <strong>{meta()?.role || step.label}</strong>
                      <Show when={metaParts().length > 0}>
                        <span class="subagent-item-meta">{metaParts().join(' · ')}</span>
                      </Show>
                    </span>
                    <span class="subagent-item-actions">
                      <Show when={step.status === 'running' && childRunId()}>
                        <button
                          type="button"
                          class="subagent-action-btn is-danger"
                          disabled={Boolean(stoppingIds()[childRunId()])}
                          title={t('desktop.execution.subagent.stop')}
                          aria-label={t('desktop.execution.subagent.stop')}
                          onClick={() => void handleStop(childRunId())}
                        >
                          <Icon name="close" size="xs" />
                        </button>
                      </Show>
                      <Show when={childRunId()}>
                        <a
                          class="subagent-details-link"
                          href={href(`runs/${childRunId()}`)}
                          onClick={(e) => {
                            if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                            e.preventDefault();
                            openSubagentDrilldown({
                              childRunId: childRunId(),
                              role: meta()?.role || step.label,
                              harnessKind: meta()?.harnessKind,
                              modelId: meta()?.modelId,
                            });
                          }}
                        >
                          <span>{t('desktop.execution.subagent.viewRun')}</span>
                          <Icon name="next" size="xs" />
                        </a>
                      </Show>
                    </span>
                  </span>
                  <Show when={activity()}>
                    <small class="muted subagent-item-activity">{activity()}</small>
                  </Show>
                  <Show when={step.error && step.status !== 'confirmed'}>
                    <small class="step-error">
                      {formatSemanticStepError(step.error, step.errorDetail, language())}
                    </small>
                  </Show>
                </span>
              </li>
            );
          }}
        </For>
      </ul>
    </li>
  );
}
