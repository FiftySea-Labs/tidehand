import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import type { PluginCatalogItem } from '../../../../../shared/plugins';
import {
  DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE,
  isProjectDailyNoteEnabled,
  type ProjectDocumentTemplate,
} from '../../../../../shared/projects';
import { resolveScenarioPackLabel, type ScenarioPackSummary } from '../../../../../shared/scenario-packs';
import { createHostQuery, invoke, refreshHostViews } from '../../../../app/host';
import { usePreferences } from '../../../../i18n/preferences';
import { Action, Modal } from '../../../../ui/components';
import { Icon } from '../../../../ui/icons';
import { SwitchField } from '../../../../ui/live';
import { SelectMenu } from '../../../../ui/SelectMenu';
import { toast } from '../../../../ui/toast';
import { navigateToSetting } from '../../../settings/search/anchor';
import type { ProjectDetailResponse, ProjectRecord } from '../../live-types';
import { ProjectDirectoryPicker } from '../ProjectDirectoryPicker';
import type { ProjectSettingsAccess } from '../project-settings-access';
import type { DirtySectionState } from '../ProjectSettingsModal';

interface DocTemplateDraft {
  editingIndex: number | null;
  id: string;
  label: string;
  defaultDir: string;
  fileNameTemplate: string;
  onExists: 'error' | 'open_or_append';
  bodyTemplate: string;
}

