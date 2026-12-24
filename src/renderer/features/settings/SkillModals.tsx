import { createEffect, createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { formatBytes } from '../../shared/execution/AttachmentPreviewModal';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CheckField, ErrorNotice, Loading } from '../../ui/live';
import type { Skill, SkillDetail, ZipSkillPreview } from './capability-types';

/**
 * Inspects a Skill's full `SKILL.md` manifest and companion file inventory.
 */
export function SkillDetailModal(props: { skill: Skill; onClose: () => void }) {
  const { t } = usePreferences();
  const detail = createHostQuery<SkillDetail>('skills.inspect', () => ({ id: props.skill.id }));
  const [showAllFiles, setShowAllFiles] = createSignal(false);

  function originLabel(origin?: Skill['origin']): string {
    if (origin === 'system') return t('desktop.settingsCapabilities.skillOriginSystem');
    if (origin === 'managed') return t('desktop.settingsCapabilities.skillOriginManaged');
    if (origin === 'shared_home') return t('desktop.settingsCapabilities.skillOriginSharedHome');
    if (origin === 'workspace') return t('desktop.settingsCapabilities.skillOriginWorkspace');
    return t('desktop.settingsCapabilities.skillOriginLinked');
  }

  return (
    <Modal title={props.skill.name} class="modal-wide" onClose={props.onClose}>
      <div class="app-connect-body">
        <Loading active={detail.loading()} />
        <ErrorNotice error={detail.error()} onRetry={detail.refresh} />
        <Show when={detail.data()}>
          {(info) => (
            <>
              <div class="skill-detail-meta">
                <span>{originLabel(info().origin)}</span>
                <Show when={info().files.length > 0}>
                  <span>·</span>
                  <span>
                    {info().files.length === 1
                      ? t('desktop.settingsCapabilities.skillFileCountSingular')
                      : t('desktop.settingsCapabilities.skillFilesCount', { count: info().files.length })}
                  </span>
                </Show>
                <Show when={info().sourceUrl}>
                  <span>·</span>
                  <span class="muted">{info().sourceUrl}</span>
                </Show>
              </div>
              <Show when={info().path}>
                <p class="muted skill-detail-path" title={info().path}>
                  {info().path}
                </p>
              </Show>
              <Show when={info().files.length > 0}>
                <div class="skill-detail-companions">
                  <span class="muted">{t('desktop.settingsCapabilities.skillCompanionFiles')}</span>
                  <div class="skill-companion-list">
                    <For each={showAllFiles() ? info().files : info().files.slice(0, 8)}>
                      {(file) => <code class="skill-companion-chip">{file}</code>}
                    </For>
                    <Show when={!showAllFiles() && info().files.length > 8}>
                      <button type="button" class="skill-chip-overflow" onClick={() => setShowAllFiles(true)}>
                        +{info().files.length - 8}
                      </button>
                    </Show>
                  </div>
                </div>
              </Show>
              <pre class="skill-preview-code">{info().content}</pre>
            </>
          )}
        </Show>
      </div>
    </Modal>
  );
}

/**
 * Guided `.zip` skill package installer with pre-install file inventory and script risk confirmation.
 */
