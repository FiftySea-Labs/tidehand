import { PROJECT_DEDICATED_BOT_CAPABILITY, PROJECT_IMPORT_LIFECYCLE_CAPABILITY } from '@tidehand/remote-protocol';
import { presetAvatar } from '@tidehand/avatar-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { ProjectDirectoryInspectionResult, ProjectReclaimSummary } from '../../../shared/projects';
import {
  resolveScenarioPackLabel,
  type ScenarioPackCategory,
  type ScenarioPackSummary,
} from '../../../shared/scenario-packs';
import { createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import type { ProjectRecord } from './live-types';
import { resolveProjectIcon, resolveProjectTone, type ProjectIconName, type ProjectTone } from './project-identity';
import { ProjectIdentityPopover } from './settings/ProjectIdentityPopover';
import './settings/project-settings.css';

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
  onTitleChange?: (title: string) => void;
  onCancel: () => void;
  onCreated: (project: ProjectRecord) => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const supportsDedicatedBot = () =>
    !remote.isRemote() || remote.activeHost()?.capabilities?.includes(PROJECT_DEDICATED_BOT_CAPABILITY) === true;
  const supportsInspect = () =>
    !remote.isRemote() || remote.activeHost()?.capabilities?.includes(PROJECT_IMPORT_LIFECYCLE_CAPABILITY) === true;
  const activeBots = createMemo(() => props.bots.filter((b) => !b.archived));
  const [rootPath, setRootPath] = createSignal('');
  const [name, setName] = createSignal('');
  const [nameManuallyEdited, setNameManuallyEdited] = createSignal(false);
  const [leadBotId, setLeadBotId] = createSignal(untrack(() => activeBots()[0]?.id ?? ''));
  const [selectedPackId, setSelectedPackId] = createSignal<string>('blank');
  const [selectedFocusMode, setSelectedFocusMode] = createSignal<string | undefined>(undefined);
  const [categoryFilter, setCategoryFilter] = createSignal<'all' | Exclude<ScenarioPackCategory, 'general'>>('all');
  const [tone, setTone] = createSignal<ProjectTone>('coral');
  const [icon, setIcon] = createSignal<ProjectIconName>('folder');
  const [userCustomizedIdentity, setUserCustomizedIdentity] = createSignal(false);
  const [privacyIsolated, setPrivacyIsolated] = createSignal(false);
  const [privacyUserTouched, setPrivacyUserTouched] = createSignal(false);
  const [reclaimHistory, setReclaimHistory] = createSignal(true);
  const [inspection, setInspection] = createSignal<ProjectDirectoryInspectionResult | undefined>(undefined);
  const [inspectedRawPath, setInspectedRawPath] = createSignal('');
  const [inspecting, setInspecting] = createSignal(false);
  const [saving, setSaving] = createSignal(false);
  const [restoring, setRestoring] = createSignal(false);
  const [existingProject, setExistingProject] = createSignal<{ id: string; name: string; folder: string }>();
  const [archivedFallback, setArchivedFallback] = createSignal<{ id: string; name: string; folder: string }>();
  const [error, setError] = createSignal<string>();

  let inspectSeq = 0;
  let inspectTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    inspectSeq += 1;
    if (inspectTimer !== undefined) clearTimeout(inspectTimer);
  });

  const matchedInspection = createMemo(() => {
    const ins = inspection();
    const cur = rootPath().trim();
    return ins && cur && inspectedRawPath() === cur ? ins : undefined;
  });
  const isImportMode = createMemo(() => matchedInspection()?.kind === 'existing_project');
  const isArchivedHit = createMemo(
    () =>
      matchedInspection()?.kind === 'archived_bound' ||
      Boolean(archivedFallback() && archivedFallback()?.folder === rootPath().trim()),
  );
  const isActiveBoundHit = createMemo(
    () =>
      matchedInspection()?.kind === 'active_bound' ||
      Boolean(existingProject() && existingProject()?.folder === rootPath().trim()),
  );

  const archivedTarget = createMemo(() => {
    const ins = matchedInspection();
    if (ins?.kind === 'archived_bound' && ins.boundProject) {
      return {
        id: ins.boundProject.id,
        name: ins.boundProject.name,
        conversations: ins.boundProject.conversationCount ?? 0,
        memories: ins.boundProject.memoryFileCount ?? 0,
      };
    }
    const fb = archivedFallback();
    if (fb && fb.folder === rootPath().trim()) {
      return { id: fb.id, name: fb.name, conversations: 0, memories: 0 };
    }
    return undefined;
  });

  const activeBoundTarget = createMemo(() => {
    const ins = matchedInspection();
    if (ins?.kind === 'active_bound' && ins.boundProject) {
      return { id: ins.boundProject.id, name: ins.boundProject.name };
    }
    const ex = existingProject();
    if (ex && ex.folder === rootPath().trim()) {
      return { id: ex.id, name: ex.name };
    }
    return undefined;
  });

  createEffect(
    () => {
      const kind = matchedInspection()?.kind;
      const hasArchivedFallback = Boolean(archivedFallback() && archivedFallback()?.folder === rootPath().trim());
      const hasPath = Boolean(rootPath().trim());
      if (kind === 'archived_bound' || hasArchivedFallback) return t('desktop.projects.archivedFoundTitle');
      if (kind === 'existing_project') return t('desktop.projects.importProjectTitle');
      if (hasPath) return t('desktop.base.newProject');
      return t('desktop.projects.addProjectTitle');
    },
    (title) => {
      props.onTitleChange?.(title);
    },
  );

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
    if (!isImportMode() && selected === CREATE_RECOMMENDED_BOT_VALUE)
      return supportsDedicatedBot() && selectedPack().recommendedBot ? selected : '';
    if (activeBots().some((bot) => bot.id === selected)) return selected;
    return (
      activeBots()[0]?.id ??
      (!isImportMode() && supportsDedicatedBot() && selectedPack().recommendedBot ? CREATE_RECOMMENDED_BOT_VALUE : '')
    );
  };
  const botOptions = createMemo(() => {
    const options = activeBots().map((b) => ({ value: b.id, label: b.name }));
    const rec = !isImportMode() ? selectedPack().recommendedBot : undefined;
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

  const importAssetChips = createMemo(() => {
    const ins = matchedInspection();
    if (ins?.kind !== 'existing_project') return [];
    const chips: string[] = [];
    if (ins.resolvedInstructionsFile) {
      chips.push(t('desktop.projects.importAssetInstructions', { file: ins.resolvedInstructionsFile }));
    }
    if (ins.memoryFileCount > 0) {
      chips.push(t('desktop.projects.importAssetMemories', { count: ins.memoryFileCount }));
    }
    if ((ins.manifestPreview?.actionsCount ?? 0) > 0) {
      chips.push(t('desktop.projects.importAssetActions', { count: ins.manifestPreview!.actionsCount }));
    }
    if (ins.automationsCount > 0) {
      chips.push(t('desktop.projects.importAssetAutomations', { count: ins.automationsCount }));
    }
    return chips;
  });

  const reclaimSummaryText = createMemo(() => {
    const rec = matchedInspection()?.reclaimable;
    if (!rec) return '';
    const parts: string[] = [];
    if (rec.conversationCount > 0) {
      parts.push(t('desktop.projects.importReclaimConversations', { count: rec.conversationCount }));
    }
    if (rec.pdfAnnotationFilesCount > 0) {
      parts.push(t('desktop.projects.importReclaimAnnotations', { count: rec.pdfAnnotationFilesCount }));
    }
    return parts.join(' · ');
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

  function resetDerivedFolderDefaults() {
    const pack = selectedPack();
    const mode = activeFocusModeSummary();
    if (!userCustomizedIdentity()) {
      setIcon(resolveProjectIcon(pack.icon, pack.id));
      setTone(resolveProjectTone(pack.color, pack.id));
    }
    if (!privacyUserTouched()) {
      setPrivacyIsolated(mode?.privacyIsolated === true);
    }
  }

  async function runDirectoryInspection(folder: string) {
    const trimmed = folder.trim();
    const seq = ++inspectSeq;
    setExistingProject(undefined);
    setArchivedFallback(undefined);
    if (!trimmed || !supportsInspect()) {
      setInspection(undefined);
      setInspectedRawPath('');
      setInspecting(false);
      resetDerivedFolderDefaults();
      return;
    }
    setInspecting(true);
    try {
      const result = await invoke<ProjectDirectoryInspectionResult>('projects.inspectDirectory', { rootPath: trimmed });
      if (seq !== inspectSeq) return;
      setInspection(result);
      setInspectedRawPath(trimmed);
      setError(undefined);
      if (result.kind === 'existing_project') {
        const preview = result.manifestPreview;
        const suggestedName = preview?.name || result.reclaimable?.previousName || result.folderLabel;
        if (suggestedName && (!nameManuallyEdited() || !name().trim())) {
          setName(suggestedName);
        }
        if (!userCustomizedIdentity()) {
          setIcon(resolveProjectIcon(preview?.icon, preview?.templateId));
          setTone(resolveProjectTone(preview?.color, preview?.templateId ?? result.folderLabel));
        }
        setPrivacyIsolated(preview?.privacyIsolated === true);
        setPrivacyUserTouched(false);
        setReclaimHistory(true);
        const prevBotId = result.reclaimable?.previousLeadBotId;
        if (prevBotId && result.reclaimable?.previousLeadBotExists && activeBots().some((b) => b.id === prevBotId)) {
          setLeadBotId(prevBotId);
        } else if (leadBotId() === CREATE_RECOMMENDED_BOT_VALUE) {
          setLeadBotId(activeBots()[0]?.id ?? '');
        }
      } else if (result.kind === 'new_folder') {
        resetDerivedFolderDefaults();
        if (!nameManuallyEdited() || !name().trim()) {
          setName(result.folderLabel);
        }
      }
    } catch {
      if (seq !== inspectSeq) return;
      // Non-fatal: manual submit still validates and surfaces authoritative host errors.
      setInspection(undefined);
      setInspectedRawPath('');
      resetDerivedFolderDefaults();
    } finally {
      if (seq === inspectSeq) setInspecting(false);
    }
  }

  function scheduleDirectoryInspection(folder: string, immediate: boolean) {
    if (inspectTimer !== undefined) {
      clearTimeout(inspectTimer);
      inspectTimer = undefined;
    }
    // Clear stale folder inspection immediately so debounced edits can never submit previous folder state.
    setInspection(undefined);
    setInspectedRawPath('');
    setExistingProject(undefined);
    setArchivedFallback(undefined);
    const trimmed = folder.trim();
    if (!trimmed || !supportsInspect()) {
      inspectSeq += 1;
      setInspecting(false);
      resetDerivedFolderDefaults();
      return;
    }
    setInspecting(true);
    if (immediate) {
      void runDirectoryInspection(trimmed);
      return;
    }
    inspectTimer = setTimeout(() => {
      inspectTimer = undefined;
      void runDirectoryInspection(trimmed);
    }, 260);
  }

  async function pickFolder() {
    try {
      const picked = await invoke<string | undefined>('files.select', { kind: 'directory' });
      if (!picked) return;
      setRootPath(picked);
      setNameManuallyEdited(false);
      setUserCustomizedIdentity(false);
      setPrivacyUserTouched(false);
      const leaf = picked.replace(/\\/g, '/').split('/').filter(Boolean).pop();
      if (leaf) setName(leaf);
      setError(undefined);
      scheduleDirectoryInspection(picked, true);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function restoreArchivedProject() {
    const target = archivedTarget();
    if (!target || restoring()) return;
    setRestoring(true);
    setError(undefined);
    try {
      const res = await invoke<{ project: ProjectRecord }>('projects.archive', {
        projectId: target.id,
        archived: false,
      });
      refreshHostViews();
      toast.success(t('desktop.projects.projectRestoredToast', { name: res.project.name }));
      props.onCreated(res.project);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoring(false);
    }
  }

  let creation: { key: string; id: string } | undefined;
  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (inspecting()) return;
    if (isArchivedHit()) {
      await restoreArchivedProject();
      return;
    }
    if (isActiveBoundHit()) return;
    const folder = rootPath().trim();
    const projectName = name().trim();
    const pack = selectedPack();
    const importing = isImportMode();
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
      setArchivedFallback(undefined);
      let dedicatedBot: Record<string, unknown> | undefined;
      if (!importing && botId === CREATE_RECOMMENDED_BOT_VALUE && pack.recommendedBot && supportsDedicatedBot()) {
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
      const shouldReclaim = importing && reclaimHistory() && Boolean(reclaimSummaryText());
      const includePrivacyField = Boolean(matchedInspection()) || privacyUserTouched() || privacyIsolated();
      const key = JSON.stringify([
        folder,
        projectName,
        botId,
        importing ? 'import' : pack.id,
        importing ? undefined : selectedFocusMode(),
        includePrivacyField ? privacyIsolated() : undefined,
        shouldReclaim,
      ]);
      if (creation?.key !== key) creation = { key, id: crypto.randomUUID() };
      const res = await invoke<{ project: ProjectRecord; reclaimed?: ProjectReclaimSummary }>('projects.create', {
        creationId: creation.id,
        name: projectName,
        rootPath: folder,
        ...(dedicatedBot ? { dedicatedBot } : { leadBotId: botId }),
        icon: icon(),
        color: tone(),
        ...(importing
          ? { mode: 'import', reclaimHistory: shouldReclaim }
          : {
              templateId: pack.id !== 'blank' ? pack.id : undefined,
              ...(pack.id !== 'blank' && selectedFocusMode() ? { focusMode: selectedFocusMode() } : {}),
              ...(pack.defaultImmutableDirs.length > 0 ? { immutableDirs: pack.defaultImmutableDirs } : {}),
            }),
        ...(includePrivacyField ? { privacyIsolated: privacyIsolated() } : {}),
      });
      refreshHostViews();
      if (res.reclaimed && res.reclaimed.conversations > 0) {
        toast.success(
          t('desktop.projects.importedWithReclaimToast', {
            name: projectName,
            conversations: res.reclaimed.conversations,
          }),
        );
      } else {
        toast.success(projectName);
      }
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
      if (
        err instanceof HostFailure &&
        err.code === 'PROJECT_ROOT_ARCHIVED' &&
        typeof err.details?.existingProjectId === 'string'
      ) {
        setArchivedFallback({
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
    <form class="form project-create-form" onSubmit={(e) => void handleSubmit(e)}>
      <div class="project-create-scroll-body">
        <div class="field">
          <span class="field-label">{t('desktop.projects.createFolderLabel')}</span>
          <div class="project-create-folder-track">
            <input
              type="text"
              class="project-create-text-input"
              aria-label={t('desktop.projects.createFolderLabel')}
              value={rootPath()}
              placeholder="/Users/you/Documents/Project"
              onInput={(e) => {
                const next = e.currentTarget.value;
                setRootPath(next);
                setError(undefined);
                scheduleDirectoryInspection(next, false);
              }}
              required
            />
            <Action icon="folder" onClick={() => void pickFolder()}>
              {t('desktop.projects.createChooseFolder')}
            </Action>
          </div>
        </div>

        <Show when={activeBoundTarget()} keyed>
          {(project) => (
            <div class="project-inspect-rail is-warning" data-testid="project-create-active-bound">
              <div class="project-inspect-title">{t('desktop.projects.duplicateRoot', { name: project.name })}</div>
              <div class="project-inspect-actions">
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
            </div>
          )}
        </Show>

        <Show when={archivedTarget()} keyed>
          {(archived) => (
            <div class="project-inspect-rail is-archived" data-testid="project-create-archived-bound">
              <div class="project-inspect-title">
                <span class="project-inspect-dot is-warn" aria-hidden="true" />
                <span>{t('desktop.projects.archivedFoundHeading', { name: archived.name })}</span>
              </div>
              <div class="project-inspect-meta">
                {t('desktop.projects.archivedFoundMeta', {
                  conversations: archived.conversations,
                  memories: archived.memories,
                })}
              </div>
            </div>
          )}
        </Show>

        <Show when={!isArchivedHit() && !isActiveBoundHit()}>
          <Show when={isImportMode()}>
            <div class="project-inspect-rail is-import" data-testid="project-create-import-detected">
              <div class="project-inspect-title">
                <span class="project-inspect-dot is-ok" aria-hidden="true" />
                <span>{t('desktop.projects.importDetectedHeading')}</span>
              </div>
              <Show when={importAssetChips().length > 0}>
                <div class="project-inspect-chips">
                  <For each={importAssetChips()}>{(chip) => <span class="project-inspect-chip">{chip}</span>}</For>
                </div>
              </Show>
              <Show when={matchedInspection()?.manifestCorruptError}>
                <div class="project-inspect-meta">{t('desktop.projects.importManifestWarning')}</div>
              </Show>
              <Show when={matchedInspection()?.manifestReadOnlyHigherVersion}>
                <div class="project-inspect-meta">{t('desktop.projects.importHigherVersionWarning')}</div>
              </Show>
            </div>
          </Show>

          <div class="field">
            <span class="field-label">
              <span>{t('desktop.projects.createNameLabel')}</span>
              <Show when={isImportMode() && matchedInspection()?.hasManifest}>
                <span class="project-inspect-autofill">{t('desktop.projects.importAutoFilledHint')}</span>
              </Show>
            </span>
            <div class="project-create-identity-row">
              <ProjectIdentityPopover
                projectId="new"
                icon={icon()}
                color={tone()}
                editable={!saving()}
                onSelectTone={(nextTone) => {
                  setTone(nextTone);
                  setUserCustomizedIdentity(true);
                }}
                onSelectIcon={(nextIcon) => {
                  setIcon(nextIcon);
                  setUserCustomizedIdentity(true);
                }}
              />
              <input
                type="text"
                class="project-create-text-input"
                aria-label={t('desktop.projects.createNameLabel')}
                value={name()}
                placeholder={t('desktop.projects.createNameLabel')}
                onInput={(e) => {
                  setName(e.currentTarget.value);
                  setNameManuallyEdited(Boolean(e.currentTarget.value.trim()));
                }}
                required
              />
            </div>
          </div>

          <Show when={!isImportMode()}>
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
          </Show>

          <div class="field">
            <span class="field-label">{t('desktop.projects.createLeadBotLabel')}</span>
            <SelectMenu
              value={selectedBot()}
              options={botOptions()}
              onChange={setLeadBotId}
              ariaLabel={t('desktop.projects.createLeadBotLabel')}
            />
            <Show
              when={
                !isImportMode() && !supportsDedicatedBot() && (selectedPack().recommendedBot || !activeBots().length)
              }
            >
              <span class="field-hint">{t('desktop.projects.packLegacyBot')}</span>
            </Show>
          </div>

          <div class="field">
            <SwitchField
              label={t('desktop.projects.privacyIsolatedLabel')}
              description={t('desktop.projects.privacyIsolatedDesc')}
              checked={privacyIsolated()}
              disabled={saving()}
              onChange={(next) => {
                setPrivacyUserTouched(true);
                setPrivacyIsolated(next);
              }}
            />
          </div>

          <Show when={isImportMode() && reclaimSummaryText()}>
            <label class="ps-checkbox-row project-reclaim-checkbox" data-testid="project-create-reclaim-toggle">
              <input
                type="checkbox"
                checked={reclaimHistory()}
                disabled={saving()}
                onChange={(e) => setReclaimHistory(e.currentTarget.checked)}
              />
              <span>{t('desktop.projects.importReclaimToggle', { summary: reclaimSummaryText() })}</span>
            </label>
          </Show>
        </Show>

        <Show when={error()}>
          <p class="form-error">{error()}</p>
        </Show>
      </div>

      <div class="project-modal-actions project-create-sticky-footer">
        <Show when={isImportMode()}>
          <span class="project-create-footer-hint">{t('desktop.projects.importSkipTemplateHint')}</span>
        </Show>
        <Show
          when={isArchivedHit()}
          fallback={
            <>
              <Action onClick={props.onCancel}>{t('desktop.projects.cancelEdit')}</Action>
              <button
                type="submit"
                class="project-neutral-cta"
                disabled={saving() || inspecting() || !selectedBot() || isActiveBoundHit()}
              >
                {saving()
                  ? t('desktop.projects.saving')
                  : isImportMode()
                    ? t('desktop.projects.importProjectSubmit')
                    : t('desktop.projects.createSubmit')}
              </button>
            </>
          }
        >
          <Action onClick={() => void pickFolder()}>{t('desktop.projects.changeRoot')}</Action>
          <button
            type="button"
            class="project-neutral-cta"
            disabled={restoring()}
            onClick={() => void restoreArchivedProject()}
          >
            {restoring() ? t('desktop.projects.saving') : t('desktop.projects.restoreAndOpenProject')}
          </button>
        </Show>
      </div>
    </form>
  );
}
