import { createEffect, lazy, Loading as SolidLoading, Match, Show, Switch } from 'solid-js';
import type { ObjectRef } from '../../shared/host';
import { BotPage } from '../features/bots/BotPage';
import type { Bot } from '../features/bots/live-types';
import type { Flow } from '../features/flows/live-types';
import type { BotGroup, GroupChat } from '../features/groups/live-types';
import type { ProjectListItem } from '../features/projects/live-types';
import { SubagentDrilldownDrawer } from '../shared/execution/SubagentDrilldownDrawer';
import { closeSubagentDrilldown } from '../shared/execution/subagent-drilldown-store';
import { ErrorNotice, Loading } from '../ui/live';
import { Action, Empty } from '../ui/components';
import { usePreferences } from '../i18n/preferences';
import {
  isProjectRecentlyDeletedInSession,
  lastActiveProjectStorageKey,
  reconcileRecentlyDeletedProjects,
} from '../features/projects/project-reading';
import { registerRoutePreloader, go, type SettingsPage } from './navigation';
import { parseSessionsRoute } from '../features/sessions/sessions-routing';
import { Icon } from '../ui/icons';
import { useRemoteContext } from './remote-context';
import type { WorkspacePanel } from './workspace/WorkspaceLayout';

const FirstVisit = lazy(() => import('../features/onboarding/FirstVisit'), { export: 'FirstVisit' });
const DesktopBotCatalog = lazy(() => import('../features/bots/BotEditor'), { export: 'DesktopBotCatalog' });
const GroupChatPage = lazy(() => import('../features/groups/GroupChatPage'), { export: 'GroupChatPage' });
const DesktopAttention = lazy(() => import('../features/operations/DesktopAttention'), { export: 'DesktopAttention' });
const DesktopRuns = lazy(() => import('../features/operations/DesktopRuns'), { export: 'DesktopRuns' });
const DesktopSchedules = lazy(() => import('../features/operations/DesktopSchedules'), { export: 'DesktopSchedules' });
const DesktopLibrary = lazy(() => import('../features/library/DesktopLibrary'), { export: 'DesktopLibrary' });
const WorkspaceLaunchpad = lazy(() => import('../features/onboarding/WorkspaceLaunchpad'), {
  export: 'WorkspaceLaunchpad',
});
const Settings = lazy(() => import('../features/settings/Settings'), { export: 'Settings' });
const FlowPage = lazy(() => import('../features/flows/FlowPage'), { export: 'FlowPage' });
const DesktopFlowCatalog = lazy(() => import('../features/flows/FlowPage'), { export: 'DesktopFlowCatalog' });
const ProjectPage = lazy(() => import('../features/projects/ProjectPage'), { export: 'ProjectPage' });