export function InstallZipSkillModal(props: { onInstalled: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [zipPath, setZipPath] = createSignal('');
  const [name, setName] = createSignal('');
  const [preview, setPreview] = createSignal<ZipSkillPreview>();
  const [confirmScripts, setConfirmScripts] = createSignal(false);
  const [confirmOverwrite, setConfirmOverwrite] = createSignal(false);
  const [overwriteRequired, setOverwriteRequired] = createSignal(false);
  const [loadingPreview, setLoadingPreview] = createSignal(false);
  const [installing, setInstalling] = createSignal(false);
  const [error, setError] = createSignal<unknown>();

  const needsOverwrite = () => Boolean(preview()?.alreadyExists || overwriteRequired());

  createEffect(
    () => zipPath().trim(),
    (path) => {
      setError(undefined);
      setPreview(undefined);
      setConfirmScripts(false);
      setConfirmOverwrite(false);
      setOverwriteRequired(false);
      if (!path) return;
      let cancelled = false;
      setLoadingPreview(true);
      void invoke<ZipSkillPreview>('skills.previewZip', { path })
        .then((res) => {
          if (cancelled) return;
          setPreview(res);
          if (!name().trim()) setName(res.name);
        })
        .catch((err) => {
          if (!cancelled) setError(err);
        })
        .finally(() => {
          if (!cancelled) setLoadingPreview(false);
        });
      return () => {
        cancelled = true;
      };
    },
  );

  async function install() {
    const current = preview();
    if (!current || installing()) return;
    setError(undefined);
    setInstalling(true);
    try {
      await invoke('skills.installFromZip', {
        path: zipPath().trim(),
        ...(name().trim() ? { name: name().trim() } : {}),
        confirmScripts: current.scriptFiles.length === 0 ? true : confirmScripts(),
        ...(needsOverwrite() && confirmOverwrite() ? { overwrite: true } : {}),
      });
      refreshHostViews();
      props.onInstalled();
      props.onClose();
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (code === 'SKILL_OVERWRITE_REQUIRED') {
        setOverwriteRequired(true);
        setConfirmOverwrite(false);
      }
      setError(err);
    } finally {
      setInstalling(false);
    }
  }

  const canInstall = () => {
    const current = preview();
    if (!current || installing()) return false;
    if (current.scriptFiles.length > 0 && !confirmScripts()) return false;
    if (needsOverwrite() && !confirmOverwrite()) return false;
    return true;
  };

  return (
    <Modal title={t('desktop.settingsCapabilities.installSkillFromZip')} class="modal-wide" onClose={props.onClose}>
      <div class="app-connect-body">
        <LocalPathField
          label={t('desktop.settingsCapabilities.zipArchivePath')}
          required
          placeholder="/path/to/skill-package.zip"
          value={zipPath()}
          onChange={setZipPath}
          choices={['file']}
        />
        <Loading active={loadingPreview()} />
        <ErrorNotice error={error()} />
        <Show when={preview()}>
          {(info) => (
            <>
              <Field label={t('desktop.settingsCapabilities.displayNameOptional')} value={name()} onInput={setName} />
              <div class="skill-detail-meta">
                <Show when={info().fileNames.length > 1}>
                  <span>
                    {t('desktop.settingsCapabilities.skillFilesCount', { count: info().fileNames.length - 1 })}
                  </span>
                  <span>·</span>
                </Show>
                <span>{formatBytes(info().totalBytes)}</span>
                <Show when={(info().dependencyHints?.length ?? 0) > 0}>
                  <span>·</span>
                  <span>{info().dependencyHints!.join(', ')}</span>
                </Show>
              </div>
              <div class="skill-companion-list">
                <For each={info().fileNames.slice(0, 24)}>
                  {(file) => <code class="skill-companion-chip">{file}</code>}
                </For>
              </div>
              <Show when={needsOverwrite()}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipAlreadyExistsWarning', {
                        name: info().existingSkillName || info().name || info().slug,
                      })}
                    </strong>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmOverwrite')}
                      checked={confirmOverwrite()}
                      onChange={setConfirmOverwrite}
                    />
                  </div>
                </div>
              </Show>
              <Show when={info().scriptFiles.length > 0}>
                <div class="skill-script-warning">
                  <Icon name="alertCircle" size="sm" />
                  <div class="skill-script-warning-body">
                    <strong>
                      {t('desktop.settingsCapabilities.zipContainsScriptsWarning', {
                        count: info().scriptFiles.length,
                      })}
                    </strong>
                    <p class="muted">{info().scriptFiles.join(', ')}</p>
                    <CheckField
                      label={t('desktop.settingsCapabilities.zipConfirmScripts')}
                      checked={confirmScripts()}
                      onChange={setConfirmScripts}
                    />
                  </div>
                </div>
              </Show>
              <pre class="skill-preview-code">{info().contentPreview}</pre>
            </>
          )}
        </Show>
        <div class="dialog-footer-actions">
          <Action onClick={props.onClose}>{t('desktop.base.cancel')}</Action>
          <Action primary disabled={!canInstall()} onClick={() => void install()}>
            {installing() ? t('desktop.settingsCapabilities.installing') : t('desktop.settingsCapabilities.install')}
          </Action>
        </div>
      </div>
    </Modal>
  );
}
