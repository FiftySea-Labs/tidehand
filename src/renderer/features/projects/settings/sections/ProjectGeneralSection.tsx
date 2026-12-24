import { createEffect, createMemo, createSignal, Show, untrack } from 'solid-js';
import { invoke, refreshHostViews } from '../../../../app/host';
import { usePreferences } from '../../../../i18n/preferences';
import { Icon } from '../../../../ui/icons';
import { SelectMenu } from '../../../../ui/SelectMenu';
import { toast } from '../../../../ui/toast';
import type { Bot } from '../../../bots/live-types';
import type { ProjectDetailResponse, ProjectRecord } from '../../live-types';
import { resolveProjectIcon, resolveProjectTone, type ProjectIconName, type ProjectTone } from '../../project-identity';
import { ProjectDirectoryPicker } from '../ProjectDirectoryPicker';
import { ProjectIdentityPopover } from '../ProjectIdentityPopover';
import type { ProjectSettingsAccess } from '../project-settings-access';
import type { DirtySectionState } from '../ProjectSettingsModal';

const INSTRUCTIONS_FILE_OPTIONS = [
  { value: 'PROJECT.md', label: 'PROJECT.md' },
  { value: 'AGENTS.md', label: 'AGENTS.md' },
  { value: 'CLAUDE.md', label: 'CLAUDE.md' },
];

