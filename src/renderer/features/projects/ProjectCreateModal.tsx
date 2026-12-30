import { PROJECT_DEDICATED_BOT_CAPABILITY } from '@tidehand/remote-protocol';
import { useRemoteContext } from '../../app/remote-context';
import { presetAvatar } from '@tidehand/avatar-kit';
import { createMemo, createSignal, For, Show, untrack } from 'solid-js';
import {
  resolveScenarioPackLabel,
  type ScenarioPackCategory,
  type ScenarioPackSummary,
} from '../../../shared/scenario-packs';
import { go } from '../../app/navigation';
import { createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Field } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { ProjectRecord } from './live-types';
import {
  PROJECT_ICON_CHOICES,
  PROJECT_TONES,
  projectToneCssVars,
  resolveProjectIcon,
  resolveProjectTone,
  type ProjectIconName,
  type ProjectTone,
} from './project-identity';
import { ProjectIdentityBadge } from './ProjectIdentityBadge';

const CREATE_RECOMMENDED_BOT_VALUE = '__create_recommended_bot__';

const PACK_CATEGORY_FILTERS: ReadonlyArray<{
  id: 'all' | Exclude<ScenarioPackCategory, 'general'>;
  labelKey:
    | 'desktop.projects.packCatAll'
    | 'desktop.projects.packCatInvesting'
    | 'desktop.projects.packCatHardware'
    | 'desktop.projects.packCatSoftware'
    | 'desktop.projects.packCatResearch'
    | 'desktop.projects.packCatContent'
    | 'desktop.projects.packCatPersonal';
}> = [
  { id: 'all', labelKey: 'desktop.projects.packCatAll' },
  { id: 'investing', labelKey: 'desktop.projects.packCatInvesting' },
  { id: 'hardware', labelKey: 'desktop.projects.packCatHardware' },
  { id: 'software', labelKey: 'desktop.projects.packCatSoftware' },
  { id: 'research', labelKey: 'desktop.projects.packCatResearch' },
  { id: 'content', labelKey: 'desktop.projects.packCatContent' },
  { id: 'personal', labelKey: 'desktop.projects.packCatPersonal' },
];

const FALLBACK_BLANK_PACK: ScenarioPackSummary = {
  id: 'blank',
  version: 1,
  category: 'general',
  name: 'Blank folder',
  nameKey: 'presets.scenarioPack.blank.name',
  description: 'Keep your existing folder structure untouched. Only creates .tidehand/ metadata.',
  descriptionKey: 'presets.scenarioPack.blank.description',
  icon: 'folder',
  color: 'coral',
  directories: [],
  defaultImmutableDirs: [],
  actions: [],
  automationsCount: 0,
  recommendedPlugins: [],
  source: 'builtin',
};

