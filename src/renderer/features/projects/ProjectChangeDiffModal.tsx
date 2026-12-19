import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeDiffLine, TurnChangeSetDetail, TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { createVirtualWindow } from '../../ui/createVirtualizer';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';

type FlatDiffRow =
  | { kind: 'hunk'; key: string; header: string; hunkIndex: number }
  | { kind: 'line'; key: string; line: TurnChangeDiffLine };

/**
 * Project-scoped L2 Unified Diff inspector for AI Changes Timeline items.
 * Supports per-turn Undo all / Reapply, per-hunk Revert hunk, and jumping back to the originating conversation.
 */
export function ProjectChangeDiffModal(props: {
  projectId: string;
  changeSet: TurnChangeSetSummary;
  canWrite: boolean;
  onMutated?: () => void;
  onUndone?: () => void;
  onJumpToSession?: (botId: string, sessionId: string) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const detail = createHostQuery<TurnChangeSetDetail>(
    'projects.changes.get',
    () => ({ projectId: props.projectId, changeSetId: props.changeSet.id }),
    false,
  );
  const [selectedPath, setSelectedPath] = createSignal(props.changeSet.files[0]?.path);
  const [busyAction, setBusyAction] = createSignal<'undo' | 'reapply' | null>(null);
  const [revertingKey, setRevertingKey] = createSignal<string>();
  const [actionError, setActionError] = createSignal<unknown>();

  createEffect(
    () => detail.data(),
    (loaded) => {
      if (!loaded?.diffs.length) return;
      if (!selectedPath() || !loaded.diffs.some((d) => d.path === selectedPath())) {
        setSelectedPath(loaded.diffs[0]?.path);
      }
    },
  );

  const activeFile = createMemo(
    () => detail.data()?.diffs.find((d) => d.path === selectedPath()) ?? detail.data()?.diffs[0],
  );

  const flatRows = createMemo<FlatDiffRow[]>(() => {
    const file = activeFile();
    if (!file?.hunks.length) return [];
    const rows: FlatDiffRow[] = [];
    for (let hi = 0; hi < file.hunks.length; hi++) {
      const hunk = file.hunks[hi]!;
      rows.push({ kind: 'hunk', key: `${file.path}:h:${hi}`, header: hunk.header, hunkIndex: hi });
      for (let li = 0; li < hunk.lines.length; li++) {
        rows.push({ kind: 'line', key: `${file.path}:h:${hi}:l:${li}`, line: hunk.lines[li]! });
      }
    }
    return rows;
  });

  const diffVirtual = createVirtualWindow({
    count: () => flatRows().length,
    estimateItemHeight: 22,
    overscan: 24,
    threshold: 120,
  });

  createEffect(
    () => selectedPath(),
    () => {
      diffVirtual.resetScroll();
    },
  );

  const visibleRows = createMemo(() => {
    const rows = flatRows();
    const range = diffVirtual.range();
    return range.virtualized ? rows.slice(range.startIndex, range.endIndex) : rows;
  });

  async function runTurnAction(kind: 'undo' | 'reapply') {
    setBusyAction(kind);
    setActionError(undefined);
    try {
      await invoke(kind === 'undo' ? 'projects.changes.undo' : 'projects.changes.reapply', {
        projectId: props.projectId,
        changeSetId: props.changeSet.id,
      });
      detail.refresh();
      props.onMutated?.();
      props.onUndone?.();
      if (kind === 'undo') {
        toast.success(t('desktop.projects.diffUndoneToast'), {
          action: {
            label: t('desktop.projects.diffReapply'),
            onClick: () => void runTurnAction('reapply'),
          },
        });
      } else {
        toast.success(t('desktop.projects.diffReappliedToast'), {
          action: {
            label: t('desktop.projects.diffUndoAll'),
            onClick: () => void runTurnAction('undo'),
          },
        });
      }
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevertHunk(path: string, hunkIndex: number) {
    const key = `${path}:${hunkIndex}`;
    setRevertingKey(key);
    setActionError(undefined);
    try {
      await invoke('projects.changes.revertHunk', {
        projectId: props.projectId,
        changeSetId: props.changeSet.id,
        path,
        hunkIndex,
      });
      detail.refresh();
      props.onMutated?.();
      props.onUndone?.();
      toast.success(t('desktop.projects.diffHunkRevertedToast'));
    } catch (err) {
      setActionError(err);
    } finally {
      setRevertingKey(undefined);
    }
  }

  const fileCount = () => detail.data()?.fileCount ?? props.changeSet.fileCount ?? props.changeSet.files.length;
  const canJumpToSession = () =>
    Boolean(
      props.onJumpToSession &&
        props.changeSet.botId &&
        !props.changeSet.botId.startsWith('flow:') &&
        props.changeSet.sessionId,
    );

  return (
    <Modal
      title={t('desktop.projects.diffModalTitle', { count: fileCount() })}
      class="modal-wide"
      onClose={props.onClose}
    >
      <div class="turn-diff-modal">
        <Loading active={detail.loading()} />
        <ErrorNotice error={detail.error() ?? actionError()} onRetry={detail.refresh} />
        <Show when={detail.data()}>
          {(data) => (
            <>
              <div class="project-diff-summary-bar">
                <div class="project-diff-summary-meta">
                  <span class="turn-changes-stats">
                    <span class="diff-stat-add">+{data().additions}</span>
                    <span class="diff-stat-del">-{data().deletions}</span>
                  </span>
                  <Show when={data().workspaceState === 'undone'}>
                    <span class="project-tree-tag">{t('desktop.projects.diffUndoneBadge')}</span>
                  </Show>
                  <Show when={!data().isReversible}>
                    <span class="project-conv-meta">{t('desktop.projects.diffNotReversible')}</span>
                  </Show>
                </div>
                <div class="project-diff-summary-actions">
                  <Show when={canJumpToSession()}>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      onClick={() => {
                        props.onJumpToSession?.(props.changeSet.botId!, props.changeSet.sessionId!);
                        props.onClose();
                      }}
                    >
                      {t('desktop.projects.jumpToConversation')}
                    </button>
                  </Show>
                  <Show when={props.canWrite && data().isReversible}>
                    <Show
                      when={data().workspaceState === 'applied'}
                      fallback={
                        <button
                          type="button"
                          class="project-neutral-cta"
                          disabled={busyAction() !== null}
                          onClick={() => void runTurnAction('reapply')}
                        >
                          {busyAction() === 'reapply'
                            ? t('desktop.projects.diffReapplying')
                            : t('desktop.projects.diffReapply')}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={busyAction() !== null}
                        onClick={() => void runTurnAction('undo')}
                      >
                        {busyAction() === 'undo'
                          ? t('desktop.projects.diffUndoing')
                          : t('desktop.projects.diffUndoAll')}
                      </button>
                    </Show>
                  </Show>
                </div>
              </div>

              <Show when={data().diffs.length > 1}>
                <div class="turn-diff-tabs" role="tablist" aria-label={t('desktop.execution.changedFiles')}>
                  <For each={data().diffs}>
                    {(file) => (
                      <button
                        type="button"
                        role="tab"
                        class={['turn-diff-tab', { 'is-active': activeFile()?.path === file.path }]}
                        aria-selected={activeFile()?.path === file.path ? 'true' : 'false'}
                        onClick={() => setSelectedPath(file.path)}
                      >
                        <span class="turn-diff-tab-path">{file.path}</span>
                        <span class="turn-changes-stats">
                          <Show when={file.additions > 0}>
                            <span class="diff-stat-add">+{file.additions}</span>
                          </Show>
                          <Show when={file.deletions > 0}>
                            <span class="diff-stat-del">-{file.deletions}</span>
                          </Show>
                        </span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>

              <Show when={activeFile()}>
                {(file) => (
                  <div class="turn-diff-viewer">
                    <div class="turn-diff-file-head">
                      <code>{file().path}</code>
                      <span class="turn-changes-stats">
                        <span class="diff-stat-add">+{file().additions}</span>
                        <span class="diff-stat-del">-{file().deletions}</span>
                      </span>
                    </div>
                    <Show
                      when={file().hunks.length > 0}
                      fallback={
                        <pre class="turn-diff-raw">
                          <code>{file().unifiedDiff || t('desktop.execution.noTextDiffAvailable')}</code>
                        </pre>
                      }
                    >
                      <div
                        class="turn-diff-hunks"
                        role="region"
                        aria-label={file().path}
                        ref={(el) => diffVirtual.bindScrollElement(el)}
                      >
                        <Show when={diffVirtual.range().topSpacerPx > 0}>
                          <div
                            style={{ height: `${diffVirtual.range().topSpacerPx}px`, 'flex-shrink': '0' }}
                            aria-hidden="true"
                          />
                        </Show>
                        <For each={visibleRows()} keyed={(r) => r.key}>
                          {(rowAccessor) => {
                            const row = rowAccessor();
                            if (row.kind === 'hunk') {
                              const canRevert = () =>
                                props.canWrite &&
                                data().isReversible &&
                                file().status === 'modified' &&
                                data().workspaceState === 'applied';
                              const key = () => `${file().path}:${row.hunkIndex}`;
                              return (
                                <div class="turn-diff-hunk-header">
                                  <span>{row.header}</span>
                                  <Show when={canRevert()}>
                                    <button
                                      type="button"
                                      class="turn-diff-hunk-revert"
                                      disabled={revertingKey() === key() || busyAction() !== null}
                                      onClick={() => void handleRevertHunk(file().path, row.hunkIndex)}
                                    >
                                      {revertingKey() === key()
                                        ? t('desktop.execution.reverting')
                                        : t('desktop.execution.revertHunk')}
                                    </button>
                                  </Show>
                                </div>
                              );
                            }
                            const line = row.line;
                            return (
                              <div class={`turn-diff-line is-${line.type}`}>
                                <span class="turn-diff-ln">{line.oldLine ?? ''}</span>
                                <span class="turn-diff-ln">{line.newLine ?? ''}</span>
                                <span class="turn-diff-sign">
                                  {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                                </span>
                                <span class="turn-diff-code">{line.text}</span>
                              </div>
                            );
                          }}
                        </For>
                        <Show when={diffVirtual.range().bottomSpacerPx > 0}>
                          <div
                            style={{ height: `${diffVirtual.range().bottomSpacerPx}px`, 'flex-shrink': '0' }}
                            aria-hidden="true"
                          />
                        </Show>
                      </div>
                    </Show>
                  </div>
                )}
              </Show>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