export function ProjectGeneralSection(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  access: ProjectSettingsAccess;
  onOpenProjectRules?: (relPath: string) => void;
  onDirtyChange: (state: DirtySectionState | null) => void;
}) {
  const { t } = usePreferences();
  const [nameDraft, setNameDraft] = createSignal(untrack(() => props.project.name));
  const [savingName, setSavingName] = createSignal(false);
  const [busyInstant, setBusyInstant] = createSignal(false);
  const [inboxPickerOpen, setInboxPickerOpen] = createSignal(false);

  createEffect(
    () => props.project.name,
    (next) => {
      if (!untrack(savingName)) setNameDraft(next);
    },
  );

  const currentTone = () => resolveProjectTone(props.project.color, props.project.id);
  const currentIcon = () => resolveProjectIcon(props.project.icon, props.project.templateId);
  const currentInboxDir = () => props.detail?.manifest?.inboxDir ?? '';
  const currentInstructionsFile = () =>
    props.detail?.manifest?.instructionsFile ?? props.detail?.resolvedInstructionsFile ?? 'PROJECT.md';
  const activeBots = createMemo(() => props.bots.filter((b) => !b.archived));

  const syncEnvSummary = createMemo(() => {
    const flags = props.project.syncEnvFlags;
    if (!flags) return '';
    const parts: string[] = [];
    if (flags.isGitRepo) parts.push('Git');
    if (flags.isCloudSynced === 'icloud') parts.push('iCloud');
    else if (flags.isCloudSynced === 'dropbox') parts.push('Dropbox');
    else if (flags.isCloudSynced === 'onedrive') parts.push('OneDrive');
    if (flags.isObsidianVault) parts.push('Obsidian');
    return parts.join(' · ');
  });

  async function patchProject(patch: Record<string, unknown>, silent = false) {
    if (!props.access.canEditGeneral || busyInstant()) return;
    setBusyInstant(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        ...patch,
      });
      refreshHostViews();
      if (!silent) toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyInstant(false);
    }
  }

  async function saveName() {
    const trimmed = nameDraft().trim();
    if (!trimmed || !props.access.canEditGeneral || savingName()) return;
    setSavingName(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        name: trimmed,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingName(false);
    }
  }

  const nameDirty = () => props.access.canEditGeneral && nameDraft().trim() !== props.project.name;

  createEffect(
    () => ({ dirty: nameDirty(), saving: savingName(), empty: !nameDraft().trim() }),
    ({ dirty, saving, empty }) => {
      if (dirty) {
        props.onDirtyChange({
          dirty: true,
          saving,
          disabled: empty,
          onSave: saveName,
          onDiscard: () => setNameDraft(props.project.name),
        });
      } else {
        props.onDirtyChange(null);
      }
    },
  );

  async function copyFolderPath() {
    const target = props.project.rootPath || props.detail?.folderLabel || props.project.name;
    try {
      await navigator.clipboard?.writeText(target);
      toast.success(t('common.action.copied'));
    } catch {
      // Ignore clipboard failure
    }
  }

  async function revealInFinder() {
    if (!props.access.isLocalHost) return;
    try {
      await invoke('projects.files.revealInFinder', { projectId: props.project.id, relPath: '' });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <>
      <div class="ps-identity-hero">
        <ProjectIdentityPopover
          projectId={props.project.id}
          icon={currentIcon()}
          color={currentTone()}
          templateId={props.project.templateId}
          editable={props.access.canEditGeneral}
          busy={busyInstant()}
          onSelectTone={(tone: ProjectTone) => void patchProject({ color: tone }, true)}
          onSelectIcon={(icon: ProjectIconName) => void patchProject({ icon }, true)}
        />
        <input
          type="text"
          class="ps-identity-name-input"
          aria-label={t('desktop.projects.settingsNavGeneral')}
          value={nameDraft()}
          disabled={!props.access.canEditGeneral}
          onInput={(e) => setNameDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && nameDirty()) {
              e.preventDefault();
              void saveName();
            }
          }}
        />
      </div>

      <section class="ps-group">
        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.leadBotLabel')}</span>
            <span class="ps-row-desc">{t('desktop.projects.settingsLeadBotHint')}</span>
          </div>
          <div class="ps-row-control">
            <Show
              when={props.access.canEditGeneral}
              fallback={
                <span class="ps-row-value">
                  {activeBots().find((b) => b.id === props.project.leadBotId)?.name ?? props.project.leadBotId}
                </span>
              }
            >
              <SelectMenu
                value={props.project.leadBotId}
                options={activeBots().map((b) => ({ value: b.id, label: b.name }))}
                onChange={(next) => {
                  if (next && next !== props.project.leadBotId) {
                    void patchProject({ leadBotId: next });
                  }
                }}
                variant="compact"
                align="end"
                disabled={busyInstant()}
                ariaLabel={t('desktop.projects.leadBotLabel')}
              />
            </Show>
          </div>
        </div>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">
              <span>{t('desktop.projects.settingsFolder')}</span>
              <Show when={syncEnvSummary()}>
                <span class="ps-member-tag">{syncEnvSummary()}</span>
              </Show>
            </span>
            <span
              class="ps-row-desc ps-row-mono"
              title={
                props.access.isLocalHost && props.project.rootPath
                  ? props.project.rootPath
                  : (props.detail?.folderLabel ?? props.project.name)
              }
            >
              {props.access.isLocalHost && props.project.rootPath
                ? props.project.rootPath
                : (props.detail?.folderLabel ?? props.project.name)}
            </span>
          </div>
          <div class="ps-row-control">
            <button type="button" class="project-ghost-btn" onClick={() => void copyFolderPath()}>
              <Icon name="copy" size="xs" />
              <span>{t('common.action.copy')}</span>
            </button>
            <Show when={props.access.isLocalHost && props.project.rootPath}>
              <button type="button" class="project-ghost-btn" onClick={() => void revealInFinder()}>
                <Icon name="folder" size="xs" />
                <span>{t('desktop.projects.settingsRevealFolder')}</span>
              </button>
            </Show>
          </div>
        </div>

        <div class={['ps-row', { 'is-stacked': inboxPickerOpen() }]}>
          <div class="ps-row-head">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsInboxDir')}</span>
              <span class="ps-row-desc">
                {currentInboxDir() ? `/${currentInboxDir()}` : t('desktop.projects.settingsInboxDirRoot')}
              </span>
            </div>
            <Show when={props.access.canEditGeneral}>
              <div class="ps-row-control">
                <Show when={Boolean(currentInboxDir())}>
                  <button
                    type="button"
                    class="project-ghost-btn"
                    disabled={busyInstant()}
                    onClick={() => void patchProject({ inboxDir: null })}
                  >
                    {t('desktop.projects.settingsInboxDirResetRoot')}
                  </button>
                </Show>
                <button
                  type="button"
                  class="project-ghost-btn"
                  disabled={busyInstant()}
                  onClick={() => setInboxPickerOpen((v) => !v)}
                >
                  <Icon name="folder" size="xs" />
                  <span>{t('desktop.projects.settingsInboxDirPick')}</span>
                </button>
              </div>
            </Show>
          </div>

          <Show when={inboxPickerOpen() && props.access.canEditGeneral}>
            <ProjectDirectoryPicker
              projectId={props.project.id}
              mode="single"
              selected={currentInboxDir()}
              allowRoot
              busy={busyInstant()}
              onSelectSingle={(relDir) => {
                setInboxPickerOpen(false);
                void patchProject({ inboxDir: relDir });
              }}
              onClose={() => setInboxPickerOpen(false)}
            />
          </Show>
        </div>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.settingsInstructionsFile')}</span>
            <span class="ps-row-desc">{t('desktop.projects.settingsInstructionsFileHint')}</span>
          </div>
          <div class="ps-row-control">
            <Show
              when={props.access.canEditGeneral}
              fallback={<span class="ps-row-value ps-row-mono">{currentInstructionsFile()}</span>}
            >
              <SelectMenu
                value={currentInstructionsFile()}
                options={INSTRUCTIONS_FILE_OPTIONS}
                onChange={(next) => {
                  if (next && next !== currentInstructionsFile()) {
                    void patchProject({ instructionsFile: next });
                  }
                }}
                variant="compact"
                align="end"
                disabled={busyInstant()}
                ariaLabel={t('desktop.projects.settingsInstructionsFile')}
              />
            </Show>
            <Show when={props.onOpenProjectRules}>
              <button
                type="button"
                class="project-ghost-btn"
                onClick={() => props.onOpenProjectRules?.(currentInstructionsFile())}
              >
                <Icon name="edit" size="xs" />
                <span>{t('desktop.projects.settingsOpenRules')}</span>
              </button>
            </Show>
          </div>
        </div>
      </section>
    </>
  );
}
