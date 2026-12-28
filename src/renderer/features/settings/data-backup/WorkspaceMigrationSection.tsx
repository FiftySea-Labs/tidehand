import { createSignal, Show } from 'solid-js';
import type {
  WorkspaceMigrationExportResult,
  WorkspaceMigrationImportResult,
  WorkspaceMigrationInspectResult,
} from '../../../../shared/diagnostics';
import { createHostAction, invoke } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { ErrorNotice } from '../../../ui/live';
import { formatStorageBytes } from './format-bytes';

export function WorkspaceMigrationSection(props: { onImported?: () => void }) {
  const { t, formatError } = usePreferences();
  const migrationAction = createHostAction();
  const [notice, setNotice] = createSignal('');
  const [exportModalOpen, setExportModalOpen] = createSignal(false);
  const [includeSecrets, setIncludeSecrets] = createSignal(true);
  const [includeBotWorkspaces, setIncludeBotWorkspaces] = createSignal(false);
  const [passphrase, setPassphrase] = createSignal('');
  const [passphraseConfirm, setPassphraseConfirm] = createSignal('');
  const [formError, setFormError] = createSignal('');

  const [inspected, setInspected] = createSignal<WorkspaceMigrationInspectResult | null>(null);
  const [importPassphrase, setImportPassphrase] = createSignal('');

  function openExportModal() {
    setFormError('');
    setPassphrase('');
    setPassphraseConfirm('');
    setIncludeSecrets(true);
    setIncludeBotWorkspaces(false);
    setExportModalOpen(true);
  }

  function closeExportModal() {
    if (migrationAction.pending()) return;
    setExportModalOpen(false);
  }

  function closeImportModal() {
    if (migrationAction.pending()) return;
    setInspected(null);
  }

  function submitExport() {
    setFormError('');
    setNotice('');
    if (includeSecrets()) {
      if (passphrase().length < 8) {
        setFormError(t('desktop.usage.exportPassphraseTooShort'));
        return;
      }
      if (passphrase() !== passphraseConfirm()) {
        setFormError(t('desktop.usage.exportPassphraseMismatch'));
        return;
      }
    }
    void migrationAction.execute(
      () =>
        invoke<WorkspaceMigrationExportResult>('diagnostics.exportMigrationArchive', {
          includeSecrets: includeSecrets(),
          passphrase: includeSecrets() ? passphrase() : '',
          includeBotWorkspaces: includeBotWorkspaces(),
        }),
      (res) => {
        setExportModalOpen(false);
        setPassphrase('');
        setPassphraseConfirm('');
        if (res.saved) {
          setNotice(t('desktop.usage.exportSuccessNotice', { size: formatStorageBytes(res.totalBytes ?? 0) }));
        }
      },
    );
  }

  function pickImportArchive() {
    setNotice('');
    setImportPassphrase('');
    setFormError('');
    void migrationAction.execute(
      () => invoke<WorkspaceMigrationInspectResult>('diagnostics.pickAndInspectMigrationArchive', {}),
      (res) => {
        if (res.canceled) return;
        if (!res.valid) {
          setFormError(formatError(res.errorCode ?? 'MIGRATION_INVALID_ARCHIVE').message);
          return;
        }
        setInspected(res);
      },
    );
  }

  function submitImport() {
    const info = inspected();
    if (!info?.path) return;
    setFormError('');
    if (info.encrypted && !importPassphrase()) {
      setFormError(t('desktop.usage.exportPassphraseTooShort'));
      return;
    }
    void migrationAction.execute(
      () =>
        invoke<WorkspaceMigrationImportResult>('diagnostics.importMigrationArchive', {
          archivePath: info.path,
          ...(info.encrypted ? { passphrase: importPassphrase() } : {}),
        }),
      (res) => {
        setInspected(null);
        setImportPassphrase('');
        setNotice(
          t('desktop.usage.importSuccessNotice', {
            secrets: res.restoredSecrets,
            attachments: res.restoredAttachments,
            skills: res.restoredSkills,
          }),
        );
        props.onImported?.();
      },
    );
  }

  return (
    <section>
      <div class="setting-row">
        <div class="setting-label">
          <span>{t('desktop.usage.workspaceMigrationRowLabel')}</span>
          <small class="muted">{t('desktop.usage.workspaceMigrationDesc')}</small>
        </div>
        <div class="live-actions setting-inline-control">
          <Action disabled={migrationAction.pending()} onClick={openExportModal}>
            {t('desktop.usage.exportWorkspaceBtn')}
          </Action>
          <Action disabled={migrationAction.pending()} onClick={pickImportArchive}>
            {t('desktop.usage.importWorkspaceBtn')}
          </Action>
        </div>
      </div>

      <Show when={!exportModalOpen() && !inspected()}>
        <ErrorNotice error={migrationAction.error()} />
      </Show>
      <Show when={formError() && !exportModalOpen() && !inspected()}>
        {(err) => <p class="backup-inline-error">{err()}</p>}
      </Show>
      <Show when={notice()}>
        {(msg) => (
          <p class="muted" role="status">
            {msg()}
          </p>
        )}
      </Show>

      <Show when={exportModalOpen()}>
        <Modal title={t('desktop.usage.exportWorkspaceModalTitle')} onClose={closeExportModal}>
          <div class="backup-modal-body">
            <label class="backup-checkbox-row">
              <input
                type="checkbox"
                checked={includeSecrets()}
                onChange={(e) => setIncludeSecrets(e.currentTarget.checked)}
              />
              <span>
                <strong>{t('desktop.usage.exportIncludeSecrets')}</strong>
                <small class="muted backup-checkbox-hint">{t('desktop.usage.exportIncludeSecretsHint')}</small>
              </span>
            </label>

            <Show when={includeSecrets()}>
              <div class="backup-passphrase-fields">
                <label class="backup-modal-field">
                  <span>{t('desktop.usage.exportPassphraseLabel')}</span>
                  <input
                    type="password"
                    class="backup-text-input"
                    value={passphrase()}
                    placeholder={t('desktop.usage.exportPassphrasePlaceholder')}
                    onInput={(e) => setPassphrase(e.currentTarget.value)}
                  />
                </label>
                <label class="backup-modal-field">
                  <span>{t('desktop.usage.exportPassphraseConfirmLabel')}</span>
                  <input
                    type="password"
                    class="backup-text-input"
                    value={passphraseConfirm()}
                    placeholder={t('desktop.usage.exportPassphrasePlaceholder')}
                    onInput={(e) => setPassphraseConfirm(e.currentTarget.value)}
                  />
                </label>
              </div>
            </Show>

            <label class="backup-checkbox-row">
              <input
                type="checkbox"
                checked={includeBotWorkspaces()}
                onChange={(e) => setIncludeBotWorkspaces(e.currentTarget.checked)}
              />
              <span>{t('desktop.usage.exportIncludeBotWorkspaces')}</span>
            </label>

            <Show when={formError()}>{(err) => <p class="backup-inline-error">{err()}</p>}</Show>
            <ErrorNotice error={migrationAction.error()} />

            <div class="backup-modal-actions">
              <Action disabled={migrationAction.pending()} onClick={closeExportModal}>
                {t('common.action.cancel')}
              </Action>
              <Action primary disabled={migrationAction.pending()} onClick={submitExport}>
                {t('desktop.usage.exportStartBtn')}
              </Action>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={inspected()}>
        {(info) => (
          <Modal title={t('desktop.usage.importWorkspaceModalTitle')} onClose={closeImportModal}>
            <div class="backup-modal-body">
              <p class="backup-modal-prompt">
                {t('desktop.usage.importSummaryLine', {
                  date: info().createdAt ? new Date(info().createdAt!).toLocaleString() : '—',
                  schema: info().schemaVersion ?? 0,
                  size: formatStorageBytes(info().archiveBytes ?? 0),
                })}
              </p>
              <Show when={info().counts}>
                {(counts) => (
                  <p class="muted backup-modal-hint">
                    {t('desktop.usage.importCountsLine', {
                      bots: counts().bots,
                      sessions: counts().sessions,
                      messages: counts().messages,
                      memories: counts().memories,
                      attachments: counts().attachments,
                    })}
                  </p>
                )}
              </Show>
              <p class="muted backup-modal-hint">
                {info().encrypted ? t('desktop.usage.importEncryptedNote') : t('desktop.usage.importUnencryptedNote')}
              </p>
              <p class="muted backup-modal-hint">{t('desktop.usage.importSafetyNote')}</p>

              <Show when={info().encrypted}>
                <label class="backup-modal-field">
                  <span>{t('desktop.usage.importPassphraseLabel')}</span>
                  <input
                    type="password"
                    class="backup-text-input"
                    value={importPassphrase()}
                    placeholder={t('desktop.usage.exportPassphrasePlaceholder')}
                    onInput={(e) => setImportPassphrase(e.currentTarget.value)}
                  />
                </label>
              </Show>

              <Show when={formError()}>{(err) => <p class="backup-inline-error">{err()}</p>}</Show>
              <ErrorNotice error={migrationAction.error()} />

              <div class="backup-modal-actions">
                <Action disabled={migrationAction.pending()} onClick={closeImportModal}>
                  {t('common.action.cancel')}
                </Action>
                <Action primary disabled={migrationAction.pending()} onClick={submitImport}>
                  {t('desktop.usage.importConfirmBtn')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
    </section>
  );
}
