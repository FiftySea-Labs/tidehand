import { formatCompactDuration, formatSemanticStepError, formatSemanticStepLabel } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Loading as SolidLoading, Show } from 'solid-js';
import type { Run, RunStep } from '../../../shared/host';
import type { SubagentExecutionRecord } from '../../../shared/subagents';
import { invoke } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { InlineAttentionCard } from './InlineAttentionCard';
import { closeSubagentDrilldown, subagentDrilldownTarget } from './subagent-drilldown-store';
import { formatShortWorktreeBranch, SubagentWorktreeSummaryCard } from './SubagentWorktreeSummaryCard';
import './styles/subagent-drilldown.css';

interface SubagentInspectPayload {
  childRunId: string;
  execution?: SubagentExecutionRecord;
  run?: {
    id: string;
    status: string;
    text?: string;
    textTruncated?: boolean;
    error?: string;
    errorDetail?: unknown;
    steps: RunStep[];
    totalStepCount?: number;
    actualModel?: { modelId?: string };
    timing?: { durationMs?: number };
    createdAt?: number;
    startedAt?: number;
    endedAt?: number;
  };
  pendingAttention?: {
    id: string;
    kind?: string;
    title?: string;
  };
}

const TERMINAL_STATUSES = new Set(['succeeded', 'partial', 'failed', 'cancelled', 'interrupted', 'completed']);
const NON_RETRYABLE_ERROR_CODES = new Set([
  'ACL_FORBIDDEN',
  'OWNER_ONLY',
  'NOT_FOUND',
  'RUN_NOT_FOUND',
  'METHOD_NOT_FOUND',
  'REMOTE_ACTION_NOT_ALLOWED',
]);
const MAX_TRANSIENT_POLL_ERRORS = 3;

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const rec = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
  if (typeof rec.cause?.code === 'string' && rec.cause.code.trim()) return rec.cause.code.trim();
  return undefined;
}

function statusDotClass(status: string | undefined, hasAttention: boolean, deliveryFlagged: boolean): string {
  if (hasAttention || deliveryFlagged || status === 'waiting_approval' || status === 'waiting_input') {
    return 'is-warning';
  }
  if (status === 'failed' || status === 'cancelled' || status === 'interrupted') return 'is-failed';
  if (status === 'succeeded' || status === 'completed' || status === 'confirmed') return 'is-confirmed';
  if (status === 'partial') return 'is-warning';
  return 'is-running';
}

/**
 * Calm in-conversation slide-over drawer for inspecting a single subagent's live steps,
 * inline L3 bubbling approvals, delivery check receipt, and output without navigating
 * away from the parent chat. Pressing `Escape` immediately returns to the parent view.
 */
