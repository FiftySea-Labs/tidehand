import { createMemo, createSignal, For, Show } from 'solid-js';
import type {
  BotGrantMode,
  GroupGrantMode,
  ProjectConversationMode,
  ProjectGrantMode,
  ProjectGrantScope,
} from '@tidehand/remote-protocol';
import { createHostQuery, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, Modal } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { SelectMenu } from '../../ui/SelectMenu';
import { toast } from '../../ui/toast';
import type { PrincipalAclPolicyView, PrincipalSavePayload } from '../settings/PrincipalAclDrawer';
import type { ProjectFileEntry, ProjectRecord } from './live-types';

interface MemberSharingDraft {
  mode: ProjectGrantMode;
  conversationMode: ProjectConversationMode;
  excludedSubdirs: string[];
  syncBaseExecutors: boolean;
}

function buildInitialDraft(
  principal: PrincipalAclPolicyView,
  projectId: string,
  missingExecutorsCount: number,
): MemberSharingDraft {
  const mode: ProjectGrantMode = principal.projects?.grants?.[projectId] ?? 'none';
  const scope = principal.projects?.scopes?.[projectId];
  return {
    mode,
    conversationMode: scope?.conversationMode === 'shared' ? 'shared' : 'isolated',
    excludedSubdirs: Array.isArray(scope?.excludedSubdirs) ? [...scope.excludedSubdirs] : [],
    syncBaseExecutors: missingExecutorsCount > 0,
  };
}

function countMissingBoundExecutors(
  principal: PrincipalAclPolicyView,
  project: ProjectRecord,
  mode: ProjectGrantMode,
): number {
  if (mode === 'none') return 0;
  const boundBots = [...new Set([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean))];
  const boundGroups = project.groupChatIds ?? [];
  let missing = 0;
  for (const botId of boundBots) {
    const grant = principal.bots.grants[botId];
    if (!grant || grant === 'none') missing += 1;
  }
  for (const groupId of boundGroups) {
    const grant = principal.groups?.grants?.[groupId];
    if (!grant || grant === 'none') missing += 1;
  }
  return missing;
}

function areArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isDraftDirty(principal: PrincipalAclPolicyView, project: ProjectRecord, draft: MemberSharingDraft): boolean {
  const currentMode: ProjectGrantMode = principal.projects?.grants?.[project.id] ?? 'none';
  const currentScope = principal.projects?.scopes?.[project.id];
  const currentConv: ProjectConversationMode = currentScope?.conversationMode === 'shared' ? 'shared' : 'isolated';
  const currentExcluded = Array.isArray(currentScope?.excludedSubdirs) ? currentScope.excludedSubdirs : [];
  if (draft.mode !== currentMode) return true;
  if (draft.mode === 'none') return false;
  if (draft.conversationMode !== currentConv) return true;
  if (!areArraysEqual(draft.excludedSubdirs, currentExcluded)) return true;
  if (draft.syncBaseExecutors && countMissingBoundExecutors(principal, project, draft.mode) > 0) return true;
  return false;
}

