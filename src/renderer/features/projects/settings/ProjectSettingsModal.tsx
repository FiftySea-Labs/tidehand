import { Portal } from '@solidjs/web';
import { createMemo, createSignal, For, Match, onCleanup, Show, Switch } from 'solid-js';
import type { ProjectMemoryProposalRecord } from '../../../../shared/projects';
import { createHostQuery } from '../../../app/host';
import { useRemoteContext } from '../../../app/remote-context';
import { usePreferences } from '../../../i18n/preferences';
import { Action, Modal } from '../../../ui/components';
import { Icon, type IconName } from '../../../ui/icons';
import { isReducedMotion } from '../../../ui/motion/reduced-motion';
import { createKeyedEffect } from '../../../ui/reactivity';
import type { Bot } from '../../bots/live-types';
import type { Flow } from '../../flows/live-types';
import type { GroupChat } from '../../groups/live-types';
import type { ProjectDetailResponse, ProjectRecord } from '../live-types';
import { resolveProjectIcon, resolveProjectTone } from '../project-identity';
import { ProjectIdentityBadge } from '../ProjectIdentityBadge';
import { resolveProjectSettingsAccess, type ProjectSettingsSectionId } from './project-settings-access';
import { ProjectSettingsDirtyBar } from './ProjectSettingsDirtyBar';
import { ProjectAccessSection } from './sections/ProjectAccessSection';
import { ProjectGeneralSection } from './sections/ProjectGeneralSection';
import { ProjectMaintenanceSection } from './sections/ProjectMaintenanceSection';
import { ProjectMembersSection } from './sections/ProjectMembersSection';
import { ProjectMemorySection } from './sections/ProjectMemorySection';
import { ProjectWorkflowSection } from './sections/ProjectWorkflowSection';
import './project-settings.css';

export interface DirtySectionState {
  dirty: boolean;
  saving: boolean;
  disabled?: boolean;
  saveLabel?: string;
  onSave: () => Promise<void> | void;
  onDiscard: () => void;
}

const SECTION_META: Record<
  ProjectSettingsSectionId,
  {
    icon: IconName;
    labelKey:
      | 'desktop.projects.settingsNavGeneral'
      | 'desktop.projects.settingsNavMembers'
      | 'desktop.projects.settingsNavMemory'
      | 'desktop.projects.settingsNavWorkflow'
      | 'desktop.projects.settingsNavAccess'
      | 'desktop.projects.settingsNavAdvanced';
  }
> = {
  general: { icon: 'sliders', labelKey: 'desktop.projects.settingsNavGeneral' },
  members: { icon: 'users', labelKey: 'desktop.projects.settingsNavMembers' },
  memory: { icon: 'library', labelKey: 'desktop.projects.settingsNavMemory' },
  workflow: { icon: 'layers', labelKey: 'desktop.projects.settingsNavWorkflow' },
  access: { icon: 'shield', labelKey: 'desktop.projects.settingsNavAccess' },
  advanced: { icon: 'database', labelKey: 'desktop.projects.settingsNavAdvanced' },
};

