import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { EntityAttentionEntry } from '@tidehand/remote-protocol';
import { Show } from 'solid-js';
import type { Bot } from '../features/bots/live-types';
import type { FlowGroup } from '../features/flows/live-types';
import type { BotGroup, GroupChat, SidebarItemRef, SidebarSortMode } from '../features/groups/live-types';
import type { ProjectListItem } from '../features/projects/live-types';
import type { RemoteHostPublicEntry } from '../features/remote/remote-clients-types';
import { SessionsSidebar } from '../features/sessions/SessionsSidebar';
import type { useDesktopSessionsHub } from '../features/sessions/useDesktopSessionsHub';
import type { EntityKind } from './navigation';
import { Sidebar } from './Sidebar';
import type { SidebarEntityRow } from './sidebar-types';

export interface WorkspaceContextListProps {
  page: string;
  kind: EntityKind;
  desktop: boolean;
  sessionsHub: ReturnType<typeof useDesktopSessionsHub>;
  selectedBot?: string;
  selectedGroupChat?: string;
  selectedFlow?: string;
  selectedProject?: string;
  projects: readonly ProjectListItem[];
  pinnedKeys: ReadonlySet<string>;
  waitingKeys: ReadonlySet<string>;
  attentionMap: ReadonlyMap<string, EntityAttentionEntry>;
  activeToolByEntity: ReadonlyMap<string, string>;
  entityStates: ReadonlyMap<string, AvatarLiveState>;
  pinOrder?: readonly SidebarItemRef[];
  itemOrder?: readonly SidebarItemRef[];
  sortMode?: SidebarSortMode;
  bots: readonly SidebarEntityRow[];
  rawBots: readonly Bot[];
  groupChats: readonly GroupChat[];
  botGroups: readonly BotGroup[];
  flowGroups: readonly FlowGroup[];
  flows: readonly SidebarEntityRow[];
  archivedRosterCount: number;
  archivedFlowsCount: number;
  activeHostId: string | 'local';
  remoteHosts: readonly RemoteHostPublicEntry[];
  canCreate: boolean;
  canManageFlowGroups: boolean;
  onTogglePin?: (kind: 'bot' | 'group' | 'flow' | 'project', id: string) => void;
  onSetSortMode?: (mode: SidebarSortMode) => void;
  onReorderItems?: (itemOrder: SidebarItemRef[]) => void;
  onReorderPins?: (pins: SidebarItemRef[]) => void;
  onAssignGroup?: (ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) => void;
  onReorderGroups?: (orderedIds: string[]) => void;
  onCreateGroup?: () => void;
  onRenameGroup?: (group: BotGroup) => void;
  onDeleteGroup?: (group: BotGroup) => void;
  onAssignFlowGroup?: (flowId: string, groupId: string | null) => void;
  onReorderFlowGroups?: (groupIds: string[]) => void;
  onCreateFlowGroup?: () => void;
  onRenameFlowGroup?: (group: FlowGroup) => void;
  onDeleteFlowGroup?: (group: FlowGroup) => void;
  onSearch: (initialQuery?: string) => void;
  onNew: () => void;
  onNavigate: () => void;
  onPointerEnter?: (event: PointerEvent) => void;
  onPointerLeave?: (event: PointerEvent) => void;
}

/**
 * Renders the Desktop Context List column, switching seamlessly between the unified
 * `SessionsSidebar` (for `#/sessions/*`) and the entity `Sidebar` (for BOTs, Flows, Projects).
 */
