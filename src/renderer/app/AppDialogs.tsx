import { createEffect, createSignal, For, lazy, Loading as SolidLoading, Match, Show, Switch } from 'solid-js';
import type { Bot } from '../features/bots/live-types';
import type { Flow, FlowGroup } from '../features/flows/live-types';
import type { BotGroup, GroupChat } from '../features/groups/live-types';
import type { RemoteClientsPublicState } from '../features/remote/remote-clients-types';
import { usePreferences } from '../i18n/preferences';
import { Modal } from '../ui/components';
import { Icon } from '../ui/icons';
import { go } from './navigation';

const BotEditor = lazy(() => import('../features/bots/BotEditor'), { export: 'BotEditor' });
const BotForm = lazy(() => import('../features/bots/BotForm'), { export: 'BotForm' });
const FlowEditor = lazy(() => import('../features/flows/FlowEditor'), { export: 'FlowEditor' });
const FlowForm = lazy(() => import('../features/flows/Flows'), { export: 'FlowForm' });
const GroupCreateForm = lazy(() => import('../features/groups/GroupCreateModal'), { export: 'GroupCreateForm' });
const GroupManageForm = lazy(() => import('../features/groups/GroupManageModal'), { export: 'GroupManageForm' });
const WorkspaceLaunchpad = lazy(() => import('../features/onboarding/WorkspaceLaunchpad'), {
  export: 'WorkspaceLaunchpad',
});
const ScheduleEditor = lazy(() => import('../features/operations/ScheduleEditor'), { export: 'ScheduleEditor' });
const ScheduleForm = lazy(() => import('../features/operations/Schedules'), { export: 'ScheduleForm' });
const ProjectCreateModal = lazy(() => import('../features/projects/ProjectCreateModal'), {
  export: 'ProjectCreateModal',
});
const ConnectRemoteHostModal = lazy(() => import('../features/remote/ConnectRemoteHostModal'), {
  export: 'ConnectRemoteHostModal',
});
const SearchDialog = lazy(() => import('./SearchDialog'), { export: 'SearchDialog' });

export type AppNewItemDialog =
  | 'newGuided'
  | 'newProject'
  | 'newBot'
  | 'newGroupChat'
  | 'newGroup'
  | 'newFlow'
  | 'newSchedule';
export type AppDialogKind = 'search' | AppNewItemDialog | 'new';

export interface AppConnectModalState {
  open: boolean;
  initialUri?: string;
  defaultStartup?: boolean;
}

export interface AppDialogsProps {
  desktop: boolean;
  examples: boolean;
  page: string;
  projectId?: string;
  canManage: boolean;
  remoteActive: boolean;
  connectModal: AppConnectModalState;
  onCloseConnectModal: () => void;
  onPairedRemoteHost: (hostId: string) => void;
  remoteClientsState: RemoteClientsPublicState | undefined;
  dialog: AppDialogKind | undefined;
  searchInitialQuery?: string;
  searchArchiveFilter?: 'active' | 'archived' | 'all';
  fromPicker: boolean;
  onSetDialog: (dialog: AppDialogKind | undefined) => void;
  onCloseDialog: () => void;
  navigationBots: Array<{ id: string; name: string; title: string }>;
  navigationFlows: Array<{ id: string; name: string; goal: string }>;
  activeGroupChats: GroupChat[];
  liveBots: Bot[];
  liveBotGroups: BotGroup[];
  liveGroupChats: GroupChat[];
  liveFlows: Flow[];
  renamingGroup: BotGroup | undefined;
  onCloseRenamingGroup: () => void;
  creatingFlowGroup: boolean;
  onCloseCreatingFlowGroup: () => void;
  renamingFlowGroup: FlowGroup | undefined;
  onCloseRenamingFlowGroup: () => void;
}