export function ProjectSettingsModal(props: {
  project: ProjectRecord;
  detail?: ProjectDetailResponse;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  flows: readonly Flow[];
  canManage: boolean;
  initialSection?: ProjectSettingsSectionId;
  onOpenProjectRules?: (relPath: string) => void;
  onOpenAutomations?: () => void;
  onClose: () => void;
}) {
  const { t } = usePreferences();
  const remote = useRemoteContext();
  const [section, setSection] = createSignal<ProjectSettingsSectionId>(props.initialSection ?? 'general');
  const [dirtyState, setDirtyState] = createSignal<DirtySectionState | null>(null);
  const [pendingAction, setPendingAction] = createSignal<(() => void) | null>(null);
  const [closing, setClosing] = createSignal(false);
  let closeTimer: ReturnType<typeof setTimeout> | undefined;

  function clearCloseTimer() {
    if (closeTimer !== undefined) {
      clearTimeout(closeTimer);
      closeTimer = undefined;
    }
  }

  function finishAnimatedClose() {
    clearCloseTimer();
    props.onClose();
  }

  function triggerAnimatedClose() {
    if (closing()) return;
    const isJsdom = typeof navigator !== 'undefined' && /\bjsdom\b/i.test(navigator.userAgent || '');
    if (isReducedMotion() || isJsdom) {
      props.onClose();
      return;
    }
    setClosing(true);
    closeTimer = setTimeout(finishAnimatedClose, 180);
  }

  onCleanup(clearCloseTimer);

  const access = createMemo(() => {
    const hostAcl = remote.activeHost()?.effectiveAcl;
    return resolveProjectSettingsAccess({
      isRemote: remote.isRemote(),
      activeHostIsOwner: hostAcl?.isOwner,
      canManageProp: props.canManage,
      grantMode:
        hostAcl?.projectModes !== undefined
          ? (hostAcl.projectModes[props.project.id] ?? 'none')
          : props.detail?.remoteGrantMode,
    });
  });

  const proposalsQuery = createHostQuery<{ proposals: ProjectMemoryProposalRecord[] }>(
    'projects.memory.proposals.list',
    () => (access().canEditMemory ? { projectId: props.project.id, status: 'pending', limit: 30 } : undefined),
    true,
  );
  const pendingProposalCount = createMemo(() => proposalsQuery.data()?.proposals?.length ?? 0);

  const boundMemberCount = createMemo(() => {
    const bots = new Set([props.project.leadBotId, ...(props.project.memberBotIds ?? [])]).size;
    const groups = (props.project.groupChatIds ?? []).length;
    const flows = (props.project.flowIds ?? []).length;
    return bots + groups + flows;
  });

  const leadBotObj = createMemo(() => props.bots.find((b) => b.id === props.project.leadBotId));
  const activeSection = createMemo<ProjectSettingsSectionId>(() => {
    const cur = section();
    return access().visibleSections.includes(cur) ? cur : 'general';
  });

  function guardDirtyThen(action: () => void) {
    const curDirty = dirtyState();
    if (curDirty?.dirty) {
      setPendingAction(() => action);
      return;
    }
    action();
  }

  function confirmDiscardAndRun() {
    const act = pendingAction();
    setPendingAction(null);
    dirtyState()?.onDiscard();
    setDirtyState(null);
    act?.();
  }

  function handleSwitchSection(next: ProjectSettingsSectionId) {
    if (next === activeSection()) return;
    guardDirtyThen(() => {
      setDirtyState(null);
      setSection(next);
    });
  }

  function handleRequestClose() {
    guardDirtyThen(() => triggerAnimatedClose());
  }

  createKeyedEffect(
    () => props.project.id,
    () => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          if (e.defaultPrevented) return;
          const openOverlay = document.querySelector(
            'dialog[open], .modal-backdrop, .anchored-menu-portal, .select-menu-portal, [role="listbox"], [role="menu"]',
          );
          if (openOverlay) return;
          e.preventDefault();
          handleRequestClose();
          return;
        }
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          const curDirty = dirtyState();
          if (curDirty?.dirty && !curDirty.saving && !curDirty.disabled) {
            e.preventDefault();
            void curDirty.onSave();
          }
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    },
    { skipInitial: false },
  );

  const roleLabel = () => {
    const r = access().role;
    if (r === 'owner') {
      return access().isLocalHost
        ? t('desktop.projects.settingsRoleLocalOwner')
        : t('desktop.projects.settingsRoleRemoteOwner');
    }
    if (r === 'manager') return t('desktop.projects.settingsRoleManager');
    return t('desktop.projects.settingsRoleReadOnly');
  };

  return (
    <Portal>
      <div
        class="ps-backdrop"
        data-state={closing() ? 'exiting' : 'open'}
        onAnimationEnd={(e) => {
          if (closing() && e.target === e.currentTarget) finishAnimatedClose();
        }}
        onPointerDown={handleRequestClose}
      >
        <div
          class="ps-modal"
          role="dialog"
          aria-modal="true"
          aria-label={
            access().role === 'member_readonly'
              ? t('desktop.projects.settingsInfoTitle')
              : t('desktop.projects.settingsTitle')
          }
          onPointerDown={(e) => e.stopPropagation()}
        >
          <aside class="ps-nav-rail" aria-label={t('desktop.projects.settingsTitle')}>
            <div class="ps-nav-project">
              <ProjectIdentityBadge
                projectId={props.project.id}
                icon={resolveProjectIcon(props.project.icon, props.project.templateId)}
                color={resolveProjectTone(props.project.color, props.project.id)}
                templateId={props.project.templateId}
                leadBot={leadBotObj()}
                showLeadAvatar
                size="sm"
              />
              <div class="ps-nav-project-meta">
                <span class="ps-nav-project-name">{props.project.name}</span>
                <span class="ps-nav-project-folder">{props.detail?.folderLabel ?? props.project.name}</span>
              </div>
            </div>

            <nav class="ps-nav-list">
              <For each={access().visibleSections}>
                {(id) => {
                  const meta = SECTION_META[id];
                  const active = () => activeSection() === id;
                  return (
                    <button
                      type="button"
                      class={['ps-nav-item', { 'is-active': active() }]}
                      aria-current={active() ? 'page' : undefined}
                      onClick={() => handleSwitchSection(id)}
                    >
                      <Icon name={meta.icon} size="sm" />
                      <span class="ps-nav-item-label">{t(meta.labelKey)}</span>
                      <Show when={id === 'memory' && pendingProposalCount() > 0}>
                        <span class="ps-nav-badge">{pendingProposalCount()}</span>
                      </Show>
                      <Show when={id === 'members'}>
                        <span class="ps-nav-count">{boundMemberCount()}</span>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </nav>

            <div class="ps-nav-footer">
              <span
                class={[
                  'ps-role-dot',
                  {
                    'is-manager': access().role === 'manager',
                    'is-readonly': access().role === 'member_readonly',
                  },
                ]}
              />
              <span>{roleLabel()}</span>
            </div>
          </aside>

          <section class="ps-stage">
            <header class="ps-stage-header">
              <h2 class="ps-stage-title">{t(SECTION_META[activeSection()].labelKey)}</h2>
              <button
                type="button"
                class="icon-button"
                aria-label={t('desktop.projects.cancelEdit')}
                onClick={handleRequestClose}
              >
                <Icon name="close" size="sm" />
              </button>
            </header>

            <div class={['ps-stage-scroll', { 'has-dirty-bar': Boolean(dirtyState()?.dirty) }]}>
              <div class="ps-stage-inner">
                <Switch>
                  <Match when={activeSection() === 'general'}>
                    <div class="ps-stage-panel">
                      <ProjectGeneralSection
                        project={props.project}
                        detail={props.detail}
                        bots={props.bots}
                        access={access()}
                        onOpenProjectRules={(relPath) => {
                          guardDirtyThen(() => props.onOpenProjectRules?.(relPath));
                        }}
                        onDirtyChange={setDirtyState}
                      />
                    </div>
                  </Match>

                  <Match when={activeSection() === 'members'}>
                    <div class="ps-stage-panel">
                      <ProjectMembersSection
                        project={props.project}
                        bots={props.bots}
                        groupChats={props.groupChats}
                        flows={props.flows}
                        access={access()}
                        onOpenAutomations={props.onOpenAutomations}
                      />
                    </div>
                  </Match>

                  <Match when={activeSection() === 'memory'}>
                    <div class="ps-stage-panel">
                      <ProjectMemorySection
                        project={props.project}
                        detail={props.detail}
                        bots={props.bots}
                        access={access()}
                        onDirtyChange={setDirtyState}
                      />
                    </div>
                  </Match>

                  <Match when={activeSection() === 'workflow'}>
                    <div class="ps-stage-panel">
                      <ProjectWorkflowSection
                        project={props.project}
                        detail={props.detail}
                        access={access()}
                        onCloseSettings={triggerAnimatedClose}
                        onDirtyChange={setDirtyState}
                      />
                    </div>
                  </Match>

                  <Match when={activeSection() === 'access'}>
                    <div class="ps-stage-panel">
                      <ProjectAccessSection
                        project={props.project}
                        detail={props.detail}
                        access={access()}
                        onJumpToWorkflow={
                          access().visibleSections.includes('workflow') ? () => setSection('workflow') : undefined
                        }
                        onCloseSettings={triggerAnimatedClose}
                      />
                    </div>
                  </Match>

                  <Match when={activeSection() === 'advanced'}>
                    <div class="ps-stage-panel">
                      <ProjectMaintenanceSection
                        project={props.project}
                        access={access()}
                        onCloseSettings={triggerAnimatedClose}
                      />
                    </div>
                  </Match>
                </Switch>
              </div>
            </div>

            <ProjectSettingsDirtyBar
              visible={Boolean(dirtyState()?.dirty)}
              saving={dirtyState()?.saving}
              disabled={dirtyState()?.disabled}
              saveLabel={dirtyState()?.saveLabel}
              onDiscard={() => {
                dirtyState()?.onDiscard();
                setDirtyState(null);
              }}
              onSave={() => void dirtyState()?.onSave()}
            />
          </section>
        </div>

        <Show when={pendingAction()}>
          <Modal title={t('desktop.projects.settingsUnsavedChanges')} onClose={() => setPendingAction(null)}>
            <p class="ps-confirm-desc">{t('desktop.projects.settingsUnsavedConfirm')}</p>
            <div class="project-modal-actions">
              <Action onClick={() => setPendingAction(null)}>{t('common.action.cancel')}</Action>
              <button type="button" class="project-neutral-cta" onClick={confirmDiscardAndRun}>
                {t('desktop.projects.settingsDiscardChanges')}
              </button>
            </div>
          </Modal>
        </Show>
      </div>
    </Portal>
  );
}
