import { Show } from 'solid-js';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';

export interface PendingBackupLocationChange {
  kind: 'custom' | 'reset';
  targetDir: string;
  willUseSubdir?: boolean;
  existingBackupCount: number;
}

export function BackupLocationModal(props: {
  pending: PendingBackupLocationChange | null;
  busy: boolean;
  onClose: () => void;
  onConfirm: (mode: 'move' | 'new_only') => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.pending}>
      {(item) => (
        <Modal
          title={
            item().kind === 'reset'
              ? t('desktop.usage.snapshotLocationResetModalTitle')
              : t('desktop.usage.snapshotLocationModalTitle')
          }
          onClose={props.onClose}
        >
          <div class="backup-modal-body">
            <div class="backup-modal-field">
              <span class="muted">{t('desktop.usage.snapshotLocationTargetLabel')}</span>
              <code class="backup-modal-path">{item().targetDir}</code>
            </div>
            <Show when={item().willUseSubdir}>
              <p class="muted backup-modal-hint">{t('desktop.usage.snapshotLocationSubdirHint')}</p>
            </Show>
            <p class="backup-modal-prompt">
              {t('desktop.usage.snapshotLocationMovePrompt', { count: item().existingBackupCount })}
            </p>
            <div class="backup-modal-actions">
              <Action disabled={props.busy} onClick={() => props.onConfirm('new_only')}>
                {t('desktop.usage.snapshotLocationNewOnly')}
              </Action>
              <Action primary disabled={props.busy} onClick={() => props.onConfirm('move')}>
                {t('desktop.usage.snapshotLocationMoveExisting')}
              </Action>
            </div>
          </div>
        </Modal>
      )}
    </Show>
  );
}
