import { FirstVisit } from '../features/onboarding/FirstVisit';
import { Match, Show, Switch } from 'solid-js';
import type { ObjectRef } from '../../shared/host';
import { BotPage } from '../features/bots/BotPage';
import { DesktopBotCatalog } from '../features/bots/BotEditor';
import type { Bot } from '../features/bots/live-types';
import { GroupChatPage } from '../features/groups/GroupChatPage';
import type { BotGroup, GroupChat } from '../features/groups/live-types';
import { DesktopAttention } from '../features/operations/DesktopAttention';
import { DesktopRuns } from '../features/operations/DesktopRuns';
import { DesktopSchedules } from '../features/operations/DesktopSchedules';
import { DesktopLibrary } from '../features/library/DesktopLibrary';
import { WorkspaceLaunchpad } from '../features/onboarding/WorkspaceLaunchpad';
import { Settings } from '../features/settings/Settings';
import { DesktopFlowCatalog, FlowPage } from '../features/flows/FlowPage';
import type { Flow } from '../features/flows/live-types';
import type { ProjectListItem } from '../features/projects/live-types';
import { ProjectPage } from '../features/projects/ProjectPage';
import { ErrorNotice, Loading } from '../ui/live';
import type { SettingsPage } from './navigation';
import type { WorkspacePanel } from './workspace/WorkspaceLayout';

