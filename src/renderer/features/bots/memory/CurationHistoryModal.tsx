import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Empty, Modal } from '../../../ui/components';
import { ErrorNotice, Loading, timestamp } from '../../../ui/live';
import type { MemoryCurationBatchView, MemoryUndoPreviewView } from '../live-types';
import { formatCurationSummary, MemoryCurationUndoConflictModal } from './MemoryCurationBanner';

export function CurationHistoryModal(props: { botId: string; onClose: () => void }) {
  const { t, language } = usePreferences();
  const history = createHostQuery<MemoryCurationBatchView[]>('memory.curationHistory', () => ({
    botId: props.botId,
    limit: 20,
  }));
  const [busyId, setBusyId] = createSignal<string>();
  const [error, setError] = createSignal<unknown>();
  const [conflict, setConflict] = createSignal<MemoryUndoPreviewView>();

  async function triggerUndo(batch: MemoryCurationBatchView) {
    if (busyId()) return;
    setBusyId(batch.id);
    setError(undefined);
    try {
      const preview = await invoke<MemoryUndoPreviewView>('memory.previewUndoCurationBatch', {
        botId: props.botId,
        batchId: batch.id,
      });
      if (!preview.canStrictUndo && preview.conflicts.length > 0) {
        setConflict(preview);
        return;
      }
      await invoke('memory.undoCurationBatch', {
        botId: props.botId,
        batchId: batch.id,
        mode: 'strict',
      });
      refreshHostViews();
      history.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(undefined);
    }
  }

  function statusLabel(status: MemoryCurationBatchView['status']): string {
    if (status === 'undone') return t('desktop.bots.memoryCurationUndone');
    if (status === 'partially_undone') return t('desktop.bots.memoryCurationPartiallyUndone');
    return t('desktop.bots.memoryCurationApplied');
  }

  return (
    <>
      <Modal title={t('desktop.bots.memoryCurationHistory')} onClose={props.onClose}>
        <Loading active={history.loading()} />
        <ErrorNotice error={history.error() ?? error()} onRetry={history.refresh} />
        <Show
          when={history.data()?.length}
          fallback={
            <Show when={!history.loading()}>
              <Empty icon="layers" compact label={t('desktop.bots.memoryCurationEmptyHistory')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={history.data()}>
              {(batch) => (
                <li class="live-row">
                  <div class="memory-row-meta">
                    <span class="memory-meta-pill">{statusLabel(batch.status)}</span>
                    <span class="muted">{timestamp(batch.createdAt, language())}</span>
                  </div>
                  <p>{formatCurationSummary(batch.counts, t)}</p>
                  <Show when={batch.items.length > 0}>
                    <ul class="memory-curation-diff-list">
                      <For each={batch.items.slice(0, 8)}>
                        {(item) => (
                          <li class="memory-curation-diff-item">
                            <span>{item.textPreview}</span>
                            <Show when={item.reason}>
                              <small class="muted">{item.reason}</small>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                  <Show when={batch.undoable}>
                    <div class="live-actions">
                      <Action primary disabled={busyId() === batch.id} onClick={() => void triggerUndo(batch)}>
                        {t('desktop.bots.memoryCurationUndoBatch')}
                      </Action>
                    </div>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Modal>
      <Show when={conflict()} keyed>
        {(preview) => (
          <MemoryCurationUndoConflictModal
            botId={props.botId}
            preview={preview}
            onClose={() => setConflict(undefined)}
            onUndone={() => history.refresh()}
          />
        )}
      </Show>
    </>
  );
}
