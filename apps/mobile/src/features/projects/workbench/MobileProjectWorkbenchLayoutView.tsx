import type { Href } from 'expo-router';
import type { ReactNode } from 'react';
import type { MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import type { MobileBotSummary } from '../../bots/botChatStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../../flows/flowStore';
import type { MobileGroupChat } from '../../groups/groupChatStore';
import type { useMobileProjectFileEditing } from '../editor/useMobileProjectFileEditing';
import { suppressMobileProjectAutoResume } from '../layout/projectPadLayoutStore';
import type { ProjectPadTopTab } from '../layout/projectPadLayoutTypes';
import type { useProjectPadWorkbench } from '../layout/useProjectPadWorkbench';
import { MobileProjectDetailHeader, MobileProjectOfflineBanner } from '../MobileProjectDetailHeader';
import {
  MobileProjectWorkspaceBody,
  type MobileProjectPadRailTab,
  type MobileProjectPhoneTab,
} from '../MobileProjectNavigationStage';
import { MobileProjectStudioTasksStage } from '../MobileProjectStudioStages';
import type { useMobileProjectTreeAndTabsSync } from '../navigation/useMobileProjectTreeAndTabsSync';
import type {
  MobileProjectChangeSummary,
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectFileReadResult,
  MobileProjectSchedulesSummary,
} from '../projectClient';
import { MobileProjectFlowsView } from '../ProjectMobileViews';
import { canWriteOffline } from '../projectWriteAccess';
import { ProjectDraftEditor } from '../quick-capture/ProjectDraftEditor';
import type { useProjectConversationActions } from '../useProjectConversationActions';
import { runMobileOpenTodayJournal } from '../useMobileProjectV10';
import { MobileProjectChecklistPane } from './MobileProjectChecklistPane';
import { MobileProjectPadChatHeader, MobileProjectPadQuickOpenHost } from './MobileProjectPadStageSlots';

export function MobileProjectWorkbenchLayoutView(props: {
  loading: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  projectId?: string;
  hostPrincipalScope: string;
  detail: MobileProjectDetail | null;
  pendingConsentCount: number;
  useWideSplit: boolean;
  viewportWidth: number;
  hasActiveStageTarget: boolean;
  dailyJournalVisible: boolean;
  canLoadProject: boolean;
  canEdit: boolean;
  canChatInProject: boolean;
  canSwitchProject: boolean;
  showSettings: boolean;
  isOwner: boolean;
  isFocused: boolean;
  isOnline: boolean;
  supportsV2: boolean;
  supportsV10: boolean;
  relDir: string;
  openedFile: MobileProjectFileReadResult | null;
  projectFlows: MobileFlowSummary[];
  schedules: MobileProjectSchedulesSummary | null;
  changes: MobileProjectChangeSummary[];
  globalSchedules: readonly MobileScheduleSummary[];
  projectFsRevision?: unknown;
  topTags?: ReadonlyArray<{ tag: string; count: number }>;
  draft: Parameters<typeof ProjectDraftEditor>[0]['draft'] | undefined;
  setDraft: (next: undefined) => void;
  phoneTab: MobileProjectPhoneTab;
  padRailTab: MobileProjectPadRailTab;
  phoneTabOptions: Array<{ value: MobileProjectPhoneTab; label: string; dot?: boolean }>;
  padTopTabOptions: Array<{ value: ProjectPadTopTab; label: string; dot?: boolean }>;
  padRailOptions: Array<{ value: MobileProjectPadRailTab; label: string }>;
  allConvs: readonly MobileProjectConversationSummary[];
  bots: readonly MobileBotSummary[];
  groupChats: readonly MobileGroupChat[];
  boundMembers: Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
  activeEntity: { kind: 'bot' | 'group'; id: string } | null;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  activeName: string;
  effectiveSessionId?: string;
  padWorkbench: ReturnType<typeof useProjectPadWorkbench>;
  treeSync: ReturnType<typeof useMobileProjectTreeAndTabsSync>;
  fileEditing: ReturnType<typeof useMobileProjectFileEditing>;
  convActions: ReturnType<typeof useProjectConversationActions>;
  openOrCreateProjectJournal: (p: { projectId: string; date?: string }) => Promise<{ relPath: string }>;
  createProjectEntry: (p: {
    projectId: string;
    parentRelDir?: string;
    name: string;
    kind: 'md';
    templateId?: string;
    initialContent?: string;
    onExists?: 'error' | 'open_or_append';
  }) => Promise<{ relPath: string }>;
  openFileRelPath: (relPath: string, createNotesIfMissing?: boolean) => Promise<boolean>;
  onChangePadRailTab: (next: MobileProjectPadRailTab) => void;
  onChangePhoneTab: (next: MobileProjectPhoneTab) => void;
  onSelectMember: (member: { kind: 'bot' | 'group'; id: string }) => void;
  onSelectSession: (sessionId: string) => void;
  onCreateFreshSession: () => void;
  onOpenHistorySheet: () => void;
  onOpenMemberSwitcher: () => void;
  onOpenProjectSwitcher: () => void;
  onOpenSettings: () => void;
  onNavigateBack: () => void;
  onOpenFileAtLine: (relPath: string, lineNumber?: number) => void;
  onOpenRefFile: (relPath: string) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onRunProjectFlow: (flowId: string) => Promise<void>;
  onApproveAutomation: (key: string, sha256: string) => Promise<void>;
  onRunScheduleNow: (scheduleId: string, expectedVersion?: number) => Promise<void>;
  onOpenNewSchedule: () => void;
  onPushRoute: (href: Href) => void;
  onRefreshMetadata: () => Promise<void>;
  onRefreshDir: () => Promise<void>;
  renderFileBrowser: (selectedPath?: string) => ReactNode;
  renderStagePrimary: (wide: boolean) => ReactNode;
  renderChatPaneWithHeader: (headerSlot?: ReactNode) => ReactNode;
}) {
  const { theme, language, projectId, padWorkbench, treeSync, fileEditing, convActions } = props;

  const renderPadChatHeader = () => (
    <MobileProjectPadChatHeader
      theme={theme}
      language={language}
      scopeKey={treeSync.pinScopeKey}
      activeEntity={props.activeEntity}
      activeBot={props.activeBot}
      activeGroup={props.activeGroup}
      activeGroupMembers={props.activeGroupMembers}
      activeName={props.activeName}
      boundMembers={props.boundMembers}
      bots={props.bots}
      groupChats={props.groupChats}
      conversations={convActions.enrichedConvs}
      effectiveSessionId={props.effectiveSessionId}
      hasActiveStageTarget={props.hasActiveStageTarget}
      canSplitChat={padWorkbench.geometry.canSplitChat}
      canCreateSession={props.canChatInProject}
      chatMode={padWorkbench.geometry.displayedChatMode}
      onSelectMember={props.onSelectMember}
      onSelectSession={props.onSelectSession}
      onCreateFreshSession={props.onCreateFreshSession}
      onChangeChatMode={padWorkbench.setChatMode}
    />
  );

  const renderChecklistPane = () => (
    <MobileProjectChecklistPane
      theme={theme}
      language={language}
      projectId={projectId}
      scopeKey={treeSync.pinScopeKey}
      isOnline={props.isOnline}
      supportsV10={props.supportsV10}
      canEdit={props.canEdit}
      fsRevision={props.projectFsRevision}
      topTags={props.topTags}
      onOpenFileAtLine={props.onOpenFileAtLine}
      onSelectTagSearch={(tag) => {
        padWorkbench.closeRailDrawer();
        padWorkbench.openQuickSearch({ initialQuery: `tag:${tag}`, initialMode: 'all' });
      }}
    />
  );

  const renderFlowsView = () => (
    <MobileProjectFlowsView
      theme={theme}
      language={language}
      flows={props.projectFlows}
      canRun={props.isOnline && props.canChatInProject}
      isOwner={props.isOwner && props.isOnline}
      onOpenFlow={(fid) => props.onPushRoute(`/flows/${encodeURIComponent(fid)}` as Href)}
      onManageFlows={props.onOpenSettings}
      onRunFlow={props.onRunProjectFlow}
    />
  );

  const renderTasksView = () => (
    <MobileProjectStudioTasksStage
      theme={theme}
      language={language}
      projectId={projectId}
      schedules={props.schedules}
      changes={props.changes}
      globalSchedules={props.globalSchedules}
      isOwner={props.isOwner}
      isFocused={props.isFocused}
      canEdit={props.canEdit}
      canRun={props.isOnline && props.canChatInProject}
      onApprove={props.onApproveAutomation}
      onRunNow={props.onRunScheduleNow}
      onNewSchedule={props.onOpenNewSchedule}
      onPushRoute={props.onPushRoute}
      onOpenChangedFile={(relPath) => fileEditing.confirmLeaveIfDirty(() => void props.openFileRelPath(relPath, false))}
      onOpenChangeConversation={(botId, sessionId) =>
        props.onSelectConversation({
          kind: 'bot',
          entityId: botId,
          sessionId,
          title: '',
          entityName: '',
          updatedAt: 0,
          messageCount: 0,
          referencedRelPaths: [],
          hasHandoffSummary: false,
        })
      }
      onRefreshMetadata={props.onRefreshMetadata}
      onRefreshDir={props.onRefreshDir}
    />
  );

  return (
    <>
      <MobileProjectDetailHeader
        theme={theme}
        language={language}
        detail={props.detail}
        pendingConsentCount={props.pendingConsentCount}
        useWideSplit={props.useWideSplit}
        viewportWidth={props.viewportWidth}
        padTopTab={padWorkbench.padTopTab}
        padTopTabOptions={props.padTopTabOptions}
        padRailOpen={padWorkbench.geometry.showDockedRail || padWorkbench.railDrawerOpen}
        zenMode={padWorkbench.zenMode}
        canEnterZenMode={props.hasActiveStageTarget}
        showNewChat={props.canChatInProject && (props.useWideSplit || props.phoneTab === 'chat')}
        showTodayJournal={props.canEdit && props.isOnline && props.dailyJournalVisible}
        showHistory={!props.useWideSplit && props.boundMembers.length > 0}
        showSettings={props.showSettings}
        hasMembers={props.boundMembers.length > 0}
        activeBot={props.activeBot}
        activeGroup={props.activeGroup}
        activeGroupMembers={props.activeGroupMembers}
        activeName={props.activeName}
        onBack={() =>
          fileEditing.confirmLeaveIfDirty(() => {
            if (props.useWideSplit) suppressMobileProjectAutoResume(props.hostPrincipalScope);
            props.onNavigateBack();
          })
        }
        onTogglePadRail={padWorkbench.toggleLeftRail}
        onChangePadTopTab={padWorkbench.setPadTopTab}
        onOpenQuickSearch={() => padWorkbench.openQuickSearch()}
        onToggleZenMode={padWorkbench.toggleZenMode}
        onSwitchProject={props.canSwitchProject || props.useWideSplit ? props.onOpenProjectSwitcher : undefined}
        onOpenTodayJournal={() =>
          fileEditing.confirmLeaveIfDirty(
            () =>
              void runMobileOpenTodayJournal({
                projectId: projectId!,
                detail: props.detail,
                supportsV10: props.supportsV10,
                language,
                openOrCreateProjectJournal: props.openOrCreateProjectJournal,
                createProjectEntry: props.createProjectEntry,
                refreshDir: treeSync.refreshDirAndTree,
                openFileRelPath: props.openFileRelPath,
              }),
          )
        }
        onCreateFreshSession={props.onCreateFreshSession}
        onOpenHistory={props.onOpenHistorySheet}
        onOpenSwitcher={props.onOpenMemberSwitcher}
        onOpenSettings={props.onOpenSettings}
      />

      <MobileProjectOfflineBanner
        theme={theme}
        language={language}
        visible={!props.canLoadProject}
        detail={props.detail}
      />
      {props.draft && props.draft.projectId === projectId && canWriteOffline(props.draft, props.draft.projectId) ? (
        <ProjectDraftEditor draft={props.draft} onClose={() => props.setDraft(undefined)} />
      ) : null}

      <MobileProjectWorkspaceBody
        loading={props.loading}
        theme={theme}
        language={language}
        useWideSplit={props.useWideSplit}
        viewportWidth={props.viewportWidth}
        padTopTab={padWorkbench.padTopTab}
        showDockedRail={padWorkbench.geometry.showDockedRail}
        canUseRailDrawer={padWorkbench.geometry.canUseRailDrawer}
        railDrawerOpen={padWorkbench.railDrawerOpen}
        railDrawerWidth={padWorkbench.geometry.drawerWidth}
        onCloseRailDrawer={padWorkbench.closeRailDrawer}
        hasActiveStageTarget={props.hasActiveStageTarget}
        displayedChatMode={padWorkbench.geometry.displayedChatMode}
        layoutPrefs={padWorkbench.layoutPrefs}
        effectiveRailWidth={padWorkbench.geometry.effectiveRailWidth}
        effectiveSplitChatWidth={padWorkbench.geometry.effectiveSplitChatWidth}
        effectiveContextRailWidth={padWorkbench.geometry.effectiveContextRailWidth}
        phoneImmersiveDocOpen={false}
        padRailTab={props.padRailTab}
        phoneTab={props.phoneTab}
        padRailOptions={props.padRailOptions}
        phoneTabOptions={props.phoneTabOptions}
        allConvs={props.allConvs}
        boundMembers={props.boundMembers}
        effectiveSessionId={props.effectiveSessionId}
        minimizedRuntimeState={padWorkbench.minimizedRuntimeState}
        activeAssistantName={props.activeName}
        activeBot={props.activeBot}
        activeGroup={props.activeGroup}
        activeGroupMembers={props.activeGroupMembers}
        openedFileRelPath={props.openedFile?.relPath}
        canChatInProject={props.canChatInProject}
        canEdit={props.canEdit}
        isOnline={props.isOnline}
        convActions={convActions}
        onResizeRail={(width) => padWorkbench.patchLayoutPrefs({ railWidth: width, railCollapsed: false })}
        onCollapseRail={() => padWorkbench.patchLayoutPrefs({ railCollapsed: true })}
        onResizeSplitChat={(width) => padWorkbench.patchLayoutPrefs({ splitChatWidth: width })}
        onChangeFloatingRect={(floatingRect) => padWorkbench.patchLayoutPrefs({ floatingRect })}
        onChangeMinimizedCorner={(minimizedCorner) => padWorkbench.patchLayoutPrefs({ minimizedCorner })}
        onExpandFromMinimized={padWorkbench.expandChat}
        onChangePadRailTab={props.onChangePadRailTab}
        onChangePhoneTab={props.onChangePhoneTab}
        onSelectConversation={props.onSelectConversation}
        onOpenRefFile={props.onOpenRefFile}
        renderFileBrowser={props.renderFileBrowser}
        renderChecklistPane={renderChecklistPane}
        renderStagePrimary={props.renderStagePrimary}
        renderFloatingChatHeader={renderPadChatHeader}
        renderChatPane={(includeInlineHeader) =>
          props.renderChatPaneWithHeader(includeInlineHeader ? renderPadChatHeader() : undefined)
        }
        renderFlowsView={renderFlowsView}
        renderTasksView={renderTasksView}
      />

      <MobileProjectPadQuickOpenHost
        state={padWorkbench.quickOpenState}
        theme={theme}
        language={language}
        projectId={projectId}
        activeFolderScope={treeSync.stageFolderRelDir || props.relDir}
        tabs={treeSync.tabsCtrl.tabs}
        closedTabs={treeSync.tabsCtrl.closedTabs}
        canEdit={props.canEdit}
        isOnline={props.isOnline}
        supportsSearch={props.supportsV2}
        createProjectEntry={props.createProjectEntry}
        refreshDirAndTree={treeSync.refreshDirAndTree}
        onOpenFile={(rel) => props.onOpenFileAtLine(rel)}
        onOpenConversation={props.onSelectConversation}
        onClose={padWorkbench.closeQuickSearch}
      />
    </>
  );
}
