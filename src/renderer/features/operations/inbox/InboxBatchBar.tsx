import type { InboxBatchActionType, UnifiedInboxItem } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action } from '../../../ui/components';

export interface UndoToastState {
  message: string;
  undoToken?: string;
  undoKind?: 'inbox' | 'flow_retro' | 'control_action';
  secondaryAction?: {
    label: string;
    onClick: () => void;
  };
}

/**
 * Contextual bottom floating batch action bar (appears when >= 1 batch-eligible item is selected)
 * paired with a 5-second Undo toast (`Cmd+Z` / `Ctrl+Z`).
 */
export function InboxBatchBar(props: {
  selectedItems: UnifiedInboxItem[];
  selectedUnreadIds: string[];
  busy: boolean;
  undoToast?: UndoToastState;
  onBatchAction: (action: InboxBatchActionType) => void;
  onClearSelection: () => void;
  onUndo: (token: string) => void;
}) {
  const { t } = usePreferences();
  const translate = (key: string, params?: Record<string, string | number>) =>
    (t as (k: string, p?: Record<string, string | number>) => string)(key, params);

  const selectedCount = () => props.selectedItems.length + props.selectedUnreadIds.length;
  const memoryCount = () => props.selectedItems.filter((i) => i.batchActions.includes('apply_memory')).length;
  const retryCount = () => props.selectedItems.filter((i) => i.batchActions.includes('retry_run')).length;
  const dismissCount = () =>
    props.selectedItems.filter(
      (i) =>
        i.batchActions.includes('dismiss') ||
        i.batchActions.includes('close_follow_up') ||
        i.batchActions.includes('dismiss_proactive'),
    ).length;

  return (
    <div class="uinbox-dock-wrap" aria-live="polite">
      <Show when={props.undoToast}>
        {(toast) => (
          <div class="uinbox-undo-toast" role="status">
            <span>{toast().message}</span>
            <Show when={toast().secondaryAction}>
              {(sec) => (
                <Action disabled={props.busy} onClick={sec().onClick}>
                  {sec().label}
                </Action>
              )}
            </Show>
            <Show when={toast().undoToken}>
              {(token) => (
                <Action disabled={props.busy} onClick={() => props.onUndo(token())}>
                  {translate('inbox.action.undo')}
                </Action>
              )}
            </Show>
          </div>
        )}
      </Show>

      <Show when={selectedCount() > 0}>
        <div
          class="uinbox-batch-bar"
          role="toolbar"
          aria-label={translate('inbox.batch.selected', { count: selectedCount() })}
        >
          <span class="uinbox-batch-count">{translate('inbox.batch.selected', { count: selectedCount() })}</span>

          <Show when={props.selectedUnreadIds.length > 0}>
            <Action
              primary={props.selectedItems.length === 0}
              disabled={props.busy}
              onClick={() => props.onBatchAction('mark_read')}
            >
              {translate('inbox.batch.markRead', { count: props.selectedUnreadIds.length })}
            </Action>
          </Show>

          <Show when={memoryCount() > 0}>
            <Action primary disabled={props.busy} onClick={() => props.onBatchAction('apply_memory')}>
              {translate('inbox.batch.applyMemory', { count: memoryCount() })}
            </Action>
            <Action disabled={props.busy} onClick={() => props.onBatchAction('reject_memory')}>
              {translate('inbox.batch.rejectMemory', { count: memoryCount() })}
            </Action>
          </Show>

          <Show when={retryCount() > 0}>
            <Action
              primary={memoryCount() === 0}
              disabled={props.busy}
              onClick={() => props.onBatchAction('retry_run')}
            >
              {translate('inbox.batch.retryRuns', { count: Math.min(retryCount(), 5) })}
            </Action>
          </Show>

          <Show when={dismissCount() > 0}>
            <Action disabled={props.busy} onClick={() => props.onBatchAction('dismiss')}>
              {translate('inbox.batch.dismiss', { count: dismissCount() })}
            </Action>
          </Show>

          <button type="button" class="text-link" disabled={props.busy} onClick={props.onClearSelection}>
            {translate('inbox.batch.clearSelection')}
          </button>
        </div>
      </Show>
    </div>
  );
}
