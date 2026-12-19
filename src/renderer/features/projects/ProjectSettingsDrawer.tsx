import { Portal } from '@solidjs/web';
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js';
import type { ProjectGrantMode } from '../../../shared/projects';
import { createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { useRemoteContext } from '../../app/remote-context';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { GroupAvatar } from '../groups/GroupAvatar';
import type { GroupChat } from '../groups/live-types';
import type { ProjectDetailResponse, ProjectRecord } from './live-types';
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

interface RemotePrincipalLike {
  id: string;
  displayName: string;
  preset?: string;
  projects?: { grants?: Record<string, ProjectGrantMode> };
}

export function ProjectSettingsDrawer(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  canManage: boolean;
  onOpenProjectRules?: (relPath: string) => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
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
  const [inboxDirDraft, setInboxDirDraft] = createSignal(untrack(() => props.detail?.manifest?.inboxDir ?? '00-Inbox'));
  const [immutableInput, setImmutableInput] = createSignal('');
  const [immutableList, setImmutableList] = createSignal<string[]>(
    untrack(() => [...(props.detail?.manifest?.immutableDirs ?? [])]),
  );
  const [extraPaths, setExtraPaths] = createSignal<string[]>(untrack(() => [...(props.project.extraReadPaths ?? [])]));
  const [savingMeta, setSavingMeta] = createSignal(false);
  const [importModalOpen, setImportModalOpen] = createSignal(false);
  const [importJsonText, setImportJsonText] = createSignal('');
  const [deleteConfirmStep, setDeleteConfirmStep] = createSignal(false);

  const memoryQuery = createHostQuery<{ content: string; sha256: string; bytes: number }>(
    'projects.memory.get',
    () => ({ projectId: props.project.id }),
    false,
  );

  const principalsQuery = createHostQuery<RemotePrincipalLike[] | { principals?: RemotePrincipalLike[] }>(
    'remote.listPrincipals',
    () => (props.canManage && !remote.isRemote() ? {} : undefined),
    false,
  );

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
        inboxDir: inboxDirDraft().trim(),
        ...(!remote.isRemote() ? { extraReadPaths: extraPaths() } : {}),
      });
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

  async function updateMemberGrant(principal: RemotePrincipalLike, mode: ProjectGrantMode) {
    try {
      const nextGrants = { ...(principal.projects?.grants ?? {}), [props.project.id]: mode };
      await invoke('remote.savePrincipal', {
        ...principal,
        projects: { ...(principal.projects ?? {}), grants: nextGrants },
      });
      principalsQuery.refresh();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }

  const principalsList = (): RemotePrincipalLike[] => {
    const raw = principalsQuery.data();
    const list = Array.isArray(raw) ? raw : (raw?.principals ?? []);
    return list.filter((p) => p.id !== 'owner');
  };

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

                <div style={{ display: 'grid', 'grid-template-columns': '1fr 1fr', gap: '8px' }}>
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
                  <div>
                    <div style={{ 'font-size': '11.5px', color: 'var(--muted)', 'margin-bottom': '4px' }}>
                      {t('desktop.projects.inboxDirLabel')}
                    </div>
                    <input
                      type="text"
                      class="project-settings-input"
                      value={inboxDirDraft()}
                      onInput={(e) => setInboxDirDraft(e.currentTarget.value)}
                      style={{ width: '100%' }}
                    />
                  </div>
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

            {/* Remote Member Project Sharing (MVP ACL) */}
            <Show when={props.canManage && !remote.isRemote() && principalsList().length > 0}>
              <div>
                <div style={{ 'font-weight': 600, 'font-size': '13.5px', 'margin-bottom': '6px' }}>
                  {t('desktop.projects.sharingTitle')}
                </div>
                <div style={{ display: 'flex', 'flex-direction': 'column', gap: '6px' }}>
                  <For each={principalsList()}>
                    {(principal) => {
                      const currentGrant = () => principal.projects?.grants?.[props.project.id] ?? 'none';
                      return (
                        <div
                          class="project-l2-card"
                          style={{
                            display: 'flex',
                            'justify-content': 'space-between',
                            'align-items': 'center',
                            padding: '8px 12px',
                          }}
                        >
                          <span style={{ 'font-size': '13px', 'font-weight': 500 }}>{principal.displayName}</span>
                          <SelectMenu
                            value={currentGrant()}
                            options={[
                              { value: 'none', label: t('desktop.projects.grantNone') },
                              { value: 'view_only', label: t('desktop.projects.grantViewOnly') },
                              { value: 'collaborate', label: t('desktop.projects.grantCollaborate') },
                            ]}
                            onChange={(val) => void updateMemberGrant(principal, val as ProjectGrantMode)}
                            variant="compact"
                            ariaLabel={principal.displayName}
                          />
                        </div>
                      );
                    }}
                  </For>
                </div>
              </div>
            </Show>

            {/* Single-Writer Shared Memory & Config Snapshot */}
            <div>
              <div
                style={{
                  display: 'flex',
                  'justify-content': 'space-between',
                  'align-items': 'center',
                  'margin-bottom': '6px',
                }}
              >
                <strong style={{ 'font-size': '13.5px' }}>{t('desktop.projects.settingsMemory')}</strong>
                <span class="project-conv-meta" style={{ 'font-variant-numeric': 'tabular-nums' }}>
                  {memoryBytes()} / 6144 B
                </span>
              </div>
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
              <textarea
                class="project-editor-textarea"
                style={{ 'min-height': '140px' }}
                value={memoryDraft()}
                readonly={!props.canManage}
                onInput={(e) => {
                  setMemoryDirty(true);
                  setMemoryDraft(e.currentTarget.value);
                }}
              />
              <Show when={props.canManage}>
                <div style={{ display: 'flex', 'justify-content': 'space-between', 'margin-top': '10px', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '6px' }}>
                    <button type="button" class="project-ghost-btn" onClick={() => void exportSnapshot()}>
                      <Icon name="copy" size="xs" />
                      <span>{t('desktop.projects.settingsExportBundle')}</span>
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
                    {savingMem() ? t('desktop.projects.saving') : t('desktop.projects.saveFile')}
                  </button>
                </div>
              </Show>
            </div>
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
