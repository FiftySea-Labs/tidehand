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
import { Settings } from '../features/settings/Settings';
import { DesktopFlowCatalog, FlowPage } from '../features/flows/FlowPage';
import type { Flow } from '../features/flows/live-types';
import { usePreferences } from '../i18n/preferences';
import { Action, Empty } from '../ui/components';
import { ErrorNotice, Loading } from '../ui/live';
import { href, type SettingsPage } from './navigation';
import type { WorkspacePanel } from './workspace/WorkspaceLayout';

export function DesktopContent(props: {
  page: string;
  parts: string[];
  bots: Bot[];
  groupChats: GroupChat[];
  botGroups: BotGroup[];
  flows: Flow[];
  loadingBots: boolean;
  loadingFlows: boolean;
  botsError?: unknown;
  flowsError?: unknown;
  refreshBots: () => void;
  refreshFlows: () => void;
  panel: WorkspacePanel;
  onNew: (kind: 'newBot' | 'newGroupChat' | 'newGroup' | 'newFlow' | 'newSchedule') => void;
  onConnectRemoteHost?: () => void;
  onCloseInbox?: () => void;
  remoteActive?: boolean;
  canManage?: boolean;
  setting: SettingsPage;
}) {
  const { t } = usePreferences();
  const bot = () =>
    props.page === 'home'
      ? props.bots.find((value) => !value.archived)
      : props.page === 'bots'
        ? props.bots.find((value) => value.id === props.parts[1])
        : undefined;
  const groupChat = () =>
    props.page === 'groups' ? props.groupChats.find((value) => value.id === props.parts[1]) : undefined;
  const flow = () => (props.page === 'flows' ? props.flows.find((value) => value.id === props.parts[1]) : undefined);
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
            <Match when={true}>
              <section class="empty-home">
                <Loading active={props.loadingBots} />
                <ErrorNotice error={props.botsError} onRetry={props.refreshBots} />
                <Show when={!props.loadingBots}>
                  <Empty icon="chat" label={t('desktop.base.noBots')}>
                    <div class="actions">
                      <Show when={!props.remoteActive}>
                        <Action icon="plus" primary onClick={() => props.onNew('newBot')}>
                          {t('desktop.base.newBot')}
                        </Action>
                        <Action onClick={() => props.onNew('newFlow')}>{t('desktop.base.newFlow')}</Action>
                        <a class="action" href={href('settings/models')}>
                          {t('desktop.base.models')}
                        </a>
                        <Show when={props.onConnectRemoteHost}>
                          <Action icon="monitor" onClick={() => props.onConnectRemoteHost?.()}>
                            {t('desktop.nav.connectToAnExistingTidehand')}
                          </Action>
                        </Show>
                      </Show>
                    </div>
                  </Empty>
                </Show>
              </section>
            </Match>
          </Switch>
        </main>
      }
    >
      <Match when={bot()?.id} keyed>
        {(id) => (
          <BotPage bot={props.bots.find((value) => value.id === id)!} sessionId={props.parts[2]} panel={props.panel} />
        )}
      </Match>
      <Match when={groupChat()?.id} keyed>
        {(id) => (
          <GroupChatPage
            groupChat={props.groupChats.find((value) => value.id === id)!}
            sessionId={props.parts[2]}
            allBots={props.bots}
            botGroups={props.botGroups}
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
