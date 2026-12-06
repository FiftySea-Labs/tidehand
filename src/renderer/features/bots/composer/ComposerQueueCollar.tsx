import { createEffect, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { createHostAction, invoke, refreshHostViews } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import { formatQueuedRunPreview } from '../queued-run-utils';
import type { SteerDeliveryResult } from '../live-types';

export interface ComposerQueueCollarProps {
  botId: string;
  sessionId?: string;
  queuedRuns: Run[];
  inProgress: boolean;
  nativeSteer: boolean;
  onNotice?: (text: string) => void;
  onError?: (error: unknown) => void;
}

/**
 * Attached collar showing queued follow-up turns above the BOT composer,
 * with drag/keyboard reorder, steer promotion, cancel, and inline edit modal.
 */
export function ComposerQueueCollar(props: ComposerQueueCollarProps) {
  const { t } = usePreferences();
  const queueAction = createHostAction();
  const [editingQueued, setEditingQueued] = createSignal<{ runId: string; text: string }>();
  const [draggingRunId, setDraggingRunId] = createSignal<string>();
  const [dragOverRunId, setDragOverRunId] = createSignal<string>();
  const [queueAnnouncement, setQueueAnnouncement] = createSignal('');
  let queueListEl: HTMLUListElement | undefined;
  createEffect(queueAction.error, (err) => {
    props.onError?.(err);
  });

  function startEditQueued(runId: string, text: string) {
    setEditingQueued({ runId, text });
    void invoke('runs.lockQueuedEdit', { runId, locked: true }).catch(() => {});
  }

  function closeEditQueued() {
    const target = editingQueued();
    setEditingQueued(undefined);
    if (target) void invoke('runs.lockQueuedEdit', { runId: target.runId, locked: false }).catch(() => {});
  }

  function saveQueuedEdit(event: Event) {
    event.preventDefault();
    const target = editingQueued();
    if (!target?.text.trim()) return;
    void queueAction.execute(
      () => invoke('runs.updateQueued', { runId: target.runId, text: target.text.trim() }),
      () => {
        setEditingQueued(undefined);
        refreshHostViews();
      },
    );
  }

  function reorderQueue(nextIds: string[]) {
    const sid = props.sessionId;
    if (!sid || nextIds.length < 2) return;
    void queueAction.execute(
      () => invoke('runs.reorderQueued', { botId: props.botId, sessionId: sid, runIds: nextIds }),
      () => {
        setQueueAnnouncement(t('desktop.bots.reorderedQueuedMessages'));
        refreshHostViews();
      },
    );
  }

  function moveQueuedByKeyboard(runId: string, delta: -1 | 1) {
    const ids = props.queuedRuns.map((r) => r.id);
    const from = ids.indexOf(runId);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    const next = [...ids];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved!);
    reorderQueue(next);
  }

  function startQueuePointerDrag(runId: string, event: PointerEvent) {
    if (event.button !== 0 || props.queuedRuns.length < 2) return;
    event.preventDefault();
    setDraggingRunId(runId);
    setDragOverRunId(runId);
    const onMove = (moveEvent: PointerEvent) => {
      if (!queueListEl) return;
      const rows = [...queueListEl.querySelectorAll<HTMLLIElement>('[data-queue-run-id]')];
      let targetId = runId;
      for (const row of rows) {
        const rect = row.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (moveEvent.clientY >= rect.top && moveEvent.clientY <= rect.bottom) {
          targetId = row.dataset.queueRunId ?? runId;
          break;
        }
        if (moveEvent.clientY > mid) targetId = row.dataset.queueRunId ?? targetId;
      }
      setDragOverRunId(targetId);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const fromId = draggingRunId();
      const toId = dragOverRunId();
      setDraggingRunId(undefined);
      setDragOverRunId(undefined);
      if (!fromId || !toId || fromId === toId) return;
      const ids = props.queuedRuns.map((r) => r.id);
      const from = ids.indexOf(fromId);
      const to = ids.indexOf(toId);
      if (from < 0 || to < 0 || from === to) return;
      const next = [...ids];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved!);
      reorderQueue(next);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function promoteQueuedToSteer(runId: string) {
    void queueAction.execute(
      () => invoke<SteerDeliveryResult>('runs.promoteQueuedToSteer', { runId }),
      (result) => {
        refreshHostViews();
        if (result.delivery === 'steered') {
          props.onNotice?.(t('desktop.bots.steeredActiveTurn'));
        } else {
          props.onNotice?.(t('desktop.bots.prioritizedToNextTurnEngine'));
        }
      },
    );
  }

  return (
    <>
      <Show when={props.queuedRuns.length > 0}>
        <div class="queue-strip" role="region" aria-label={t('desktop.bots.queuedMessages')}>
          <div class="queue-strip-head">
            <span class="queue-strip-title muted">
              <Icon name="clock" />
              <span>{t('desktop.bots.queued', { count: props.queuedRuns.length })}</span>
            </span>
            <Show when={props.queuedRuns.length > 1}>
              <span class="muted queue-drag-hint">{t('desktop.bots.dragOrAltToReorder')}</span>
            </Show>
          </div>
          <ul ref={queueListEl} class="queue-list">
            <For each={props.queuedRuns}>
              {(qRun) => {
                const qText = () => String(qRun.request.input?.text ?? '');
                const qPreview = () => formatQueuedRunPreview(qRun);
                const isLocked = () => editingQueued()?.runId === qRun.id;
                return (
                  <li
                    data-queue-run-id={qRun.id}
                    tabindex={0}
                    class={[
                      'queue-item',
                      {
                        'is-dragging': draggingRunId() === qRun.id,
                        'is-drop-target': Boolean(
                          dragOverRunId() === qRun.id && draggingRunId() && draggingRunId() !== qRun.id,
                        ),
                        'is-editing-locked': isLocked(),
                      },
                    ]}
                    onKeyDown={(e) => {
                      if (e.altKey && e.key === 'ArrowUp') {
                        e.preventDefault();
                        moveQueuedByKeyboard(qRun.id, -1);
                      } else if (e.altKey && e.key === 'ArrowDown') {
                        e.preventDefault();
                        moveQueuedByKeyboard(qRun.id, 1);
                      }
                    }}
                  >
                    <Show when={props.queuedRuns.length > 1}>
                      <button
                        type="button"
                        class="queue-drag-handle"
                        aria-label={t('desktop.bots.dragToReorder')}
                        title={t('desktop.bots.dragToReorder')}
                        onPointerDown={(e) => startQueuePointerDrag(qRun.id, e)}
                      >
                        <Icon name="dragHandle" size="sm" />
                      </button>
                    </Show>
                    <span class="queue-item-text" title={qPreview()}>
                      {qPreview()}
                    </span>
                    <div class="queue-item-actions">
                      <Show when={props.inProgress}>
                        <button
                          type="button"
                          class="mini-icon-btn"
                          title={props.nativeSteer ? t('desktop.bots.steerNow') : t('desktop.bots.moveToNext')}
                          onClick={() => promoteQueuedToSteer(qRun.id)}
                        >
                          <Icon name="send" />
                        </button>
                      </Show>
                      <button
                        type="button"
                        class="mini-icon-btn"
                        title={t('desktop.base.edit')}
                        onClick={() => startEditQueued(qRun.id, qText())}
                      >
                        <Icon name="edit" />
                      </button>
                      <button
                        type="button"
                        class="mini-icon-btn danger"
                        title={t('desktop.base.cancel')}
                        onClick={() =>
                          void queueAction.execute(() => invoke('runs.cancel', { runId: qRun.id }), refreshHostViews)
                        }
                      >
                        <Icon name="close" />
                      </button>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
          <span class="sr-only" role="status" aria-live="polite">
            {queueAnnouncement()}
          </span>
        </div>
      </Show>

      <Show when={editingQueued()} keyed>
        {(queued) => (
          <Modal title={t('desktop.bots.editQueuedMessage')} onClose={closeEditQueued}>
            <form class="live-stack" onSubmit={saveQueuedEdit}>
              <textarea
                class="paste-editor-area"
                rows={4}
                value={queued.text}
                onInput={(e) => setEditingQueued({ ...queued, text: e.currentTarget.value })}
              />
              <div class="dialog-footer-actions">
                <Action onClick={closeEditQueued}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={!queued.text.trim() || queueAction.pending()} onClick={saveQueuedEdit}>
                  {t('desktop.base.save')}
                </Action>
              </div>
            </form>
          </Modal>
        )}
      </Show>
    </>
  );
}