export function WorkspaceContextList(props: WorkspaceContextListProps) {
  const activeProjects = () => props.projects.filter((p) => !p.archived);
  const archivedProjects = () => props.projects.filter((p) => p.archived);
  return (
    <Show
      when={props.page === 'sessions'}
      fallback={
        <Sidebar
          page={props.page}
          kind={props.kind}
          selectedBot={props.selectedBot}
          selectedGroupChat={props.selectedGroupChat}
          selectedFlow={props.selectedFlow}
          selectedProject={props.selectedProject}
          projects={activeProjects()}
          archivedProjects={archivedProjects()}
          pinnedKeys={props.pinnedKeys}
          waitingKeys={props.waitingKeys}
          attentionMap={props.attentionMap}
          activeToolByEntity={props.activeToolByEntity}
          entityStates={props.entityStates}
          pinOrder={props.pinOrder}
          itemOrder={props.itemOrder}
          sortMode={props.sortMode}
          bots={props.bots}
          groupChats={props.groupChats}
          botGroups={props.botGroups}
          flowGroups={props.flowGroups}
          flows={props.flows}
          archivedRosterCount={props.archivedRosterCount}
          archivedFlowsCount={props.archivedFlowsCount}
          activeHostId={props.activeHostId}
          remoteHosts={props.remoteHosts}
          canCreate={props.canCreate}
          onTogglePin={props.desktop ? props.onTogglePin : undefined}
          onSetSortMode={props.desktop ? props.onSetSortMode : undefined}
          onReorderItems={props.desktop ? props.onReorderItems : undefined}
          onReorderPins={props.desktop ? props.onReorderPins : undefined}
          onAssignGroup={props.desktop && props.canCreate ? props.onAssignGroup : undefined}
          onReorderGroups={props.desktop && props.canCreate ? props.onReorderGroups : undefined}
          onCreateGroup={props.desktop && props.canCreate ? props.onCreateGroup : undefined}
          onRenameGroup={props.desktop && props.canCreate ? props.onRenameGroup : undefined}
          onDeleteGroup={props.desktop && props.canCreate ? props.onDeleteGroup : undefined}
          onAssignFlowGroup={props.desktop && props.canManageFlowGroups ? props.onAssignFlowGroup : undefined}
          onReorderFlowGroups={props.desktop && props.canManageFlowGroups ? props.onReorderFlowGroups : undefined}
          onCreateFlowGroup={props.desktop && props.canManageFlowGroups ? props.onCreateFlowGroup : undefined}
          onRenameFlowGroup={props.desktop && props.canManageFlowGroups ? props.onRenameFlowGroup : undefined}
          onDeleteFlowGroup={props.desktop && props.canManageFlowGroups ? props.onDeleteFlowGroup : undefined}
          onSearch={props.onSearch}
          onNew={props.onNew}
          onNavigate={props.onNavigate}
          onPointerEnter={props.onPointerEnter}
          onPointerLeave={props.onPointerLeave}
        />
      }
    >
      <SessionsSidebar
        overview={props.sessionsHub.overview.data()}
        onViewCached={props.sessionsHub.viewCached}
        onCached={props.sessionsHub.openCached}
        readOnly={props.sessionsHub.readonly()}
        identity={props.sessionsHub.identity()}
        offline={props.sessionsHub.offline()}
        failed={!!props.sessionsHub.overview.error()}
        loading={props.sessionsHub.overview.loading()}
        selectedSessionId={
          props.sessionsHub.preview()?.sessionId ??
          (props.sessionsHub.parsedRoute().kind === 'empty'
            ? undefined
            : (props.sessionsHub.parsedRoute() as { sessionId: string }).sessionId)
        }
        selectedKind={
          props.sessionsHub.preview()?.kind ??
          (props.sessionsHub.parsedRoute().kind === 'empty'
            ? undefined
            : (props.sessionsHub.parsedRoute() as { kind: 'bot' | 'group' }).kind)
        }
        bots={props.rawBots}
        groupChats={props.groupChats}
        projects={activeProjects()}
        activeHostId={props.activeHostId}
        remoteHosts={props.remoteHosts}
        canWrite={props.canCreate}
        statusFilter={props.sessionsHub.statusFilter()}
        includeAutomation={props.sessionsHub.includeAutomation()}
        onStatusFilterChange={props.sessionsHub.setStatusFilter}
        onIncludeAutomationChange={props.sessionsHub.setIncludeAutomation}
        onRefresh={props.sessionsHub.overview.refresh}
        onSessionDeleted={props.sessionsHub.markSessionDeleted}
        onSearch={props.onSearch}
        onNavigate={props.onNavigate}
        onPointerEnter={props.onPointerEnter}
        onPointerLeave={props.onPointerLeave}
      />
    </Show>
  );
}
