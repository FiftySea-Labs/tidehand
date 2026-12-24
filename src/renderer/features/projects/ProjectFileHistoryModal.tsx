import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { TurnChangeFileDiff } from '../../../shared/host';
import { createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Loading } from '../../ui/live';
import { toast } from '../../ui/toast';

interface FileHistoryEntry {
  id: string;
  relPath: string;
  sha256: string;
  bytes: number;
  savedAt: number;
  source: 'desktop' | 'mobile' | 'restore' | 'link_rewrite';
  summary: string;
  kind?: 'text' | 'binary';
}

interface FileHistoryDiffResponse {
  snapshot: FileHistoryEntry;
  relPath: string;
  diff: TurnChangeFileDiff;
  truncated?: boolean;
  binary?: boolean;
  currentBytes?: number;
}

function isBinarySnapshotDiff(res: FileHistoryDiffResponse): boolean {
  return Boolean(res.binary || res.snapshot.kind === 'binary');
}

function formatSnapshotBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Host-local edit history inspector (`projects.files.history.*`) for editable project text files.
 * Follows TideHand's calm L1/L2 modal surface grammar with unified diff preview and reversible restore.
 */
export function ProjectFileHistoryModal(props: {
  projectId: string;
  relPath: string;
  currentSha256?: string;
  canWrite: boolean;
  onRestored?: () => void;
  onClose: () => void;
}) {
  const { t, language } = usePreferences();
  const listQuery = createHostQuery<{ relPath: string; entries: FileHistoryEntry[] }>(
    'projects.files.history.list',
    () => ({ projectId: props.projectId, relPath: props.relPath, limit: 30 }),
    false,
  );
  const [selectedId, setSelectedId] = createSignal<string>();
  const [restoring, setRestoring] = createSignal(false);
  const [actionError, setActionError] = createSignal<unknown>();

  createEffect(
    () => listQuery.data()?.entries,
    (entries) => {
      if (!entries?.length) return;
      if (!selectedId() || !entries.some((e) => e.id === selectedId())) {
        setSelectedId(entries[0]?.id);
      }
    },
  );

  const diffQuery = createHostQuery<FileHistoryDiffResponse>(
    'projects.files.history.diff',
    () =>
      selectedId() ? { projectId: props.projectId, relPath: props.relPath, snapshotId: selectedId()! } : undefined,
    false,
  );

  const entries = createMemo(() => listQuery.data()?.entries ?? []);

  function sourceLabel(src: FileHistoryEntry['source']): string {
    if (src === 'mobile') return t('desktop.projects.fileHistorySourceMobile');
    if (src === 'restore') return t('desktop.projects.fileHistorySourceRestore');
    if (src === 'link_rewrite') return t('desktop.projects.fileHistorySourceLinkRewrite');
    return t('desktop.projects.fileHistorySourceDesktop');
  }

  function formatTime(ms: number): string {
    try {
      return new Intl.DateTimeFormat(language(), {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    } catch {
      return new Date(ms).toLocaleString();
    }
  }

  async function handleRestore() {
    const snapId = selectedId();
    if (!snapId || restoring()) return;
    setRestoring(true);
    setActionError(undefined);
    try {
      await invoke('projects.files.history.restore', {
        projectId: props.projectId,
        relPath: props.relPath,
        snapshotId: snapId,
        ...(props.currentSha256 ? { expectedSha256: props.currentSha256 } : {}),
      });
      toast.success(t('desktop.projects.fileHistoryRestoredToast'));
      props.onRestored?.();
      props.onClose();
    } catch (err) {
      setActionError(err);
    } finally {
      setRestoring(false);
    }
  }

  return (
    <Modal
      title={`${t('desktop.projects.fileHistoryTitle')} · ${props.relPath}`}
      class="project-diff-modal-shell"
      onClose={props.onClose}
    >
      <div class="project-diff-modal">
        <Show when={actionError()}>
          <ErrorNotice error={actionError()} />
        </Show>
        <Show when={listQuery.loading() && entries().length === 0}>
          <Loading active />
        </Show>
        <Show when={!listQuery.loading() && entries().length === 0}>
          <p class="project-conv-meta" style={{ padding: '20px 4px' }}>
            {t('desktop.projects.fileHistoryEmpty')}
          </p>
        </Show>
        <Show when={entries().length > 0}>
          <div
            style={{
              display: 'grid',
              'grid-template-columns': '230px minmax(0, 1fr)',
              gap: '16px',
              'min-height': '360px',
            }}
          >
            <div
              style={{
                display: 'flex',
                'flex-direction': 'column',
                gap: '4px',
                'border-right': '1px solid var(--line)',
                'padding-right': '12px',
                'max-height': '460px',
                'overflow-y': 'auto',
              }}
              role="listbox"
              aria-label={t('desktop.projects.fileHistoryTitle')}
            >
              <For each={entries()}>
                {(entry) => {
                  const active = () => selectedId() === entry.id;
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={active() ? 'true' : 'false'}
                      style={{
                        display: 'flex',
                        'flex-direction': 'column',
                        gap: '3px',
                        padding: '8px 10px',
                        'border-radius': '10px',
                        border: 'none',
                        'text-align': 'left',
                        cursor: 'pointer',
                        background: active() ? 'var(--quiet)' : 'transparent',
                        color: 'var(--text)',
                      }}
                      onClick={() => setSelectedId(entry.id)}
                    >
                      <span
                        style={{
                          display: 'flex',
                          'justify-content': 'space-between',
                          'font-size': '12.5px',
                          'font-weight': active() ? '600' : '500',
                          'font-variant-numeric': 'tabular-nums',
                        }}
                      >
                        <span>{formatTime(entry.savedAt)}</span>
                        <span style={{ color: 'var(--muted)', 'font-weight': '400' }}>
                          {formatSnapshotBytes(entry.bytes)}
                        </span>
                      </span>
                      <span
                        style={{
                          'font-size': '11.5px',
                          color: 'var(--muted)',
                          overflow: 'hidden',
                          'text-overflow': 'ellipsis',
                          'white-space': 'nowrap',
                        }}
                      >
                        {sourceLabel(entry.source)} · {entry.summary}
                      </span>
                    </button>
                  );
                }}
              </For>
            </div>

            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px', 'min-width': 0 }}>
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center', gap: '8px' }}>
                <Show when={diffQuery.data()}>
                  {(res) => (
                    <Show
                      when={!isBinarySnapshotDiff(res())}
                      fallback={<span class="project-conv-meta">{t('desktop.projects.fileHistoryBinaryBadge')}</span>}
                    >
                      <span class="turn-changes-stats" style={{ 'font-variant-numeric': 'tabular-nums' }}>
                        <span class="diff-stat-add">+{res().diff.additions}</span>
                        <span class="diff-stat-del">-{res().diff.deletions}</span>
                      </span>
                    </Show>
                  )}
                </Show>
                <Show when={props.canWrite && selectedId()}>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={restoring()}
                    onClick={() => void handleRestore()}
                  >
                    {restoring()
                      ? t('desktop.projects.fileHistoryRestoring')
                      : t('desktop.projects.fileHistoryRestore')}
                  </button>
                </Show>
              </div>

              <Show when={diffQuery.loading()}>
                <Loading active />
              </Show>
              <Show when={diffQuery.error()}>
                <ErrorNotice error={diffQuery.error()} />
              </Show>
              <Show when={diffQuery.data()}>
                {(res) => (
                  <Show
                    when={!isBinarySnapshotDiff(res())}
                    fallback={
                      <div class="project-history-binary-card">
                        <div class="project-history-binary-head">
                          <Icon name="fileSheet" size="sm" />
                          <span>{t('desktop.projects.fileHistoryBinaryTitle')}</span>
                        </div>
                        <p class="project-history-binary-desc">{t('desktop.projects.fileHistoryBinaryDesc')}</p>
                        <dl class="project-history-binary-meta">
                          <dt>{t('desktop.projects.fileHistoryMetaSavedAt')}</dt>
                          <dd>{formatTime(res().snapshot.savedAt)}</dd>
                          <dt>{t('desktop.projects.fileHistoryMetaSource')}</dt>
                          <dd>{sourceLabel(res().snapshot.source)}</dd>
                          <dt>{t('desktop.projects.fileHistoryMetaSize')}</dt>
                          <dd>{formatSnapshotBytes(res().snapshot.bytes)}</dd>
                          <Show when={typeof res().currentBytes === 'number'}>
                            <dt>{t('desktop.projects.fileHistoryMetaCurrentSize')}</dt>
                            <dd>{formatSnapshotBytes(res().currentBytes!)}</dd>
                          </Show>
                          <dt>{t('desktop.projects.fileHistoryMetaSummary')}</dt>
                          <dd>{res().snapshot.summary}</dd>
                        </dl>
                      </div>
                    }
                  >
                    <div class="turn-diff-viewer" style={{ 'max-height': '410px', 'overflow-y': 'auto' }}>
                      <Show
                        when={res().diff.hunks.length > 0}
                        fallback={
                          <pre class="turn-diff-raw">
                            <code>{res().diff.unifiedDiff || t('desktop.execution.noTextDiffAvailable')}</code>
                          </pre>
                        }
                      >
                        <div class="turn-diff-hunks">
                          <For each={res().diff.hunks}>
                            {(hunk) => (
                              <>
                                <div class="turn-diff-hunk-header">
                                  <span>{hunk.header}</span>
                                </div>
                                <For each={hunk.lines}>
                                  {(line) => (
                                    <div class={`turn-diff-line is-${line.type}`}>
                                      <span class="turn-diff-ln">{line.oldLine ?? ''}</span>
                                      <span class="turn-diff-ln">{line.newLine ?? ''}</span>
                                      <span class="turn-diff-sign">
                                        {line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' '}
                                      </span>
                                      <span class="turn-diff-code">{line.text}</span>
                                    </div>
                                  )}
                                </For>
                              </>
                            )}
                          </For>
                        </div>
                      </Show>
                    </div>
                  </Show>
                )}
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </Modal>
  );
}