registerRoutePreloader((rawPath) => {
  const normalized = rawPath.replace(/^#\/?/, '').split('?')[0] ?? '';
  const [section, id] = normalized.split('/').filter(Boolean);
  switch (section) {
    case 'inbox':
    case 'attention':
      return DesktopAttention.preload();
    case 'flows':
      return id ? FlowPage.preload() : DesktopFlowCatalog.preload();
    case 'projects':
      return ProjectPage.preload();
    case 'settings':
      return Settings.preload();
    case 'runs':
      return DesktopRuns.preload();
    case 'schedules':
      return DesktopSchedules.preload();
    case 'library':
      return DesktopLibrary.preload();
    case 'sessions':
      return GroupChatPage.preload();
    case 'groups':
      return GroupChatPage.preload();
    case 'bots':
      return id ? undefined : DesktopBotCatalog.preload();
    default:
      return undefined;
  }
});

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
  projectsQuery?: { loading: () => boolean; error: () => unknown; refresh: () => void };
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
  onZenModeChange?: (zen: boolean) => void;
  onNew: (
    kind: 'newGuided' | 'newProject' | 'newBot' | 'newGroupChat' | 'newGroup' | 'newFlow' | 'newSchedule',
  ) => void;
  onConnectRemoteHost?: () => void;
  onCloseInbox?: () => void;
  remoteActive?: boolean;
  canManage?: boolean;
  setting: SettingsPage;
}) {
  const sessionsRoute = () => parseSessionsRoute(props.parts);
  const sessionsProject = () => {
    const route = sessionsRoute();
    if (route.kind === 'empty' || !route.projectId) return undefined;
    return props.projects.find((value) => value.id === route.projectId);
  };
  const sessionsProjectLocked = () => Boolean(sessionsProject()?.secondaryLock || sessionsProject()?.privacyIsolated);
  createEffect(
    () => ({ locked: sessionsProjectLocked(), projId: sessionsProject()?.id }),
    ({ locked, projId }) => {
      if (locked && projId) {
        go(`projects/${encodeURIComponent(projId)}`);
      }
    },
  );
  const bot = () => {
    if (props.page === 'sessions') {
      if (sessionsProjectLocked()) return undefined;
      const route = sessionsRoute();
      return route.kind === 'bot' ? props.bots.find((value) => value.id === route.botId) : undefined;
    }
    return props.page === 'home'
      ? props.bots.find((value) => !value.archived)
      : props.page === 'bots'
        ? props.bots.find((value) => value.id === props.parts[1])
        : undefined;
  };
  const activeBotSessionId = () => {
    if (props.page === 'sessions') {
      const route = sessionsRoute();
      return route.kind === 'bot' ? route.sessionId : undefined;
    }
    return props.parts[2];
  };
  const groupChat = () => {
    if (props.page === 'sessions') {
      if (sessionsProjectLocked()) return undefined;
      const route = sessionsRoute();
      return route.kind === 'group' ? props.groupChats.find((value) => value.id === route.groupId) : undefined;
    }
    return props.page === 'groups' ? props.groupChats.find((value) => value.id === props.parts[1]) : undefined;
  };
  const activeGroupSessionId = () => {
    if (props.page === 'sessions') {
      const route = sessionsRoute();
      return route.kind === 'group' ? route.sessionId : undefined;
    }
    return props.parts[2];
  };
  const flow = () => (props.page === 'flows' ? props.flows.find((value) => value.id === props.parts[1]) : undefined);
  const project = () =>
    props.page === 'projects' ? props.projects.find((value) => value.id === props.parts[1]) : undefined;
  const owner = (): ObjectRef | undefined => {
    const [, , kind, id] = props.parts;
    return (kind === 'bot' || kind === 'flow') && id ? { kind, id } : undefined;
  };
  const remote = useRemoteContext();
  const { t } = usePreferences();
  const lastActiveStorageKey = () => lastActiveProjectStorageKey(remote.activeHost());

  createEffect(
    () => ({
      activeId: project()?.id,
      loading: Boolean(props.projectsQuery?.loading()),
      storageKey: lastActiveStorageKey(),
      liveIds: new Set(props.projects.map((p) => p.id)),
    }),
    ({ activeId, loading, storageKey, liveIds }) => {
      if (!loading) reconcileRecentlyDeletedProjects(liveIds);
      if (!activeId || loading || isProjectRecentlyDeletedInSession(activeId)) return;
      try {
        window.localStorage.setItem(storageKey, activeId);
      } catch {
        // Ignore storage errors.
      }
    },
  );

  createEffect(
    () => ({
      isBareProjectsRoute: props.page === 'projects' && !props.parts[1],
      loading: Boolean(props.projectsQuery?.loading()),
      hasError: Boolean(props.projectsQuery?.error()),
      list: props.projects,
      storageKey: lastActiveStorageKey(),
      offlineRestricted: Boolean(
        remote.activeHost() &&
          remote.activeHost()?.connectionState.kind !== 'online' &&
          !remote.activeHost()?.effectiveAcl?.isOwner,
      ),
    }),
    ({ isBareProjectsRoute, loading, hasError, list, storageKey, offlineRestricted }) => {
      if (!isBareProjectsRoute || loading || hasError || offlineRestricted) return;
      const activeProjects = list.filter((item) => !item.archived && !isProjectRecentlyDeletedInSession(item.id));
      let savedId: string | null = null;
      try {
        savedId = window.localStorage.getItem(storageKey);
      } catch {
        savedId = null;
      }
      const matchedSaved = savedId ? activeProjects.find((item) => item.id === savedId) : undefined;
      if (savedId && !matchedSaved) {
        try {
          window.localStorage.removeItem(storageKey);
        } catch {
          // Ignore storage errors.
        }
      }
      const target = matchedSaved ?? activeProjects[0];
      if (target) {
        go(`projects/${encodeURIComponent(target.id)}`, { replace: true });
      }
    },
  );

  let lastDrilldownScopeKey: string | undefined;
  createEffect(
    () => `${remote.activeHost()?.hostId ?? 'local'}|${props.page}|${props.parts.join('/')}`,
    (scopeKey) => {
      if (lastDrilldownScopeKey !== undefined && lastDrilldownScopeKey !== scopeKey) {
        closeSubagentDrilldown();
      }
      lastDrilldownScopeKey = scopeKey;
    },
  );

  return (
    <>
      <Switch
        fallback={
          <main id="main-content" class="page-scroll" tabindex={-1}>
            <SolidLoading
              fallback={
                <div class="page-query">
                  <Loading active variant="rows" rows={4} />
                </div>
              }
            >
              <Switch>
                <Match when={props.page === 'bots'}>
                  <div class="page-query">
                    <Loading active={props.loadingBots} variant="rows" rows={4} avatar />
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
                    <Loading active={props.loadingFlows} variant="rows" rows={4} avatar />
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
                <Match when={props.page === 'projects'}>
                  <section class="empty-home">
                    <Loading active={!!props.projectsQuery?.loading()} variant="rows" rows={3} />
                    <ErrorNotice error={props.projectsQuery?.error()} onRetry={props.projectsQuery?.refresh} />
                    <Show when={!props.projectsQuery?.loading() && !props.projectsQuery?.error()}>
                      <Empty
                        icon="folder"
                        label={
                          props.projects.some((p) => !p.archived)
                            ? t('desktop.base.chooseProject')
                            : t('desktop.base.noProjects')
                        }
                      >
                        <Show when={props.canManage !== false}>
                          <Action primary onClick={() => props.onNew('newProject')}>
                            {t('desktop.base.newProject')}
                          </Action>
                        </Show>
                      </Empty>
                    </Show>
                  </section>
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
                  <DesktopAttention bots={props.bots} remoteActive={props.remoteActive} onClose={props.onCloseInbox} />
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
                <Match when={props.page === 'sessions'}>
                  <section class="empty-home">
                    <Empty icon="chat" label={t('desktop.sessions.pickConversation')} />
                  </section>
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
            </SolidLoading>
          </main>
        }
      >
        <Match
          when={
            remote.activeHost() &&
            remote.activeHost()?.connectionState.kind !== 'online' &&
            (props.page === 'sessions' ||
              (!remote.activeHost()?.effectiveAcl?.isOwner &&
                ['home', 'bots', 'groups', 'projects'].includes(props.page)))
          }
        >
          <main class="empty-home" id="main-content" tabindex={-1}>
            <Empty
              icon="chat"
              label={t(
                remote.activeHost()?.effectiveAcl?.isOwner
                  ? 'desktop.sessions.pickConversation'
                  : props.page === 'sessions'
                    ? 'desktop.base.sessions'
                    : 'desktop.sessions.cacheConnect',
              )}
            />
          </main>
        </Match>
        <Match when={project()?.id} keyed>
          {(id) => (
            <SolidLoading
              fallback={
                <section class="empty-home">
                  <Loading active />
                </section>
              }
            >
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
                onZenModeChange={props.onZenModeChange}
              />
            </SolidLoading>
          )}
        </Match>
        <Match when={props.page === 'home' && props.parts[1] === 'saved-task' && !remote.isRemote()}>
          <main id="main-content" class="page-scroll" tabindex={-1}>
            <SolidLoading fallback={<Loading active />}>
              <FirstVisit
                resumeSaved
                onNew={props.onNew}
                onConnectHost={props.onConnectRemoteHost}
                onFinish={props.onFinishIntro}
              />
            </SolidLoading>
          </main>
        </Match>
        <Match when={bot()}>
          {(activeBot) => (
            <div class="sessions-focused-stage">
              <Show when={sessionsProject()}>
                {(proj) => (
                  <div class="sessions-project-context-bar">
                    <button
                      type="button"
                      class="sessions-project-context-pill"
                      data-testid="sessions-open-in-project"
                      onClick={() => {
                        const sid = activeBotSessionId();
                        go(
                          sid
                            ? `projects/${encodeURIComponent(proj().id)}?sessionId=${encodeURIComponent(sid)}`
                            : `projects/${encodeURIComponent(proj().id)}`,
                        );
                      }}
                    >
                      <Icon name="folder" size="xs" />
                      <span>{proj().name}</span>
                      <span class="sessions-project-context-sep" aria-hidden="true">
                        ·
                      </span>
                      <span class="sessions-project-context-link">
                        {t('desktop.sessions.openInProject')}
                        <Icon name="arrowUpRight" size="xs" />
                      </span>
                    </button>
                  </div>
                )}
              </Show>
              <div class="sessions-focused-stage-body">
                <BotPage
                  bot={activeBot()}
                  sessionId={activeBotSessionId()}
                  allBots={props.bots}
                  botGroups={props.botGroups}
                  projects={props.projects}
                  panel={props.panel}
                />
              </div>
            </div>
          )}
        </Match>
        <Match when={groupChat()?.id} keyed>
          {(id) => (
            <SolidLoading
              fallback={
                <section class="empty-home">
                  <Loading active />
                </section>
              }
            >
              <div class="sessions-focused-stage">
                <Show when={sessionsProject()}>
                  {(proj) => (
                    <div class="sessions-project-context-bar">
                      <button
                        type="button"
                        class="sessions-project-context-pill"
                        data-testid="sessions-open-in-project"
                        onClick={() => {
                          const sid = activeGroupSessionId();
                          go(
                            sid
                              ? `projects/${encodeURIComponent(proj().id)}?sessionId=${encodeURIComponent(sid)}`
                              : `projects/${encodeURIComponent(proj().id)}`,
                          );
                        }}
                      >
                        <Icon name="folder" size="xs" />
                        <span>{proj().name}</span>
                        <span class="sessions-project-context-sep" aria-hidden="true">
                          ·
                        </span>
                        <span class="sessions-project-context-link">
                          {t('desktop.sessions.openInProject')}
                          <Icon name="arrowUpRight" size="xs" />
                        </span>
                      </button>
                    </div>
                  )}
                </Show>
                <div class="sessions-focused-stage-body">
                  <GroupChatPage
                    groupChat={props.groupChats.find((value) => value.id === id)!}
                    sessionId={activeGroupSessionId()}
                    allBots={props.bots}
                    botGroups={props.botGroups}
                    projects={props.projects}
                    canManage={props.canManage !== false}
                    panel={props.panel}
                  />
                </div>
              </div>
            </SolidLoading>
          )}
        </Match>
        <Match when={props.page === 'runs'}>
          <main id="main-content" class="runs-shell-main" tabindex={-1}>
            <SolidLoading
              fallback={
                <div class="page-query">
                  <Loading active />
                </div>
              }
            >
              <DesktopRuns runId={props.parts[1]} bots={props.bots} flows={props.flows} />
            </SolidLoading>
          </main>
        </Match>
        <Match when={flow()?.id} keyed>
          {(id) => (
            <SolidLoading
              fallback={
                <section class="empty-home">
                  <Loading active />
                </section>
              }
            >
              <FlowPage
                flow={props.flows.find((value) => value.id === id)!}
                panel={props.panel}
                remoteActive={props.remoteActive}
                runId={props.parts[2] === 'runs' ? props.parts[3] : undefined}
                reuseRunId={props.parts[2] === 'reuse' ? props.parts[3] : undefined}
              />
            </SolidLoading>
          )}
        </Match>
        <Match when={props.page === 'library'}>
          <main id="main-content" class="library-page-host" tabindex={-1}>
            <SolidLoading
              fallback={
                <div class="page-query">
                  <Loading active />
                </div>
              }
            >
              <DesktopLibrary itemId={props.parts[1]} bots={props.bots} />
            </SolidLoading>
          </main>
        </Match>
      </Switch>
      <SubagentDrilldownDrawer />
    </>
  );
}