export function ProjectCreateModal(props: {
  bots: readonly Bot[];
  onCancel: () => void;
  onCreated: (project: ProjectRecord) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const supportsDedicatedBot = () =>
    !remote.isRemote() || remote.activeHost()?.capabilities?.includes(PROJECT_DEDICATED_BOT_CAPABILITY) === true;
  const activeBots = createMemo(() => props.bots.filter((b) => !b.archived));
  const [rootPath, setRootPath] = createSignal('');
  const [name, setName] = createSignal('');
  const [leadBotId, setLeadBotId] = createSignal(untrack(() => activeBots()[0]?.id ?? ''));
  const [selectedPackId, setSelectedPackId] = createSignal<string>('blank');
  const [selectedFocusMode, setSelectedFocusMode] = createSignal<string | undefined>(undefined);
  const [categoryFilter, setCategoryFilter] = createSignal<'all' | Exclude<ScenarioPackCategory, 'general'>>('all');
  const [tone, setTone] = createSignal<ProjectTone>('coral');
  const [icon, setIcon] = createSignal<ProjectIconName>('folder');
  const [userCustomizedIdentity, setUserCustomizedIdentity] = createSignal(false);
  const [privacyIsolated, setPrivacyIsolated] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [existingProject, setExistingProject] = createSignal<{ id: string; name: string; folder: string }>();
  const [error, setError] = createSignal<string>();

  const templatesQuery = createHostQuery<{ templates: ScenarioPackSummary[] }>(
    'projects.templates.list',
    () => ({}),
    false,
  );

  const allPacks = createMemo<readonly ScenarioPackSummary[]>(() => {
    const list = templatesQuery.data()?.templates;
    return list && list.length > 0 ? list : [FALLBACK_BLANK_PACK];
  });

  const visiblePacks = createMemo(() => {
    const cat = categoryFilter();
    if (cat === 'all') return allPacks();
    return allPacks().filter((p) => p.id === 'blank' || p.category === cat);
  });

  const selectedPack = createMemo(
    () => allPacks().find((p) => p.id === selectedPackId()) ?? allPacks()[0] ?? FALLBACK_BLANK_PACK,
  );

  const packTitle = (pack: ScenarioPackSummary) => resolveScenarioPackLabel(language(), pack.nameKey, pack.name);
  const packDesc = (pack: ScenarioPackSummary) =>
    resolveScenarioPackLabel(language(), pack.descriptionKey, pack.description);

  const selectedBot = () => {
    const selected = leadBotId();
    if (selected === CREATE_RECOMMENDED_BOT_VALUE)
      return supportsDedicatedBot() && selectedPack().recommendedBot ? selected : '';
    if (activeBots().some((bot) => bot.id === selected)) return selected;
    return (
      activeBots()[0]?.id ??
      (supportsDedicatedBot() && selectedPack().recommendedBot ? CREATE_RECOMMENDED_BOT_VALUE : '')
    );
  };
  const botOptions = createMemo(() => {
    const options = activeBots().map((b) => ({ value: b.id, label: b.name }));
    const rec = selectedPack().recommendedBot;
    if (rec && supportsDedicatedBot()) {
      const recName = resolveScenarioPackLabel(language(), rec.nameKey, rec.name);
      options.unshift({
        value: CREATE_RECOMMENDED_BOT_VALUE,
        label: t('desktop.projects.packCreateRecommendedBot', { name: recName }),
      });
    }
    return options;
  });

  const activeFocusModeSummary = createMemo(() => {
    const pack = selectedPack();
    const id = selectedFocusMode();
    return pack.focusModes?.find((m) => m.id === id) ?? pack.focusModes?.find((m) => m.isDefault);
  });

  const packPreviewParts = createMemo(() => {
    const pack = selectedPack();
    if (pack.id === 'blank') return [];
    const mode = activeFocusModeSummary();
    const totalDirs = pack.directories.length + (mode?.extraDirectoriesCount ?? 0);
    const totalProtected = pack.defaultImmutableDirs.length + (mode?.extraImmutableDirsCount ?? 0);
    const totalActions = pack.actions.length + (mode?.extraActionsCount ?? 0);
    const totalAutomations = pack.automationsCount + (mode?.extraAutomationsCount ?? 0);
    const parts: string[] = [];
    if (totalDirs > 0) {
      parts.push(
        t(totalDirs === 1 ? 'desktop.projects.packPreviewDirSingular' : 'desktop.projects.packPreviewDirs', {
          count: totalDirs,
        }),
      );
    }
    if (totalProtected > 0) {
      parts.push(t('desktop.projects.packPreviewProtected', { count: totalProtected }));
    }
    if (totalActions > 0) {
      parts.push(
        t(totalActions === 1 ? 'desktop.projects.packPreviewActionSingular' : 'desktop.projects.packPreviewActions', {
          count: totalActions,
        }),
      );
    }
    if (totalAutomations > 0) {
      parts.push(
        t(
          totalAutomations === 1
            ? 'desktop.projects.packPreviewAutomationSingular'
            : 'desktop.projects.packPreviewAutomations',
          { count: totalAutomations },
        ),
      );
    }
    if (pack.recommendedPlugins.length > 0) {
      parts.push(
        t(
          pack.recommendedPlugins.length === 1
            ? 'desktop.projects.packPreviewPluginSingular'
            : 'desktop.projects.packPreviewPlugins',
          { count: pack.recommendedPlugins.length },
        ),
      );
    }
    return parts;
  });

  function selectCategory(cat: 'all' | Exclude<ScenarioPackCategory, 'general'>) {
    setCategoryFilter(cat);
    if (cat === 'all') return;
    const filtered = allPacks().filter((p) => p.id === 'blank' || p.category === cat);
    if (!filtered.some((p) => p.id === selectedPackId())) {
      const nextPack = filtered.find((p) => p.category === cat) ?? filtered[0];
      if (nextPack) choosePack(nextPack);
    }
  }

  function choosePack(pack: ScenarioPackSummary) {
    setSelectedPackId(pack.id);
    const defaultModeObj = pack.focusModes?.find((m) => m.isDefault) ?? pack.focusModes?.[0];
    setSelectedFocusMode(defaultModeObj?.id);
    setPrivacyIsolated(defaultModeObj?.privacyIsolated === true);
    if (!userCustomizedIdentity()) {
      setIcon(resolveProjectIcon(pack.icon, pack.id));
      setTone(resolveProjectTone(pack.color, pack.id));
    }
    if (!pack.recommendedBot && leadBotId() === CREATE_RECOMMENDED_BOT_VALUE) {
      setLeadBotId(activeBots()[0]?.id ?? '');
    }
  }

  async function pickFolder() {
    try {
      const picked = await invoke<string | undefined>('files.select', { kind: 'directory' });
      if (!picked) return;
      setRootPath(picked);
      if (!name().trim()) {
        const leaf = picked.replace(/\\/g, '/').split('/').filter(Boolean).pop();
        if (leaf) setName(leaf);
      }
      setError(undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  let creation: { key: string; id: string } | undefined;
  async function handleSubmit(e: Event) {
    e.preventDefault();
    const folder = rootPath().trim();
    const projectName = name().trim();
    const pack = selectedPack();
    if (saving()) return;
    const botId = selectedBot();
    if (!botId && !supportsDedicatedBot()) {
      setError(t('desktop.projects.packLegacyBot'));
      return;
    }
    if (!folder || !projectName || !botId) {
      setError(t('desktop.projects.createValidationError'));
      return;
    }
    setSaving(true);
    setError(undefined);
    try {
      setExistingProject(undefined);
      let dedicatedBot: Record<string, unknown> | undefined;
      if (botId === CREATE_RECOMMENDED_BOT_VALUE && pack.recommendedBot && supportsDedicatedBot()) {
        const rec = pack.recommendedBot;
        const recName = resolveScenarioPackLabel(language(), rec.nameKey, rec.name);
        const baseRole = resolveScenarioPackLabel(language(), rec.roleKey, rec.role);
        const activeMode = pack.focusModes?.find((m) => m.id === selectedFocusMode());
        const recRole = activeMode?.botRoleAddendum ? `${baseRole}\n\n${activeMode.botRoleAddendum}` : baseRole;
        dedicatedBot = {
          name: recName,
          role: recRole,
          ...(rec.avatarPresetId ? { avatar: presetAvatar(rec.avatarPresetId) } : {}),
          permissionPolicy: 'workspace_auto',
          allowShell: rec.allowShell !== false,
          ...(rec.allowWebSearch ? { allowWebSearch: true } : {}),
        };
      }
      const key = JSON.stringify([folder, projectName, botId, pack.id, selectedFocusMode(), privacyIsolated()]);
      if (creation?.key !== key) creation = { key, id: crypto.randomUUID() };
      const res = await invoke<{ project: ProjectRecord }>('projects.create', {
        creationId: creation.id,
        name: projectName,
        rootPath: folder,
        ...(dedicatedBot ? { dedicatedBot } : { leadBotId: botId }),
        icon: icon(),
        color: tone(),
        templateId: pack.id !== 'blank' ? pack.id : undefined,
        ...(pack.id !== 'blank' && selectedFocusMode() ? { focusMode: selectedFocusMode() } : {}),
        ...(pack.defaultImmutableDirs.length > 0 ? { immutableDirs: pack.defaultImmutableDirs } : {}),
        privacyIsolated: privacyIsolated(),
      });
      refreshHostViews();
      toast.success(projectName);
      props.onCreated(res.project);
    } catch (err) {
      if (err instanceof HostFailure && Array.isArray(err.details?.retained)) {
        setError(t('desktop.projects.creationRetained', { paths: err.details.retained.join(', ') }));
        return;
      }
      if (
        err instanceof HostFailure &&
        err.code === 'PROJECT_ROOT_ALREADY_BOUND' &&
        typeof err.details?.existingProjectId === 'string'
      ) {
        setExistingProject({
          id: err.details.existingProjectId,
          name: String(err.details.existingProjectName ?? projectName),
          folder,
        });
        return;
      }
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form class="form" onSubmit={(e) => void handleSubmit(e)}>
      <div class="project-create-folder-row">
        <Field
          label={t('desktop.projects.createFolderLabel')}
          value={rootPath()}
          placeholder="/Users/you/Documents/Project"
          onInput={setRootPath}
          required
        />
        <Action icon="folder" onClick={() => void pickFolder()}>
          {t('desktop.projects.createChooseFolder')}
        </Action>
      </div>

      <div style={{ display: 'flex', 'align-items': 'flex-end', gap: '12px' }}>
        <ProjectIdentityBadge projectId="new" icon={icon()} color={tone()} size="lg" />
        <div style={{ flex: 1, 'min-width': 0 }}>
          <Field
            label={t('desktop.projects.createNameLabel')}
            value={name()}
            placeholder={t('desktop.projects.createNameLabel')}
            onInput={setName}
            required
          />
        </div>
      </div>

      <div class="field" style={projectToneCssVars(tone())}>
        <span class="field-label">{t('desktop.projects.identitySection')}</span>
        <div style={{ display: 'flex', 'flex-direction': 'column', gap: '8px' }}>
          <div class="project-tone-row">
            <For each={PROJECT_TONES}>
              {(item) => (
                <button
                  type="button"
                  aria-label={item}
                  class={['project-tone-swatch', { 'is-selected': tone() === item }]}
                  style={{ '--swatch-color': `var(--tone-${item}-swatch)` }}
                  onClick={() => {
                    setTone(item);
                    setUserCustomizedIdentity(true);
                  }}
                />
              )}
            </For>
          </div>
          <div class="project-icon-grid">
            <For each={PROJECT_ICON_CHOICES}>
              {(iconName) => (
                <button
                  type="button"
                  aria-label={iconName}
                  class={['project-icon-choice', { 'is-selected': icon() === iconName }]}
                  onClick={() => {
                    setIcon(iconName);
                    setUserCustomizedIdentity(true);
                  }}
                >
                  <Icon name={iconName} size="sm" />
                </button>
              )}
            </For>
          </div>
        </div>
      </div>

      <div class="field">
        <span class="field-label">{t('desktop.projects.createStarterLabel')}</span>
        <Show when={allPacks().length > 2}>
          <div class="project-pack-filter-row" role="tablist">
            <For each={PACK_CATEGORY_FILTERS}>
              {(cat) => (
                <button
                  type="button"
                  role="tab"
                  aria-selected={categoryFilter() === cat.id ? 'true' : 'false'}
                  class={['project-pack-filter-pill', { 'is-active': categoryFilter() === cat.id }]}
                  onClick={() => selectCategory(cat.id)}
                >
                  {t(cat.labelKey)}
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="project-starter-grid" role="radiogroup" aria-label={t('desktop.projects.createStarterLabel')}>
          <For each={visiblePacks()}>
            {(pack) => (
              <button
                type="button"
                role="radio"
                aria-checked={selectedPackId() === pack.id ? 'true' : 'false'}
                class={['project-starter-card', { 'is-selected': selectedPackId() === pack.id }]}
                onClick={() => choosePack(pack)}
              >
                <span class="project-starter-head">
                  <Icon name={resolveProjectIcon(pack.icon, pack.id)} size="sm" />
                  <span>{packTitle(pack)}</span>
                </span>
                <span class="project-starter-desc">{packDesc(pack)}</span>
              </button>
            )}
          </For>
        </div>
        <Show when={(selectedPack().focusModes?.length ?? 0) > 1}>
          <div class="project-pack-filter-row" role="radiogroup" style={{ 'margin-top': '8px' }}>
            <For each={selectedPack().focusModes ?? []}>
              {(mode) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={selectedFocusMode() === mode.id ? 'true' : 'false'}
                  class={['project-pack-filter-pill', { 'is-active': selectedFocusMode() === mode.id }]}
                  title={resolveScenarioPackLabel(language(), mode.descriptionKey, mode.description)}
                  onClick={() => {
                    setSelectedFocusMode(mode.id);
                    setPrivacyIsolated(mode.privacyIsolated === true);
                  }}
                >
                  {resolveScenarioPackLabel(language(), mode.labelKey, mode.label)}
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={packPreviewParts().length > 0}>
          <div class="project-pack-preview-rail">{packPreviewParts().join(' · ')}</div>
        </Show>
      </div>

      <div class="field">
        <span class="field-label">{t('desktop.projects.createLeadBotLabel')}</span>
        <SelectMenu
          value={selectedBot()}
          options={botOptions()}
          onChange={setLeadBotId}
          ariaLabel={t('desktop.projects.createLeadBotLabel')}
        />
        <Show when={!supportsDedicatedBot() && (selectedPack().recommendedBot || !activeBots().length)}>
          <span class="field-hint">{t('desktop.projects.packLegacyBot')}</span>
        </Show>
      </div>

      <div class="field">
        <SwitchField
          label={t('desktop.projects.privacyIsolatedLabel')}
          description={t('desktop.projects.privacyIsolatedDesc')}
          checked={privacyIsolated()}
          disabled={saving()}
          onChange={setPrivacyIsolated}
        />
      </div>

      <Show when={existingProject()?.folder === rootPath().trim() && existingProject()} keyed>
        {(project) => (
          <div class="project-modal-actions">
            <span>{t('desktop.projects.duplicateRoot', { name: project.name })}</span>
            <Action
              onClick={() => {
                props.onCancel();
                go(`projects/${encodeURIComponent(project.id)}`);
              }}
            >
              {t('desktop.projects.openBoundProject')}
            </Action>
            <Action onClick={() => void pickFolder()}>{t('desktop.projects.changeRoot')}</Action>
          </div>
        )}
      </Show>
      <Show when={error()}>
        <p class="form-error">{error()}</p>
      </Show>

      <div class="project-modal-actions">
        <Action onClick={props.onCancel}>{t('desktop.projects.cancelEdit')}</Action>
        <button type="submit" class="project-neutral-cta" disabled={saving() || !selectedBot()}>
          {saving() ? t('desktop.projects.saving') : t('desktop.projects.createSubmit')}
        </button>
      </div>
    </form>
  );
}