export function ProjectSharingSection(props: { project: ProjectRecord }) {
  const { t } = usePreferences();

  const principalsQuery = createHostQuery<PrincipalAclPolicyView[]>('remote.listPrincipals', () => ({}), false);
  const [drafts, setDrafts] = createSignal<Record<string, MemberSharingDraft>>({});
  const [savingId, setSavingId] = createSignal<string | undefined>();
  const [confirmPrivacyPrincipal, setConfirmPrivacyPrincipal] = createSignal<PrincipalAclPolicyView | undefined>();
  const [pickerPrincipalId, setPickerPrincipalId] = createSignal<string | undefined>();
  const [pickerDir, setPickerDir] = createSignal('');

  const pickerListQuery = createHostQuery<{ relDir: string; entries: ProjectFileEntry[] }>(
    'projects.files.listDir',
    () => ({ projectId: props.project.id, relDir: pickerDir() }),
    false,
  );

  const members = createMemo(() => {
    const raw = principalsQuery.data();
    return (Array.isArray(raw) ? raw : []).filter((p) => p.id !== 'owner');
  });

  function getDraft(principal: PrincipalAclPolicyView): MemberSharingDraft {
    const existing = drafts()[principal.id];
    if (existing) return existing;
    const mode: ProjectGrantMode = principal.projects?.grants?.[props.project.id] ?? 'none';
    const missing = countMissingBoundExecutors(principal, props.project, mode);
    return buildInitialDraft(principal, props.project.id, missing);
  }

  function updateDraft(principal: PrincipalAclPolicyView, updater: (prev: MemberSharingDraft) => MemberSharingDraft) {
    setDrafts((prev) => {
      const current = prev[principal.id] ?? getDraft(principal);
      return { ...prev, [principal.id]: updater(current) };
    });
  }

  function toggleExcludedPath(principal: PrincipalAclPolicyView, relPath: string) {
    const clean = relPath
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '');
    if (!clean) return;
    updateDraft(principal, (prev) => {
      const exists = prev.excludedSubdirs.some((p) => p.toLowerCase() === clean.toLowerCase());
      if (exists) {
        return {
          ...prev,
          excludedSubdirs: prev.excludedSubdirs.filter((p) => p.toLowerCase() !== clean.toLowerCase()),
        };
      }
      if (prev.excludedSubdirs.length >= 64) return prev;
      return { ...prev, excludedSubdirs: [...prev.excludedSubdirs, clean] };
    });
  }

  async function saveMemberSharing(principal: PrincipalAclPolicyView, confirmSharePrivacyIsolated = false) {
    const draft = getDraft(principal);
    setSavingId(principal.id);
    try {
      const nextProjectGrants: Record<string, ProjectGrantMode> = { ...(principal.projects?.grants ?? {}) };
      const nextProjectScopes: Record<string, ProjectGrantScope> = {};
      for (const [pid, sc] of Object.entries(principal.projects?.scopes ?? {})) {
        nextProjectScopes[pid] = {
          ...(sc.conversationMode ? { conversationMode: sc.conversationMode } : {}),
          ...(Array.isArray(sc.excludedSubdirs) ? { excludedSubdirs: [...sc.excludedSubdirs] } : {}),
        };
      }

      if (draft.mode === 'none') {
        delete nextProjectGrants[props.project.id];
        delete nextProjectScopes[props.project.id];
      } else {
        nextProjectGrants[props.project.id] = draft.mode;
        nextProjectScopes[props.project.id] = {
          conversationMode: draft.conversationMode,
          ...(draft.excludedSubdirs.length > 0 ? { excludedSubdirs: [...draft.excludedSubdirs] } : {}),
        };
      }

      const nextBotGrants: Record<string, BotGrantMode> = { ...principal.bots.grants };
      const nextGroupGrants: Record<string, GroupGrantMode> = { ...(principal.groups?.grants ?? {}) };

      if (draft.mode !== 'none' && draft.syncBaseExecutors) {
        const minBotMode: BotGrantMode = draft.mode === 'view_only' ? 'read_only' : 'chat_isolated';
        const minGroupMode: GroupGrantMode = draft.mode === 'view_only' ? 'read_only' : 'chat_isolated';
        const boundBots = [
          ...new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])].filter(Boolean)),
        ];
        for (const botId of boundBots) {
          if (!nextBotGrants[botId] || nextBotGrants[botId] === 'none') {
            nextBotGrants[botId] = minBotMode;
          }
        }
        for (const groupId of props.project.groupChatIds ?? []) {
          if (!nextGroupGrants[groupId] || nextGroupGrants[groupId] === 'none') {
            nextGroupGrants[groupId] = minGroupMode;
          }
        }
      }

      const payload: PrincipalSavePayload = {
        id: principal.id,
        expectedVersion: principal.version,
        displayName: principal.displayName,
        preset: principal.preset,
        bots: {
          grants: nextBotGrants,
          canCreateDedicatedBot: principal.bots.canCreateDedicatedBot,
          ...(principal.bots.maxDedicatedBots !== undefined
            ? { maxDedicatedBots: principal.bots.maxDedicatedBots }
            : {}),
        },
        groups: { grants: nextGroupGrants },
        flows: {
          grants: { ...principal.flows.grants },
          canToggleSchedules: principal.flows.canToggleSchedules,
          canManagePersonalSchedules: principal.flows.canManagePersonalSchedules,
          ...(principal.flows.maxPersonalSchedules !== undefined
            ? { maxPersonalSchedules: principal.flows.maxPersonalSchedules }
            : {}),
        },
        projects: {
          grants: nextProjectGrants,
          scopes: nextProjectScopes,
        },
        capabilities: { ...principal.capabilities },
        notifications: { ...principal.notifications },
        quota: principal.quota ?? null,
        ...(confirmSharePrivacyIsolated ? { confirmSharePrivacyIsolated: true } : {}),
      };

      await invoke('remote.savePrincipal', payload as unknown as Record<string, unknown>);
      setConfirmPrivacyPrincipal(undefined);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[principal.id];
        return next;
      });
      if (pickerPrincipalId() === principal.id) {
        setPickerPrincipalId(undefined);
        setPickerDir('');
      }
      principalsQuery.refresh();
      refreshHostViews();
      toast.success(t('desktop.projects.sharingSavedToast', { name: principal.displayName }));
    } catch (err) {
      if (err instanceof HostFailure && err.code === 'PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED') {
        setConfirmPrivacyPrincipal(principal);
      } else {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setSavingId(undefined);
    }
  }

  function navigatePickerUp() {
    const cur = pickerDir();
    if (!cur) return;
    const parts = cur.split('/').filter(Boolean);
    parts.pop();
    setPickerDir(parts.join('/'));
  }

  function formatPresetLabel(preset: PrincipalAclPolicyView['preset']): string {
    if (preset === 'owner') return t('desktop.nav.owner');
    if (preset === 'collaborator') return t('desktop.settingsRemote.presetCollaborator');
    if (preset === 'viewer') return t('common.state.readOnly');
    if (preset === 'custom') return t('desktop.settingsGeneral.custom');
    return t('desktop.nav.family');
  }

  return (
    <div class="project-sharing-section" data-testid="project-sharing-section">
      <div class="project-sharing-head">
        <strong style={{ 'font-size': '13.5px' }}>{t('desktop.projects.sharingTitle')}</strong>
      </div>

      <Show
        when={members().length > 0}
        fallback={<p class="project-sharing-empty">{t('desktop.projects.sharingEmpty')}</p>}
      >
        <ul class="project-sharing-list">
          <For each={members()}>
            {(principal) => {
              const draft = () => getDraft(principal);
              const shared = () => draft().mode !== 'none';
              const dirty = () => isDraftDirty(principal, props.project, draft());
              const missingExecutors = () => countMissingBoundExecutors(principal, props.project, draft().mode);
              const pickerOpen = () => pickerPrincipalId() === principal.id;

              return (
                <li class="project-sharing-row" data-testid={`project-sharing-member-${principal.id}`}>
                  <div class="project-sharing-row-top">
                    <div class="project-sharing-identity">
                      <span class="project-sharing-name">{principal.displayName}</span>
                      <span class="project-sharing-preset">{formatPresetLabel(principal.preset)}</span>
                    </div>
                    <SelectMenu
                      variant="compact"
                      align="end"
                      class="setting-select project-sharing-mode-select"
                      ariaLabel={`${principal.displayName} ${t('desktop.projects.sharingTitle')}`}
                      value={draft().mode}
                      options={[
                        { value: 'none', label: t('desktop.projects.sharingAccessNone') },
                        { value: 'view_only', label: t('desktop.projects.sharingAccessViewOnly') },
                        { value: 'collaborate', label: t('desktop.projects.sharingAccessCollaborate') },
                        ...(principal.capabilities.entityManagement?.projects === true
                          ? [{ value: 'manage', label: t('desktop.settingsRemote.projectManage') }]
                          : []),
                      ]}
                      onChange={(next) => {
                        const nextMode = next as ProjectGrantMode;
                        const nextMissing = countMissingBoundExecutors(principal, props.project, nextMode);
                        updateDraft(principal, (prev) => ({
                          ...prev,
                          mode: nextMode,
                          syncBaseExecutors: nextMode !== 'none' ? nextMissing > 0 : false,
                        }));
                        if (nextMode === 'none' && pickerOpen()) {
                          setPickerPrincipalId(undefined);
                          setPickerDir('');
                        }
                      }}
                    />
                  </div>

                  {/* Smooth 0fr <-> 1fr expansion for per-member sharing details */}
                  <div class={['project-sharing-expand', { 'is-open': shared() }]}>
                    <div class="project-sharing-expand-inner">
                      <div class="project-sharing-rail">
                        <div class="project-sharing-subrow">
                          <span class="project-sharing-sublabel">
                            {t('desktop.projects.sharingConversationsLabel')}
                          </span>
                          <SelectMenu
                            variant="compact"
                            align="end"
                            class="setting-select project-sharing-conv-select"
                            ariaLabel={`${principal.displayName} ${t('desktop.projects.sharingConversationsLabel')}`}
                            value={draft().conversationMode}
                            options={[
                              { value: 'isolated', label: t('desktop.projects.sharingConvIsolated') },
                              { value: 'shared', label: t('desktop.projects.sharingConvShared') },
                            ]}
                            onChange={(next) =>
                              updateDraft(principal, (prev) => ({
                                ...prev,
                                conversationMode: next as ProjectConversationMode,
                              }))
                            }
                          />
                        </div>

                        <div class="project-sharing-excluded-block">
                          <div class="project-sharing-subrow">
                            <span class="project-sharing-sublabel">{t('desktop.projects.sharingExcludedLabel')}</span>
                            <button
                              type="button"
                              class="project-ghost-btn"
                              onClick={() => {
                                if (pickerOpen()) {
                                  setPickerPrincipalId(undefined);
                                  setPickerDir('');
                                } else {
                                  setPickerPrincipalId(principal.id);
                                  setPickerDir('');
                                }
                              }}
                            >
                              <Icon name={pickerOpen() ? 'check' : 'plus'} size="xs" />
                              <span>
                                {pickerOpen()
                                  ? t('desktop.projects.sharingPickerDone')
                                  : t('desktop.projects.sharingPickExcluded')}
                              </span>
                            </button>
                          </div>

                          <Show
                            when={draft().excludedSubdirs.length > 0}
                            fallback={
                              <span class="project-sharing-hint">{t('desktop.projects.sharingExcludedEmpty')}</span>
                            }
                          >
                            <div class="project-sharing-chips">
                              <For each={draft().excludedSubdirs}>
                                {(relPath) => (
                                  <span class="project-sharing-chip">
                                    <span>{relPath}</span>
                                    <button
                                      type="button"
                                      class="project-sharing-chip-remove"
                                      aria-label={t('desktop.projects.sharingRemoveExcluded', { path: relPath })}
                                      onClick={() => toggleExcludedPath(principal, relPath)}
                                    >
                                      <Icon name="close" size="xs" />
                                    </button>
                                  </span>
                                )}
                              </For>
                            </div>
                          </Show>

                          <Show when={pickerOpen()}>
                            <div class="project-sharing-picker" data-testid="project-excluded-picker">
                              <div class="project-sharing-picker-bar">
                                <button
                                  type="button"
                                  class="project-ghost-btn"
                                  disabled={!pickerDir()}
                                  onClick={() => navigatePickerUp()}
                                >
                                  <Icon name="back" size="xs" />
                                  <span>{pickerDir() || t('desktop.projects.sharingPickerRoot')}</span>
                                </button>
                              </div>
                              <div class="project-sharing-picker-list">
                                <For each={pickerListQuery.data()?.entries ?? []}>
                                  {(entry) => {
                                    const selected = () =>
                                      draft().excludedSubdirs.some(
                                        (p) => p.toLowerCase() === entry.relPath.toLowerCase(),
                                      );
                                    return (
                                      <div class="project-sharing-picker-item">
                                        <button
                                          type="button"
                                          class={['project-sharing-picker-toggle', { 'is-selected': selected() }]}
                                          onClick={() => toggleExcludedPath(principal, entry.relPath)}
                                        >
                                          <Icon name={entry.kind === 'dir' ? 'folder' : 'file'} size="xs" />
                                          <span class="project-sharing-picker-name">{entry.name}</span>
                                          <Show when={selected()}>
                                            <Icon name="check" size="xs" />
                                          </Show>
                                        </button>
                                        <Show when={entry.kind === 'dir'}>
                                          <button
                                            type="button"
                                            class="project-ghost-btn project-sharing-picker-open"
                                            aria-label={t('desktop.projects.sharingPickerBrowse')}
                                            onClick={() => setPickerDir(entry.relPath)}
                                          >
                                            <Icon name="next" size="xs" />
                                          </button>
                                        </Show>
                                      </div>
                                    );
                                  }}
                                </For>
                              </div>
                            </div>
                          </Show>
                        </div>

                        <Show when={missingExecutors() > 0}>
                          <label class="project-sharing-sync-row">
                            <input
                              type="checkbox"
                              checked={draft().syncBaseExecutors}
                              onChange={(e) =>
                                updateDraft(principal, (prev) => ({
                                  ...prev,
                                  syncBaseExecutors: e.currentTarget.checked,
                                }))
                              }
                            />
                            <span class="project-sharing-sync-copy">
                              <span>{t('desktop.projects.sharingSyncExecutorsLabel')}</span>
                              <small class="project-sharing-hint">
                                {t('desktop.projects.sharingSyncExecutorsHint', { count: missingExecutors() })}
                              </small>
                            </span>
                          </label>
                        </Show>
                      </div>
                    </div>
                  </div>

                  <Show when={dirty()}>
                    <div class="project-sharing-actions">
                      <button
                        type="button"
                        class="project-neutral-cta"
                        disabled={savingId() === principal.id}
                        onClick={() => void saveMemberSharing(principal)}
                      >
                        {savingId() === principal.id
                          ? t('desktop.projects.saving')
                          : t('desktop.projects.sharingApplyMember')}
                      </button>
                    </div>
                  </Show>
                </li>
              );
            }}
          </For>
        </ul>
      </Show>

      <Show when={confirmPrivacyPrincipal()}>
        {(pendingPrincipal) => (
          <Modal
            title={t('desktop.projects.privacyIsolatedShareConfirmTitle')}
            onClose={() => setConfirmPrivacyPrincipal(undefined)}
          >
            <p class="muted" style={{ margin: '0 0 14px', 'font-size': '13px', 'line-height': '1.5' }}>
              {t('desktop.projects.privacyIsolatedShareConfirmDesc', { name: props.project.name })}
            </p>
            <div class="project-modal-actions">
              <Action onClick={() => setConfirmPrivacyPrincipal(undefined)}>{t('common.action.cancel')}</Action>
              <button
                type="button"
                class="project-neutral-cta"
                disabled={savingId() === pendingPrincipal().id}
                onClick={() => void saveMemberSharing(pendingPrincipal(), true)}
              >
                {t('desktop.projects.privacyIsolatedShareConfirmAction')}
              </button>
            </div>
          </Modal>
        )}
      </Show>
    </div>
  );
}