export function DesktopContent(props: {
  firstVisit?: boolean;
  firstVisitPending?: boolean;
  onFinishIntro?: () => void;
  page: string;
  parts: string[];
  bots: Bot[];
  groupChats: GroupChat[];
  botGroups: BotGroup[];
  flows: Flow[];
  projects: ProjectListItem[];
  loadingBots: boolean;
  loadingFlows: boolean;
  botsError?: unknown;
  flowsError?: unknown;
  refreshBots: () => void;
  refreshFlows: () => void;
  panel: WorkspacePanel;
  isGlobalSidebarCollapsed?: boolean;
  setGlobalSidebarCollapsed?: (collapsed: boolean) => void;
  onCollapseGlobalSidebar?: () => void;
  onNew: (
    kind: 'newGuided' | 'newProject' | 'newBot' | 'newGroupChat' | 'newGroup' | 'newFlow' | 'newSchedule',
  ) => void;
  onConnectRemoteHost?: () => void;
  onCloseInbox?: () => void;
  remoteActive?: boolean;
  canManage?: boolean;
  setting: SettingsPage;
}) {
  const bot = () =>
    props.page === 'home'
      ? props.bots.find((value) => !value.archived)
      : props.page === 'bots'
        ? props.bots.find((value) => value.id === props.parts[1])
        : undefined;
  const groupChat = () =>
    props.page === 'groups' ? props.groupChats.find((value) => value.id === props.parts[1]) : undefined;
  const flow = () => (props.page === 'flows' ? props.flows.find((value) => value.id === props.parts[1]) : undefined);
  const project = () =>
    props.page === 'projects' ? props.projects.find((value) => value.id === props.parts[1]) : undefined;
  const owner = (): ObjectRef | undefined => {
    const [, , kind, id] = props.parts;
    return (kind === 'bot' || kind === 'flow') && id ? { kind, id } : undefined;
  };
  return (
    <Switch
      fallback={
        <main id="main-content" class="page-scroll" tabindex={-1}>
          <Switch>
            <Match when={props.page === 'bots'}>
              <div class="page-query">
                <Loading active={props.loadingBots} />
                <ErrorNotice error={props.botsError} onRetry={props.refreshBots} />
              </div>
              <Show when={!props.loadingBots}>
                <DesktopBotCatalog
                  bots={props.bots}
                  groupChats={props.groupChats}
                  canManage={props.canManage}
                  onNew={() => props.onNew('newBot')}
                  initial={props.parts[1] === 'archived' ? 'archived' : 'active'}
                />
              </Show>
            </Match>
            <Match when={props.page === 'flows'}>
              <div class="page-query">
                <Loading active={props.loadingFlows} />
                <ErrorNotice error={props.flowsError} onRetry={props.refreshFlows} />
              </div>
              <Show when={!props.loadingFlows}>
                <DesktopFlowCatalog
                  flows={props.flows}
                  onNew={() => props.onNew('newFlow')}
                  initial={props.parts[1] === 'archived' ? 'archived' : 'active'}
                />
              </Show>
            </Match>
            <Match when={props.page === 'schedules'}>
              <DesktopSchedules
                id={props.parts[1]}
                newOwner={owner()}
                weekly={props.parts[4] === 'weekly'}
                bots={props.bots}
                flows={props.flows}
                onNew={() => props.onNew('newSchedule')}
              />
            </Match>
            <Match when={props.page === 'inbox'}>
              <DesktopAttention remoteActive={props.remoteActive} onClose={props.onCloseInbox} />
            </Match>
            <Match when={props.page === 'settings'}>
              <Settings
                page={props.setting}
                subTab={props.parts[2]}
                botId={props.parts[2] === 'routes' && props.parts[3] !== 'route' ? props.parts[3] : undefined}
                routeId={props.parts[3] === 'route' ? props.parts[4] : undefined}
                desktop
              />
            </Match>
            <Match when={props.firstVisit}>
              <FirstVisit
                onNew={props.onNew}
                onConnectHost={props.onConnectRemoteHost}
                onFinish={props.onFinishIntro}
              />
            </Match>
            <Match when={props.firstVisitPending}>
              <section class="empty-home">
                <Loading active />
              </section>
            </Match>
            <Match when={true}>
              <section class="empty-home">
                <Loading active={props.loadingBots} />
                <ErrorNotice error={props.botsError} onRetry={props.refreshBots} />
                <Show when={!props.loadingBots}>
                  <WorkspaceLaunchpad
                    desktop
                    remoteActive={props.remoteActive}
                    onNewManualBot={() => props.onNew('newBot')}
                    onNewManualFlow={() => props.onNew('newFlow')}
                    onConnectRemoteHost={props.onConnectRemoteHost}
                  />
                </Show>
              </section>
            </Match>
          </Switch>
        </main>
      }
    >
      <Match when={project()?.id} keyed>
        {(id) => (
          <ProjectPage
            project={props.projects.find((value) => value.id === id)!}
            projects={props.projects}
            bots={props.bots}
            groupChats={props.groupChats}
            flows={props.flows}
            canManage={props.canManage !== false}
            isGlobalSidebarCollapsed={props.isGlobalSidebarCollapsed}
            setGlobalSidebarCollapsed={props.setGlobalSidebarCollapsed}
            onCollapseGlobalSidebar={props.onCollapseGlobalSidebar}
          />
        )}
      </Match>
      <Match when={bot()?.id} keyed>
        {(id) => (
          <BotPage
            bot={props.bots.find((value) => value.id === id)!}
            sessionId={props.parts[2]}
            projects={props.projects}
            panel={props.panel}
          />
        )}
      </Match>
      <Match when={groupChat()?.id} keyed>
        {(id) => (
          <GroupChatPage
            groupChat={props.groupChats.find((value) => value.id === id)!}
            sessionId={props.parts[2]}
            allBots={props.bots}
            botGroups={props.botGroups}
            projects={props.projects}
            canManage={props.canManage !== false}
            panel={props.panel}
          />
        )}
      </Match>
      <Match when={props.page === 'runs'}>
        <main id="main-content" class="runs-shell-main" tabindex={-1}>
          <DesktopRuns runId={props.parts[1]} bots={props.bots} flows={props.flows} />
        </main>
      </Match>
      <Match when={flow()?.id} keyed>
        {(id) => (
          <FlowPage
            flow={props.flows.find((value) => value.id === id)!}
            panel={props.panel}
            remoteActive={props.remoteActive}
            runId={props.parts[2] === 'runs' ? props.parts[3] : undefined}
            reuseRunId={props.parts[2] === 'reuse' ? props.parts[3] : undefined}
          />
        )}
      </Match>
      <Match when={props.page === 'library'}>
        <main id="main-content" class="library-page-host" tabindex={-1}>
          <DesktopLibrary itemId={props.parts[1]} bots={props.bots} />
        </main>
      </Match>
    </Switch>
  );
}
