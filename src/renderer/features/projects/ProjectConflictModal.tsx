import { diffLines } from 'diff';
import { createMemo, For } from 'solid-js';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';

export function ProjectConflictModal(props: {
  relPath: string;
  diskContent: string;
  localContent: string;
  busy?: boolean;
  onReloadDisk: () => void;
  onOverwriteDisk: () => void;
  onSaveCopy: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();

  const hunks = createMemo(() => diffLines(props.diskContent, props.localContent));

  return (
    <Modal title={t('desktop.projects.conflictTitle')} onClose={props.onClose}>
      <p class="project-conv-meta" style={{ 'white-space': 'normal', 'margin-bottom': '10px' }}>
        {t('desktop.projects.conflictDesc', { path: props.relPath })}
      </p>

      <div class="project-diff-box" role="region" aria-label={t('desktop.projects.conflictTitle')}>
        <For each={hunks()}>
          {(part) => (
            <pre
              class={['project-diff-chunk', { 'is-added': Boolean(part.added), 'is-removed': Boolean(part.removed) }]}
            >
              {part.added ? `+ ${part.value}` : part.removed ? `- ${part.value}` : `  ${part.value}`}
            </pre>
          )}
        </For>
      </div>

      <div class="project-modal-actions" style={{ 'margin-top': '14px' }}>
        <Action onClick={props.onReloadDisk}>{t('desktop.projects.conflictReloadDisk')}</Action>
        <Action onClick={props.onSaveCopy}>{t('desktop.projects.conflictSaveCopy')}</Action>
        <button type="button" class="project-neutral-cta" disabled={props.busy} onClick={props.onOverwriteDisk}>
          {t('desktop.projects.conflictOverwrite')}
        </button>
      </div>
    </Modal>
  );
}
