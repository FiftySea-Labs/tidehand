import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeDiffLine, TurnChangeSetDetail, TurnChangeSetSummary } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { RemoteLockBox } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { createVirtualWindow } from '../../ui/createVirtualizer';
import { ErrorNotice, Loading } from '../../ui/live';

type FlatDiffRow =
  | { kind: 'hunk'; key: string; header: string; hunkIndex: number }
  | { kind: 'line'; key: string; line: TurnChangeDiffLine };

/**
 * Shared unified red/green diff viewer modal for inspecting workspace changes
 * captured on a BOT turn or Flow run. Strictly consumes semantic diff tokens
 * and supports per-hunk revert for modified files.
 */
export function TurnDiffModal(props: {
  botId?: string;
  sessionId?: string;
  flowId?: string;
  changeSet: TurnChangeSetSummary;
  initialFile?: string;
  onClose: () => void;
}) {
  const { i18nT } = usePreferences();
  const detail = createHostQuery<TurnChangeSetDetail>('turnChanges.get', () =>
    props.flowId
      ? { flowId: props.flowId, changeSetId: props.changeSet.id }
      : { botId: props.botId, sessionId: props.sessionId, changeSetId: props.changeSet.id },
  );
  const [selectedPath, setSelectedPath] = createSignal(props.initialFile ?? props.changeSet.files[0]?.path);
  const [revertingKey, setRevertingKey] = createSignal<string>();
  const [revertError, setRevertError] = createSignal<unknown>();

  createEffect(
    () => detail.data(),
    (loaded) => {
      if (!loaded?.diffs.length) return;
      if (!selectedPath() || !loaded.diffs.some((d) => d.path === selectedPath())) {
        setSelectedPath(
          props.initialFile && loaded.diffs.some((d) => d.path === props.initialFile)
            ? props.initialFile
            : loaded.diffs[0]?.path,
        );
      }
    },
  );

  const activeFile = createMemo(
    () => detail.data()?.diffs.find((d) => d.path === selectedPath()) ?? detail.data()?.diffs[0],
  );

  const flatRows = createMemo<FlatDiffRow[]>(() => {
    const file = activeFile();
    if (!file || !file.hunks.length) return [];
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

  // Reset scroll offset whenever the user switches to a different changed file.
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

  async function handleRevertHunk(path: string, hunkIndex: number) {
    const key = `${path}:${hunkIndex}`;
    setRevertingKey(key);
    setRevertError(undefined);
    try {
      await invoke('turnChanges.revertHunk', {
        ...(props.flowId ? { flowId: props.flowId } : { botId: props.botId, sessionId: props.sessionId }),
        changeSetId: props.changeSet.id,
        path,
        hunkIndex,
      });
      detail.refresh();
    } catch (err) {
      setRevertError(err);
    } finally {
      setRevertingKey(undefined);
    }
  }

  return (
    <Modal title={i18nT('desktop.execution.workspaceFileDiff')} class="modal-wide" onClose={props.onClose}>
      <div class="turn-diff-modal">
        <Loading active={detail.loading()} />
        <ErrorNotice error={detail.error() ?? revertError()} onRetry={detail.refresh} />
        <Show when={detail.data()}>
          {(data) => (
            <>
              <Show when={data().diffs.length > 1}>
                <div class="turn-diff-tabs" role="tablist" aria-label={i18nT('desktop.execution.changedFiles')}>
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
                          <code>{file().unifiedDiff || i18nT('desktop.execution.noTextDiffAvailable')}</code>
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
                                data().isReversible &&
                                file().status === 'modified' &&
                                data().workspaceState === 'applied';
                              const key = () => `${file().path}:${row.hunkIndex}`;
                              return (
                                <div class="turn-diff-hunk-header">
                                  <span>{row.header}</span>
                                  <Show when={canRevert()}>
                                    <RemoteLockBox inline>
                                      <button
                                        type="button"
                                        class="turn-diff-hunk-revert"
                                        disabled={revertingKey() === key()}
                                        onClick={() => void handleRevertHunk(file().path, row.hunkIndex)}
                                      >
                                        {revertingKey() === key()
                                          ? i18nT('desktop.execution.reverting')
                                          : i18nT('desktop.execution.revertHunk')}
                                      </button>
                                    </RemoteLockBox>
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
