import { createSignal, For, Show } from 'solid-js';
import { createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import { go } from '../../app/navigation';
import { RemoteLockBox, useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { AnchoredMenuPortal } from '../../ui/AnchoredMenuPortal';
import { LocalPathField } from '../../ui/LocalPathField';
import { Action, ChoiceGroup, Empty, Field, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, LiveForm, Loading, SwitchControl } from '../../ui/live';
import { createExecutorDirectory } from './CapabilityTarget';
import { InstallZipSkillModal, SkillDetailModal } from './SkillModals';
import type { DiscoveredSkill, Skill, SkillSyncSettings } from './capability-types';

type SkillRegistrySource = 'skills.sh' | 'clawhub' | 'curated';
type SkillSearchSourceFilter = 'all' | 'skills.sh' | 'clawhub';

interface RegistrySkillItem {
  id: string;
  name: string;
  description: string;
  sourceKind: SkillRegistrySource;
  source: string;
  skillId?: string;
  slug?: string;
  installCount?: number;
  category?: string;
  url?: string;
  verified?: boolean;
}

interface RemoteSkillPreviewData {
  name: string;
  description: string;
  content: string;
  resolvedUrl: string;
  slug: string;
  sourceKind: SkillRegistrySource;
  source: string;
}

export function SkillSettings() {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const skills = createHostQuery<Skill[]>('skills.list');
  const systemSkills = createHostQuery<Skill[]>('skills.listSystem');
  const syncSettings = createHostQuery<SkillSyncSettings>(
    'skills.getSyncSettings',
    () => (remote.isRemote() ? undefined : {}),
    true,
  );
  const learningSettings = createHostQuery<{ enabled: boolean; version: number }>(
    'skills.suggestions.settings',
    () => (remote.canManage() ? {} : undefined),
    true,
  );
  const pendingSuggestions = createHostQuery<Array<{ id: string }>>(
    'skills.suggestions.list',
    () => (remote.canManage() ? { status: 'pending', limit: 20 } : undefined),
    true,
  );
  const pendingSuggestionsCount = () => pendingSuggestions.data()?.length ?? 0;
  const executors = createExecutorDirectory();
  const [adding, setAdding] = createSignal(false);
  const [installingZip, setInstallingZip] = createSignal(false);
  const initialOpenDiscover = !remote.isRemote() && /[?&]open=discover(?:&|$)/.test(window.location.hash);
  if (initialOpenDiscover) {
    try {
      window.history.replaceState(null, '', '#/settings/skills');
    } catch {
      /* ignore */
    }
  }
  const [discovering, setDiscovering] = createSignal(initialOpenDiscover);
  const [installingGh, setInstallingGh] = createSignal(false);
  const [registryOpen, setRegistryOpen] = createSignal(false);
  const [detailTarget, setDetailTarget] = createSignal<Skill>();
  const [exportOverwriteTarget, setExportOverwriteTarget] = createSignal<{ skill: Skill; targetPath?: string }>();
  const [exportedId, setExportedId] = createSignal('');
  const [syncBusy, setSyncBusy] = createSignal(false);
  const [revokingRoot, setRevokingRoot] = createSignal('');
  const [learningBusy, setLearningBusy] = createSignal(false);
  const [busyIds, setBusyIds] = createSignal<ReadonlySet<string>>(new Set());
  const [actionError, setActionError] = createSignal<unknown>();
  const [copiedId, setCopiedId] = createSignal('');
  const [menuState, setMenuState] = createSignal<{ skill: Skill; anchorEl: HTMLElement }>();
  const [removeTarget, setRemoveTarget] = createSignal<Skill>();

  async function toggleSharedHomeSync(enabled: boolean) {
    if (syncBusy()) return;
    setSyncBusy(true);
    setActionError(undefined);
    try {
      await invoke('skills.setSyncSettings', { sharedHomeSync: enabled });
      syncSettings.refresh();
      skills.refresh();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    } finally {
      setSyncBusy(false);
    }
  }

  async function revokeTrustedWorkspaceRoot(workspacePath: string) {
    if (revokingRoot()) return;
    setRevokingRoot(workspacePath);
    setActionError(undefined);
    try {
      await invoke('skills.trustWorkspace', { workspacePath, trusted: false, confirmedHighRisk: true });
      syncSettings.refresh();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    } finally {
      setRevokingRoot('');
    }
  }

  async function toggleSkillLearningSuggestions(enabled: boolean) {
    if (learningBusy()) return;
    setLearningBusy(true);
    setActionError(undefined);
    try {
      await invoke('skills.suggestions.saveSettings', {
        enabled,
        ...(typeof learningSettings.data()?.version === 'number'
          ? { expectedVersion: learningSettings.data()!.version }
          : {}),
      });
      learningSettings.refresh();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    } finally {
      setLearningBusy(false);
    }
  }

  async function exportSkill(skill: Skill, overwrite = false) {
    if (busyIds().has(skill.id)) return;
    setBusyIds((prev) => new Set(prev).add(skill.id));
    setActionError(undefined);
    try {
      await invoke('skills.exportToSharedHome', { id: skill.id, overwrite });
      setExportOverwriteTarget(undefined);
      setExportedId(skill.id);
      setTimeout(() => {
        if (exportedId() === skill.id) setExportedId('');
      }, 2400);
      syncSettings.refresh();
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
      if (code === 'SKILL_EXPORT_EXISTS' && !overwrite) {
        const details =
          err && typeof err === 'object' && 'details' in err
            ? ((err as { details?: { targetPath?: string } }).details ?? {})
            : {};
        setExportOverwriteTarget({ skill, targetPath: details.targetPath });
      } else {
        setActionError(err);
      }
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(skill.id);
        return next;
      });
    }
  }

  function originLabel(origin?: Skill['origin']): string {
    if (origin === 'system') return t('desktop.settingsCapabilities.skillOriginSystem');
    if (origin === 'managed') return t('desktop.settingsCapabilities.skillOriginManaged');
    if (origin === 'shared_home') return t('desktop.settingsCapabilities.skillOriginSharedHome');
    return t('desktop.settingsCapabilities.skillOriginLinked');
  }

  async function toggleSkillEnabled(skill: Skill, enabled: boolean) {
    if (busyIds().has(skill.id)) return;
    setBusyIds((prev) => new Set(prev).add(skill.id));
    setActionError(undefined);
    try {
      await invoke('skills.setEnabled', {
        id: skill.id,
        expectedVersion: skill.version,
        enabled,
        confirmedHighRisk: true,
      });
      skills.refresh();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(skill.id);
        return next;
      });
    }
  }

  async function refreshSkill(skill: Skill) {
    if (busyIds().has(skill.id)) return;
    setBusyIds((prev) => new Set(prev).add(skill.id));
    setActionError(undefined);
    try {
      await invoke('skills.refresh', { id: skill.id, expectedVersion: skill.version });
      skills.refresh();
      refreshHostViews();
    } catch (err) {
      setActionError(err);
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        next.delete(skill.id);
        return next;
      });
    }
  }

  function copySkillPath(skill: Skill) {
    void navigator.clipboard?.writeText(skill.path).catch(() => {});
    setCopiedId(skill.id);
    setTimeout(() => {
      if (copiedId() === skill.id) setCopiedId('');
    }, 1800);
  }

  function skillDotClass(skill: Skill): string {
    if (!skill.enabled) return 'status-dot paused';
    if (skill.status === 'ready') return 'status-dot active';
    return 'status-dot warn';
  }

  return (
    <>
      <header class="settings-section-head" data-setting-target="skills.root">
        <h2>{t('desktop.base.skills')}</h2>
        <RemoteLockBox inline class="live-actions">
          <Action icon="compass" onClick={() => setRegistryOpen(true)}>
            {t('desktop.settingsCapabilities.onlineRegistry')}
          </Action>
          <Action icon="search" onClick={() => setDiscovering(true)}>
            {t('desktop.settingsCapabilities.discoverLocal')}
          </Action>
          <Action icon="upload" onClick={() => setInstallingZip(true)}>
            {t('desktop.settingsCapabilities.importZip')}
          </Action>
          <Action icon="cloud" onClick={() => setInstallingGh(true)}>
            {t('desktop.settingsCapabilities.installFromGithub')}
          </Action>
          <Action primary icon="plus" onClick={() => setAdding(true)}>
            {t('desktop.base.addSkill')}
          </Action>
        </RemoteLockBox>
      </header>
      <Show when={!remote.isRemote() && syncSettings.data()}>
        {(sync) => (
          <div class="skill-sync-strip" data-testid="shared-home-skill-sync">
            <div class="skill-sync-copy">
              <span class="skill-sync-title">{t('desktop.settingsCapabilities.sharedHomeSyncTitle')}</span>
              <span class="muted skill-sync-meta">
                {sync().sharedHomeSync
                  ? t('desktop.settingsCapabilities.sharedHomeSyncActive', { count: sync().syncedCount })
                  : t('desktop.settingsCapabilities.sharedHomeSyncHint')}
              </span>
            </div>
            <SwitchControl
              label={t('desktop.settingsCapabilities.sharedHomeSyncTitle')}
              checked={sync().sharedHomeSync}
              disabled={syncBusy()}
              onChange={(checked) => void toggleSharedHomeSync(checked)}
            />
          </div>
        )}
      </Show>
      <Show when={learningSettings.data()}>
        {(learning) => (
          <div class="skill-sync-strip" data-testid="skill-learning-auto-suggest">
            <div class="skill-sync-copy">
              <span class="skill-sync-title">{t('desktop.settingsCapabilities.skillLearningAutoSuggestTitle')}</span>
              <span class="muted skill-sync-meta">
                {t('desktop.settingsCapabilities.skillLearningAutoSuggestHint')}
              </span>
              <Show when={pendingSuggestionsCount() > 0}>
                <button
                  type="button"
                  class="skill-learning-pending-link"
                  data-testid="skill-learning-pending-inbox-link"
                  onClick={() => go('inbox')}
                >
                  <span>
                    {pendingSuggestionsCount() === 1
                      ? t('desktop.settingsCapabilities.skillLearningPendingSingle')
                      : t('desktop.settingsCapabilities.skillLearningPendingMany', {
                          count: pendingSuggestionsCount(),
                        })}
                  </span>
                  <Icon name="next" size="xs" />
                </button>
              </Show>
            </div>
            <SwitchControl
              label={t('desktop.settingsCapabilities.skillLearningAutoSuggestTitle')}
              checked={learning().enabled}
              disabled={learningBusy()}
              onChange={(checked) => void toggleSkillLearningSuggestions(checked)}
            />
          </div>
        )}
      </Show>
      <Show when={!remote.isRemote() && (syncSettings.data()?.trustedWorkspaceSkillRoots?.length ?? 0) > 0}>
        <div class="skill-sync-strip" data-testid="trusted-workspace-skills-roots">
          <div class="skill-sync-copy skill-trusted-roots">
            <span class="skill-sync-title">{t('desktop.settingsCapabilities.trustedWorkspacesTitle')}</span>
            <span class="muted skill-sync-meta">{t('desktop.settingsCapabilities.trustedWorkspacesHint')}</span>
            <For each={syncSettings.data()?.trustedWorkspaceSkillRoots ?? []}>
              {(rootPath) => (
                <div class="skill-trusted-root-row">
                  <span class="muted skill-sync-meta skill-trusted-root-path" title={rootPath}>
                    {rootPath}
                  </span>
                  <Action
                    disabled={revokingRoot() === rootPath}
                    onClick={() => void revokeTrustedWorkspaceRoot(rootPath)}
                  >
                    {t('desktop.settingsCapabilities.revokeWorkspaceTrust')}
                  </Action>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
      <Loading active={skills.loading()} />
      <ErrorNotice error={skills.error() ?? actionError()} onRetry={skills.refresh} />
      <Show
        when={skills.data()?.length}
        fallback={
          <Show when={!skills.loading()}>
            <Empty icon="sparkles" compact label={t('desktop.base.noSkills')} />
          </Show>
        }
      >
        <ul class="live-rows cap-compact-list">
          <For each={skills.data()}>
            {(skill) => {
              const menuOpen = () => menuState()?.skill.id === skill.id;
              const isHealthy = () => skill.status === 'ready';
              return (
                <li class={['live-row', 'cap-compact-row', { 'is-paused': !skill.enabled }]}>
                  <div class="cap-row-header">
                    <div class="cap-row-main">
                      <div class="cap-row-title-line">
                        <span class={skillDotClass(skill)} />
                        <button type="button" class="skill-title-trigger" onClick={() => setDetailTarget(skill)}>
                          <strong>{skill.name}</strong>
                        </button>
                        <span class="muted skill-row-origin">
                          {originLabel(skill.origin)}
                          <Show when={(skill.fileCount ?? 1) > 1}>
                            {` · ${
                              Math.max(1, (skill.fileCount ?? 1) - 1) === 1
                                ? t('desktop.settingsCapabilities.skillFileCountSingular')
                                : t('desktop.settingsCapabilities.skillFilesCount', {
                                    count: Math.max(1, (skill.fileCount ?? 1) - 1),
                                  })
                            }`}
                          </Show>
                        </span>
                        <Show when={skill.enabled && !isHealthy()}>
                          <span class="status-chip warn">{t('desktop.settingsCapabilities.skillNeedsAttention')}</span>
                        </Show>
                        <Show when={skill.enabled && (skill.optOuts?.length ?? 0) > 0}>
                          <span class="status-chip">
                            {t('desktop.settingsCapabilities.optedOutCount', { count: skill.optOuts?.length ?? 0 })}
                          </span>
                        </Show>
                        <Show when={copiedId() === skill.id}>
                          <span class="status-chip passed">{t('desktop.settingsCapabilities.skillPathCopied')}</span>
                        </Show>
                        <Show when={exportedId() === skill.id}>
                          <span class="status-chip passed">{t('desktop.settingsCapabilities.skillExported')}</span>
                        </Show>
                      </div>
                      <Show when={skill.description}>
                        <p class="muted cap-row-desc" title={`${skill.description}\n${skill.path}`}>
                          {skill.description}
                        </p>
                      </Show>
                    </div>
                    <div class="cap-row-controls">
                      <span class={['cap-status-label', skill.enabled ? 'is-active' : 'is-paused']}>
                        {t(skill.enabled ? 'desktop.base.enabled' : 'desktop.base.paused')}
                      </span>
                      <SwitchControl
                        label={skill.name}
                        checked={skill.enabled}
                        disabled={busyIds().has(skill.id)}
                        onChange={(checked) => void toggleSkillEnabled(skill, checked)}
                      />
                      <button
                        type="button"
                        class="mini-icon-btn cap-more-btn"
                        aria-haspopup="menu"
                        aria-expanded={menuOpen() ? 'true' : 'false'}
                        aria-label={t('common.action.moreActions')}
                        title={t('common.action.moreActions')}
                        onClick={(event) => {
                          const target = event.currentTarget;
                          setMenuState((prev) =>
                            prev?.skill.id === skill.id ? undefined : { skill, anchorEl: target },
                          );
                        }}
                      >
                        <Icon name="more" size="sm" />
                      </button>
                    </div>
                  </div>
                  <Show when={(skill.optOuts?.length ?? 0) > 0}>
                    <ul class="live-rows cap-optout-list">
                      <For each={skill.optOuts ?? []}>
                        {(target) => (
                          <li class="live-row">
                            <div class="live-step-head">
                              <span>{executors.label(target)}</span>
                              <CommandButton
                                action="skills.bind"
                                label={t('desktop.settingsCapabilities.reEnableForObject')}
                                input={() => ({ skillId: skill.id, executor: target, confirmedHighRisk: true })}
                              />
                            </div>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>
      <Show when={(systemSkills.data()?.length ?? 0) > 0}>
        <section class="system-skills-section" data-setting-target="skills.system" data-testid="system-skills-section">
          <div class="system-skills-head">
            <h3>{t('desktop.settingsCapabilities.systemSkillsHeading')}</h3>
            <span class="muted">{systemSkills.data()?.length ?? 0}</span>
          </div>
          <ul class="live-rows cap-compact-list">
            <For each={systemSkills.data()}>
              {(skill) => (
                <li class="live-row cap-compact-row">
                  <div class="cap-row-header">
                    <div class="cap-row-main">
                      <div class="cap-row-title-line">
                        <span class="status-dot active" />
                        <button type="button" class="skill-title-trigger" onClick={() => setDetailTarget(skill)}>
                          <strong>{skill.name}</strong>
                        </button>
                        <span class="muted skill-row-origin">
                          {originLabel('system')}
                          <Show when={(skill.fileCount ?? 1) > 1}>
                            {` · ${
                              Math.max(1, (skill.fileCount ?? 1) - 1) === 1
                                ? t('desktop.settingsCapabilities.skillFileCountSingular')
                                : t('desktop.settingsCapabilities.skillFilesCount', {
                                    count: Math.max(1, (skill.fileCount ?? 1) - 1),
                                  })
                            }`}
                          </Show>
                        </span>
                        <Show when={(skill.optOuts?.length ?? 0) > 0}>
                          <span class="status-chip">
                            {t('desktop.settingsCapabilities.optedOutCount', { count: skill.optOuts?.length ?? 0 })}
                          </span>
                        </Show>
                      </div>
                      <Show when={skill.description}>
                        <p class="muted cap-row-desc" title={skill.description}>
                          {skill.description}
                        </p>
                      </Show>
                    </div>
                    <div class="cap-row-controls">
                      <span class="cap-status-label">{t('desktop.settingsCapabilities.systemSkillsReadonly')}</span>
                    </div>
                  </div>
                  <Show when={(skill.optOuts?.length ?? 0) > 0}>
                    <ul class="live-rows cap-optout-list">
                      <For each={skill.optOuts ?? []}>
                        {(target) => (
                          <li class="live-row">
                            <div class="live-step-head">
                              <span>{executors.label(target)}</span>
                              <CommandButton
                                action="skills.bind"
                                label={t('desktop.settingsCapabilities.reEnableForObject')}
                                input={() => ({ skillId: skill.id, executor: target, confirmedHighRisk: true })}
                                onSuccess={() => systemSkills.refresh()}
                              />
                            </div>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </section>
      </Show>
      <AnchoredMenuPortal
        open={Boolean(menuState())}
        anchorEl={menuState()?.anchorEl}
        align="end"
        minWidth={164}
        onClose={() => setMenuState(undefined)}
      >
        <Show when={menuState()?.skill}>
          {(skill) => (
            <>
              <button
                type="button"
                class="nav-link"
                onClick={() => {
                  const target = skill();
                  setMenuState(undefined);
                  setDetailTarget(target);
                }}
              >
                <Icon name="file" size="sm" />
                <span>{t('desktop.settingsCapabilities.skillViewDetails')}</span>
              </button>
              <button
                type="button"
                class="nav-link"
                disabled={remote.isRemote() || busyIds().has(skill().id)}
                onClick={() => {
                  const target = skill();
                  setMenuState(undefined);
                  void refreshSkill(target);
                }}
              >
                <Icon name="refresh" size="sm" />
                <span>{t('common.action.refresh')}</span>
              </button>
              <Show when={!remote.isRemote() && skill().origin !== 'shared_home'}>
                <button
                  type="button"
                  class="nav-link"
                  disabled={busyIds().has(skill().id)}
                  onClick={() => {
                    const target = skill();
                    setMenuState(undefined);
                    void exportSkill(target, false);
                  }}
                >
                  <Icon name="upload" size="sm" />
                  <span>{t('desktop.settingsCapabilities.exportToSharedHome')}</span>
                </button>
              </Show>
              <button
                type="button"
                class="nav-link"
                onClick={() => {
                  const target = skill();
                  setMenuState(undefined);
                  copySkillPath(target);
                }}
              >
                <Icon name="copy" size="sm" />
                <span>{t('desktop.settingsCapabilities.skillCopyPath')}</span>
              </button>
              <div class="popover-divider" role="separator" />
              <button
                type="button"
                class="nav-link danger"
                disabled={remote.isRemote()}
                onClick={() => {
                  const target = skill();
                  setMenuState(undefined);
                  setRemoveTarget(target);
                }}
              >
                <Icon name="trash" size="sm" />
                <span>{t('common.action.remove')}</span>
              </button>
            </>
          )}
        </Show>
      </AnchoredMenuPortal>
      <Show when={removeTarget()} keyed>
        {(skill) => (
          <Modal title={t('common.action.remove')} onClose={() => setRemoveTarget(undefined)}>
            <div class="live-stack">
              <p>{t('desktop.settingsCapabilities.removeThisSkillFromThe')}</p>
              <div class="dialog-footer-actions">
                <Action onClick={() => setRemoveTarget(undefined)}>{t('desktop.base.cancel')}</Action>
                <CommandButton
                  primary
                  action="skills.remove"
                  label={t('common.action.remove')}
                  input={() => ({ id: skill.id, expectedVersion: skill.version })}
                  onSuccess={() => {
                    setRemoveTarget(undefined);
                    skills.refresh();
                  }}
                />
              </div>
            </div>
          </Modal>
        )}
      </Show>
      <Show when={adding()}>
        <AddSkill
          onClose={() => {
            setAdding(false);
            skills.refresh();
          }}
        />
      </Show>
      <Show when={installingZip()}>
        <InstallZipSkillModal
          onInstalled={() => {
            skills.refresh();
            refreshHostViews();
          }}
          onClose={() => setInstallingZip(false)}
        />
      </Show>
      <Show when={detailTarget()} keyed>
        {(skill) => <SkillDetailModal skill={skill} onClose={() => setDetailTarget(undefined)} />}
      </Show>
      <Show when={exportOverwriteTarget()} keyed>
        {(target) => (
          <Modal
            title={t('desktop.settingsCapabilities.exportToSharedHome')}
            onClose={() => setExportOverwriteTarget(undefined)}
          >
            <div class="live-stack">
              <p>
                {t('desktop.settingsCapabilities.exportOverwritePrompt', {
                  name: target.skill.name,
                })}
              </p>
              <Show when={target.targetPath}>
                <p class="muted skill-detail-path">{target.targetPath}</p>
              </Show>
              <div class="dialog-footer-actions">
                <Action onClick={() => setExportOverwriteTarget(undefined)}>{t('desktop.base.cancel')}</Action>
                <Action primary onClick={() => void exportSkill(target.skill, true)}>
                  {t('desktop.settingsCapabilities.overwriteExport')}
                </Action>
              </div>
            </div>
          </Modal>
        )}
      </Show>
      <Show when={discovering()}>
        <DiscoverSkillsModal onImported={() => skills.refresh()} onClose={() => setDiscovering(false)} />
      </Show>
      <Show when={installingGh()}>
        <InstallGitHubSkillModal
          onClose={() => {
            setInstallingGh(false);
            skills.refresh();
          }}
        />
      </Show>
      <Show when={registryOpen()}>
        <SkillRegistryModal
          onInstalled={() => {
            skills.refresh();
            refreshHostViews();
          }}
          onClose={() => setRegistryOpen(false)}
        />
      </Show>
    </>
  );
}

function formatInstalls(count?: number): string | undefined {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return undefined;
  if (count >= 1000) return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  return String(count);
}

function SkillRegistryModal(props: { onInstalled: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const [search, setSearch] = createSignal('');
  const [sourceFilter, setSourceFilter] = createSignal<SkillSearchSourceFilter>('all');
  const [busyId, setBusyId] = createSignal('');
  const [previewBusyId, setPreviewBusyId] = createSignal('');
  const [previewItem, setPreviewItem] = createSignal<{ entry: RegistrySkillItem; data: RemoteSkillPreviewData }>();
  const [error, setError] = createSignal<unknown>();
  const [installedNotice, setInstalledNotice] = createSignal('');

  const results = createHostQuery<{ source: 'online' | 'fallback'; entries: RegistrySkillItem[] }>(
    'registry.searchSkills',
    () => ({ query: search().trim(), source: sourceFilter(), limit: 20 }),
    false,
  );

  async function openPreview(entry: RegistrySkillItem) {
    setError(undefined);
    setPreviewBusyId(entry.id);
    try {
      const data = await invoke<RemoteSkillPreviewData>('registry.previewSkill', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
      });
      setPreviewItem({ entry, data });
    } catch (err) {
      setError(err);
    } finally {
      setPreviewBusyId('');
    }
  }

  async function installEntry(entry: RegistrySkillItem) {
    setBusyId(entry.id);
    setError(undefined);
    setInstalledNotice('');
    try {
      await invoke('skills.installFromRegistry', {
        sourceKind: entry.sourceKind,
        source: entry.source,
        skillId: entry.skillId,
        slug: entry.slug,
      });
      setPreviewItem(undefined);
      setInstalledNotice(t('desktop.settingsCapabilities.installedBindItToA', { name: entry.name }));
      props.onInstalled();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId('');
    }
  }

  return (
    <Modal title={t('desktop.settingsCapabilities.skillOnlineRegistry')} class="modal-wide" onClose={props.onClose}>
      <div class="live-stack">
        <div class="registry-search-bar">
          <label class="search-field compact-search">
            <Icon name="search" />
            <input
              type="search"
              placeholder={t('desktop.settingsCapabilities.searchSkillsByKeywordE')}
              value={search()}
              onInput={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <ChoiceGroup
            label={t('desktop.settingsCapabilities.registrySource')}
            value={sourceFilter()}
            items={[
              { value: 'all' as SkillSearchSourceFilter, label: t('desktop.settingsRemote.all') },
              { value: 'skills.sh' as SkillSearchSourceFilter, label: 'Skills.sh' },
              { value: 'clawhub' as SkillSearchSourceFilter, label: 'ClawHub' },
            ]}
            onChange={setSourceFilter}
          />
        </div>
        <Show when={results.data()?.source === 'fallback'}>
          <span class="status-chip">{t('desktop.settingsCapabilities.curatedOfflineCatalog')}</span>
        </Show>
        <Show when={installedNotice()}>
          {(msg) => (
            <p class="muted" role="status">
              {msg()}
            </p>
          )}
        </Show>
        <Loading active={results.loading()} />
        <ErrorNotice error={results.error() ?? error()} onRetry={results.refresh} />

        <Show when={previewItem()} keyed>
          {(current) => (
            <div class="guidance-note" data-testid="skill-preview-panel">
              <div class="live-step-head">
                <strong>
                  {t('desktop.settingsCapabilities.skillMdPreview')} · {current.data.name}
                </strong>
                <div class="live-actions">
                  <Action onClick={() => setPreviewItem(undefined)}>
                    {t('desktop.settingsCapabilities.closePreview')}
                  </Action>
                  <Action
                    primary
                    disabled={busyId() === current.entry.id}
                    onClick={() => void installEntry(current.entry)}
                  >
                    {busyId() === current.entry.id
                      ? t('desktop.settingsCapabilities.installing')
                      : t('desktop.settingsCapabilities.confirmInstall')}
                  </Action>
                </div>
              </div>
              <small class="muted">{current.data.resolvedUrl}</small>
              <pre class="md-code-pre" style={{ 'max-height': '220px', overflow: 'auto', 'white-space': 'pre-wrap' }}>
                {current.data.content}
              </pre>
            </div>
          )}
        </Show>

        <Show
          when={(results.data()?.entries ?? []).length > 0}
          fallback={
            <Show when={!results.loading()}>
              <Empty icon="sparkles" compact label={t('desktop.settingsCapabilities.noMatchingSkillsFound')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={results.data()?.entries ?? []}>
              {(entry) => {
                const countLabel = formatInstalls(entry.installCount);
                return (
                  <li class="live-row registry-row">
                    <div class="registry-copy">
                      <div class="apps-catalog-title">
                        <strong>{entry.name}</strong>
                        <span class="status-chip">
                          {entry.sourceKind === 'skills.sh'
                            ? 'Skills.sh'
                            : entry.sourceKind === 'clawhub'
                              ? 'ClawHub'
                              : t('desktop.settingsCapabilities.curated')}
                        </span>
                        <Show when={countLabel}>
                          <span class="status-chip">{countLabel}</span>
                        </Show>
                        <Show when={entry.verified}>
                          <span class="status-chip passed">{t('desktop.settingsCapabilities.featured')}</span>
                        </Show>
                      </div>
                      <small class="muted">{entry.source}</small>
                      <p class="muted">{entry.description}</p>
                    </div>
                    <div class="live-actions local-server-action">
                      <Action disabled={previewBusyId() === entry.id} onClick={() => void openPreview(entry)}>
                        {previewBusyId() === entry.id
                          ? t('desktop.settingsCapabilities.loading')
                          : t('common.action.preview')}
                      </Action>
                      <Action primary disabled={busyId() === entry.id} onClick={() => void installEntry(entry)}>
                        {busyId() === entry.id
                          ? t('desktop.settingsCapabilities.installing')
                          : t('desktop.settingsCapabilities.install')}
                      </Action>
                    </div>
                  </li>
                );
              }}
            </For>
          </ul>
        </Show>
      </div>
    </Modal>
  );
}

function InstallGitHubSkillModal(props: { onClose: () => void }) {
  const { t } = usePreferences();
  const [source, setSource] = createSignal('');
  const [name, setName] = createSignal('');
  return (
    <Modal title={t('desktop.settingsCapabilities.installSkillFromGithub')} onClose={props.onClose}>
      <LiveForm
        label={t('desktop.settingsCapabilities.install')}
        disabled={!source().trim()}
        onSubmit={() =>
          invoke('skills.installFromGitHub', {
            source: source().trim(),
            name: name().trim() || undefined,
          })
        }
        onSuccess={() => {
          refreshHostViews();
          props.onClose();
        }}
      >
        <Field
          label={t('desktop.settingsCapabilities.githubRepositoryOrUrl')}
          required
          placeholder="owner/repo/skills/my-skill"
          value={source()}
          onInput={setSource}
        />
        <Field label={t('desktop.settingsCapabilities.displayNameOptional')} value={name()} onInput={setName} />
      </LiveForm>
    </Modal>
  );
}

function DiscoverSkillsModal(props: { onImported: () => void; onClose: () => void }) {
  const { t } = usePreferences();
  const discovered = createHostQuery<DiscoveredSkill[]>('skills.discover');
  const [importingPath, setImportingPath] = createSignal('');
  const [error, setError] = createSignal<unknown>();

  async function importSkill(item: DiscoveredSkill) {
    setError(undefined);
    setImportingPath(item.path);
    try {
      await invoke('skills.add', { path: item.path, name: item.name, requestId: requestId() });
      refreshHostViews();
      props.onImported();
      discovered.refresh();
    } catch (err) {
      setError(err);
    } finally {
      setImportingPath('');
    }
  }

  return (
    <Modal title={t('desktop.settingsCapabilities.discoverLocalSkills')} onClose={props.onClose}>
      <div class="app-connect-body">
        <p class="muted">{t('desktop.settingsCapabilities.readOnlyScanOfAgents')}</p>
        <Loading active={discovered.loading()} />
        <ErrorNotice error={discovered.error() ?? error()} onRetry={discovered.refresh} />
        <Show
          when={discovered.data()?.length}
          fallback={
            <Show when={!discovered.loading()}>
              <Empty icon="sparkles" compact label={t('desktop.settingsCapabilities.noLocalSkillsFound')} />
            </Show>
          }
        >
          <ul class="live-rows">
            <For each={discovered.data()}>
              {(item) => (
                <li class="live-row">
                  <div class="live-step-head">
                    <div class="apps-catalog-title">
                      <strong>{item.name}</strong>
                      <span class="status-chip">{item.source}</span>
                    </div>
                    <Show
                      when={!item.alreadyAdded}
                      fallback={<span class="status-chip passed">{t('desktop.settingsModels.imported')}</span>}
                    >
                      <Action disabled={importingPath() === item.path} onClick={() => void importSkill(item)}>
                        {importingPath() === item.path
                          ? t('desktop.settingsCapabilities.importing')
                          : t('common.action.import')}
                      </Action>
                    </Show>
                  </div>
                  <Show when={item.description}>
                    <p class="muted">{item.description}</p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </div>
    </Modal>
  );
}

function AddSkill(props: { onClose: () => void }) {
  const { t } = usePreferences();
  const [path, setPath] = createSignal('');
  const [name, setName] = createSignal('');
  return (
    <Modal title={t('desktop.base.addSkill')} onClose={props.onClose}>
      <LiveForm
        disabled={!path().trim()}
        onSubmit={() =>
          invoke('skills.add', {
            path: path().trim(),
            name: name().trim() || undefined,
            requestId: requestId(),
          })
        }
        onSuccess={props.onClose}
      >
        <LocalPathField
          label={t('desktop.base.path')}
          required
          placeholder={t('desktop.settingsCapabilities.absoluteFolderOrSkillMd')}
          value={path()}
          onChange={setPath}
          choices={['directory', 'file']}
        />
        <Field label={t('desktop.base.name')} value={name()} onInput={setName} />
      </LiveForm>
    </Modal>
  );
}
