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
  const { t, tr } = usePreferences();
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
        }),
      (result) => {
        refreshHostViews();
        props.onCompleted(result);
      },
    );
  }

  return (
    <Modal title={tr('Rewind conversation', '回退到此处（Rewind）')} onClose={props.onClose}>
      <div class="live-stack rewind-modal">
        <Loading active={preview.loading()} />
        <ErrorNotice error={preview.error() ?? commit.error()} onRetry={preview.refresh} />

        <Show when={preview.data()}>
          {(data) => (
            <>
              <p class="rewind-summary">
                {tr(
                  `This will roll back ${data().removedMessageCount} message${data().removedMessageCount === 1 ? '' : 's'} (${data().removedUserTurns} turn${data().removedUserTurns === 1 ? '' : 's'}) and restore your prompt into the input box.`,
                  `将回退此后的 ${data().removedMessageCount} 条消息（共 ${data().removedUserTurns} 轮对话），并把该条提问回填到输入框以便修改重发。`,
                )}
              </p>

              <Show when={data().filesToRevert.length > 0}>
                <div class="rewind-section">
                  <strong>
                    {tr(
                      `Workspace files (${data().filesToRevert.length})`,
                      `关联工作区文件改动（${data().filesToRevert.length} 个）`,
                    )}
                  </strong>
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
                              {tr('Conflict', '存在外部修改冲突')}
                            </span>
                          </Show>
                        </li>
                      )}
                    </For>
                  </ul>
                  <CheckField
                    label={tr(
                      'Also revert workspace file changes (saves a safety backup first)',
                      '同时撤销上述工作区文件改动（回滚前自动创建安全备份）',
                    )}
                    checked={restoreFiles()}
                    onChange={setRestoreFiles}
                  />
                  <Show when={data().hasConflicts && restoreFiles()}>
                    <p class="rewind-warning">
                      {tr(
                        'Some files were modified outside this conversation. Reverting files may be rejected to avoid overwriting manual edits; uncheck to rewind conversation only.',
                        '部分文件在对话外被修改过，直接回滚文件会触发冲突拦截；可取消勾选仅回退对话并保留磁盘文件。',
                      )}
                    </p>
                  </Show>
                </div>
              </Show>

              <Show when={data().affectedMemoryIds.length > 0 || data().affectedCandidateIds.length > 0}>
                <div class="rewind-section">
                  <p class="rewind-warning">
                    {tr(
                      `F17 source safety: ${data().affectedMemoryIds.length} active memory item(s) and ${data().affectedCandidateIds.length} candidate(s) derived from these messages will be invalidated.`,
                      `F17 删源保护：来源于被回退消息的 ${data().affectedMemoryIds.length} 条生效记忆与 ${data().affectedCandidateIds.length} 条记忆建议将同步失效。`,
                    )}
                  </p>
                </div>
              </Show>

              <div class="dialog-footer-actions">
                <Action onClick={props.onClose}>{t('cancel')}</Action>
                <Action primary disabled={commit.pending()} onClick={confirmRewind}>
                  {tr('Confirm rewind', '确认回退')}
                </Action>
              </div>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}