export function AppDialogs(props: AppDialogsProps) {
  const { t } = usePreferences();
  const [projectDialogTitle, setProjectDialogTitle] = createSignal<string | undefined>(undefined);
  createEffect(
    () => props.dialog,
    (current) => {
      if (current !== 'newProject') setProjectDialogTitle(undefined);
    },
  );
  const newItem = () => {
    const current = props.dialog;
    return current && current !== 'search' ? current : undefined;
  };

  return (
    <>
      <Show when={props.connectModal.open}>
        <SolidLoading>
          <ConnectRemoteHostModal
            desktop={props.desktop}
            initialUri={props.connectModal.initialUri}
            defaultStartupTarget={props.connectModal.defaultStartup}
            discoveredLanHosts={props.remoteClientsState?.discoveredLanHosts ?? []}
            pendingPairing={props.remoteClientsState?.pendingPairing}
            onPaired={props.onPairedRemoteHost}
            onClose={props.onCloseConnectModal}
          />
        </SolidLoading>
      </Show>

      <Show when={props.dialog === 'search'}>
        <SolidLoading>
          <SearchDialog
            bots={props.navigationBots}
            flows={props.navigationFlows}
            groupChats={props.activeGroupChats}
            currentPage={props.page === 'projects' && props.projectId ? 'projects/' + props.projectId : props.page}
            initialQuery={props.searchInitialQuery}
            initialArchiveFilter={props.searchArchiveFilter}
            canManage={props.canManage}
            onNew={(kind) => props.onSetDialog(kind)}
            onOpenGuidedCreate={() => props.onSetDialog('newGuided')}
            onClose={props.onCloseDialog}
          />
        </SolidLoading>
      </Show>

      <Show when={props.renamingGroup}>
        {(grp) => (
          <SolidLoading>
            <Modal title={t('desktop.nav.renameGroup')} onClose={props.onCloseRenamingGroup}>
              <GroupManageForm
                existing={grp()}
                onCancel={props.onCloseRenamingGroup}
                onDone={props.onCloseRenamingGroup}
              />
            </Modal>
          </SolidLoading>
        )}
      </Show>

      <Show when={props.creatingFlowGroup}>
        <SolidLoading>
          <Modal title={t('desktop.nav.newFlowGroup')} onClose={props.onCloseCreatingFlowGroup}>
            <GroupManageForm
              entityKind="flow"
              flows={props.liveFlows}
              onCancel={props.onCloseCreatingFlowGroup}
              onDone={props.onCloseCreatingFlowGroup}
            />
          </Modal>
        </SolidLoading>
      </Show>

      <Show when={props.renamingFlowGroup}>
        {(grp) => (
          <SolidLoading>
            <Modal title={t('desktop.nav.renameFlowGroup')} onClose={props.onCloseRenamingFlowGroup}>
              <GroupManageForm
                entityKind="flow"
                existing={grp()}
                onCancel={props.onCloseRenamingFlowGroup}
                onDone={props.onCloseRenamingFlowGroup}
              />
            </Modal>
          </SolidLoading>
        )}
      </Show>

      <Show when={newItem()}>
        {(item) => (
          <SolidLoading>
            <Modal
              title={
                item() === 'newProject'
                  ? (projectDialogTitle() ?? t('desktop.projects.addProjectTitle'))
                  : t(`desktop.base.${item()}`)
              }
              class={props.dialog === 'newSchedule' || props.dialog === 'newFlow' ? 'modal-wide' : undefined}
              onClose={props.onCloseDialog}
            >
              <Show when={props.fromPicker && props.dialog !== 'new'}>
                <button type="button" class="breadcrumb" onClick={() => props.onSetDialog('new')}>
                  <Icon name="back" />
                  {t('desktop.base.back')}
                </button>
              </Show>
              <Switch>
                <Match when={props.dialog === 'new'}>
                  <div class="entry-list dialog-list">
                    <For
                      each={
                        [
                          { key: 'newGuided', icon: 'sparkles' },
                          { key: 'newBot', icon: 'chat' },
                          { key: 'newGroupChat', icon: 'user' },
                          { key: 'newGroup', icon: 'folder' },
                          { key: 'newFlow', icon: 'checklist' },
                          { key: 'newSchedule', icon: 'calendar' },
                          { key: 'newProject', icon: 'folder' },
                        ] as const
                      }
                    >
                      {(entry) => (
                        <button type="button" class="entry" onClick={() => props.onSetDialog(entry.key)}>
                          <Icon name={entry.icon} />
                          <strong>{t(`desktop.base.${entry.key}`)}</strong>
                          <Icon name="next" />
                        </button>
                      )}
                    </For>
                  </div>
                </Match>
                <Match when={props.dialog === 'newGuided'}>
                  <WorkspaceLaunchpad
                    desktop={props.desktop}
                    remoteActive={props.remoteActive}
                    modalMode
                    initialPreferredKind={props.page === 'flows' ? 'flow' : 'auto'}
                    onNewManualBot={() => props.onSetDialog('newBot')}
                    onNewManualFlow={() => props.onSetDialog('newFlow')}
                    onDone={props.onCloseDialog}
                  />
                </Match>
                <Match when={props.dialog === 'newProject'}>
                  <ProjectCreateModal
                    bots={props.liveBots}
                    onTitleChange={setProjectDialogTitle}
                    onCancel={props.onCloseDialog}
                    onCreated={(project) => {
                      props.onCloseDialog();
                      go(`projects/${project.id}`);
                    }}
                  />
                </Match>
                <Match when={props.dialog === 'newBot'}>
                  <Show when={props.desktop} fallback={<BotForm />}>
                    <BotEditor onSave={(saved) => go(`bots/${saved.id}`)} />
                  </Show>
                </Match>
                <Match when={props.dialog === 'newGroupChat'}>
                  <GroupCreateForm
                    bots={props.liveBots}
                    botGroups={props.liveBotGroups}
                    onCancel={props.onCloseDialog}
                    onCreated={(gc) => {
                      props.onCloseDialog();
                      go(`groups/${gc.id}`);
                    }}
                  />
                </Match>
                <Match when={props.dialog === 'newGroup'}>
                  <GroupManageForm
                    bots={props.liveBots}
                    groupChats={props.liveGroupChats}
                    onCancel={props.onCloseDialog}
                    onDone={props.onCloseDialog}
                  />
                </Match>
                <Match when={props.dialog === 'newFlow'}>
                  <Show when={props.desktop} fallback={<FlowForm />}>
                    <FlowEditor onSave={(saved) => go(`flows/${saved.id}`)} />
                  </Show>
                </Match>
                <Match when={props.dialog === 'newSchedule'}>
                  <Show when={props.desktop} fallback={<ScheduleForm examples={props.examples} />}>
                    <ScheduleEditor
                      bots={props.liveBots}
                      flows={props.liveFlows}
                      onSave={(saved) => go(`schedules/${saved.id}`)}
                    />
                  </Show>
                </Match>
              </Switch>
            </Modal>
          </SolidLoading>
        )}
      </Show>
    </>
  );
}
