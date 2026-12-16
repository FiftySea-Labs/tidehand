import { createSignal, For, Show } from 'solid-js';
import { invoke, refreshHostViews } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';
import type { MemoryCurationBatchView, MemoryUndoPreviewView } from '../live-types';

export function formatCurationSummary(
  counts: MemoryCurationBatchView['counts'],
  t: ReturnType<typeof usePreferences>['t'],
): string {
  const parts: string[] = [];
  if ((counts.added ?? 0) > 0) parts.push(t('desktop.bots.memoryCurationAddedCount', { count: counts.added ?? 0 }));
  if ((counts.updated ?? 0) > 0)
    parts.push(t('desktop.bots.memoryCurationUpdatedCount', { count: counts.updated ?? 0 }));
  if (counts.merged > 0) parts.push(t('desktop.bots.memoryCurationMergedCount', { count: counts.merged }));
  if (counts.demoted > 0) parts.push(t('desktop.bots.memoryCurationDemotedCount', { count: counts.demoted }));
  if (counts.retired > 0) parts.push(t('desktop.bots.memoryCurationRetiredCount', { count: counts.retired }));
  if (counts.expired > 0) parts.push(t('desktop.bots.memoryCurationExpiredCount', { count: counts.expired }));
  return parts.join(' · ');
}

export function MemoryCurationUndoConflictModal(props: {
  botId: string;
  preview: MemoryUndoPreviewView;
  onClose: () => void;
  onUndone?: () => void;
}) {
  const { t } = usePreferences();
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  async function confirmPartialUndo() {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      await invoke('memory.undoCurationBatch', {
        botId: props.botId,
        batchId: props.preview.batchId,
        mode: 'skip_conflicts',
      });
      refreshHostViews();
      props.onUndone?.();
      props.onClose();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  function conflictKindLabel(kind: MemoryUndoPreviewView['conflicts'][number]['kind']): string {
    if (kind === 'modified_after_batch') return t('desktop.bots.memoryUndoConflictModified');
    if (kind === 'hard_deleted') return t('desktop.bots.memoryUndoConflictDeleted');
    if (kind === 'source_deleted') return t('desktop.bots.memoryUndoConflictSourceDeleted');
    return t('desktop.bots.memoryUndoConflictSuperseded');
  }

  return (
    <Modal title={t('desktop.bots.memoryCurationUndoConflictTitle')} onClose={props.onClose}>
      <p class="muted">
        {t('desktop.bots.memoryCurationUndoConflictDesc', {
          conflictCount: props.preview.conflicts.length,
          restorableCount: props.preview.restorableCount,
        })}
      </p>
      <ErrorNotice error={error()} />
      <ul class="live-rows">
        <For each={props.preview.conflicts}>
          {(item) => (
            <li class="live-row">
              <p>{item.textPreview}</p>
              <small class="muted">{conflictKindLabel(item.kind)}</small>
            </li>
          )}
        </For>
      </ul>
      <div class="live-actions">
        <Action
          primary
          disabled={busy() || props.preview.restorableCount <= 0}
          onClick={() => void confirmPartialUndo()}
        >
          {t('desktop.bots.memoryCurationUndoRemaining', { count: props.preview.restorableCount })}
        </Action>
        <Action onClick={props.onClose}>{t('common.action.cancel')}</Action>
      </div>
    </Modal>
  );
}

export function MemoryCurationBanner(props: { botId: string; batch: MemoryCurationBatchView }) {
  const { t } = usePreferences();
  const [expanded, setExpanded] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<unknown>();
  const [conflict, setConflict] = createSignal<MemoryUndoPreviewView>();

  async function handleUndo() {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      const preview = await invoke<MemoryUndoPreviewView>('memory.previewUndoCurationBatch', {
        botId: props.botId,
        batchId: props.batch.id,
      });
      if (!preview.canStrictUndo && preview.conflicts.length > 0) {
        setConflict(preview);
        return;
      }
      await invoke('memory.undoCurationBatch', {
        botId: props.botId,
        batchId: props.batch.id,
        mode: 'strict',
      });
      refreshHostViews();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div class="memory-curation-banner">
        <div class="memory-curation-banner-head">
          <span>
            {t(
              props.batch.trigger === 'review_auto_settle'
                ? 'desktop.bots.memoryAutoSettleBanner'
                : 'desktop.bots.memoryCurationBanner',
              {
                summary: formatCurationSummary(props.batch.counts, t),
              },
            )}
          </span>
        </div>
        <div class="memory-curation-banner-actions">
          <button type="button" class="memory-banner-link" onClick={() => setExpanded((prev) => !prev)}>
            {t('desktop.bots.viewDetails')}
          </button>
          <Action primary disabled={busy()} onClick={() => void handleUndo()}>
            {t('desktop.bots.memoryCurationUndoBatch')}
          </Action>
        </div>
        <ErrorNotice error={error()} />
        <Show when={expanded() && props.batch.items.length > 0}>
          <ul class="memory-curation-diff-list">
            <For each={props.batch.items}>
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
      </div>
      <Show when={conflict()} keyed>
        {(preview) => (
          <MemoryCurationUndoConflictModal
            botId={props.botId}
            preview={preview}
            onClose={() => setConflict(undefined)}
          />
        )}
      </Show>
    </>
  );
}
