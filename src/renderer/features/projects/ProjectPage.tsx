import { createSignal, Match, Show, Switch, untrack } from 'solid-js';
import { createHostQuery } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { createKeyedEffect } from '../../ui/reactivity';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import type { GroupChat } from '../groups/live-types';
import type {
  ProjectActiveEntity,
  ProjectActiveSelection,
  ProjectChatMode,
  ProjectConversationSummary,
  ProjectDetailResponse,
  ProjectLeftRailTab,
  ProjectListItem,
  ProjectTopTab,
} from './live-types';
import { ProjectChatPane } from './ProjectChatPane';
import { ProjectFileStage } from './ProjectFileStage';
import { ProjectFlowsView } from './ProjectFlowsView';
import { ProjectLeftRail } from './ProjectLeftRail';
import { ProjectSchedulesView } from './ProjectSchedulesView';
import { ProjectSettingsDrawer } from './ProjectSettingsDrawer';
import './projects.css';

export function ProjectPage(props: {
  project: ProjectListItem;
  bots: readonly Bot[];
  groupChats: readonly GroupChat[];
  flows: readonly Flow[];
  canManage: boolean;
  onCollapseGlobalSidebar?: () => void;
}) {
  const { t } = usePreferences();
  const [topTab, setTopTab] = createSignal<ProjectTopTab>('home');
  const [railOpen, setRailOpen] = createSignal(true);
  const [railTab, setRailTab] = createSignal<ProjectLeftRailTab>('files');
  const [selection, setSelection] = createSignal<ProjectActiveSelection>();
  const [chatMode, setChatMode] = createSignal<ProjectChatMode>('full');
  const [activeEntity, setActiveEntity] = createSignal<ProjectActiveEntity>({
    kind: 'bot',
    id: untrack(() => props.project.leadBotId),
  });
  const [activeSessionId, setActiveSessionId] = createSignal<string>();
  const [settingsOpen, setSettingsOpen] = createSignal(false);
  const [fileRefreshTick, setFileRefreshTick] = createSignal(0);

  const detail = createHostQuery<ProjectDetailResponse>('projects.get', () => ({ projectId: props.project.id }), true);

  // Reset active state cleanly only when switching to a different project ID.
  createKeyedEffect(
    () => props.project.id,
    () => {
      setTopTab('home');
      setSelection(undefined);
      setChatMode('full');
      setActiveEntity({ kind: 'bot', id: props.project.leadBotId });
      setActiveSessionId(undefined);
      setSettingsOpen(false);
    },
  );

  const canWrite = () =>
    props.canManage || props.project.remoteGrantMode === 'collaborate' || props.project.remoteGrantMode === 'manage';

  function handleSelectEntry(next: ProjectActiveSelection | undefined) {
    setSelection(next);
    if (next) {
      // Spatial continuity: auto-collapse outer global sidebar when opening a file/folder beside chat.
      props.onCollapseGlobalSidebar?.();
      if (chatMode() === 'full') setChatMode('split');
    } else {
      setChatMode('full');
    }
  }

  function handleSelectConversation(conv: ProjectConversationSummary) {
    setActiveEntity({ kind: conv.kind, id: conv.entityId });
    setActiveSessionId(conv.sessionId);
    if (selection() && chatMode() === 'minimized') {
      setChatMode('floating');
    }
  }

  const pendingConsents = () =>
    (detail.data()?.automations ?? []).filter((a) => a.status === 'pending_consent').length ||
    (props.project.pendingConsentCount ?? 0);

  return (
    <main id="main-content" class="project-shell" tabindex={-1}>
      <header class="project-header">
        <div class="project-header-left">
          <div class="project-tabs" role="tablist">
            {(
              [
                ['home', 'desktop.projects.tabHome'],
                ['flows', 'desktop.projects.tabFlows'],
                ['schedules', 'desktop.projects.tabSchedules'],
              ] as const
            ).map(([tab, labelKey]) => (
              <button
                type="button"
                role="tab"
                aria-selected={topTab() === tab ? 'true' : 'false'}
                class={['project-tab-btn', { 'is-active': topTab() === tab }]}
                onClick={() => setTopTab(tab)}
              >
                <span>{t(labelKey)}</span>
                <Show when={tab === 'schedules' && pendingConsents() > 0}>
                  <span class="project-tab-dot" aria-hidden="true" />
                </Show>
              </button>
            ))}
          </div>
        </div>

        <div class="project-header-center">
          <div class="project-title-pill">
            <Icon name="folder" size="sm" />
            <span class="project-title-name">{props.project.name}</span>
            <Show when={props.project.folderLabel && props.project.folderLabel !== props.project.name}>
              <span class="project-title-sep">·</span>
              <span class="project-title-folder">{props.project.folderLabel}</span>
            </Show>
          </div>
        </div>

        <div class="project-header-right">
          <Show when={topTab() === 'home'}>
            <button
              type="button"
              class="icon-button"
              title={t('desktop.projects.toggleRail')}
              aria-pressed={railOpen() ? 'true' : 'false'}
              onClick={() => setRailOpen((v) => !v)}
            >
              <Icon name="sidebarLeft" size="md" />
            </button>
          </Show>
          <button
            type="button"
            class="icon-button"
            title={t('desktop.projects.settingsTitle')}
            onClick={() => setSettingsOpen(true)}
          >
            <Icon name="more" size="md" />
          </button>
        </div>
      </header>

      <div class="project-body">
        <Switch>
          <Match when={topTab() === 'home'}>
            <Show when={railOpen()}>
              <ProjectLeftRail
                project={detail.data()?.project ?? props.project}
                bots={props.bots}
                groupChats={props.groupChats}
                railTab={railTab()}
                onRailTabChange={setRailTab}
                selection={selection()}
                onSelectEntry={handleSelectEntry}
                activeSessionId={activeSessionId()}
                onSelectConversation={handleSelectConversation}
                onNewConversation={() => {
                  setActiveSessionId(undefined);
                  setSelection(undefined);
                  setChatMode('full');
                }}
                canWrite={canWrite()}
                canManage={props.canManage}
                fileRefreshTick={fileRefreshTick()}
                onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
              />
            </Show>

            <div class="project-stage">
              <Show when={selection()}>
                {(sel) => (
                  <ProjectFileStage
                    project={detail.data()?.project ?? props.project}
                    selection={sel()}
                    isFullWidth={chatMode() !== 'split'}
                    canWrite={canWrite()}
                    canManage={props.canManage}
                    onSelectEntry={handleSelectEntry}
                    onOpenConversation={handleSelectConversation}
                    onFileMutated={() => setFileRefreshTick((v) => v + 1)}
                  />
                )}
              </Show>

              <ProjectChatPane
                project={detail.data()?.project ?? props.project}
                bots={props.bots}
                groupChats={props.groupChats}
                activeEntity={activeEntity()}
                onChangeEntity={setActiveEntity}
                activeSessionId={activeSessionId()}
                onChangeSession={setActiveSessionId}
                selection={selection()}
                actions={detail.data()?.manifest?.actions ?? []}
                inboxDir={detail.data()?.manifest?.inboxDir ?? '00-Inbox'}
                onOpenTab={setTopTab}
                onFilesMutated={() => setFileRefreshTick((v) => v + 1)}
                chatMode={selection() ? chatMode() : 'full'}
                onChangeChatMode={setChatMode}
              />
            </div>
          </Match>

          <Match when={topTab() === 'flows'}>
            <ProjectFlowsView
              project={detail.data()?.project ?? props.project}
              flows={props.flows}
              canManage={props.canManage}
            />
          </Match>

          <Match when={topTab() === 'schedules'}>
            <ProjectSchedulesView project={detail.data()?.project ?? props.project} canManage={props.canManage} />
          </Match>
        </Switch>
      </div>

      <Show when={settingsOpen()}>
        <ProjectSettingsDrawer
          project={detail.data()?.project ?? props.project}
          detail={detail.data()}
          bots={props.bots}
          groupChats={props.groupChats}
          canManage={props.canManage}
          onClose={() => setSettingsOpen(false)}
        />
      </Show>
    </main>
  );
}
