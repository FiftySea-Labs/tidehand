import { createEffect, createSignal, For, Show } from 'solid-js';
import { createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { CheckField, ErrorNotice, Loading } from '../../ui/live';
import type { ConversationMessage, RewindCommitResult, RewindPreview } from './live-types';

/**
 * Confirmation modal for conversation Rewind: previews affected turns, workspace files to revert,
 * external-edit conflicts, and F17 memory source invalidations before committing.
 */
export function RewindPreviewModal(props: {
  botId: string;
  sessionId: string;
  message: ConversationMessage;
  onClose: () => void;
  onCompleted: (result: RewindCommitResult) => void;
}) {
  const { t } = usePreferences();
  const preview = createHostQuery<RewindPreview>('conversations.rewindPreview', () => ({
    botId: props.botId,
    sessionId: props.sessionId,
    targetMessageId: props.message.id,
  }));
  const [restoreFiles, setRestoreFiles] = createSignal(true);
  const commit = createHostAction();

  createEffect(
    () => preview.data(),
    (data) => {
      if (!data) return;
      setRestoreFiles(data.filesToRevert.length > 0 && !data.hasConflicts);
    },
  );

  function confirmRewind() {
    if (commit.pending()) return;
    void commit.execute(
      () =>
        invoke<RewindCommitResult>('conversations.rewindCommit', {
          botId: props.botId,
          sessionId: props.sessionId,
          targetMessageId: props.message.id,
          restoreFiles: restoreFiles(),
          confirmedHighRisk: true,
        }),
      (result) => {
        refreshHostViews();
        props.onCompleted(result);
      },
    );
  }

  return (
    <Modal title={t('desktop.bots.rewindConversation')} onClose={props.onClose}>
      <div class="live-stack rewind-modal">
        <Loading active={preview.loading()} />
        <ErrorNotice error={preview.error() ?? commit.error()} onRetry={preview.refresh} />

        <Show when={preview.data()}>
          {(data) => (
            <>
              <p class="rewind-summary">
                {t('desktop.bots.rewindSummary', {
                  count: data().removedMessageCount,
                  turns: data().removedUserTurns,
                })}
              </p>

              <Show when={data().crossEngineRewind?.crossed}>
                <p class="muted rewind-cross-engine-note" data-testid="rewind-cross-engine-note">
                  {t('desktop.bots.rewindCrossEngineNote')}
                </p>
              </Show>

              <Show when={data().filesToRevert.length > 0}>
                <div class="rewind-section">
                  <strong>{t('desktop.bots.workspaceFiles3', { count: data().filesToRevert.length })}</strong>
                  <ul class="rewind-file-list">
                    <For each={data().filesToRevert}>
                      {(file) => (
                        <li class={['rewind-file-item', { 'is-conflict': file.conflict }]}>
                          <span class={`turn-file-status is-${file.status}`}>
                            {file.status === 'added' ? 'A' : file.status === 'deleted' ? 'D' : 'M'}
                          </span>
                          <span class="turn-file-path">{file.path}</span>
                          <Show when={file.conflict}>
                            <span class="turn-changes-badge is-warning" title={file.conflictReason}>
                              {t('desktop.bots.conflict')}
                            </span>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                  <CheckField
                    label={t('desktop.bots.alsoRevertWorkspaceFileChanges')}
                    checked={restoreFiles()}
                    onChange={setRestoreFiles}
                  />
                  <Show when={data().hasConflicts && restoreFiles()}>
                    <p class="rewind-warning">{t('desktop.bots.someFilesWereModifiedOutside')}</p>
                  </Show>
                </div>
              </Show>

              <Show when={data().affectedMemoryIds.length > 0 || data().affectedCandidateIds.length > 0}>
                <div class="rewind-section">
                  <p class="rewind-warning">
                    {t('desktop.bots.f17SourceSafetyActiveMemory', {
                      count: data().affectedMemoryIds.length,
                      count2: data().affectedCandidateIds.length,
                    })}
                  </p>
                </div>
              </Show>

              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
                <Action primary disabled={commit.pending()} onClick={confirmRewind}>
                  {t('desktop.bots.confirmRewind')}
                </Action>
              </div>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
