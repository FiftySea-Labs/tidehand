import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import type { ProjectMemoryProposalRecord } from '../../../shared/projects';
import { resolveScenarioPackLabel, type ScenarioPackSummary } from '../../../shared/scenario-packs';
import { createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';
import { createKeyedEffect } from '../../ui/reactivity';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type { ProjectDetailResponse, ProjectFileEntry, ProjectRecord } from './live-types';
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
import { ProjectPluginsAndLanSection } from './ProjectPluginsAndLanSection';
import { ProjectSecondaryLockSetting } from './ProjectSecondaryLockGate';
import { ProjectSharingSection } from './ProjectSharingSection';
import { ProjectMarkdownEditor } from './editor/ProjectMarkdownEditor';

export function ProjectSettingsDrawer(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  canManage: boolean;
  onOpenProjectRules?: (relPath: string) => void;
  onClose: () => void;
}) {
  const { t, language } = usePreferences();
  const remote = useRemoteContext();
  const [memoryDraft, setMemoryDraft] = createSignal('');
  const [memoryDirty, setMemoryDirty] = createSignal(false);
  const [savingMem, setSavingMem] = createSignal(false);
  const [nameDraft, setNameDraft] = createSignal(untrack(() => props.project.name));
  const [colorDraft, setColorDraft] = createSignal<ProjectTone>(
    untrack(() => resolveProjectTone(props.project.color, props.project.id)),
  );
  const [iconDraft, setIconDraft] = createSignal<ProjectIconName>(
    untrack(() => resolveProjectIcon(props.project.icon, props.project.templateId)),
  );
  const [leadBotDraft, setLeadBotDraft] = createSignal(untrack(() => props.project.leadBotId));
  const [inboxDraft, setInboxDraft] = createSignal(untrack(() => props.detail?.manifest?.inboxDir ?? ''));
  const [inboxDirty, setInboxDirty] = createSignal(false);
  const [savingInbox, setSavingInbox] = createSignal(false);
  const [inboxPickerOpen, setInboxPickerOpen] = createSignal(false);
  const [inboxPickerDir, setInboxPickerDir] = createSignal('');
  const [savingRollover, setSavingRollover] = createSignal(false);
  const [savingPrivacy, setSavingPrivacy] = createSignal(false);
  const [privacyRevokeModalOpen, setPrivacyRevokeModalOpen] = createSignal(false);
  const [immutableInput, setImmutableInput] = createSignal('');
  const [immutableList, setImmutableList] = createSignal<string[]>(
    untrack(() => [...(props.detail?.manifest?.immutableDirs ?? [])]),
  );
  const [extraPaths, setExtraPaths] = createSignal<string[]>(untrack(() => [...(props.project.extraReadPaths ?? [])]));
  const [savingMeta, setSavingMeta] = createSignal(false);
  const [importModalOpen, setImportModalOpen] = createSignal(false);
  const [importJsonText, setImportJsonText] = createSignal('');
  const [deleteConfirmStep, setDeleteConfirmStep] = createSignal(false);
  const [selectedApplyPackId, setSelectedApplyPackId] = createSignal('');
  const [applyingPack, setApplyingPack] = createSignal(false);

  const scenarioPacksQuery = createHostQuery<{ templates: ScenarioPackSummary[] }>(
    'projects.templates.list',
    () => (props.canManage ? {} : undefined),
    false,
  );
  const applicablePacks = createMemo(() =>
    (scenarioPacksQuery.data()?.templates ?? []).filter((p) => p.id !== 'blank'),
  );
  const packOptions = createMemo(() =>
    applicablePacks().map((p) => ({
      value: p.id,
      label: resolveScenarioPackLabel(language(), p.nameKey, p.name),
    })),
  );

  const currentInboxDir = () => props.detail?.manifest?.inboxDir ?? '';

  createEffect(
    () => props.detail?.manifest?.inboxDir,
    (val) => {
      if (!inboxDirty()) setInboxDraft(val ?? '');
    },
  );

  const inboxDirListQuery = createHostQuery<{ relDir: string; entries: ProjectFileEntry[] }>(
    'projects.files.listDir',
    () => (inboxPickerOpen() ? { projectId: props.project.id, relDir: inboxPickerDir() } : undefined),
    false,
  );

  const pickerFolders = () => (inboxDirListQuery.data()?.entries ?? []).filter((entry) => entry.kind === 'dir');

  async function saveInboxDir(nextValue: string | null) {
    if (!props.canManage || savingInbox()) return;
    const normalized = typeof nextValue === 'string' ? nextValue.trim() : '';
    setSavingInbox(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        inboxDir: normalized ? normalized : null,
      });
      setInboxDraft(normalized);
      setInboxDirty(false);
      setInboxPickerOpen(false);
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingInbox(false);
    }
  }

  function navigateInboxPickerUp() {
    const cur = inboxPickerDir();
    if (!cur) return;
    const idx = cur.lastIndexOf('/');
    setInboxPickerDir(idx > 0 ? cur.slice(0, idx) : '');
  }

  const autoRolloverEnabled = () => props.detail?.manifest?.autoRolloverEnabled !== false;
  const isOwner = () => !remote.isRemote() || remote.canManage();
  const privacyIsolated = () => props.project.privacyIsolated === true;

  async function togglePrivacyIsolated(nextValue: boolean, revokeExistingShares = false) {
    if (!isOwner() || savingPrivacy()) return;
    setSavingPrivacy(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        privacyIsolated: nextValue,
        ...(revokeExistingShares ? { revokeExistingShares: true } : {}),
      });
      setPrivacyRevokeModalOpen(false);
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      if (err instanceof HostFailure && err.code === 'PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES') {
        setPrivacyRevokeModalOpen(true);
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingPrivacy(false);
    }
  }

  async function toggleAutoRollover() {
    if (!props.canManage || savingRollover()) return;
    setSavingRollover(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        autoRolloverEnabled: !autoRolloverEnabled(),
      });
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingRollover(false);
    }
  }

  const memoryQuery = createHostQuery<{ content: string; sha256: string; bytes: number }>(
    'projects.memory.get',
    () => ({ projectId: props.project.id }),
    false,
  );
  const proposalsQuery = createHostQuery<{ proposals: ProjectMemoryProposalRecord[] }>(
    'projects.memory.proposals.list',
    () => (props.canManage ? { projectId: props.project.id, status: 'pending', limit: 30 } : undefined),
    true,
  );
  const [busyProposalId, setBusyProposalId] = createSignal<string | null>(null);
  const [conflictProposalIds, setConflictProposalIds] = createSignal<ReadonlySet<string>>(new Set());

  const pendingProposals = createMemo(() => proposalsQuery.data()?.proposals ?? []);
  const botNameMap = createMemo(() => {
    const map = new Map<string, string>();
    for (const bot of props.bots) map.set(bot.id, bot.name);
    return map;
  });

  async function applyProposal(prop: ProjectMemoryProposalRecord, forceOverwrite = false) {
    setBusyProposalId(prop.id);
    try {
      await invoke('projects.memory.proposals.apply', {
        projectId: props.project.id,
        proposalId: prop.id,
        ...(forceOverwrite ? { forceOverwrite: true } : {}),
      });
      setConflictProposalIds((prev) => {
        const next = new Set(prev);
        next.delete(prop.id);
        return next;
      });
      proposalsQuery.refresh();
      memoryQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.memoryProposalAppliedToast', { file: prop.targetFileName }));
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'FILE_CONFLICT') {
        setConflictProposalIds((prev) => new Set([...prev, prop.id]));
        toast.warning(t('desktop.projects.memoryProposalConflictHint'));
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusyProposalId(null);
    }
  }

  async function rejectProposal(prop: ProjectMemoryProposalRecord) {
    setBusyProposalId(prop.id);
    try {
      const res = await invoke<{ undoToken?: string }>('projects.memory.proposals.reject', {
        projectId: props.project.id,
        proposalId: prop.id,
      });
      proposalsQuery.refresh();
      refreshHostViews();
      toast.info(t('desktop.projects.memoryProposalRejectedToast'), {
        ...(res?.undoToken
          ? {
              action: {
                label: t('desktop.flows.undo'),
                onClick: () => {
                  void invoke('inbox.undo', { undoToken: res.undoToken }).then(() => {
                    proposalsQuery.refresh();
                    refreshHostViews();
                  });
                },
              },
            }
          : {}),
      });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyProposalId(null);
    }
  }

  createEffect(
    () => memoryQuery.data()?.content,
    (val) => {
      if (typeof val === 'string' && !memoryDirty()) setMemoryDraft(val);
    },
  );

  async function saveMemory() {
    setSavingMem(true);
    try {
      await invoke('projects.memory.put', {
        projectId: props.project.id,
        content: memoryDraft(),
        expectedSha256: memoryQuery.data()?.sha256,
      });
      setMemoryDirty(false);
      memoryQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMem(false);
    }
  }

  async function saveProjectMeta() {
    const trimmed = nameDraft().trim();
    if (!trimmed) return;
    setSavingMeta(true);
    try {
      await invoke('projects.update', {
        projectId: props.project.id,
        expectedVersion: props.project.version,
        name: trimmed,
        icon: iconDraft(),
        color: colorDraft(),
        leadBotId: leadBotDraft(),
        immutableDirs: immutableList(),
        inboxDir: inboxDraft().trim() ? inboxDraft().trim() : null,
        ...(!remote.isRemote() ? { extraReadPaths: extraPaths() } : {}),
      });
      setInboxDirty(false);
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingMeta(false);
    }
  }

  async function pickExtraReadPath() {
    try {
      const picked = await invoke<string | undefined>('files.select', { kind: 'directory' });
      if (typeof picked === 'string' && picked.trim() && !extraPaths().includes(picked.trim())) {
        setExtraPaths((prev) => [...prev, picked.trim()]);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function archiveProject() {
    try {
      await invoke('projects.archive', { projectId: props.project.id, archived: true });
      refreshHostViews();
      props.onClose();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function deleteProjectConfirmed() {
    try {
      await invoke('projects.delete', { projectId: props.project.id });
      refreshHostViews();
      props.onClose();
      go('bots');
      toast.success(t('desktop.projects.deletedSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function exportSnapshot() {
    try {
      const res = await invoke<{ bundle: unknown }>('projects.config.exportBundle', {
        projectId: props.project.id,
      });
      await navigator.clipboard?.writeText(JSON.stringify(res.bundle, null, 2));
      toast.success(t('common.action.copied'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function applySelectedPack() {
    const packId = selectedApplyPackId() || applicablePacks()[0]?.id;
    if (!packId || !props.canManage || applyingPack()) return;
    setApplyingPack(true);
    try {
      await invoke('projects.templates.apply', {
        projectId: props.project.id,
        templateId: packId,
      });
      const pack = applicablePacks().find((p) => p.id === packId);
      const label = pack ? resolveScenarioPackLabel(language(), pack.nameKey, pack.name) : packId;
      refreshHostViews();
      toast.success(t('desktop.projects.packAppliedToast', { name: label }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setApplyingPack(false);
    }
  }

  async function exportScenarioPack() {
    try {
      const res = await invoke<{ bundle: unknown }>('projects.templates.exportPack', {
        projectId: props.project.id,
      });
      await navigator.clipboard?.writeText(JSON.stringify(res.bundle, null, 2));
      toast.success(t('desktop.projects.packExportCopiedToast'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function submitImportBundle(e: Event) {
    e.preventDefault();
    try {
      const parsed = JSON.parse(importJsonText());
      await invoke('projects.config.importBundle', {
        projectId: props.project.id,
        bundle: parsed,
      });
      setImportModalOpen(false);
      setImportJsonText('');
      refreshHostViews();
      memoryQuery.refresh();
      toast.success(t('desktop.projects.importSuccess'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  async function toggleLink(kind: 'bot' | 'group', entityId: string, linked: boolean) {
    try {
      await invoke(linked ? 'projects.unlinkEntity' : 'projects.linkEntity', {
        projectId: props.project.id,
        entityKind: kind,
        entityId,
      });
      refreshHostViews();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const memberBotSet = () => new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]);
  const memberGroupSet = () => new Set(props.project.groupChatIds ?? []);
  const activeBots = () => props.bots.filter((b) => !b.archived);
  const leadBotObj = createMemo(() => props.bots.find((b) => b.id === props.project.leadBotId));
  const resolveGroupMembers = (gc: GroupChat) =>
    gc.memberBotIds.map((id) => props.bots.find((b) => b.id === id)).filter((b): b is Bot => Boolean(b));
  const memoryBytes = () => new TextEncoder().encode(memoryDraft()).byteLength;
  const memoryPct = () => Math.min(100, Math.round((memoryBytes() / 6144) * 100));

  createKeyedEffect(
    () => props.project.id,
    () => {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape' && !importModalOpen() && !deleteConfirmStep()) props.onClose();
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's' && props.canManage && memoryDirty()) {
          e.preventDefault();
          void saveMemory();
        }
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    },
    { skipInitial: false },
  );

  return (
    <Portal>
      <div class="project-drawer-backdrop" onPointerDown={props.onClose}>
        <aside
          class="project-drawer-panel"
          role="dialog"
          aria-modal="true"
          aria-label={t('desktop.projects.settingsTitle')}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <header class="project-drawer-header">
            <div class="project-drawer-title">
              <ProjectIdentityBadge
                projectId={props.project.id}
                icon={iconDraft()}
                color={colorDraft()}
                templateId={props.project.templateId}
                leadBot={leadBotObj()}
                showLeadAvatar
                size="sm"
              />
              <span>{t('desktop.projects.settingsTitle')}</span>
            </div>
            <button
              type="button"
              class="icon-button"
              aria-label={t('desktop.projects.cancelEdit')}
              onClick={props.onClose}
            >
              <Icon name="close" size="sm" />
            </button>
          </header>

          <div class="project-drawer-body">
            {/* Basic Metadata & Folder Boundaries */}
            <div class="project-l2-card" style={{ display: 'flex', 'flex-direction': 'column', gap: '10px' }}>
              <div style={{ display: 'flex', 'justify-content': 'space-between', 'align-items': 'center' }}>
                <div>
                  <div style={{ 'font-size': '12px', color: 'var(--muted)' }}>
                    {t('desktop.projects.settingsFolder')}
                  </div>
                  <div style={{ 'font-weight': 600, 'font-size': '13.5px' }}>
                    {props.detail?.folderLabel ?? props.project.name}
                  </div>
                </div>
                <Show when={props.onOpenProjectRules}>
                  <button
                    type="button"
                    class="project-ghost-btn"
                    onClick={() => props.onOpenProjectRules?.(props.detail?.manifest?.instructionsFile ?? 'PROJECT.md')}
                  >
                    <Icon name="edit" size="xs" />
                    <span>{props.detail?.manifest?.instructionsFile ?? 'PROJECT.md'}</span>
                  </button>
                </Show>
              </div>

              <Show when={props.canManage}>
                <div style={{ display: 'flex', gap: '8px', 'align-items': 'center' }}>
                  <input
                    type="text"
                    class="project-settings-input"
                    value={nameDraft()}
                    onInput={(e) => setNameDraft(e.currentTarget.value)}
                    style={{ flex: 1 }}
                  />
                </div>

                <div
                  style={{
                    display: 'flex',
                    'flex-direction': 'column',
                    gap: '8px',
                    ...projectToneCssVars(colorDraft()),
                  }}
                >
                  <div style={{ 'font-size': '11.5px', color: 'var(--muted)' }}>
                    {t('desktop.projects.identitySection')}
                  </div>
                  <div class="project-tone-row" role="radiogroup" aria-label={t('desktop.projects.identityTone')}>
                    <For each={PROJECT_TONES}>
                      {(tone) => (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={colorDraft() === tone ? 'true' : 'false'}
                          aria-label={tone}
                          class={['project-tone-swatch', { 'is-selected': colorDraft() === tone }]}
                          style={{ '--swatch-color': `var(--tone-${tone}-swatch)` }}
                          onClick={() => setColorDraft(tone)}
                        />
                      )}
                    </For>
                  </div>
                  <div class="project-icon-grid" role="radiogroup" aria-label={t('desktop.projects.identityIcon')}>
                    <For each={PROJECT_ICON_CHOICES}>
                      {(iconName) => (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={iconDraft() === iconName ? 'true' : 'false'}
                          aria-label={iconName}
                          class={['project-icon-choice', { 'is-selected': iconDraft() === iconName }]}
                          onClick={() => setIconDraft(iconName)}
                        >
                          <Icon name={iconName} size="sm" />
                        </button>
                      )}
                    </For>
                  </div>
                </div>

                <div>
                  <div style={{ 'font-size': '11.5px', color: 'var(--muted)', 'margin-bottom': '4px' }}>
                    {t('desktop.projects.leadBotLabel')}
                  </div>
                  <SelectMenu
                    value={leadBotDraft()}
                    options={activeBots().map((b) => ({ value: b.id, label: b.name }))}
                    onChange={setLeadBotDraft}
                    variant="compact"
                    ariaLabel={t('desktop.projects.leadBotLabel')}
                  />
                </div>

                {/* Default capture folder (Owner-only configurable inboxDir; defaults to project root) */}
                <div
                  class="project-settings-toggle-row"
                  style={{ 'flex-direction': 'column', 'align-items': 'stretch', gap: '8px' }}
                >
                  <div class="project-settings-toggle-copy">
                    <div class="project-settings-toggle-title">{t('desktop.projects.settingsInboxDir')}</div>
                    <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                      {t('desktop.projects.settingsInboxDirHint')}
                    </div>
                  </div>
                  <div style={{ display: 'flex', gap: '6px', 'align-items': 'center', 'flex-wrap': 'wrap' }}>
                    <input
                      type="text"
                      class="project-settings-input"
                      value={inboxDraft()}
                      placeholder={t('desktop.projects.settingsInboxDirPlaceholder')}
                      onInput={(e) => {
                        setInboxDirty(true);
                        setInboxDraft(e.currentTarget.value);
                      }}
                      style={{ flex: 1, 'min-width': '160px' }}
                    />
                    <button
                      type="button"
                      class="project-ghost-btn"
                      disabled={savingInbox()}
                      onClick={() => {
                        setInboxPickerDir('');
                        setInboxPickerOpen((v) => !v);
                      }}
                    >
                      <Icon name="folder" size="xs" />
                      <span>{t('desktop.projects.settingsInboxDirPick')}</span>
                    </button>
                    <Show when={Boolean(currentInboxDir() || inboxDraft().trim())}>
                      <button
                        type="button"
                        class="project-ghost-btn"
                        disabled={savingInbox()}
                        onClick={() => void saveInboxDir(null)}
                      >
                        {t('desktop.projects.settingsInboxDirResetRoot')}
                      </button>
                    </Show>
                    <Show when={inboxDraft().trim() !== currentInboxDir()}>
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={savingInbox()}
                        onClick={() => void saveInboxDir(inboxDraft())}
                      >
                        {savingInbox() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                      </button>
                    </Show>
                  </div>
                  <Show when={inboxPickerOpen()}>
                    <div class="project-sharing-picker" data-testid="project-inbox-picker">
                      <div
                        class="project-sharing-picker-bar"
                        style={{ display: 'flex', 'justify-content': 'space-between', gap: '8px' }}
                      >
                        <button
                          type="button"
                          class="project-ghost-btn"
                          disabled={!inboxPickerDir()}
                          onClick={() => navigateInboxPickerUp()}
                        >
                          <Icon name="back" size="xs" />
                          <span>{inboxPickerDir() || t('desktop.projects.settingsInboxDirRoot')}</span>
                        </button>
                        <button
                          type="button"
                          class="project-ghost-btn"
                          disabled={savingInbox()}
                          onClick={() => void saveInboxDir(inboxPickerDir() || null)}
                        >
                          <Icon name="check" size="xs" />
                          <span>{t('desktop.projects.settingsInboxDirSelectHere')}</span>
                        </button>
                      </div>
                      <div class="project-sharing-picker-list">
                        <For
                          each={pickerFolders()}
                          fallback={
                            <div class="project-sharing-hint" style={{ padding: '6px 8px' }}>
                              {t('desktop.projects.emptyFolder')}
                            </div>
                          }
                        >
                          {(entry) => (
                            <div class="project-sharing-picker-item">
                              <button
                                type="button"
                                class={[
                                  'project-sharing-picker-toggle',
                                  { 'is-selected': currentInboxDir() === entry.relPath },
                                ]}
                                onClick={() => void saveInboxDir(entry.relPath)}
                              >
                                <Icon name="folder" size="xs" />
                                <span class="project-sharing-picker-name">{entry.name}</span>
                                <Show when={currentInboxDir() === entry.relPath}>
                                  <Icon name="check" size="xs" />
                                </Show>
                              </button>
                              <button
                                type="button"
                                class="project-ghost-btn project-sharing-picker-open"
                                aria-label={t('desktop.projects.sharingPickerBrowse')}
                                onClick={() => setInboxPickerDir(entry.relPath)}
                              >
                                <Icon name="next" size="xs" />
                              </button>
                            </div>
                          )}
                        </For>
                      </div>
                    </div>
                  </Show>
                </div>

                {/* Auto-rollover toggle */}
                <div class="project-settings-toggle-row">
                  <div class="project-settings-toggle-copy">
                    <div class="project-settings-toggle-title">{t('desktop.projects.settingsAutoRollover')}</div>
                    <div class="project-conv-meta" style={{ 'white-space': 'normal' }}>
                      {t('desktop.projects.settingsAutoRolloverHint')}
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={autoRolloverEnabled() ? 'true' : 'false'}
                    class={['project-switch-btn', { 'is-on': autoRolloverEnabled() }]}
                    disabled={savingRollover()}
                    onClick={() => void toggleAutoRollover()}
                  >
                    <span class="project-switch-thumb" />
                  </button>
                </div>

                {/* Immutable Directories (AI read-only source vaults) */}
                <div>
                  <div style={{ 'font-size': '12px', color: 'var(--muted)', 'margin-bottom': '6px' }}>
                    {t('desktop.projects.settingsImmutableDirs')}
                  </div>
                  <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '6px', 'margin-bottom': '6px' }}>
                    <For each={immutableList()}>
                      {(dir) => (
                        <span class="project-tag-chip">
                          <span>{dir}</span>
                          <button
                            type="button"
                            class="project-tag-chip-remove"
                            onClick={() => setImmutableList((prev) => prev.filter((d) => d !== dir))}
                          >
                            ×
                          </button>
                        </span>
                      )}
                    </For>
                  </div>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <input
                      type="text"
                      class="project-settings-input"
                      value={immutableInput()}
                      placeholder="04-Research"
                      onInput={(e) => setImmutableInput(e.currentTarget.value)}
                      style={{ flex: 1 }}
                    />
                    <button
                      type="button"
                      class="project-ghost-btn"
                      onClick={() => {
                        const clean = immutableInput()
                          .trim()
                          .replace(/^\/+|\/+$/g, '');
                        if (clean && !immutableList().includes(clean)) {
                          setImmutableList((prev) => [...prev, clean]);
                        }
                        setImmutableInput('');
                      }}
                    >
                      <Icon name="plus" size="xs" />
                    </button>
                  </div>
                </div>

                {/* Extra Read-only Paths (Local Host Only) */}
                <Show when={!remote.isRemote()}>
                  <div>
                    <div
                      style={{
                        display: 'flex',
                        'justify-content': 'space-between',
                        'align-items': 'center',
                        'margin-bottom': '4px',
                      }}
                    >
                      <span style={{ 'font-size': '12px', color: 'var(--muted)' }}>
                        {t('desktop.projects.extraReadPathsLabel')}
                      </span>
                      <button type="button" class="project-ghost-btn" onClick={() => void pickExtraReadPath()}>
                        <Icon name="plus" size="xs" />
                        <span>{t('desktop.projects.addExtraPath')}</span>
                      </button>
                    </div>
                    <For each={extraPaths()}>
                      {(p) => (
                        <div
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            'font-size': '12px',
                            padding: '2px 0',
                          }}
                        >
                          <span class="project-tree-name">{p}</span>
                          <button
                            type="button"
                            class="project-tree-more"
                            style={{ opacity: 1 }}
                            onClick={() => setExtraPaths((prev) => prev.filter((x) => x !== p))}
                          >
                            <Icon name="close" size="xs" />
                          </button>
                        </div>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={isOwner()}>
                  <div style={{ 'padding-top': '6px' }}>
                    <SwitchField
                      label={t('desktop.projects.privacyIsolatedLabel')}
                      description={t('desktop.projects.privacyIsolatedDesc')}
                      checked={privacyIsolated()}
                      disabled={savingPrivacy()}
                      onChange={(checked) => void togglePrivacyIsolated(checked)}
                    />
                  </div>
                  <ProjectSecondaryLockSetting
                    projectId={props.project.id}
                    projectVersion={props.project.version}
                    enabled={Boolean(props.project.secondaryLock)}
                  />
                </Show>

                <div
                  style={{
                    display: 'flex',
                    'justify-content': 'space-between',
                    'align-items': 'center',
                    'padding-top': '4px',
                  }}
                >
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button type="button" class="project-ghost-btn" onClick={() => void archiveProject()}>
                      {t('desktop.projects.archiveProject')}
                    </button>
                    <button
                      type="button"
                      class="project-ghost-btn is-danger-text"
                      onClick={() => setDeleteConfirmStep(true)}
                    >
                      {t('desktop.projects.deleteProject')}
                    </button>
                  </div>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={savingMeta() || !nameDraft().trim()}
                    onClick={() => void saveProjectMeta()}
                  >
                    {savingMeta() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                  </button>
                </div>
              </Show>
            </div>

            {/* Bound Assistants & Group Chats */}
            <div>
              <div style={{ 'font-weight': 600, 'font-size': '13.5px', 'margin-bottom': '8px' }}>
                {t('desktop.projects.settingsMembers')}
              </div>
              <div style={{ display: 'flex', 'flex-wrap': 'wrap', gap: '6px' }}>
                <For each={activeBots()}>
                  {(bot) => {
                    const isLead = () => bot.id === props.project.leadBotId;
                    const linked = () => memberBotSet().has(bot.id);
                    return (
                      <button
                        type="button"
                        class={['project-ghost-btn', { 'is-active': linked() }]}
                        disabled={!props.canManage || isLead()}
                        onClick={() => void toggleLink('bot', bot.id, linked())}
                      >
                        <Avatar bot={bot} size="xs" />
                        <span>
                          {bot.name}
                          {isLead() ? ` · ${t('desktop.projects.leadRoleBadge')}` : ''}
                        </span>
                        <Icon name={linked() ? 'check' : 'plus'} size="xs" />
                      </button>
                    );
                  }}
                </For>
                <For each={props.groupChats.filter((g) => !g.archived)}>
                  {(gc) => {
                    const linked = () => memberGroupSet().has(gc.id);
                    return (
                      <button
                        type="button"
                        class={['project-ghost-btn', { 'is-active': linked() }]}
                        disabled={!props.canManage}
                        onClick={() => void toggleLink('group', gc.id, linked())}
                      >
                        <GroupAvatar members={resolveGroupMembers(gc)} size="small" />
                        <span>{gc.name}</span>
                        <Icon name={linked() ? 'check' : 'plus'} size="xs" />
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>

            {/* Remote Member Project Sharing & Scope Controls */}
            <Show when={props.canManage && !remote.isRemote()}>
              <ProjectSharingSection project={props.project} />
            </Show>

            {/* Single-Writer Shared Memory, Pending Proposals & Config Snapshot */}
            <div>
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                }}
              >
                <span style={{ display: 'inline-flex', 'align-items': 'center', gap: '8px' }}>
                  <strong style={{ 'font-size': '13.5px' }}>{t('desktop.projects.settingsMemory')}</strong>
                  <Show when={props.canManage && pendingProposals().length > 0}>
                    <span class="project-proposal-badge">
                      {t('desktop.projects.memoryProposalsBadge', { count: pendingProposals().length })}
                    </span>
                  </Show>
                </span>
                <span class="project-conv-meta" style={{ 'font-variant-numeric': 'tabular-nums' }}>
                  {memoryBytes()} / 6144 B
                </span>
              </div>
              <Show when={props.canManage && pendingProposals().length > 0}>
                <div class="project-proposals-list">
                  <div class="project-proposals-heading">
                    {t('desktop.projects.memoryProposalsTitle', { count: pendingProposals().length })}
                  </div>
                  <For each={pendingProposals()}>
                    {(prop) => {
                      const hasConflict = () => conflictProposalIds().has(prop.id);
                      const isBusy = () => busyProposalId() === prop.id;
                      return (
                        <div class="project-proposal-card">
                          <div class="project-proposal-meta">
                            <span class="project-proposal-target">{prop.targetFileName}</span>
                            <span class="project-conv-meta">
                              {' · '}
                              {botNameMap().get(prop.proposerBotId) ?? prop.proposerBotId}
                              {' · '}
                              {prop.operation}
                              {prop.sectionHeading ? ` (${prop.sectionHeading})` : ''}
                            </span>
                          </div>
                          <p class="project-proposal-rationale">{prop.rationale}</p>
                          <pre class="project-proposal-diff">{prop.proposedContent}</pre>
                          <Show when={hasConflict()}>
                            <p class="project-proposal-conflict">{t('desktop.projects.memoryProposalConflictHint')}</p>
                          </Show>
                          <div class="project-proposal-actions">
                            <button
                              type="button"
                              class="project-ghost-btn"
                              disabled={isBusy()}
                              onClick={() => void rejectProposal(prop)}
                            >
                              {t('desktop.projects.memoryProposalReject')}
                            </button>
                            <button
                              type="button"
                              class="project-neutral-cta"
                              disabled={isBusy()}
                              onClick={() => void applyProposal(prop, hasConflict())}
                            >
                              {t(
                                hasConflict()
                                  ? 'desktop.projects.memoryProposalOverwriteApply'
                                  : 'desktop.projects.memoryProposalApply',
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
              <div class="project-memory-meter" style={{ 'margin-bottom': '8px' }}>
                <div
                  class={[
                    'project-memory-meter-fill',
                    { 'is-warn': memoryBytes() > 4096 && memoryBytes() <= 5800, 'is-full': memoryBytes() > 5800 },
                  ]}
                  style={{ width: `${memoryPct()}%` }}
                />
              </div>
              <p class="project-conv-meta" style={{ 'white-space': 'normal', 'margin-bottom': '8px' }}>
                {t('desktop.projects.settingsMemoryHint')}
              </p>
              <div class="project-memory-editor-box">
                <ProjectMarkdownEditor
                  projectId={props.project.id}
                  relPath=".tidehand/memory.md"
                  value={memoryDraft()}
                  mode="live_preview"
                  isMarkdown={true}
                  readOnly={!props.canManage}
                  compact={true}
                  onChange={(next) => {
                    setMemoryDirty(true);
                    setMemoryDraft(next);
                  }}
                  onSave={() => {
                    if (props.canManage && memoryDirty()) void saveMemory();
                  }}
                />
              </div>
              <Show when={props.canManage}>
                <div style={{ display: 'flex', 'justify-content': 'space-between', 'margin-top': '10px', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '6px', 'flex-wrap': 'wrap' }}>
                    <button type="button" class="project-ghost-btn" onClick={() => void exportSnapshot()}>
                      <Icon name="copy" size="xs" />
                      <span>{t('desktop.projects.settingsExportBundle')}</span>
                    </button>
                    <button type="button" class="project-ghost-btn" onClick={() => void exportScenarioPack()}>
                      <Icon name="layers" size="xs" />
                      <span>{t('desktop.projects.packExportButton')}</span>
                    </button>
                    <button type="button" class="project-ghost-btn" onClick={() => setImportModalOpen(true)}>
                      <Icon name="plus" size="xs" />
                      <span>{t('desktop.projects.settingsImportBundle')}</span>
                    </button>
                  </div>
                  <button
                    type="button"
                    class="project-neutral-cta"
                    disabled={savingMem()}
                    onClick={() => void saveMemory()}
                  >
                    {savingMem() ? t('desktop.projects.saving') : t('desktop.projects.saveMemory')}
                  </button>
                </div>
                <Show when={packOptions().length > 0}>
                  <div
                    style={{
                      display: 'flex',
                      'align-items': 'center',
                      gap: '8px',
                      'margin-top': '12px',
                      'padding-top': '12px',
                      'border-top': '1px solid var(--line)',
                    }}
                  >
                    <div style={{ flex: 1, 'min-width': 0 }}>
                      <SelectMenu
                        value={selectedApplyPackId() || applicablePacks()[0]?.id || ''}
                        options={packOptions()}
                        onChange={setSelectedApplyPackId}
                        ariaLabel={t('desktop.projects.packSettingsSection')}
                      />
                    </div>
                    <button
                      type="button"
                      class="project-ghost-btn"
                      disabled={applyingPack()}
                      onClick={() => void applySelectedPack()}
                    >
                      <Icon name="sparkles" size="xs" />
                      <span>{t('desktop.projects.packApplyButton')}</span>
                    </button>
                  </div>
                </Show>
              </Show>
            </div>
            <ProjectPluginsAndLanSection canManage={props.canManage} />
          </div>

          {/* Import Config Snapshot Modal */}
          <Show when={importModalOpen()}>
            <Modal title={t('desktop.projects.settingsImportBundle')} onClose={() => setImportModalOpen(false)}>
              <form class="form" onSubmit={(e) => void submitImportBundle(e)}>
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
                  <button type="submit" class="project-neutral-cta" disabled={!importJsonText().trim()}>
                    {t('desktop.projects.settingsImportBundle')}
                  </button>
                </div>
              </form>
            </Modal>
          </Show>

          {/* Two-step L3 Delete Project Confirmation */}
          <Show when={privacyRevokeModalOpen()}>
            <Modal
              title={t('desktop.projects.privacyIsolatedRevokeSharesTitle')}
              onClose={() => setPrivacyRevokeModalOpen(false)}
            >
              <p class="muted" style={{ margin: '0 0 14px', 'font-size': '13px', 'line-height': '1.5' }}>
                {t('desktop.projects.privacyIsolatedRevokeSharesDesc')}
              </p>
              <div class="project-modal-actions">
                <Action onClick={() => setPrivacyRevokeModalOpen(false)}>{t('common.action.cancel')}</Action>
                <button
                  type="button"
                  class="project-neutral-cta"
                  disabled={savingPrivacy()}
                  onClick={() => void togglePrivacyIsolated(true, true)}
                >
                  {t('desktop.projects.privacyIsolatedRevokeSharesAction')}
                </button>
              </div>
            </Modal>
          </Show>

          <Show when={deleteConfirmStep()}>
            <Modal title={t('desktop.projects.deleteProject')} onClose={() => setDeleteConfirmStep(false)}>
              <p>{t('desktop.projects.deleteProjectConfirmDesc', { name: props.project.name })}</p>
              <div class="project-modal-actions">
                <Action onClick={() => setDeleteConfirmStep(false)}>{t('desktop.projects.cancelEdit')}</Action>
                <button
                  type="button"
                  class="project-neutral-cta is-danger-cta"
                  onClick={() => void deleteProjectConfirmed()}
                >
                  {t('desktop.projects.deleteProject')}
                </button>
              </div>
            </Modal>
          </Show>
        </aside>
      </div>
    </Portal>
  );
}
