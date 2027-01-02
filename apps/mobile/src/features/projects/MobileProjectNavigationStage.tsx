import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import type { ReactNode } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { PaneWidthProvider } from '../../components/ResponsiveLayout';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { ProjectFloatingChatWindow } from './chat/ProjectFloatingChatWindow';
import { ProjectMinimizedAssistantPill } from './chat/ProjectMinimizedAssistantPill';
import { computeMaxSplitChatWidth } from './layout/projectPadLayoutGeometry';
import {
  PAD_RAIL_DEFAULT_WIDTH,
  PAD_RAIL_MAX_WIDTH,
  PAD_RAIL_MIN_WIDTH,
  PAD_RAIL_SNAP_COLLAPSE_THRESHOLD,
  PAD_SPLIT_CHAT_DEFAULT_WIDTH,
  PAD_SPLIT_CHAT_MIN_WIDTH,
  type PersistedProjectPadLayoutPrefs,
  type ProjectMinimizedCorner,
  type ProjectPadChatMode,
  type ProjectPadFloatingRect,
  type ProjectPadRailTab,
  type ProjectPadTopTab,
} from './layout/projectPadLayoutTypes';
import { ProjectPadOverlayRailDrawer } from './layout/ProjectPadOverlayRailDrawer';
import { ProjectPaneResizer } from './layout/ProjectPaneResizer';
import { MobileProjectConversationsList } from './MobileProjectConversationsSheet';
import { MobileSlidingSegmentedControl } from './MobileProjectPrimitives';
import { ProjectAdaptiveStage } from './ProjectAdaptiveStage';
import type { MobileProjectConversationSummary } from './projectClient';
import { projectDetailStyles as styles } from './projectDetailStyles';
import type { useProjectConversationActions } from './useProjectConversationActions';

export type MobileProjectPhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
export type MobileProjectPadRailTab = ProjectPadRailTab;

