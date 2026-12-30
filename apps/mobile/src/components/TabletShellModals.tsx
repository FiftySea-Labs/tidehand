import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert } from 'react-native';
import { type Href, useRouter } from 'expo-router';
import { useShallow } from 'zustand/react/shallow';
import { buildEffectiveAclSignature, type UnifiedSessionItemDto } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../context/RemoteAppContext';
import type { MobileFlowSummary, MobileScheduleSummary } from '../features/flows/flowStore';
import {
  listOrderedPinnedFlowItems,
  listOrderedPinnedRosterItems,
  partitionMobileRoster,
  type MobileRosterEntry,
} from '../features/groups/rosterLayout';
import {
  canCreateBotOnHost,
  canManageFlowsOnHost,
  canSelectFlowModel,
  formatRemoteErrorMessage,
  isOwnerAcl,
} from '../features/security/aclPermissions';
import { TabletSessionsModalsHost } from '../features/sessions/TabletSessionsModalsHost';
import { createModalTransitionController } from '../features/ui/modalTransition';
import { tMobile } from '../i18n';
import { useChatStore, useFlowStore, useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { BotEditorModal } from './BotEditorModal';
import { FlowEditorModal } from './FlowEditorModal';
import {
  FlowImportResultModal,
  pickAndParseFlowImportJson,
  type MobileFlowImportResultState,
} from './flow-detail/FlowImportResultModal';
import { FlowRunInputSheet } from './FlowRunInputSheet';
import { resolveGlobalSearchProjectHref } from '../features/projects/projectGovernanceClient';
import { GlobalSearchModal } from './GlobalSearchModal';
import { GroupCreateModal } from './GroupChatModals';
import { HostSwitcherModal } from './HostSwitcherModal';
import {
  FlowRowActionSheet,
  FlowsCreateActionSheet,
  ManageGroupsAndSortModal,
  RosterCreateActionSheet,
  RosterRowActionSheet,
} from './RosterManagementModals';
import { ScheduleEditorModal } from './ScheduleEditorModal';

export interface TabletShellModalState {
  showHostSwitcher: boolean;
  showGlobalSearch: boolean;
  initialQuery?: string;
  archiveFilter?: 'active' | 'archived' | 'all';
  showCreateSheet: boolean;
  showCreateBot: boolean;
  showCreateGroupChat: boolean;
  showManageGroups: boolean;
  showManageFlowGroups: boolean;
  actionEntry: MobileRosterEntry | null;
  actionFlow: MobileFlowSummary | null;
  runSheetFlow: MobileFlowSummary | null;
  showCreateFlow: boolean;
  showScheduleEditor: boolean;
  editingSchedule: MobileScheduleSummary | null;
  scheduleDefaultMode?: 'bot' | 'flow';
  showSessionsFilter: boolean;
  showNewSession: boolean;
  actionSession: UnifiedSessionItemDto | null;
}

export const INITIAL_TABLET_SHELL_MODAL_STATE: TabletShellModalState = {
  showHostSwitcher: false,
  showGlobalSearch: false,
  showCreateSheet: false,
  showCreateBot: false,
  showCreateGroupChat: false,
  showManageGroups: false,
  showManageFlowGroups: false,
  actionEntry: null,
  actionFlow: null,
  runSheetFlow: null,
  showCreateFlow: false,
  showScheduleEditor: false,
  editingSchedule: null,
  scheduleDefaultMode: undefined,
  showSessionsFilter: false,
  showNewSession: false,
  actionSession: null,
};

/**
 * Permanently mounted modal host owned by `AdaptiveTabletShell`.
 * Keeps all sidebar-triggered `<SafeModal>` instances alive across sidebar collapses,
 * drawer dismissals, and Split View resizes so iOS Fabric modal exit animations never
 * get unmounted mid-flight, while deduplicating `GlobalSearchModal` across domains.
 */
export const TabletShellModals = React.memo(function TabletShellModals(props: {
  state: TabletShellModalState;
  setState: React.Dispatch<React.SetStateAction<TabletShellModalState>>;
  activeSessionId?: string | null;
  onSelectBot: (botId: string, sessionId?: string) => void;
  onSelectGroup: (groupId: string, sessionId?: string) => void;
  onSelectSession: (item: UnifiedSessionItemDto) => void;
  onClearDeletedSession: () => void;
  onSelectFlow: (flowId: string) => void;
  onSelectSchedules: (scheduleId?: string) => void;
  onOpenFlowRun: (flowId: string, runId: string) => void;
  onCloseDrawer: () => void;
}) {
  const router = useRouter();
  const {
    state,
    setState,
    activeSessionId,
    onSelectBot,
    onSelectGroup,
    onSelectSession,
    onClearDeletedSession,
    onSelectFlow,
    onSelectSchedules,
    onOpenFlowRun,
    onCloseDrawer,
  } = props;
  const { language, activeHost, hostPoolEntries, effectiveAcl, hostCapabilities } = useHostSessionStore(
    useShallow((s) => ({
      language: s.language,
      activeHost: s.activeHost,
      hostPoolEntries: s.hostPoolEntries,
      effectiveAcl: s.effectiveAcl,
      hostCapabilities: s.hostCapabilities,
    })),
  );
  const hostScope = JSON.stringify([activeHost?.hostId, buildEffectiveAclSignature(effectiveAcl)]);
  const lastScope = useRef(hostScope);
  useEffect(() => {
    if (lastScope.current === hostScope) return;
    lastScope.current = hostScope;
    setState((prev) => ({
      ...prev,
      showGlobalSearch: false,
      initialQuery: undefined,
      archiveFilter: undefined,
      actionSession: null,
    }));
  }, [hostScope, setState]);
  const { bots, botGroups, groupChats, sidebarPrefs } = useRosterStore(
    useShallow((s) => ({
      bots: s.bots,
      botGroups: s.botGroups,
      groupChats: s.groupChats,
      sidebarPrefs: s.sidebarPrefs,
    })),
  );
  const { flows, flowGroups } = useFlowStore(
    useShallow((s) => ({
      flows: s.flows,
      flowGroups: s.flowGroups,
    })),
  );
  const sessionsByBot = useChatStore((s) => s.conversationsByBot);
  const {
    switchHost,
    renameHost,
    removeHost,
    createBot,
    createGroupChat,
    createBotGroup,
    renameBotGroup,
    reorderBotGroups,
    deleteBotGroup,
    assignBotGroup,
    createFlowGroup,
    renameFlowGroup,
    reorderFlowGroups,
    deleteFlowGroup,
    assignFlowGroup,
    restoreFlow,
    deleteFlow,
    importFlowFile,
    toggleSidebarPin,
    setSidebarSortMode,
    reorderSidebarItems,
    reorderSidebarPins,
    searchGlobal,
    listModels,
    uploadAttachment,
    startFlow,
    listFlowTemplates,
    saveFlow,
    listBotConversations,
    previewSchedule,
    saveSchedule,
    deleteSchedule,
  } = useRemoteActions();

  const createMenuTransitionRef = useRef(createModalTransitionController());
  const flowCreateTransitionRef = useRef(createModalTransitionController());
  const [showFlowEditorModal, setShowFlowEditorModal] = useState(false);
  const [flowImportResult, setFlowImportResult] = useState<MobileFlowImportResultState | null>(null);
  useEffect(() => {
    const controller = createMenuTransitionRef.current;
    const flowCtrl = flowCreateTransitionRef.current;
    return () => {
      controller.cancel();
      flowCtrl.cancel();
    };
  }, []);

  const handleImportFlowFile = useCallback(async () => {
    try {
      const picked = await pickAndParseFlowImportJson(language);
      if (!picked) return;
      const res = await importFlowFile(picked.payload);
      if (res?.flow) {
        setFlowImportResult({
          flow: res.flow,
          pausedByDefault: res.pausedByDefault,
          warnings: res.warnings ?? [],
        });
      }
    } catch (err) {
      Alert.alert(tMobile(language, 'mobile.flows.importFlowFile'), formatRemoteErrorMessage(err, language));
    }
  }, [importFlowFile, language]);

  const ownerAccess = isOwnerAcl(effectiveAcl);
  const allowCreateBot = canCreateBotOnHost(effectiveAcl, hostCapabilities);
  const allowCreateFlow = canManageFlowsOnHost(effectiveAcl, hostCapabilities);
  const pinSet = useMemo(() => new Set((sidebarPrefs?.pins ?? []).map((p) => `${p.kind}:${p.id}`)), [sidebarPrefs]);
  const roster = useMemo(
    () =>
      partitionMobileRoster({
        bots,
        groupChats,
        botGroups,
        sidebarPrefs,
        ownerAccess,
      }),
    [botGroups, bots, groupChats, ownerAccess, sidebarPrefs],
  );
  const pinnedRosterItems = useMemo(
    () => listOrderedPinnedRosterItems(roster.allEntries, sidebarPrefs),
    [roster.allEntries, sidebarPrefs],
  );
  const activeBots = useMemo(() => bots.filter((b) => !b.archived), [bots]);
  const activeFlows = useMemo(() => flows.filter((f) => !f.archived), [flows]);
  const pinnedFlowItems = useMemo(
    () => listOrderedPinnedFlowItems(activeFlows, sidebarPrefs),
    [activeFlows, sidebarPrefs],
  );
  const scheduleDefaultTarget = useMemo<{ mode: 'bot' | 'flow'; targetId: string } | undefined>(() => {
    if (state.editingSchedule) return undefined;
    if (state.scheduleDefaultMode === 'bot' && activeBots[0]) {
      return { mode: 'bot', targetId: activeBots[0].id };
    }
    if (state.scheduleDefaultMode === 'flow' && activeFlows[0]) {
      return { mode: 'flow', targetId: activeFlows[0].id };
    }
    return undefined;
  }, [activeBots, activeFlows, state.editingSchedule, state.scheduleDefaultMode]);
  const allBotSessions = useMemo(() => {
    const out = [];
    for (const list of Object.values(sessionsByBot)) {
      if (Array.isArray(list)) out.push(...list);
    }
    return out;
  }, [sessionsByBot]);

  return (
    <>
      <HostSwitcherModal
        visible={state.showHostSwitcher}
        language={language}
        entries={hostPoolEntries}
        activeHostId={activeHost?.hostId ?? null}
        onSwitch={(hostId) => {
          setState((prev) => ({ ...prev, showHostSwitcher: false }));
          void switchHost(hostId);
        }}
        onRename={renameHost}
        onRemove={async (hostId) => {
          const empty = await removeHost(hostId);
          setState((prev) => ({ ...prev, showHostSwitcher: false }));
          if (empty) {
            onCloseDrawer();
            router.replace('/pair');
          }
        }}
        onAddNew={() => {
          setState((prev) => ({ ...prev, showHostSwitcher: false }));
          onCloseDrawer();
          router.push('/pair');
        }}
        onClose={() => setState((prev) => ({ ...prev, showHostSwitcher: false }))}
      />

      <RosterRowActionSheet
        entry={state.actionEntry}
        language={language}
        pinned={Boolean(state.actionEntry && pinSet.has(`${state.actionEntry.kind}:${state.actionEntry.id}`))}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onTogglePin={toggleSidebarPin}
        onAssignGroup={assignBotGroup}
        onCreateGroupWithMember={async (name, member) => {
          await createBotGroup(name, [member]);
        }}
        onClose={() => setState((prev) => ({ ...prev, actionEntry: null }))}
      />

      <FlowRowActionSheet
        flow={state.actionFlow}
        language={language}
        pinned={Boolean(state.actionFlow && pinSet.has(`flow:${state.actionFlow.id}`))}
        ownerAccess={ownerAccess && hostCapabilities.has('flow-groups-v1')}
        flowGroups={flowGroups}
        onTogglePin={(flowId) => toggleSidebarPin('flow', flowId)}
        onAssignGroup={assignFlowGroup}
        onCreateGroupWithFlow={async (name, flowId) => {
          await createFlowGroup(name, [flowId]);
        }}
        onRestoreFlow={async (flowId, expectedVersion) => {
          await restoreFlow(flowId, expectedVersion);
        }}
        onDeleteFlow={async (flowId, expectedVersion) => {
          await deleteFlow(flowId, expectedVersion);
        }}
        onClose={() => setState((prev) => ({ ...prev, actionFlow: null }))}
      />

      <RosterCreateActionSheet
        visible={state.showCreateSheet}
        language={language}
        canCreateBot={allowCreateBot}
        canStartGroupChat={ownerAccess && bots.length > 0}
        onCreateBot={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() =>
            setState((prev) => ({ ...prev, showCreateBot: true })),
          )
        }
        onStartGroupChat={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() =>
            setState((prev) => ({ ...prev, showCreateGroupChat: true })),
          )
        }
        onManageGroups={() =>
          createMenuTransitionRef.current.scheduleAfterDismiss(() =>
            setState((prev) => ({ ...prev, showManageGroups: true })),
          )
        }
        onClose={() => setState((prev) => ({ ...prev, showCreateSheet: false }))}
        onDismiss={() => createMenuTransitionRef.current.notifyDismissed()}
      />

      <BotEditorModal
        visible={state.showCreateBot}
        language={language}
        mode="create"
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        onSaveCreate={createBot}
        onSaved={(created) => onSelectBot(created.id)}
        onClose={() => setState((prev) => ({ ...prev, showCreateBot: false }))}
      />

      <ManageGroupsAndSortModal
        visible={state.showManageGroups}
        language={language}
        ownerAccess={ownerAccess}
        botGroups={botGroups}
        sidebarPrefs={sidebarPrefs}
        pinnedItems={pinnedRosterItems}
        regularEntries={roster.regularEntries}
        onCreateGroup={async (name) => {
          await createBotGroup(name);
        }}
        onRenameGroup={renameBotGroup}
        onReorderGroups={reorderBotGroups}
        onDeleteGroup={deleteBotGroup}
        onSetSortMode={setSidebarSortMode}
        onReorderItems={reorderSidebarItems}
        onReorderPins={reorderSidebarPins}
        onClose={() => setState((prev) => ({ ...prev, showManageGroups: false }))}
      />

      <GroupCreateModal
        visible={state.showCreateGroupChat}
        language={language}
        bots={bots}
        botGroups={botGroups}
        onCreateStandalone={createGroupChat}
        onCreated={(gc) => onSelectGroup(gc.id)}
        onClose={() => setState((prev) => ({ ...prev, showCreateGroupChat: false }))}
      />

      <FlowRunInputSheet
        visible={Boolean(state.runSheetFlow)}
        language={language}
        flow={state.runSheetFlow}
        canSelectModel={Boolean(state.runSheetFlow && canSelectFlowModel(effectiveAcl, state.runSheetFlow.id))}
        onLoadModels={listModels}
        onUploadAttachment={uploadAttachment}
        onStartFlow={startFlow}
        onStarted={(runId, fid) => {
          setState((prev) => ({ ...prev, runSheetFlow: null }));
          onOpenFlowRun(fid, runId);
        }}
        onClose={() => setState((prev) => ({ ...prev, runSheetFlow: null }))}
      />

      <FlowsCreateActionSheet
        visible={state.showCreateFlow}
        language={language}
        ownerAccess={ownerAccess}
        canCreateFlow={allowCreateFlow}
        canSortPinned={pinnedFlowItems.length > 1}
        supportsFlowGroups={hostCapabilities.has('flow-groups-v1')}
        onCreateFlow={() => flowCreateTransitionRef.current.scheduleAfterDismiss(() => setShowFlowEditorModal(true))}
        onImportFlow={() => flowCreateTransitionRef.current.scheduleAfterDismiss(() => void handleImportFlowFile())}
        onManageFlowGroups={() =>
          flowCreateTransitionRef.current.scheduleAfterDismiss(() =>
            setState((prev) => ({ ...prev, showManageFlowGroups: true })),
          )
        }
        onClose={() => setState((prev) => ({ ...prev, showCreateFlow: false }))}
        onDismiss={() => flowCreateTransitionRef.current.notifyDismissed()}
      />

      <FlowEditorModal
        visible={showFlowEditorModal}
        language={language}
        mode="create"
        onLoadTemplates={listFlowTemplates}
        onSaveFlow={saveFlow}
        onSaved={(created) => onSelectFlow(created.id)}
        onClose={() => setShowFlowEditorModal(false)}
      />

      <ManageGroupsAndSortModal
        visible={state.showManageFlowGroups}
        language={language}
        ownerAccess={ownerAccess && hostCapabilities.has('flow-groups-v1')}
        scope="flows"
        botGroups={flowGroups}
        sidebarPrefs={sidebarPrefs}
        pinnedItems={pinnedFlowItems}
        onCreateGroup={async (name) => {
          await createFlowGroup(name);
        }}
        onRenameGroup={renameFlowGroup}
        onReorderGroups={reorderFlowGroups}
        onDeleteGroup={deleteFlowGroup}
        onReorderPins={reorderSidebarPins}
        onClose={() => setState((prev) => ({ ...prev, showManageFlowGroups: false }))}
      />

      <FlowImportResultModal
        result={flowImportResult}
        language={language}
        onOpenFlow={(fid) => onSelectFlow(fid)}
        onClose={() => setFlowImportResult(null)}
      />

      <ScheduleEditorModal
        visible={state.showScheduleEditor}
        language={language}
        rule={state.editingSchedule}
        bots={activeBots}
        flows={activeFlows}
        sessions={allBotSessions}
        onLoadBotSessions={listBotConversations}
        defaultTarget={scheduleDefaultTarget}
        onPreview={previewSchedule}
        onSave={saveSchedule}
        onDelete={deleteSchedule}
        onClose={() =>
          setState((prev) => ({
            ...prev,
            showScheduleEditor: false,
            editingSchedule: null,
            scheduleDefaultMode: undefined,
          }))
        }
      />

      <TabletSessionsModalsHost
        showFilter={state.showSessionsFilter}
        showNewSession={state.showNewSession}
        actionSession={state.actionSession}
        activeSessionId={activeSessionId}
        onCloseFilter={() => setState((prev) => ({ ...prev, showSessionsFilter: false }))}
        onCloseNewSession={() => setState((prev) => ({ ...prev, showNewSession: false }))}
        onCloseActionSession={() => setState((prev) => ({ ...prev, actionSession: null }))}
        onSelectSession={onSelectSession}
        onClearDeletedSession={onClearDeletedSession}
        onCloseDrawer={onCloseDrawer}
      />

      <GlobalSearchModal
        visible={state.showGlobalSearch}
        initialQuery={state.initialQuery}
        archiveFilter={state.archiveFilter}
        language={language}
        onSearch={searchGlobal}
        onSelectHit={(hit) => {
          setState((prev) => ({ ...prev, showGlobalSearch: false, initialQuery: undefined, archiveFilter: undefined }));
          const projectHref = resolveGlobalSearchProjectHref(hit);
          if (projectHref) {
            router.push(projectHref as Href);
          } else if (hit.kind === 'group_chat' && (hit.groupChatId || hit.id)) {
            onSelectGroup(hit.groupChatId ?? hit.id);
          } else if (hit.kind === 'flow') {
            onSelectFlow(hit.id);
          } else if (hit.kind === 'schedule') {
            onSelectSchedules(hit.id || undefined);
          } else if (hit.botId) {
            onSelectBot(hit.botId, hit.sessionId);
          } else if (hit.id) {
            router.push(`/bots/${encodeURIComponent(hit.id)}` as Href);
          }
        }}
        onClose={() =>
          setState((prev) => ({ ...prev, showGlobalSearch: false, initialQuery: undefined, archiveFilter: undefined }))
        }
      />
    </>
  );
});