export function ProjectWorkflowSection(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  access: ProjectSettingsAccess;
  onCloseSettings: () => void;
  onDirtyChange: (state: DirtySectionState | null) => void;
}) {
  const { t, language } = usePreferences();
  const [applyingPack, setApplyingPack] = createSignal(false);
  const [packModalOpen, setPackModalOpen] = createSignal(false);
  const [selectedPackId, setSelectedPackId] = createSignal('');
  const [selectedPackFocusMode, setSelectedPackFocusMode] = createSignal<string | undefined>(undefined);
  const [immutablePickerOpen, setImmutablePickerOpen] = createSignal(false);
  const [busyInstant, setBusyInstant] = createSignal(false);

  const [dailyEnabledDraft, setDailyEnabledDraft] = createSignal(
    untrack(() => isProjectDailyNoteEnabled(props.detail?.manifest?.dailyNote)),
  );
  const [dailyRolloverDraft, setDailyRolloverDraft] = createSignal(
    untrack(() => props.detail?.manifest?.dailyNote?.rolloverUnfinishedTasks === true),
  );
  const [dailyPathDraft, setDailyPathDraft] = createSignal(
    untrack(() => props.detail?.manifest?.dailyNote?.pathTemplate ?? ''),
  );
  const [dailyTitleDraft, setDailyTitleDraft] = createSignal(
    untrack(() => props.detail?.manifest?.dailyNote?.titleTemplate ?? ''),
  );
  const [assetsDirDraft, setAssetsDirDraft] = createSignal(untrack(() => props.detail?.manifest?.assetsDir ?? ''));
  const [savingAuthoring, setSavingAuthoring] = createSignal(false);
  const [templateDraft, setTemplateDraft] = createSignal<DocTemplateDraft | null>(null);
  const [savingTemplates, setSavingTemplates] = createSignal(false);

  createEffect(
    () => ({
      dailyEnabled: isProjectDailyNoteEnabled(props.detail?.manifest?.dailyNote),
      dailyRollover: props.detail?.manifest?.dailyNote?.rolloverUnfinishedTasks === true,
      dailyPath: props.detail?.manifest?.dailyNote?.pathTemplate ?? '',
      dailyTitle: props.detail?.manifest?.dailyNote?.titleTemplate ?? '',
      assetsDir: props.detail?.manifest?.assetsDir ?? '',
    }),
    ({ dailyEnabled, dailyRollover, dailyPath, dailyTitle, assetsDir }) => {
      if (!untrack(savingAuthoring)) {
        setDailyEnabledDraft(dailyEnabled);
        setDailyRolloverDraft(dailyRollover);
        setDailyPathDraft(dailyPath);
        setDailyTitleDraft(dailyTitle);
        setAssetsDirDraft(assetsDir);
      }
    },
  );

  const scenarioPacksQuery = createHostQuery<{ templates: ScenarioPackSummary[] }>(
    'projects.templates.list',
    () => (props.access.canApplyScenarioPack ? {} : undefined),
    false,
  );
  const pluginsQuery = createHostQuery<{ plugins: PluginCatalogItem[] }>(
    'plugins.catalog.list',
    () => (props.access.isLocalHost ? {} : undefined),
    false,
  );

  const allPacks = createMemo(() => scenarioPacksQuery.data()?.templates ?? []);
  const applicablePacks = createMemo(() => allPacks().filter((p) => p.id !== 'blank'));
  const currentPackId = () => props.detail?.manifest?.templateId ?? props.project.templateId ?? '';
  const currentFocusMode = () => props.detail?.manifest?.focusMode ?? '';
  const currentPack = createMemo(() => allPacks().find((p) => p.id === currentPackId()));

  const modalPack = createMemo(() => {
    const id = selectedPackId() || applicablePacks()[0]?.id;
    return applicablePacks().find((p) => p.id === id);
  });

  const missingRecommendedPlugins = createMemo(() => {
    const recs = currentPack()?.recommendedPlugins ?? [];
    if (recs.length === 0) return [];
    const recIds = new Set(recs.map((r) => (typeof r === 'string' ? r : r.id)));
    const catalog = pluginsQuery.data()?.plugins ?? [];
    return catalog.filter((p) => recIds.has(p.id) && !p.installed);
  });

  const immutableDirs = createMemo(() => props.detail?.manifest?.immutableDirs ?? []);
  const extraPaths = createMemo(() => props.project.extraReadPaths ?? []);
  const docTemplates = createMemo(() => props.detail?.manifest?.documentTemplates ?? []);

  const resolvedDailyPreview = createMemo(() => {
    const raw =
      dailyPathDraft().trim() ||
      props.detail?.obsidianConfig?.dailyNotesPathTemplate ||
      DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE;
    const now = new Date();
    const yyyy = String(now.getFullYear());
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const iso = `${yyyy}-${mm}-${dd}`;
    return raw
      .replaceAll('{{YYYY}}', yyyy)
      .replaceAll('{{YYYY-MM}}', `${yyyy}-${mm}`)
      .replaceAll('{{YYYY-MM-DD}}', iso)
      .replaceAll('{{date}}', iso)
      .replaceAll('{{MM}}', mm)
      .replaceAll('{{DD}}', dd);
  });

  const authoringDirty = () =>
    props.access.canEditWorkflow &&
    (dailyEnabledDraft() !== isProjectDailyNoteEnabled(props.detail?.manifest?.dailyNote) ||
      dailyRolloverDraft() !== (props.detail?.manifest?.dailyNote?.rolloverUnfinishedTasks === true) ||
      dailyPathDraft().trim() !== (props.detail?.manifest?.dailyNote?.pathTemplate ?? '') ||
      dailyTitleDraft().trim() !== (props.detail?.manifest?.dailyNote?.titleTemplate ?? '') ||
      assetsDirDraft().trim() !== (props.detail?.manifest?.assetsDir ?? ''));

  function handleToggleDailyEnabled(next: boolean) {
    setDailyEnabledDraft(next);
    if (next && !dailyPathDraft().trim()) {
      const obsPath = props.detail?.obsidianConfig?.dailyNotesPathTemplate;
      setDailyPathDraft(obsPath || DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE);
      setDailyRolloverDraft(true);
    }
  }

  async function saveAuthoring() {
    if (!props.access.canEditWorkflow || savingAuthoring()) return;
    setSavingAuthoring(true);
    try {
      const nextDailyEnabled = dailyEnabledDraft();
      const nextDailyPath =
        dailyPathDraft().trim() ||
        (nextDailyEnabled
          ? (props.detail?.obsidianConfig?.dailyNotesPathTemplate ?? DEFAULT_PROJECT_DAILY_NOTE_PATH_TEMPLATE)
          : '');
      const nextDailyTitle = dailyTitleDraft().trim();
      const nextAssets = assetsDirDraft().trim();
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        dailyNote:
          nextDailyEnabled || nextDailyPath
            ? {
                enabled: nextDailyEnabled,
                pathTemplate: nextDailyPath,
                ...(nextDailyTitle ? { titleTemplate: nextDailyTitle } : {}),
                ...(dailyRolloverDraft() ? { rolloverUnfinishedTasks: true } : {}),
              }
            : null,
        assetsDir: nextAssets ? nextAssets : null,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingAuthoring(false);
    }
  }

  createEffect(
    () => ({ dirty: authoringDirty(), saving: savingAuthoring() }),
    ({ dirty, saving }) => {
      if (dirty) {
        props.onDirtyChange({
          dirty: true,
          saving,
          onSave: saveAuthoring,
          onDiscard: () => {
            setDailyEnabledDraft(isProjectDailyNoteEnabled(props.detail?.manifest?.dailyNote));
            setDailyRolloverDraft(props.detail?.manifest?.dailyNote?.rolloverUnfinishedTasks === true);
            setDailyPathDraft(props.detail?.manifest?.dailyNote?.pathTemplate ?? '');
            setDailyTitleDraft(props.detail?.manifest?.dailyNote?.titleTemplate ?? '');
            setAssetsDirDraft(props.detail?.manifest?.assetsDir ?? '');
          },
        });
      } else {
        props.onDirtyChange(null);
      }
    },
  );

  async function applyPack(templateId: string, focusMode?: string) {
    if (!props.access.canApplyScenarioPack || applyingPack()) return;
    setApplyingPack(true);
    try {
      await invoke('projects.templates.apply', {
        projectId: props.project.id,
        templateId,
        ...(focusMode ? { focusMode } : {}),
      });
      const pack = allPacks().find((p) => p.id === templateId);
      const label = pack ? resolveScenarioPackLabel(language(), pack.nameKey, pack.name) : templateId;
      setPackModalOpen(false);
      refreshHostViews();
      toast.success(t('desktop.projects.packAppliedToast', { name: label }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingPack(false);
    }
  }

  async function toggleImmutableDir(relDir: string) {
    if (!props.access.canEditOwnerSecurity || busyInstant()) return;
    const current = immutableDirs();
    const exists = current.some((d) => d.toLowerCase() === relDir.toLowerCase());
    const next = exists ? current.filter((d) => d.toLowerCase() !== relDir.toLowerCase()) : [...current, relDir];
    setBusyInstant(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        immutableDirs: next,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyInstant(false);
    }
  }

  async function pickExtraReadPath() {
    if (!props.access.canEditExtraReadPaths || busyInstant()) return;
    try {
      const picked = await invoke<string | undefined>('files.select', { kind: 'directory' });
      const clean = typeof picked === 'string' ? picked.trim() : '';
      if (!clean || extraPaths().includes(clean)) return;
      setBusyInstant(true);
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        extraReadPaths: [...extraPaths(), clean],
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyInstant(false);
    }
  }

  async function removeExtraReadPath(targetPath: string) {
    if (!props.access.canEditExtraReadPaths || busyInstant()) return;
    setBusyInstant(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        extraReadPaths: extraPaths().filter((p) => p !== targetPath),
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyInstant(false);
    }
  }

  function openNewTemplateEditor() {
    setTemplateDraft({
      editingIndex: null,
      id: `tpl-${Date.now().toString(36)}`,
      label: '',
      defaultDir: '',
      fileNameTemplate: '{{YYYY-MM-DD}}-note.md',
      onExists: 'error',
      bodyTemplate: '# {{title}}\n\n',
    });
  }

  function openEditTemplateEditor(tpl: ProjectDocumentTemplate, index: number) {
    setTemplateDraft({
      editingIndex: index,
      id: tpl.id,
      label: tpl.label,
      defaultDir: tpl.defaultDir ?? '',
      fileNameTemplate: tpl.fileNameTemplate,
      onExists: tpl.onExists === 'open_or_append' ? 'open_or_append' : 'error',
      bodyTemplate: tpl.bodyTemplate,
    });
  }

  async function saveDocumentTemplatesList(nextList: ProjectDocumentTemplate[]) {
    setSavingTemplates(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        documentTemplates: nextList,
      });
      setTemplateDraft(null);
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingTemplates(false);
    }
  }

  function submitTemplateDraft(e: Event) {
    e.preventDefault();
    const d = templateDraft();
    if (!d?.label.trim() || !d.fileNameTemplate.trim()) return;
    const next = [...docTemplates()];
    const existing =
      d.editingIndex !== null && d.editingIndex >= 0 && d.editingIndex < next.length ? next[d.editingIndex] : undefined;
    const item: ProjectDocumentTemplate = {
      ...(existing ?? {}),
      id: d.id.trim() || `tpl-${Date.now().toString(36)}`,
      label: d.label.trim(),
      fileNameTemplate: d.fileNameTemplate.trim(),
      onExists: d.onExists,
      bodyTemplate: d.bodyTemplate,
    };
    if (d.defaultDir.trim()) item.defaultDir = d.defaultDir.trim();
    else delete item.defaultDir;

    if (existing && d.editingIndex !== null) {
      next[d.editingIndex] = item;
    } else {
      next.push(item);
    }
    void saveDocumentTemplatesList(next);
  }

  return (
    <>
      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.packSettingsSection')}</h3>
        </div>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.settingsCurrentPack')}</span>
            <span class="ps-row-desc">
              {currentPack()
                ? resolveScenarioPackLabel(language(), currentPack()!.nameKey, currentPack()!.name)
                : t('desktop.projects.settingsPackBlank')}
            </span>
          </div>
          <Show when={props.access.canApplyScenarioPack && applicablePacks().length > 0}>
            <button
              type="button"
              class="project-ghost-btn"
              disabled={applyingPack()}
              onClick={() => {
                const defaultPack = applicablePacks()[0];
                setSelectedPackId(defaultPack?.id ?? '');
                setSelectedPackFocusMode(defaultPack?.focusModes?.find((m) => m.isDefault)?.id);
                setPackModalOpen(true);
              }}
            >
              <Icon name="sparkles" size="xs" />
              <span>{t('desktop.projects.packApplyButton')}</span>
            </button>
          </Show>
        </div>

        <Show when={(currentPack()?.focusModes?.length ?? 0) > 1 && props.access.canApplyScenarioPack}>
          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsFocusMode')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsFocusModeHint')}</span>
            </div>
            <div class="ps-row-control">
              <SelectMenu
                value={currentFocusMode() || currentPack()?.focusModes?.find((m) => m.isDefault)?.id || ''}
                options={(currentPack()?.focusModes ?? []).map((m) => ({
                  value: m.id,
                  label: resolveScenarioPackLabel(language(), m.labelKey, m.label),
                }))}
                onChange={(modeId) => {
                  if (currentPack() && modeId && modeId !== currentFocusMode()) {
                    void applyPack(currentPack()!.id, modeId);
                  }
                }}
                variant="compact"
                align="end"
                disabled={applyingPack()}
                ariaLabel={t('desktop.projects.settingsFocusMode')}
              />
            </div>
          </div>
        </Show>

        <Show when={missingRecommendedPlugins().length > 0 && props.access.isLocalHost}>
          <div class="ps-row">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsRecommendedPlugins')}</span>
              <span class="ps-row-desc">
                {missingRecommendedPlugins()
                  .map((p) => p.name)
                  .join(' · ')}
              </span>
            </div>
            <button
              type="button"
              class="ps-inline-link"
              onClick={() => {
                props.onCloseSettings();
                navigateToSetting({
                  placeId: 'mcp',
                  subTab: 'extensions',
                  anchorId: 'mcp.projectExtensions',
                });
              }}
            >
              <span>{t('desktop.projects.settingsOpenExtensions')}</span>
              <Icon name="next" size="xs" />
            </button>
          </div>
        </Show>
      </section>

      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsAuthoringSection')}</h3>
        </div>

        <div class="ps-row is-stacked">
          <SwitchField
            label={t('desktop.projects.settingsDailyNoteEnable')}
            description={t('desktop.projects.settingsDailyNoteEnableHint')}
            checked={dailyEnabledDraft()}
            disabled={!props.access.canEditWorkflow || savingAuthoring()}
            onChange={handleToggleDailyEnabled}
          />
          <Show when={dailyEnabledDraft()}>
            <div style={{ display: 'flex', 'flex-direction': 'column', gap: '10px', width: '100%' }}>
              <label class="ps-field-label" style={{ width: '100%' }}>
                <span>{t('desktop.projects.settingsDailyNotePath')}</span>
                <input
                  type="text"
                  class="project-settings-input"
                  style={{ width: '100%' }}
                  placeholder="01-Daily/{{YYYY}}/{{YYYY-MM-DD}}.md"
                  value={dailyPathDraft()}
                  disabled={!props.access.canEditWorkflow}
                  onInput={(e) => setDailyPathDraft(e.currentTarget.value)}
                />
                <span class="ps-row-desc ps-row-mono" style={{ 'margin-top': '2px' }}>
                  {t('desktop.projects.settingsDailyPreviewLabel', { path: resolvedDailyPreview() })}
                </span>
              </label>
              <label class="ps-field-label" style={{ 'max-width': '280px' }}>
                <span>{t('desktop.projects.settingsDailyNoteTitle')}</span>
                <input
                  type="text"
                  class="project-settings-input"
                  placeholder="{{YYYY-MM-DD}}"
                  value={dailyTitleDraft()}
                  disabled={!props.access.canEditWorkflow}
                  onInput={(e) => setDailyTitleDraft(e.currentTarget.value)}
                />
              </label>
            </div>
            <SwitchField
              label={t('desktop.projects.settingsDailyNoteRollover')}
              description={t('desktop.projects.settingsDailyNoteRolloverHint')}
              checked={dailyRolloverDraft()}
              disabled={!props.access.canEditWorkflow || savingAuthoring()}
              onChange={setDailyRolloverDraft}
            />
          </Show>
        </div>

        <div class="ps-row">
          <div class="ps-row-copy">
            <span class="ps-row-label">{t('desktop.projects.settingsAssetsDir')}</span>
            <span class="ps-row-desc">{t('desktop.projects.settingsAssetsDirHint')}</span>
          </div>
          <div class="ps-row-control">
            <input
              type="text"
              class="project-settings-input"
              placeholder="assets"
              value={assetsDirDraft()}
              disabled={!props.access.canEditWorkflow}
              onInput={(e) => setAssetsDirDraft(e.currentTarget.value)}
              style={{ width: '180px' }}
            />
          </div>
        </div>

        <div class="ps-row is-stacked">
          <div class="ps-row-head">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsDocTemplates')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsDocTemplatesHint')}</span>
            </div>
            <Show when={props.access.canEditWorkflow}>
              <button type="button" class="project-ghost-btn" onClick={openNewTemplateEditor}>
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.settingsAddDocTemplate')}</span>
              </button>
            </Show>
          </div>

          <For
            each={docTemplates()}
            fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsDocTemplatesEmpty')}</div>}
          >
            {(tpl, idx) => (
              <div class="ps-template-row">
                <div class="ps-template-meta">
                  <span class="ps-template-label">{tpl.label}</span>
                  <span class="ps-template-path">
                    {tpl.defaultDir ? `${tpl.defaultDir}/` : ''}
                    {tpl.fileNameTemplate}
                  </span>
                </div>
                <Show when={props.access.canEditWorkflow}>
                  <div class="ps-row-control">
                    <button type="button" class="project-ghost-btn" onClick={() => openEditTemplateEditor(tpl, idx())}>
                      {t('common.action.edit')}
                    </button>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      disabled={savingTemplates()}
                      onClick={() => void saveDocumentTemplatesList(docTemplates().filter((_, i) => i !== idx()))}
                    >
                      <Icon name="close" size="xs" />
                    </button>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </section>

      <section class="ps-group">
        <div class="ps-group-head">
          <h3 class="ps-group-title">{t('desktop.projects.settingsBoundariesSection')}</h3>
          <Show when={!props.access.canEditOwnerSecurity}>
            <span class="ps-member-tag">{t('desktop.projects.settingsOwnerOnlyTag')}</span>
          </Show>
        </div>

        <div class="ps-row is-stacked">
          <div class="ps-row-head">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.settingsImmutableDirs')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsImmutableDirsHint')}</span>
            </div>
            <Show when={props.access.canEditOwnerSecurity}>
              <button
                type="button"
                class="project-ghost-btn"
                disabled={busyInstant()}
                onClick={() => setImmutablePickerOpen((v) => !v)}
              >
                <Icon name={immutablePickerOpen() ? 'check' : 'plus'} size="xs" />
                <span>
                  {immutablePickerOpen()
                    ? t('desktop.projects.sharingPickerDone')
                    : t('desktop.projects.settingsInboxDirPick')}
                </span>
              </button>
            </Show>
          </div>

          <Show
            when={immutableDirs().length > 0}
            fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsNoneConfigured')}</div>}
          >
            <div class="ps-chips-row">
              <For each={immutableDirs()}>
                {(dir) => (
                  <span class="project-tag-chip">
                    <span>{dir}</span>
                    <Show when={props.access.canEditOwnerSecurity}>
                      <button
                        type="button"
                        class="project-tag-chip-remove"
                        disabled={busyInstant()}
                        onClick={() => void toggleImmutableDir(dir)}
                      >
                        ×
                      </button>
                    </Show>
                  </span>
                )}
              </For>
            </div>
          </Show>

          <Show when={immutablePickerOpen() && props.access.canEditOwnerSecurity}>
            <ProjectDirectoryPicker
              projectId={props.project.id}
              mode="multi"
              selectedList={immutableDirs()}
              busy={busyInstant()}
              onToggleMulti={(relDir) => void toggleImmutableDir(relDir)}
            />
          </Show>
        </div>

        <div class="ps-row is-stacked">
          <div class="ps-row-head">
            <div class="ps-row-copy">
              <span class="ps-row-label">{t('desktop.projects.extraReadPathsLabel')}</span>
              <span class="ps-row-desc">{t('desktop.projects.settingsExtraReadPathsHint')}</span>
            </div>
            <Show when={props.access.canEditExtraReadPaths}>
              <button
                type="button"
                class="project-ghost-btn"
                disabled={busyInstant()}
                onClick={() => void pickExtraReadPath()}
              >
                <Icon name="plus" size="xs" />
                <span>{t('desktop.projects.addExtraPath')}</span>
              </button>
            </Show>
          </div>

          <Show
            when={extraPaths().length > 0}
            fallback={<div class="ps-muted-empty">{t('desktop.projects.settingsNoneConfigured')}</div>}
          >
            <div class="ps-path-list">
              <For each={extraPaths()}>
                {(p) => (
                  <div class="ps-path-item">
                    <span class="project-tree-name ps-row-mono">{p}</span>
                    <Show when={props.access.canEditExtraReadPaths}>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={busyInstant()}
                        onClick={() => void removeExtraReadPath(p)}
                      >
                        <Icon name="close" size="xs" />
                      </button>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </section>

      <Show when={packModalOpen()}>
        <Modal title={t('desktop.projects.packApplyButton')} onClose={() => setPackModalOpen(false)}>
          <div class="form">
            <label class="ps-field-label">
              <span>{t('desktop.projects.packSettingsSection')}</span>
              <SelectMenu
                value={selectedPackId() || applicablePacks()[0]?.id || ''}
                options={applicablePacks().map((p) => ({
                  value: p.id,
                  label: resolveScenarioPackLabel(language(), p.nameKey, p.name),
                }))}
                onChange={(id) => {
                  setSelectedPackId(id);
                  const nextPack = applicablePacks().find((p) => p.id === id);
                  setSelectedPackFocusMode(nextPack?.focusModes?.find((m) => m.isDefault)?.id);
                }}
                ariaLabel={t('desktop.projects.packSettingsSection')}
              />
            </label>

            <Show when={(modalPack()?.focusModes?.length ?? 0) > 1}>
              <label class="ps-field-label">
                <span>{t('desktop.projects.settingsFocusMode')}</span>
                <SelectMenu
                  value={selectedPackFocusMode() || modalPack()?.focusModes?.[0]?.id || ''}
                  options={(modalPack()?.focusModes ?? []).map((m) => ({
                    value: m.id,
                    label: resolveScenarioPackLabel(language(), m.labelKey, m.label),
                  }))}
                  onChange={setSelectedPackFocusMode}
                  ariaLabel={t('desktop.projects.settingsFocusMode')}
                />
              </label>
            </Show>

            <Show when={modalPack()}>
              {(pack) => (
                <p class="ps-confirm-desc">
                  {resolveScenarioPackLabel(language(), pack().descriptionKey, pack().description)}
                </p>
              )}
            </Show>

            <div class="project-modal-actions">
              <Action onClick={() => setPackModalOpen(false)}>{t('common.action.cancel')}</Action>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={applyingPack() || !modalPack()}
                onClick={() => {
                  const target = modalPack();
                  if (target) void applyPack(target.id, selectedPackFocusMode());
                }}
              >
                {applyingPack() ? t('desktop.projects.saving') : t('desktop.projects.packApplyButton')}
              </button>
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={templateDraft()}>
        {(draft) => (
          <Modal
            title={
              draft().editingIndex === null
                ? t('desktop.projects.settingsAddDocTemplate')
                : t('desktop.projects.settingsEditDocTemplate')
            }
            onClose={() => setTemplateDraft(null)}
          >
            <form class="form" onSubmit={submitTemplateDraft}>
              <label class="ps-field-label">
                <span>{t('desktop.projects.settingsDocTemplateName')}</span>
                <input
                  type="text"
                  class="project-settings-input"
                  value={draft().label}
                  onInput={(e) => setTemplateDraft((d) => (d ? { ...d, label: e.currentTarget.value } : d))}
                  required
                />
              </label>
              <div class="ps-field-grid">
                <label class="ps-field-label">
                  <span>{t('desktop.projects.settingsDocTemplateFileName')}</span>
                  <input
                    type="text"
                    class="project-settings-input"
                    value={draft().fileNameTemplate}
                    onInput={(e) =>
                      setTemplateDraft((d) => (d ? { ...d, fileNameTemplate: e.currentTarget.value } : d))
                    }
                    required
                  />
                </label>
                <label class="ps-field-label">
                  <span>{t('desktop.projects.settingsDocTemplateDir')}</span>
                  <input
                    type="text"
                    class="project-settings-input"
                    placeholder="02-Notes"
                    value={draft().defaultDir}
                    onInput={(e) => setTemplateDraft((d) => (d ? { ...d, defaultDir: e.currentTarget.value } : d))}
                  />
                </label>
              </div>
              <label class="ps-field-label">
                <span>{t('desktop.projects.settingsDocTemplateBody')}</span>
                <textarea
                  class="project-editor-textarea"
                  rows={6}
                  value={draft().bodyTemplate}
                  onInput={(e) => setTemplateDraft((d) => (d ? { ...d, bodyTemplate: e.currentTarget.value } : d))}
                />
              </label>
              <div class="project-modal-actions">
                <Action onClick={() => setTemplateDraft(null)}>{t('common.action.cancel')}</Action>
                <button
                  type="submit"
                  class="project-neutral-cta"
                  disabled={savingTemplates() || !draft().label.trim() || !draft().fileNameTemplate.trim()}
                >
                  {savingTemplates() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                </button>
              </div>
            </form>
          </Modal>
        )}
      </Show>
    </>
  );
}
