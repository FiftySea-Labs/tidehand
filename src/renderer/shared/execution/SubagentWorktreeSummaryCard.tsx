import { formatSemanticStepError } from '@tidehand/i18n';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { RunStep } from '../../../shared/host';
import type { SubagentWorktreeFileStat, SubagentWorktreeMeta } from '../../../shared/subagents';
import { invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import { closeSubagentDrilldown, requestSubagentMergeAssist } from './subagent-drilldown-store';
import './styles/subagent-worktree.css';

export interface SubagentWorktreeDiffResponse {
  subagentId: string;
  childRunId: string;
  role: string;
  worktree: SubagentWorktreeMeta;
  files: SubagentWorktreeFileStat[];
  diff: string;
  diffTruncated: boolean;
}

interface WorktreeRowItem {
  readonly subagentId: string;
  readonly childRunId: string;
  readonly role: string;
  readonly branch: string;
  readonly state: string;
  readonly filesChanged: number;
  readonly insertions: number;
  readonly deletions: number;
  readonly conflictCount: number;
  readonly stepConflictFiles: readonly string[];
}

const VISIBLE_WORKTREE_STATES = new Set(['ready_to_merge', 'conflict', 'merged', 'retained', 'discarded']);

export function formatShortWorktreeBranch(branch: string): string {
  const cleaned = branch.replace(/^tidehand\//, '');
  return cleaned.length > 22 ? `wt/${cleaned.slice(0, 20)}…` : `wt/${cleaned}`;
}

function worktreeDotClass(state: string): string {
  if (state === 'conflict') return 'is-warning';
  if (state === 'merged') return 'is-confirmed';
  if (state === 'ready_to_merge') return 'is-running';
  return 'is-pending';
}

function renderDiffLineClass(line: string): string {
  if (line.startsWith('+') && !line.startsWith('+++')) return 'subagent-worktree-diff-line is-add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'subagent-worktree-diff-line is-del';
  if (line.startsWith('@@') || line.startsWith('diff --git')) return 'subagent-worktree-diff-line is-hunk';
  return 'subagent-worktree-diff-line';
}

/**
 * Calm L2 container summarizing isolated Git worktree changes produced by subagents in a turn.
 * Renders zero nested card boxes: single L2 container with hairline-separated rows,
 * `--cta-neutral` primary merge confirmation, `<SelectMenu>` Squash / `--no-ff` selector,
 * two-step discard confirmation, conflict file list, and on-demand unified diff preview.
 */
export function SubagentWorktreeSummaryCard(props: {
  readonly steps: readonly RunStep[];
  readonly conflictFilesBySubagentId?: Readonly<Record<string, readonly string[]>>;
  readonly onRequestMergeAssist?: (prompt: string) => void;
}) {
  const { t, language } = usePreferences();
  const [expandedDiffById, setExpandedDiffById] = createSignal<Record<string, boolean>>({});
  const [diffPayloadById, setDiffPayloadById] = createSignal<Record<string, SubagentWorktreeDiffResponse>>({});
  const [loadingDiffById, setLoadingDiffById] = createSignal<Record<string, boolean>>({});
  const [strategyById, setStrategyById] = createSignal<Record<string, 'squash' | 'merge'>>({});
  const [busyById, setBusyById] = createSignal<Record<string, boolean>>({});
  const [armedDiscardById, setArmedDiscardById] = createSignal<Record<string, boolean>>({});
  const [overrideMetaById, setOverrideMetaById] = createSignal<Record<string, Partial<SubagentWorktreeMeta>>>({});
  const [errorById, setErrorById] = createSignal<Record<string, string>>({});

  const strategyOptions = createMemo(() => [
    { value: 'squash', label: t('desktop.execution.subagent.worktreeStrategySquash') },
    { value: 'merge', label: t('desktop.execution.subagent.worktreeStrategyMerge') },
  ]);

  const rows = createMemo<WorktreeRowItem[]>(() => {
    const overrides = overrideMetaById();
    const out: WorktreeRowItem[] = [];
    for (const step of props.steps) {
      const sub = step.subagent;
      if (!sub?.worktreeBranch || !sub.worktreeState) continue;
      if (!VISIBLE_WORKTREE_STATES.has(sub.worktreeState)) continue;
      const ov = overrides[sub.subagentId];
      const state = ov?.state ?? sub.worktreeState;
      const filesChanged = ov?.filesChanged ?? sub.worktreeFilesChanged ?? 0;
      const insertions = ov?.insertions ?? sub.worktreeInsertions ?? 0;
      const deletions = ov?.deletions ?? sub.worktreeDeletions ?? 0;
      const conflictCount = ov?.conflictFiles?.length ?? sub.worktreeConflictCount ?? 0;
      if (filesChanged <= 0 && state !== 'merged' && state !== 'retained' && state !== 'discarded') continue;
      out.push({
        subagentId: sub.subagentId,
        childRunId: sub.childRunId,
        role: sub.role || step.label,
        branch: ov?.branch ?? sub.worktreeBranch,
        state,
        filesChanged,
        insertions,
        deletions,
        conflictCount,
        stepConflictFiles: sub.worktreeConflictFiles ?? [],
      });
    }
    return out;
  });

  async function toggleDiff(row: WorktreeRowItem) {
    const open = Boolean(expandedDiffById()[row.subagentId]);
    if (open) {
      setExpandedDiffById((prev) => ({ ...prev, [row.subagentId]: false }));
      return;
    }
    setExpandedDiffById((prev) => ({ ...prev, [row.subagentId]: true }));
    if (diffPayloadById()[row.subagentId]) return;
    setLoadingDiffById((prev) => ({ ...prev, [row.subagentId]: true }));
    try {
      const payload = await invoke<SubagentWorktreeDiffResponse>('subagents.diff', {
        subagentId: row.subagentId,
        childRunId: row.childRunId,
      });
      setDiffPayloadById((prev) => ({ ...prev, [row.subagentId]: payload }));
      setOverrideMetaById((prev) => ({ ...prev, [row.subagentId]: payload.worktree }));
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setErrorById((prev) => ({
        ...prev,
        [row.subagentId]: code
          ? formatSemanticStepError(code, undefined, language())
          : t('desktop.execution.subagent.worktreeActionFailed'),
      }));
    } finally {
      setLoadingDiffById((prev) => ({ ...prev, [row.subagentId]: false }));
    }
  }

  async function handleMerge(row: WorktreeRowItem) {
    if (busyById()[row.subagentId]) return;
    setArmedDiscardById((prev) => ({ ...prev, [row.subagentId]: false }));
    setBusyById((prev) => ({ ...prev, [row.subagentId]: true }));
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[row.subagentId];
      return next;
    });
    const strategy = strategyById()[row.subagentId] ?? 'squash';
    try {
      const res = await invoke<{
        worktree: SubagentWorktreeMeta;
        siblings?: Array<{ subagentId: string; state: string; conflictFiles: string[] }>;
      }>('subagents.mergeWorktree', {
        subagentId: row.subagentId,
        childRunId: row.childRunId,
        strategy,
      });
      setOverrideMetaById((prev) => {
        const next: Record<string, Partial<SubagentWorktreeMeta>> = { ...prev, [row.subagentId]: res.worktree };
        for (const sib of res.siblings ?? []) {
          const prior = prev[sib.subagentId] ?? {};
          next[sib.subagentId] = {
            ...prior,
            state: sib.state as SubagentWorktreeMeta['state'],
            conflictFiles: sib.conflictFiles,
            canCleanMerge: sib.state !== 'conflict',
          };
        }
        return next;
      });
      toast.info(
        t('desktop.execution.subagent.worktreeMergedToast', { branch: formatShortWorktreeBranch(row.branch) }),
      );
      refreshHostViews();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setErrorById((prev) => ({
        ...prev,
        [row.subagentId]: code
          ? formatSemanticStepError(code, undefined, language())
          : t('desktop.execution.subagent.worktreeActionFailed'),
      }));
    } finally {
      setBusyById((prev) => ({ ...prev, [row.subagentId]: false }));
    }
  }

  async function handleCleanup(row: WorktreeRowItem, mode: 'retain_branch' | 'discard') {
    if (busyById()[row.subagentId]) return;
    setArmedDiscardById((prev) => ({ ...prev, [row.subagentId]: false }));
    setBusyById((prev) => ({ ...prev, [row.subagentId]: true }));
    setErrorById((prev) => {
      const next = { ...prev };
      delete next[row.subagentId];
      return next;
    });
    try {
      const res = await invoke<{ worktree: SubagentWorktreeMeta }>('subagents.cleanupWorktree', {
        subagentId: row.subagentId,
        childRunId: row.childRunId,
        mode,
        ...(mode === 'discard' ? { force: true } : {}),
      });
      setOverrideMetaById((prev) => ({ ...prev, [row.subagentId]: res.worktree }));
      toast.info(
        mode === 'retain_branch'
          ? t('desktop.execution.subagent.worktreeKeptToast', { branch: formatShortWorktreeBranch(row.branch) })
          : t('desktop.execution.subagent.worktreeDiscardedToast', { role: row.role }),
      );
      refreshHostViews();
    } catch (err) {
      const code = (err as { code?: string } | null)?.code;
      setErrorById((prev) => ({
        ...prev,
        [row.subagentId]: code
          ? formatSemanticStepError(code, undefined, language())
          : t('desktop.execution.subagent.worktreeActionFailed'),
      }));
    } finally {
      setBusyById((prev) => ({ ...prev, [row.subagentId]: false }));
    }
  }

  function handleAskResolve(row: WorktreeRowItem, files: readonly string[]) {
    const fileSuffix = files.length > 0 ? ` (${files.join(', ')})` : '';
    const prompt = `Please inspect and safely resolve the merge conflicts for subagent branch \`${row.branch}\` (${row.role})${fileSuffix} into the current branch.`;
    if (props.onRequestMergeAssist) {
      props.onRequestMergeAssist(prompt);
      return;
    }
    closeSubagentDrilldown();
    requestSubagentMergeAssist(prompt);
  }

  return (
    <Show when={rows().length > 0}>
      <section class="subagent-worktree-card" aria-label={t('desktop.execution.subagent.worktreeTitle')}>
        <header class="subagent-worktree-head">
          <span>{t('desktop.execution.subagent.worktreeTitle')}</span>
        </header>
        <ul class="subagent-worktree-list">
          <For each={rows()}>
            {(row) => {
              const diffPayload = () => diffPayloadById()[row.subagentId];
              const conflictFiles = () => {
                const fromOv = overrideMetaById()[row.subagentId]?.conflictFiles;
                if (fromOv && fromOv.length > 0) return fromOv;
                const fromDiff = diffPayload()?.worktree.conflictFiles;
                if (fromDiff && fromDiff.length > 0) return fromDiff;
                const fromProp = props.conflictFilesBySubagentId?.[row.subagentId];
                if (fromProp && fromProp.length > 0) return fromProp;
                return row.stepConflictFiles;
              };
              const statusLabel = () => {
                if (row.state === 'merged') return t('desktop.execution.subagent.worktreeMerged');
                if (row.state === 'retained') return t('desktop.execution.subagent.worktreeRetained');
                if (row.state === 'discarded') return t('desktop.execution.subagent.worktreeDiscarded');
                if (row.state === 'conflict') {
                  return t('desktop.execution.subagent.worktreeConflict', {
                    count: Math.max(1, conflictFiles().length || row.conflictCount),
                  });
                }
                return t('desktop.execution.subagent.worktreeReady');
              };
              const canMerge = () => row.state === 'ready_to_merge' || row.state === 'retained';
              const isConflict = () => row.state === 'conflict';
              const isBusy = () => Boolean(busyById()[row.subagentId]);
              const isDiffOpen = () => Boolean(expandedDiffById()[row.subagentId]);
              const isDiscardArmed = () => Boolean(armedDiscardById()[row.subagentId]);

              return (
                <li class="subagent-worktree-row">
                  <div class="subagent-worktree-row-top">
                    <div class="subagent-worktree-info">
                      <span class={`step-status-dot ${worktreeDotClass(row.state)}`} aria-hidden="true" />
                      <div class="subagent-worktree-titles">
                        <span class="subagent-worktree-role">{row.role}</span>
                        <span class="subagent-worktree-meta">
                          {formatShortWorktreeBranch(row.branch)} ·{' '}
                          {t('desktop.execution.subagent.worktreeFilesCount', { count: row.filesChanged })} ·{' '}
                          <span class="subagent-worktree-add">+{row.insertions}</span>{' '}
                          <span class="subagent-worktree-del">-{row.deletions}</span> · {statusLabel()}
                        </span>
                      </div>
                    </div>

                    <div class="subagent-worktree-actions">
                      <Show when={row.state !== 'discarded'}>
                        <button type="button" class="subagent-worktree-btn-ghost" onClick={() => void toggleDiff(row)}>
                          {isDiffOpen()
                            ? t('desktop.execution.subagent.worktreeHideDiff')
                            : t('desktop.execution.subagent.worktreeViewDiff')}
                        </button>
                      </Show>

                      <Show when={canMerge()}>
                        <SelectMenu
                          variant="compact"
                          ariaLabel={t('desktop.execution.subagent.worktreeMerge')}
                          value={strategyById()[row.subagentId] ?? 'squash'}
                          options={strategyOptions()}
                          disabled={isBusy()}
                          onChange={(value) =>
                            setStrategyById((prev) => ({
                              ...prev,
                              [row.subagentId]: value === 'merge' ? 'merge' : 'squash',
                            }))
                          }
                        />
                        <button
                          type="button"
                          class="subagent-worktree-btn-primary"
                          disabled={isBusy()}
                          onClick={() => void handleMerge(row)}
                        >
                          {isBusy()
                            ? t('desktop.execution.subagent.worktreeMerging')
                            : t('desktop.execution.subagent.worktreeMerge')}
                        </button>
                      </Show>

                      <Show when={isConflict()}>
                        <button
                          type="button"
                          class="subagent-worktree-btn-primary"
                          onClick={() => handleAskResolve(row, conflictFiles())}
                        >
                          {t('desktop.execution.subagent.worktreeAskResolve')}
                        </button>
                      </Show>

                      <Show when={row.state === 'ready_to_merge' || row.state === 'conflict'}>
                        <button
                          type="button"
                          class="subagent-worktree-btn-ghost"
                          disabled={isBusy()}
                          onClick={() => void handleCleanup(row, 'retain_branch')}
                        >
                          {t('desktop.execution.subagent.worktreeKeepBranch')}
                        </button>
                      </Show>

                      <Show
                        when={row.state === 'ready_to_merge' || row.state === 'conflict' || row.state === 'retained'}
                      >
                        <Show
                          when={isDiscardArmed()}
                          fallback={
                            <button
                              type="button"
                              class="subagent-worktree-btn-ghost is-danger"
                              disabled={isBusy()}
                              onClick={() => setArmedDiscardById((prev) => ({ ...prev, [row.subagentId]: true }))}
                            >
                              {t('desktop.execution.subagent.worktreeDiscard')}
                            </button>
                          }
                        >
                          <button
                            type="button"
                            class="subagent-worktree-btn-danger-confirm"
                            disabled={isBusy()}
                            onClick={() => void handleCleanup(row, 'discard')}
                          >
                            {t('desktop.execution.subagent.worktreeConfirmDiscard')}
                          </button>
                          <button
                            type="button"
                            class="subagent-worktree-btn-ghost"
                            disabled={isBusy()}
                            onClick={() => setArmedDiscardById((prev) => ({ ...prev, [row.subagentId]: false }))}
                          >
                            {t('desktop.execution.subagent.worktreeCancelDiscard')}
                          </button>
                        </Show>
                      </Show>
                    </div>
                  </div>

                  <Show when={isConflict() && conflictFiles().length > 0}>
                    <div class="subagent-worktree-conflict">
                      <span>{statusLabel()}</span>
                      <span class="subagent-worktree-conflict-files">{conflictFiles().join(', ')}</span>
                    </div>
                  </Show>

                  <Show when={errorById()[row.subagentId]}>
                    {(errMsg) => <div class="subagent-worktree-error">{errMsg()}</div>}
                  </Show>

                  <Show when={isDiffOpen()}>
                    <Show
                      when={!loadingDiffById()[row.subagentId]}
                      fallback={
                        <div class="subagent-worktree-meta">{t('desktop.execution.subagent.worktreeLoadingDiff')}</div>
                      }
                    >
                      <Show
                        when={diffPayload()?.diff?.trim()}
                        fallback={
                          <div class="subagent-worktree-meta">{t('desktop.execution.subagent.worktreeNoDiff')}</div>
                        }
                      >
                        <div class="subagent-worktree-diff-box">
                          <For each={(diffPayload()?.diff ?? '').split('\n')}>
                            {(line) => <div class={renderDiffLineClass(line)}>{line}</div>}
                          </For>
                        </div>
                      </Show>
                    </Show>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </section>
    </Show>
  );
}
