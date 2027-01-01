import { createSignal, Show } from 'solid-js';
import type { EmbeddingStatusSnapshot } from '../../../../../shared/embeddings';
import type { ProjectPropertiesSummary } from '../../../../../shared/projects';
import { createHostQuery, invoke, refreshHostViews } from '../../../../app/host';
import { go } from '../../../../app/navigation';
import { useRemoteContext } from '../../../../app/remote-context';
import { usePreferences } from '../../../../i18n/preferences';
import { Action, Modal } from '../../../../ui/components';
import { Icon } from '../../../../ui/icons';
import { toast } from '../../../../ui/toast';
import { navigateToSetting } from '../../../settings/search/anchor';
import type { ProjectRecord } from '../../live-types';
import { markProjectDeletedInSession } from '../../project-reading';
import type { ProjectSettingsAccess } from '../project-settings-access';

export function ProjectMaintenanceSection(props: {
  project: ProjectRecord;
  access: ProjectSettingsAccess;
  onCloseSettings: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [rebuilding, setRebuilding] = createSignal(false);
  const [importModalOpen, setImportModalOpen] = createSignal(false);
  const [importJsonText, setImportJsonText] = createSignal('');
  const [importing, setImporting] = createSignal(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = createSignal(false);
  const [removeMetadataDir, setRemoveMetadataDir] = createSignal(false);
  const [deleting, setDeleting] = createSignal(false);

  const propsSummaryQuery = createHostQuery<ProjectPropertiesSummary>(
    'projects.files.propertiesSummary',
    () => ({ projectId: props.project.id }),
    false,
  );

  const embeddingStatusQuery = createHostQuery<EmbeddingStatusSnapshot>(
    'embeddings.getStatus',
    () => (props.access.isLocalHost ? {} : undefined),
    false,
  );

  const semanticBlockedByPrivacy = () => {
    const snap = embeddingStatusQuery.data();
    if (!snap?.settings || snap.settings.mode === 'disabled') return false;
    if (snap.settings.isLoopback === true) return false;
    return Boolean(props.project.privacyIsolated && !props.project.allowCloudEmbeddingsOnIsolated);
  };

  const semanticStatusLabel = () => {
    const snap = embeddingStatusQuery.data();
    if (!snap?.settings || snap.settings.mode === 'disabled') return t('desktop.projects.settingsSemanticOff');
    if (semanticBlockedByPrivacy()) return t('desktop.projects.settingsSemanticFenced');
    return t('desktop.projects.settingsSemanticOn');
  };

  const semanticActive = () => {
    const snap = embeddingStatusQuery.data();
    if (!snap?.settings || snap.settings.mode === 'disabled') return false;
    return !semanticBlockedByPrivacy();
  };

  async function rebuildIndex() {
    if (!props.access.canRebuildIndex || rebuilding()) return;
    setRebuilding(true);
    try {
      const res = await invoke<{ indexedCount?: number }>('projects.index.rebuild', { projectId: props.project.id });
      propsSummaryQuery.refresh();
      toast.success(t('desktop.projects.indexRebuiltToast', { count: res?.indexedCount ?? 0 }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setRebuilding(false);
    }
  }

  function downloadJsonFile(fileName: string, payload: unknown) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function exportSnapshot(mode: 'copy' | 'download') {
    try {
      const res = await invoke<{ bundle: unknown }>('projects.config.exportBundle', { projectId: props.project.id });
      if (mode === 'download') {
        const slug = props.project.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'project';
        downloadJsonFile(`${slug}-config.json`, res.bundle);
        toast.success(t('desktop.projects.saved'));
      } else {
        await navigator.clipboard?.writeText(JSON.stringify(res.bundle, null, 2));
        toast.success(t('common.action.copied'));
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function exportScenarioPack() {
    try {
      const res = await invoke<{ bundle: unknown }>('projects.templates.exportPack', { projectId: props.project.id });
      await navigator.clipboard?.writeText(JSON.stringify(res.bundle, null, 2));
      toast.success(t('desktop.projects.packExportCopiedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  function handlePickJsonFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') setImportJsonText(reader.result);
    };
    reader.readAsText(file);
    input.value = '';
  }

  async function submitImportBundle(e: Event) {
    e.preventDefault();
    if (!importJsonText().trim() || importing()) return;
    setImporting(true);
    try {
      const parsed = JSON.parse(importJsonText());
      await invoke('projects.config.importBundle', {
        projectId: props.project.id,
        bundle: parsed,
      });
      setImportModalOpen(false);
      setImportJsonText('');
      refreshHostViews();
      toast.success(t('desktop.projects.importSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  }

  async function toggleArchive() {
    if (!props.access.canArchive) return;
    try {
      await invoke('projects.archive', { projectId: props.project.id, archived: !props.project.archived });
      refreshHostViews();
      props.onCloseSettings();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function deleteProjectConfirmed() {
    if (!props.access.canDelete || deleting()) return;
    setDeleting(true);
    try {
      await invoke('projects.delete', {
        projectId: props.project.id,
        removeMetadataDir: removeMetadataDir(),
      });
      markProjectDeletedInSession(props.project.id, remote.activeHost());
      refreshHostViews();
      props.onCloseSettings();
      go('projects', { replace: true });
      toast.success(t('desktop.projects.deletedSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <>
      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsSearchIndexSection')}</h3>
        </div>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.settingsFtsIndex')}</span>
            <span class="ps-row-desc" style={{ 'font-variant-numeric': 'tabular-nums' }}>
              {t('desktop.projects.settingsIndexedCount', {
                count: propsSummaryQuery.data()?.totalIndexedFiles ?? 0,
              })}
            </span>
          </div>
          <Show when={props.access.canRebuildIndex}>
            <button type="button" class="project-ghost-btn" disabled={rebuilding()} onClick={() => void rebuildIndex()}>
              <Icon name="refresh" size="xs" />
              <span>{rebuilding() ? t('desktop.projects.saving') : t('desktop.projects.rebuildIndexBtn')}</span>
            </button>
          </Show>
        </div>

        <Show when={props.access.isLocalHost}>
          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">
                <span class={['ps-status-dot', { 'is-ok': semanticActive() }]} />
                <span>{t('desktop.projects.settingsSemanticSearch')}</span>
              </span>
              <span class="ps-row-desc">{semanticStatusLabel()}</span>
            </div>
            <button
              type="button"
              class="ps-inline-link"
              onClick={() => {
                props.onCloseSettings();
                navigateToSetting({
                  placeId: 'models',
                  anchorId: 'models.semanticSearch',
                });
              }}
            >
              <span>{t('desktop.projects.settingsConfigureSemantic')}</span>
              <Icon name="next" size="xs" />
            </button>
          </div>
        </Show>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.settingsFileHistoryTitle')}</span>
            <span class="ps-row-desc">{t('desktop.projects.settingsFileHistoryDesc')}</span>
          </div>
        </div>
      </section>

      <Show when={props.access.canExportImport}>
        <section class="ps-group">
          <div class="ps-group-head">
            <h3 class="ps-group-title">{t('desktop.projects.settingsPortabilitySection')}</h3>
          </div>

          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsExportBundle')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsExportBundleHint')}</span>
            </div>
            <div class="ps-row-control">
              <button type="button" class="project-ghost-btn" onClick={() => void exportSnapshot('copy')}>
                <Icon name="copy" size="xs" />
                <span>{t('common.action.copy')}</span>
              </button>
              <button type="button" class="project-ghost-btn" onClick={() => void exportSnapshot('download')}>
                <Icon name="download" size="xs" />
                <span>{t('desktop.projects.settingsDownloadJson')}</span>
              </button>
            </div>
          </div>

          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsImportBundle')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsImportBundleHint')}</span>
            </div>
            <button type="button" class="project-ghost-btn" onClick={() => setImportModalOpen(true)}>
              <Icon name="plus" size="xs" />
              <span>{t('desktop.projects.settingsImportBundle')}</span>
            </button>
          </div>

          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.packExportButton')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsExportPackHint')}</span>
            </div>
            <button type="button" class="project-ghost-btn" onClick={() => void exportScenarioPack()}>
              <Icon name="layers" size="xs" />
              <span>{t('common.action.copy')}</span>
            </button>
          </div>
        </section>
      </Show>

      <Show when={props.access.canArchive || props.access.canDelete}>
        <section class="ps-danger-zone">
          <div class="ps-group-head">
            <h3 class="ps-group-title">{t('desktop.projects.settingsDangerZone')}</h3>
          </div>
          <div class="ps-danger-rail">
            <Show when={props.access.canArchive}>
              <div class="ps-row">
                <div class="ps-row-copy">
                  <span class="ps-row-label">
                    {props.project.archived
                      ? t('desktop.projects.unarchiveProject')
                      : t('desktop.projects.archiveProject')}
                  </span>
                  <span class="ps-row-desc">{t('desktop.projects.settingsArchiveHint')}</span>
                </div>
                <button type="button" class="project-ghost-btn" onClick={() => void toggleArchive()}>
                  {props.project.archived
                    ? t('desktop.projects.unarchiveProject')
                    : t('desktop.projects.archiveProject')}
                </button>
              </div>
            </Show>

            <Show when={props.access.canDelete}>
              <div class="ps-row">
                <div class="ps-row-copy">
                  <span class="ps-row-label">{t('desktop.projects.deleteProject')}</span>
                  <span class="ps-row-desc">{t('desktop.projects.settingsDeleteHint')}</span>
                </div>
                <button
                  type="button"
                  class="project-ghost-btn is-danger-text"
                  onClick={() => {
                    setRemoveMetadataDir(false);
                    setDeleteConfirmOpen(true);
                  }}
                >
                  {t('desktop.projects.deleteProject')}
                </button>
              </div>
            </Show>
          </div>
        </section>
      </Show>

      <Show when={importModalOpen()}>
        <Modal title={t('desktop.projects.settingsImportBundle')} onClose={() => setImportModalOpen(false)}>
          <form class="form" onSubmit={(e) => void submitImportBundle(e)}>
            <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
              <span class="ps-row-desc">{t('desktop.projects.settingsImportFileHint')}</span>
              <label class="project-ghost-btn" style={{ cursor: 'pointer' }}>
                <Icon name="folder" size="xs" />
                <span>{t('desktop.projects.settingsChooseJsonFile')}</span>
                <input
                  type="file"
                  accept="application/json,.json"
                  style={{ display: 'none' }}
                  onChange={handlePickJsonFile}
                />
              </label>
            </div>
            <textarea
              class="project-editor-textarea"
              style={{ 'min-height': '180px' }}
              placeholder={t('desktop.projects.importBundlePlaceholder')}
              value={importJsonText()}
              onInput={(e) => setImportJsonText(e.currentTarget.value)}
              required
            />
            <div class="project-modal-actions">
              <Action onClick={() => setImportModalOpen(false)}>{t('desktop.projects.cancelEdit')}</Action>
              <button type="submit" class="project-neutral-cta" disabled={importing() || !importJsonText().trim()}>
                {importing() ? t('desktop.projects.saving') : t('desktop.projects.settingsImportBundle')}
              </button>
            </div>
          </form>
        </Modal>
      </Show>

      <Show when={deleteConfirmOpen()}>
        <Modal title={t('desktop.projects.deleteProject')} onClose={() => setDeleteConfirmOpen(false)}>
          <p class="ps-confirm-desc">{t('desktop.projects.deleteProjectConfirmDesc', { name: props.project.name })}</p>
          <Show when={props.access.canArchive && !props.project.archived}>
            <div class="project-inspect-rail is-archived" style={{ 'margin-bottom': '10px' }}>
              <div class="project-inspect-title">
                <span class="project-inspect-dot is-warn" aria-hidden="true" />
                <span>{t('desktop.projects.removePreferArchiveTitle')}</span>
              </div>
              <div class="project-inspect-meta">{t('desktop.projects.removePreferArchiveDesc')}</div>
            </div>
          </Show>
          <label class="ps-checkbox-row">
            <input
              type="checkbox"
              checked={removeMetadataDir()}
              onChange={(e) => setRemoveMetadataDir(e.currentTarget.checked)}
            />
            <span>{t('desktop.projects.removeMetadataDirToggle')}</span>
          </label>
          <div class="project-modal-actions">
            <Show when={props.access.canArchive && !props.project.archived}>
              <div style={{ 'margin-right': 'auto' }}>
                <Action
                  disabled={deleting()}
                  onClick={() => {
                    setDeleteConfirmOpen(false);
                    void toggleArchive();
                  }}
                >
                  {t('desktop.projects.archiveInstead')}
                </Action>
              </div>
            </Show>
            <Action onClick={() => setDeleteConfirmOpen(false)}>{t('desktop.projects.cancelEdit')}</Action>
            <button
              type="button"
              class="project-neutral-cta is-danger-cta"
              disabled={deleting()}
              onClick={() => void deleteProjectConfirmed()}
            >
              {deleting() ? t('desktop.projects.saving') : t('desktop.projects.confirmRemoveProject')}
            </button>
          </div>
        </Modal>
      </Show>
    </>
  );
}
