import { createSignal, onCleanup } from 'solid-js';
import { createHostAction, invoke, refreshHostViews } from '../../../app/host';
import type { EditingQueuedRun } from './ComposerQueueCollar';

/**
 * Coordinates queued-run edit modal state and host-side edit locks for `BotComposer`.
 */
export function useBotComposerQueueEdit() {
  const [editingQueued, setEditingQueued] = createSignal<EditingQueuedRun>();
  const [queueError, setQueueError] = createSignal<unknown>();
  const editQueueAction = createHostAction();

  function startEditQueued(runId: string, currentText: string) {
    const prev = editingQueued();
    if (prev && prev.runId !== runId) {
      void invoke('runs.lockQueuedEdit', { runId: prev.runId, locked: false }).catch(() => {
        // Best-effort unlock of previous queued edit lock.
      });
    }
    setEditingQueued({ runId, text: currentText });
    void editQueueAction.execute(() => invoke('runs.lockQueuedEdit', { runId, locked: true }));
  }

  function closeEditQueued() {
    const current = editingQueued();
    setEditingQueued(undefined);
    if (current) {
      void invoke('runs.lockQueuedEdit', { runId: current.runId, locked: false }).catch(() => {
        // Best-effort unlock on modal close.
      });
    }
  }

  function saveQueuedEdit(event: Event) {
    event.preventDefault();
    const current = editingQueued();
    if (!current?.text.trim()) return;
    void editQueueAction.execute(
      () => invoke('runs.updateQueued', { runId: current.runId, text: current.text.trim() }),
      () => {
        setEditingQueued(undefined);
        refreshHostViews();
      },
    );
  }

  onCleanup(() => {
    const current = editingQueued();
    if (current) {
      void invoke('runs.lockQueuedEdit', { runId: current.runId, locked: false }).catch(() => {
        // Best-effort unlock on unmount.
      });
    }
  });

  return {
    editingQueued,
    setEditingQueued,
    queueError,
    setQueueError,
    editQueuePending: editQueueAction.pending,
    editQueueError: editQueueAction.error,
    startEditQueued,
    closeEditQueued,
    saveQueuedEdit,
  };
}