export function MobileProjectWorkspaceBody(props: {
  loading: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  useWideSplit: boolean;
  viewportWidth: number;
  padTopTab: ProjectPadTopTab;
  showDockedRail: boolean;
  canUseRailDrawer: boolean;
  railDrawerOpen: boolean;
  railDrawerWidth: number;
  onCloseRailDrawer: () => void;
  hasActiveStageTarget: boolean;
  displayedChatMode: ProjectPadChatMode;
  layoutPrefs: PersistedProjectPadLayoutPrefs;
  effectiveRailWidth: number;
  effectiveSplitChatWidth: number;
  effectiveContextRailWidth: number;
  phoneImmersiveDocOpen: boolean;
  padRailTab: MobileProjectPadRailTab;
  phoneTab: MobileProjectPhoneTab;
  padRailOptions: Array<{ value: MobileProjectPadRailTab; label: string }>;
  phoneTabOptions: Array<{ value: MobileProjectPhoneTab; label: string; dot?: boolean }>;
  allConvs: readonly MobileProjectConversationSummary[];
  boundMembers: Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
  effectiveSessionId?: string;
  minimizedRuntimeState: ConversationRuntimeState;
  activeAssistantName: string;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  openedFileRelPath?: string;
  canChatInProject: boolean;
  canEdit: boolean;
  isOnline: boolean;
  convActions: ReturnType<typeof useProjectConversationActions>;
  onResizeRail: (width: number) => void;
  onCollapseRail: () => void;
  onResizeSplitChat: (width: number) => void;
  onChangeFloatingRect: (rect: ProjectPadFloatingRect) => void;
  onChangeMinimizedCorner: (corner: ProjectMinimizedCorner) => void;
  onExpandFromMinimized: () => void;
  onChangePadRailTab: (next: MobileProjectPadRailTab) => void;
  onChangePhoneTab: (next: MobileProjectPhoneTab) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onOpenRefFile: (relPath: string) => void;
  renderFileBrowser: (selectedPath?: string) => ReactNode;
  renderChecklistPane: () => ReactNode;
  renderStagePrimary: (wide: boolean) => ReactNode;
  renderFloatingChatHeader: () => ReactNode;
  renderChatPane: (includeInlineHeader: boolean) => ReactNode;
  renderFlowsView: () => ReactNode;
  renderTasksView: () => ReactNode;
}) {
  const { theme, language, convActions } = props;

  if (props.loading) {
    return (
      <View style={styles.centerWrap}>
        <ActivityIndicator color={theme.colors.accent} />
      </View>
    );
  }

  const renderPadRailInner = (paneWidth: number) => (
    <PaneWidthProvider width={paneWidth}>
      <View style={styles.padSegMargin}>
        <MobileSlidingSegmentedControl
          theme={theme}
          options={props.padRailOptions}
          value={props.padRailTab}
          onChange={props.onChangePadRailTab}
        />
      </View>
      {props.padRailTab === 'files' ? (
        props.renderFileBrowser(props.openedFileRelPath)
      ) : props.padRailTab === 'checklist' ? (
        props.renderChecklistPane()
      ) : (
        <MobileProjectConversationsList
          theme={theme}
          language={language}
          conversations={props.allConvs}
          enrichConversations={convActions.enrichConversations}
          boundMembers={props.boundMembers}
          activeSessionId={props.effectiveSessionId}
          openedFileRelPath={props.openedFileRelPath}
          canManageSessions={props.canChatInProject}
          canExportSessions={props.isOnline}
          canSaveToNote={props.canEdit && props.isOnline}
          onSelectConversation={(conv) => {
            props.onCloseRailDrawer();
            props.onSelectConversation(conv);
          }}
          onSearchConversations={convActions.handleSearchProjectConversations}
          onStop={convActions.handleStopConversation}
          onTogglePin={convActions.handleTogglePinConversation}
          onRename={convActions.handleRenameConversation}
          onMarkRead={convActions.handleMarkConversationRead}
          onCompact={convActions.handleCompactConversation}
          onExport={convActions.handleExportConversation}
          onSaveToNote={convActions.handleSaveConversationToNote}
          onOpenInFullPage={convActions.handleOpenInFullPage}
          onOpenRefFile={(rel) => {
            props.onCloseRailDrawer();
            props.onOpenRefFile(rel);
          }}
          onArchive={convActions.handleArchiveConversation}
          onRestore={convActions.handleRestoreConversation}
          onDelete={convActions.handleDeleteConversation}
          onCleanupEmpty={convActions.handleCleanupEmptyConversations}
        />
      )}
    </PaneWidthProvider>
  );

  if (props.useWideSplit && props.padTopTab !== 'home') {
    return (
      <View style={{ flex: 1, backgroundColor: theme.colors.background }}>
        <View style={{ flex: 1, width: '100%', maxWidth: 880, alignSelf: 'center' }}>
          {props.padTopTab === 'flows' ? props.renderFlowsView() : props.renderTasksView()}
        </View>
      </View>
    );
  }

  const navigationNode = props.useWideSplit ? (
    props.showDockedRail ? (
      <View
        style={[
          styles.padRail,
          {
            width: props.effectiveRailWidth,
            backgroundColor: theme.colors.surface,
            borderRightColor: theme.colors.border,
          },
        ]}
        testID="projectPad.dockedLeftRail"
      >
        {renderPadRailInner(props.effectiveRailWidth)}
      </View>
    ) : null
  ) : props.phoneImmersiveDocOpen ? null : (
    <View style={[styles.phoneSegBar, { borderBottomColor: theme.colors.border }]}>
      <MobileSlidingSegmentedControl
        theme={theme}
        options={props.phoneTabOptions}
        value={props.phoneTab}
        onChange={props.onChangePhoneTab}
      />
    </View>
  );

  const maxSplitWidth = Math.max(
    PAD_SPLIT_CHAT_MIN_WIDTH,
    computeMaxSplitChatWidth(props.viewportWidth, props.effectiveRailWidth),
  );

  const showInlineChat = props.useWideSplit
    ? props.displayedChatMode === 'full' || props.displayedChatMode === 'split'
    : props.phoneTab === 'chat';

  return (
    <ProjectAdaptiveStage
      wide={props.useWideSplit}
      split={props.useWideSplit && props.hasActiveStageTarget && props.displayedChatMode === 'split'}
      chatWidth={props.effectiveSplitChatWidth}
      border={theme.colors.border}
      navigation={navigationNode}
      railResizer={
        props.showDockedRail ? (
          <ProjectPaneResizer
            theme={theme}
            value={props.effectiveRailWidth}
            defaultValue={PAD_RAIL_DEFAULT_WIDTH}
            min={PAD_RAIL_MIN_WIDTH}
            max={PAD_RAIL_MAX_WIDTH}
            side="left"
            snapCollapseThreshold={PAD_RAIL_SNAP_COLLAPSE_THRESHOLD}
            accessibilityLabel={tMobile(language, 'mobile.projects.resizePaneLabel')}
            testID="projectPad.leftRailResizer"
            onResize={props.onResizeRail}
            onSnapCollapse={props.onCollapseRail}
          />
        ) : null
      }
      viewer={
        props.hasActiveStageTarget && (props.useWideSplit || props.phoneTab === 'files')
          ? props.renderStagePrimary(props.useWideSplit)
          : null
      }
      chatResizer={
        props.useWideSplit && props.hasActiveStageTarget && props.displayedChatMode === 'split' ? (
          <ProjectPaneResizer
            theme={theme}
            value={props.effectiveSplitChatWidth}
            defaultValue={PAD_SPLIT_CHAT_DEFAULT_WIDTH}
            min={PAD_SPLIT_CHAT_MIN_WIDTH}
            max={maxSplitWidth}
            side="right"
            accessibilityLabel={tMobile(language, 'mobile.projects.resizePaneLabel')}
            testID="projectPad.splitChatResizer"
            onResize={props.onResizeSplitChat}
          />
        ) : null
      }
      chat={showInlineChat ? props.renderChatPane(props.useWideSplit) : null}
      floatingOverlay={({ width: stW, height: stH }) =>
        !props.canChatInProject || !props.hasActiveStageTarget ? null : props.displayedChatMode === 'floating' ? (
          <ProjectFloatingChatWindow
            theme={theme}
            rect={props.layoutPrefs.floatingRect}
            stageWidth={stW}
            stageHeight={stH}
            contextRailWidth={props.effectiveContextRailWidth}
            header={props.renderFloatingChatHeader()}
            onChangeRect={props.onChangeFloatingRect}
          >
            {props.renderChatPane(false)}
          </ProjectFloatingChatWindow>
        ) : props.displayedChatMode === 'minimized' ? (
          <ProjectMinimizedAssistantPill
            theme={theme}
            language={language}
            corner={props.layoutPrefs.minimizedCorner}
            runtimeState={props.minimizedRuntimeState}
            activeAssistantName={props.activeAssistantName}
            activeBot={props.activeBot}
            activeGroup={props.activeGroup}
            activeGroupMembers={props.activeGroupMembers}
            rightClearanceOffset={props.effectiveContextRailWidth}
            onExpand={props.onExpandFromMinimized}
            onChangeCorner={props.onChangeMinimizedCorner}
          />
        ) : null
      }
      drawerOverlay={
        props.canUseRailDrawer ? (
          <ProjectPadOverlayRailDrawer
            visible={props.railDrawerOpen}
            width={props.railDrawerWidth}
            theme={theme}
            onClose={props.onCloseRailDrawer}
          >
            {renderPadRailInner(props.railDrawerWidth)}
          </ProjectPadOverlayRailDrawer>
        ) : null
      }
      other={
        props.useWideSplit
          ? null
          : props.phoneTab === 'files' && !props.hasActiveStageTarget
            ? props.renderFileBrowser()
            : props.phoneTab === 'flows'
              ? props.renderFlowsView()
              : props.phoneTab === 'tasks'
                ? props.renderTasksView()
                : null
      }
    />
  );
}
