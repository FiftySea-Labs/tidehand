import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { createHostAction, invoke, refreshHostViews } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon } from '../../../ui/icons';
import type { SteerDeliveryResult } from '../live-types';
import { isOptimisticRunId } from '../page/optimistic-send';
import { formatQueuedRunPreview } from '../queued-run-utils';

export interface EditingQueuedRun {
  runId: string;
  text: string;
}

export interface ComposerQueueCollarProps {
  botId: string;
  sessionId?: string;
  queuedRuns: Run[];
  inProgress: boolean;
  nativeSteer: boolean;
  editingRunId?: string;
  onStartEdit: (runId: string, text: string) => void;
  onSplitToNewSession?: (runId: string) => void;
  onNotice?: (text: string) => void;
  onError?: (error: unknown) => void;
}

/**
 * Attached collar showing queued follow-up turns above the BOT composer,
 * with drag/keyboard reorder, steer promotion, cancel, and edit trigger.
 */
export function ComposerQueueCollar(props: ComposerQueueCollarProps) {
  const { t } = usePreferences();
  const queueAction = createHostAction();
  const [draggingRunId, setDraggingRunId] = createSignal<string>();
  const [dragOverRunId, setDragOverRunId] = createSignal<string>();
  const [queueAnnouncement, setQueueAnnouncement] = createSignal('');
  const [mergeSelectMode, setMergeSelectMode] = createSignal(false);
  const [selectedMergeIds, setSelectedMergeIds] = createSignal<string[]>([]);
  let queueListEl: HTMLUListElement | undefined;
  let detachDragListeners: (() => void) | undefined;

  createEffect(
    () => props.queuedRuns.filter((r) => !isOptimisticRunId(r.id)).map((r) => r.id),
    (authoritativeIds) => {
      const validIds = new Set(authoritativeIds);
      setSelectedMergeIds((prev) => prev.filter((id) => validIds.has(id)));
      if (validIds.size < 2) setMergeSelectMode(false);
    },
  );

  createEffect(queueAction.error, (err) => {
    props.onError?.(err);
  });

  onCleanup(() => {
    detachDragListeners?.();
    detachDragListeners = undefined;
    props.onError?.(undefined);
  });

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
    detachDragListeners?.();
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
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (detachDragListeners === cleanup) detachDragListeners = undefined;
    };
    const onUp = () => {
      cleanup();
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
    detachDragListeners = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function promoteQueuedToSteer(runId: string) {
    void queueAction.execute(
      () => invoke<SteerDeliveryResult & { reason?: string }>('runs.promoteQueuedToSteer', { runId }),
      (result) => {
        refreshHostViews();
        if (result.delivery === 'steered') {
          props.onNotice?.(t('desktop.bots.steeredActiveTurn'));
        } else if (result.reason === 'STEER_UNSUPPORTED') {
          props.onNotice?.(t('desktop.bots.prioritizedToNextTurnEngine'));
        } else {
          props.onNotice?.(t('desktop.bots.queuedFirstForNextTurn'));
        }
      },
    );
  }

  function resumePausedQueue(runId: string, restorePaused: boolean) {
    const action = restorePaused ? 'runs.resumePausedQueue' : 'runs.queue.resume';
    void queueAction.execute(
      () => invoke(action, { runId }),
      () => {
        refreshHostViews();
        props.onNotice?.(t('desktop.bots.resumedQueuedMessage'));
      },
    );
  }

  function pauseQueuedRun(runId: string) {
    void queueAction.execute(
      () => invoke('runs.queue.pause', { runId }),
      () => {
        refreshHostViews();
        props.onNotice?.(t('desktop.bots.pausedQueuedMessage'));
      },
    );
  }

  function mergeQueuedRuns(runIds: string[]) {
    const sid = props.sessionId;
    if (!sid || runIds.length < 2) return;
    void queueAction.execute(
      () => invoke('runs.queue.merge', { botId: props.botId, sessionId: sid, runIds }),
      () => {
        setMergeSelectMode(false);
        setSelectedMergeIds([]);
        setQueueAnnouncement(t('desktop.bots.mergedQueuedMessages', { count: runIds.length }));
        refreshHostViews();
        props.onNotice?.(t('desktop.bots.mergedQueuedMessages', { count: runIds.length }));
      },
    );
  }

  function toggleMergeSelect(runId: string) {
    setSelectedMergeIds((prev) => (prev.includes(runId) ? prev.filter((id) => id !== runId) : [...prev, runId]));
  }

  const authoritativeQueuedIds = () => props.queuedRuns.filter((r) => !isOptimisticRunId(r.id)).map((r) => r.id);

  return (
    <Show when={props.queuedRuns.length > 0}>
      <div class="queue-strip" role="region" aria-label={t('desktop.bots.queuedMessages')}>
        <div class="queue-strip-head">
          <span class="queue-strip-title muted">
            <Icon name="clock" />
            <span>{t('desktop.bots.queued', { count: props.queuedRuns.length })}</span>
          </span>
          <div class="queue-strip-head-right">
            <Show when={authoritativeQueuedIds().length >= 2}>
              <Show
                when={mergeSelectMode()}
                fallback={
                  <button
                    type="button"
                    class="queue-merge-trigger"
                    disabled={queueAction.pending()}
                    onClick={() => {
                      const ids = authoritativeQueuedIds();
                      if (ids.length === 2) {
                        mergeQueuedRuns(ids);
                      } else {
                        setSelectedMergeIds(ids);
                        setMergeSelectMode(true);
                      }
                    }}
                  >
                    <Icon name="layers" size="xs" />
                    <span>{t('desktop.bots.mergeQueued')}</span>
                  </button>
                }
              >
                <button
                  type="button"
                  class="queue-merge-trigger is-active"
                  disabled={queueAction.pending() || selectedMergeIds().length < 2}
                  onClick={() => mergeQueuedRuns(selectedMergeIds())}
                >
                  <Icon name="layers" size="xs" />
                  <span>{t('desktop.bots.mergeQueuedCount', { count: selectedMergeIds().length })}</span>
                </button>
                <button
                  type="button"
                  class="queue-merge-cancel"
                  onClick={() => {
                    setMergeSelectMode(false);
                    setSelectedMergeIds([]);
                  }}
                >
                  {t('desktop.base.cancel')}
                </button>
              </Show>
            </Show>
            <Show when={props.queuedRuns.length > 1 && !mergeSelectMode()}>
              <span class="muted queue-drag-hint">{t('desktop.bots.dragOrAltToReorder')}</span>
            </Show>
          </div>
        </div>
        <ul ref={queueListEl} class="queue-list">
          <For each={props.queuedRuns}>
            {(qRun) => {
              const qText = () => String(qRun.request.input?.text ?? '');
              const qPreview = () => formatQueuedRunPreview(qRun);
              const isLocked = () => props.editingRunId === qRun.id;
              const isRestorePaused = () => qRun.restorePaused === true;
              const isUserPaused = () => qRun.userPaused === true;
              const isPaused = () => isRestorePaused() || isUserPaused();
              const isOptimistic = () => isOptimisticRunId(qRun.id);
              const isSelectedForMerge = () => selectedMergeIds().includes(qRun.id);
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
                      'is-restore-paused': isPaused(),
                    },
                  ]}
                  onKeyDown={(e) => {
                    if (isOptimistic()) return;
                    if (e.altKey && e.key === 'ArrowUp') {
                      e.preventDefault();
                      moveQueuedByKeyboard(qRun.id, -1);
                    } else if (e.altKey && e.key === 'ArrowDown') {
                      e.preventDefault();
                      moveQueuedByKeyboard(qRun.id, 1);
                    }
                  }}
                >
                  <Show when={mergeSelectMode() && !isOptimistic()}>
                    <input
                      type="checkbox"
                      class="queue-merge-checkbox"
                      checked={isSelectedForMerge()}
                      aria-label={qPreview()}
                      onChange={() => toggleMergeSelect(qRun.id)}
                    />
                  </Show>
                  <Show when={props.queuedRuns.length > 1 && !mergeSelectMode()}>
                    <button
                      type="button"
                      class="queue-drag-handle"
                      aria-label={t('desktop.bots.dragToReorder')}
                      title={t('desktop.bots.dragToReorder')}
                      disabled={isOptimistic()}
                      onPointerDown={(e) => {
                        if (!isOptimistic()) startQueuePointerDrag(qRun.id, e);
                      }}
                    >
                      <Icon name="dragHandle" size="sm" />
                    </button>
                  </Show>
                  <span class="queue-item-text" title={qPreview()}>
                    {qPreview()}
                  </span>
                  <Show when={isPaused()}>
                    <span
                      class="queue-item-paused-state"
                      title={
                        isRestorePaused() ? t('desktop.bots.pausedAfterRestart') : t('desktop.bots.pausedQueuedHint')
                      }
                    >
                      <span class="queue-item-paused-dot" aria-hidden="true" />
                      <span>
                        {isRestorePaused()
                          ? t('desktop.bots.pausedAfterRestartShort')
                          : t('desktop.bots.pausedQueuedShort')}
                      </span>
                    </span>
                  </Show>
                  <div class="queue-item-actions">
                    <Show
                      when={isPaused()}
                      fallback={
                        <button
                          type="button"
                          class="mini-icon-btn"
                          aria-label={t('desktop.bots.pauseQueuedMessage')}
                          title={t('desktop.bots.pauseQueuedMessage')}
                          disabled={isOptimistic()}
                          onClick={() => pauseQueuedRun(qRun.id)}
                        >
                          <Icon name="pause" />
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="mini-icon-btn"
                        aria-label={t('desktop.bots.resumeQueuedMessage')}
                        title={t('desktop.bots.resumeQueuedMessage')}
                        disabled={isOptimistic()}
                        onClick={() => resumePausedQueue(qRun.id, isRestorePaused())}
                      >
                        <Icon name="play" />
                      </button>
                    </Show>
                    <Show when={props.inProgress && !isPaused()}>
                      <button
                        type="button"
                        class="mini-icon-btn"
                        title={props.nativeSteer ? t('desktop.bots.steerNow') : t('desktop.bots.moveToNext')}
                        disabled={isOptimistic()}
                        onClick={() => promoteQueuedToSteer(qRun.id)}
                      >
                        <Icon name="send" />
                      </button>
                    </Show>
                    <Show when={props.onSplitToNewSession}>
                      <button
                        type="button"
                        class="mini-icon-btn"
                        aria-label={t('common.session.splitQueuedToNew')}
                        title={t('common.session.splitQueuedToNew')}
                        disabled={isOptimistic()}
                        onClick={() => props.onSplitToNewSession?.(qRun.id)}
                      >
                        <Icon name="split" size="sm" />
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="mini-icon-btn"
                      title={t('desktop.base.edit')}
                      disabled={isOptimistic()}
                      onClick={() => props.onStartEdit(qRun.id, qText())}
                    >
                      <Icon name="edit" />
                    </button>
                    <button
                      type="button"
                      class="mini-icon-btn danger"
                      title={t('desktop.base.cancel')}
                      disabled={isOptimistic()}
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
  );
}

/**
 * Root-mounted modal for editing a queued follow-up turn so clearing the queue
 * or switching collar visibility never destroys an open edit dialog or leaks its edit lock.
 */
export function QueuedEditModal(props: {
  queued?: EditingQueuedRun;
  pending: boolean;
  onChangeText: (text: string) => void;
  onSave: (event: Event) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.queued} keyed>
      {(queued) => (
        <Modal title={t('desktop.bots.editQueuedMessage')} onClose={props.onClose}>
          <form class="live-stack" onSubmit={props.onSave}>
            <textarea
              class="paste-editor-area"
              rows={4}
              value={queued.text}
              onInput={(e) => props.onChangeText(e.currentTarget.value)}
            />
            <div class="dialog-footer-actions">
              <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
              <Action primary disabled={!queued.text.trim() || props.pending} onClick={props.onSave}>
                {t('desktop.base.save')}
              </Action>
            </div>
          </form>
        </Modal>
      )}
    </Show>
  );
}
