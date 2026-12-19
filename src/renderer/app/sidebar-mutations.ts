import type { FlowGroup } from '../features/flows/live-types';
import type { BotGroup, SidebarItemRef, SidebarSortMode } from '../features/groups/live-types';
import { invoke, refreshHostViews } from './host';

export interface SidebarMutationsOptions {
  desktop: boolean;
  refreshSidebarPrefs: () => void;
  refreshBotGroups: () => void;
  refreshFlowGroups: () => void;
}

export function createSidebarMutations(options: SidebarMutationsOptions) {
  function toggleSidebarPin(entityKind: 'bot' | 'group' | 'flow' | 'project', id: string) {
    if (!options.desktop) return;
    void invoke('sidebarPrefs.togglePin', { ref: { kind: entityKind, id } })
      .then(() => {
        options.refreshSidebarPrefs();
      })
      .catch(() => {});
  }

  function setSidebarSortMode(sortMode: SidebarSortMode) {
    if (!options.desktop) return;
    void invoke('sidebarPrefs.setSortMode', { sortMode })
      .then(() => {
        options.refreshSidebarPrefs();
      })
      .catch(() => {});
  }

  function reorderSidebarItems(itemOrder: SidebarItemRef[]) {
    if (!options.desktop) return;
    void invoke('sidebarPrefs.reorder', { itemOrder })
      .then(() => {
        options.refreshSidebarPrefs();
      })
      .catch(() => {});
  }

  function reorderSidebarPins(pins: SidebarItemRef[]) {
    if (!options.desktop) return;
    void invoke('sidebarPrefs.reorder', { pins })
      .then(() => {
        options.refreshSidebarPrefs();
      })
      .catch(() => {});
  }

  function assignSidebarGroup(ref: { kind: 'bot' | 'group'; id: string }, groupId: string | null) {
    if (!options.desktop) return;
    void invoke('botGroups.assign', { ref, groupId })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function reorderBotGroups(orderedIds: string[]) {
    if (!options.desktop) return;
    void invoke('botGroups.reorder', { orderedIds })
      .then(() => {
        options.refreshBotGroups();
      })
      .catch(() => {});
  }

  function deleteBotGroup(group: BotGroup) {
    if (!options.desktop) return;
    void invoke('botGroups.delete', { id: group.id, expectedVersion: group.version })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function assignFlowGroup(flowId: string, groupId: string | null) {
    if (!options.desktop) return;
    void invoke('flowGroups.assign', { flowId, groupId })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  function reorderFlowGroups(groupIds: string[]) {
    if (!options.desktop) return;
    void invoke('flowGroups.reorder', { groupIds })
      .then(() => {
        options.refreshFlowGroups();
      })
      .catch(() => {});
  }

  function deleteFlowGroup(group: FlowGroup) {
    if (!options.desktop) return;
    void invoke('flowGroups.delete', { groupId: group.id, expectedVersion: group.version })
      .then(() => {
        refreshHostViews();
      })
      .catch(() => {});
  }

  return {
    toggleSidebarPin,
    setSidebarSortMode,
    reorderSidebarItems,
    reorderSidebarPins,
    assignSidebarGroup,
    reorderBotGroups,
    deleteBotGroup,
    assignFlowGroup,
    reorderFlowGroups,
    deleteFlowGroup,
  };
}