export function SubagentDrilldownDrawer() {
  const { t, language } = usePreferences();
  const [data, setData] = createSignal<SubagentInspectPayload | undefined>(undefined);
  const [loading, setLoading] = createSignal(false);
  const [loadError, setLoadError] = createSignal<{ code?: string; retryable: boolean } | undefined>(undefined);
  const [retryNonce, setRetryNonce] = createSignal(0);
  const [stopping, setStopping] = createSignal(false);

  createEffect(
    () => ({ active: subagentDrilldownTarget(), nonce: retryNonce() }),
    ({ active }) => {
      if (!active) {
        setData(undefined);
        setLoading(false);
        setLoadError(undefined);
        return;
      }

      let cancelled = false;
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      let consecutiveErrors = 0;

      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          closeSubagentDrilldown();
        }
      };
      window.addEventListener('keydown', onKeyDown);

      const fetchInspect = async (initial: boolean) => {
        if (initial) {
          setLoading(true);
          setLoadError(undefined);
        }
        try {
          const res = await invoke<SubagentInspectPayload>('subagents.inspect', { childRunId: active.childRunId });
          if (cancelled) return;
          consecutiveErrors = 0;
          setLoadError(undefined);
          setData(res);
          const status = res.run?.status ?? res.execution?.status;
          if (!status || !TERMINAL_STATUSES.has(status)) {
            pollTimer = setTimeout(() => void fetchInspect(false), 1_200);
          }
        } catch (err) {
          if (cancelled) return;
          const code = extractErrorCode(err);
          const nonRetryable = Boolean(code && NON_RETRYABLE_ERROR_CODES.has(code));
          consecutiveErrors += 1;
          if (nonRetryable || consecutiveErrors >= MAX_TRANSIENT_POLL_ERRORS) {
            setLoadError({ code, retryable: !nonRetryable });
          } else {
            const backoffMs = Math.min(5_000, 1_500 * consecutiveErrors);
            pollTimer = setTimeout(() => void fetchInspect(false), backoffMs);
          }
        } finally {
          if (!cancelled && initial) setLoading(false);
        }
      };

      void fetchInspect(true);

      return () => {
        cancelled = true;
        if (pollTimer) clearTimeout(pollTimer);
        window.removeEventListener('keydown', onKeyDown);
      };
    },
  );

  async function handleStop(childRunId: string) {
    if (stopping()) return;
    setStopping(true);
    try {
      await invoke('runs.cancel', { runId: childRunId });
    } catch {
      // Child run may already have settled before cancel arrived.
    } finally {
      setStopping(false);
    }
  }

  return (
    <Show when={subagentDrilldownTarget()}>
      {(active) => {
        const payload = () => data();
        const status = () => payload()?.run?.status ?? payload()?.execution?.status ?? 'running';
        const isRunning = () => !TERMINAL_STATUSES.has(status());
        const hasAttention = () => Boolean(payload()?.pendingAttention);
        const attentionScopedRuns = (): Run[] => {
          const p = payload();
          const rid = p?.run?.id ?? active().childRunId;
          if (!rid || !p?.pendingAttention) return [];
          return [
            {
              id: rid,
              status: (p.run?.status ?? 'waiting_approval') as Run['status'],
              lastSeq: 0,
              text: p.run?.text ?? '',
              steps: p.run?.steps ?? [],
              createdAt: p.run?.createdAt ?? Date.now(),
              request: {
                requestId: rid,
                trigger: 'object_call',
                executor: { kind: 'bot', id: p.execution?.parentBotId ?? '' },
                target: {},
              },
            },
          ];
        };

        const metaParts = () => {
          const p = payload();
          const exec = p?.execution;
          const parts: string[] = [];
          const harness = exec?.harnessKind ?? active().harnessKind;
          const modelId = p?.run?.actualModel?.modelId ?? exec?.modelId ?? active().modelId;
          if (harness) parts.push(harness);
          if (modelId) parts.push(modelId);
          if (exec?.worktree?.branch && exec.worktree.state !== 'cleaned_empty') {
            parts.push(formatShortWorktreeBranch(exec.worktree.branch));
          }
          if (exec?.readOnly) parts.push(t('desktop.execution.subagent.readOnly'));
          if (hasAttention() || status() === 'waiting_approval' || status() === 'waiting_input') {
            parts.push(t('desktop.execution.subagent.waitingApproval'));
          }
          if (exec?.reworkAttempted) parts.push(t('desktop.execution.subagent.reworked'));
          const startedAt = p?.run?.startedAt ?? p?.run?.createdAt ?? exec?.createdAt;
          const endedAt = p?.run?.endedAt ?? exec?.endedAt;
          const dur = startedAt ? formatCompactDuration(startedAt, endedAt) : undefined;
          if (dur) parts.push(dur);
          return parts;
        };

        const drawerWorktreeSteps = createMemo<RunStep[]>(() => {
          const exec = payload()?.execution;
          const wt = exec?.worktree;
          if (!exec || !wt || wt.state === 'cleaned_empty') return [];
          return [
            {
              id: `subagent:${exec.id}`,
              kind: 'child_run',
              name: 'run_subagent',
              label: exec.role,
              status: 'confirmed',
              startedAt: exec.createdAt,
              subagent: {
                subagentId: exec.id,
                batchId: exec.batchId,
                childRunId: exec.childRunId,
                role: exec.role,
                toolProfile: exec.toolProfile,
                mode: exec.mode,
                readOnly: exec.readOnly,
                worktreeBranch: wt.branch,
                worktreeState: wt.state,
                worktreeFilesChanged: wt.filesChanged,
                worktreeInsertions: wt.insertions,
                worktreeDeletions: wt.deletions,
                worktreeCanCleanMerge: wt.canCleanMerge,
                worktreeConflictCount: wt.conflictFiles?.length,
                ...(wt.conflictFiles?.length ? { worktreeConflictFiles: wt.conflictFiles.slice(0, 8) } : {}),
              },
            },
          ];
        });
        const drawerConflictFilesMap = createMemo<Readonly<Record<string, readonly string[]>> | undefined>(() => {
          const exec = payload()?.execution;
          const files = exec?.worktree?.conflictFiles;
          if (!exec || !files?.length) return undefined;
          return { [exec.id]: files };
        });

        return (
          <div
            class="subagent-drilldown-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={active().role}
            onClick={(e) => {
              if (e.target === e.currentTarget) closeSubagentDrilldown();
            }}
          >
            <aside class="subagent-drilldown-drawer">
              <header class="subagent-drilldown-header">
                <button type="button" class="subagent-drilldown-back" onClick={closeSubagentDrilldown}>
                  <Icon name="back" size="xs" />
                  <span>{t('desktop.execution.subagent.backToChat')}</span>
                </button>
                <div class="subagent-drilldown-header-actions">
                  <Show when={isRunning() && !loadError()}>
                    <button
                      type="button"
                      class="subagent-action-btn is-danger"
                      disabled={stopping()}
                      title={t('desktop.execution.subagent.stop')}
                      aria-label={t('desktop.execution.subagent.stop')}
                      onClick={() => void handleStop(active().childRunId)}
                    >
                      <Icon name="close" size="xs" />
                    </button>
                  </Show>
                  <a
                    class="subagent-details-link"
                    href={href(`runs/${active().childRunId}`)}
                    onClick={closeSubagentDrilldown}
                  >
                    <span>{t('desktop.execution.subagent.openFullRun')}</span>
                    <Icon name="next" size="xs" />
                  </a>
                </div>
              </header>

              <div class="subagent-drilldown-summary">
                <div class="subagent-drilldown-title-row">
                  <span
                    class={`step-status-dot ${statusDotClass(
                      status(),
                      hasAttention(),
                      payload()?.execution?.deliveryCheck?.passed === false ||
                        payload()?.execution?.worktree?.state === 'conflict',
                    )}`}
                    aria-hidden="true"
                  />
                  <h3>{payload()?.execution?.role || active().role}</h3>
                </div>
                <Show when={metaParts().length > 0}>
                  <span class="subagent-drilldown-meta">{metaParts().join(' · ')}</span>
                </Show>
                <Show when={payload()?.execution?.deliveryCheck}>
                  {(check) => (
                    <div class={['subagent-drilldown-receipt', { 'is-warning': !check().passed }]}>
                      {check().passed ? t('desktop.execution.subagent.deliveryPassed') : check().summaryLine}
                    </div>
                  )}
                </Show>
              </div>

              <div class="subagent-drilldown-body">
                <Show when={hasAttention()}>
                  <SolidLoading fallback={null}>
                    <InlineAttentionCard runs={attentionScopedRuns()} />
                  </SolidLoading>
                </Show>

                <Show when={drawerWorktreeSteps().length > 0}>
                  <SubagentWorktreeSummaryCard
                    steps={drawerWorktreeSteps()}
                    conflictFilesBySubagentId={drawerConflictFilesMap()}
                  />
                </Show>

                <Show when={loadError()}>
                  {(err) => (
                    <div class="subagent-drilldown-receipt is-warning">
                      <span>{t('desktop.execution.subagent.loadFailed')}</span>
                      <Show when={err().code}>
                        <span class="muted"> · {err().code}</span>
                      </Show>
                      <Show when={err().retryable}>
                        {' '}
                        <button type="button" class="subagent-details-link" onClick={() => setRetryNonce((n) => n + 1)}>
                          {t('common.action.retry')}
                        </button>
                      </Show>
                    </div>
                  )}
                </Show>

                <Show
                  when={!loading() || payload() || loadError()}
                  fallback={<p class="muted">{t('desktop.execution.subagent.loading')}</p>}
                >
                  <Show when={payload()}>
                    <section class="subagent-drilldown-section">
                      <span class="subagent-drilldown-section-label">
                        {t('desktop.execution.subagent.stepsHeading')}
                      </span>
                      <Show
                        when={(payload()?.run?.steps?.length ?? 0) > 0}
                        fallback={<p class="muted">{t('desktop.execution.subagent.emptySteps')}</p>}
                      >
                        <ul class="subagent-drilldown-steps">
                          <For each={payload()?.run?.steps ?? []}>
                            {(step) => (
                              <li class={`step-row step-${step.status}`}>
                                <span class="step-copy">
                                  <span class="step-row-head">
                                    <strong>{formatSemanticStepLabel(step, language())}</strong>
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
                            )}
                          </For>
                        </ul>
                      </Show>
                    </section>

                    <Show when={payload()?.run?.text?.trim() || payload()?.execution?.resultExcerpt}>
                      <section class="subagent-drilldown-section">
                        <span class="subagent-drilldown-section-label">
                          {t('desktop.execution.subagent.outputHeading')}
                        </span>
                        <p class="subagent-drilldown-output">
                          {payload()?.run?.text?.trim() || payload()?.execution?.resultExcerpt}
                        </p>
                      </section>
                    </Show>
                  </Show>
                </Show>
              </div>
            </aside>
          </div>
        );
      }}
    </Show>
  );
}
