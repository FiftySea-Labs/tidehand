import type { ReactNode } from 'react';
import { ActivityIndicator, View } from 'react-native';
import { PaneWidthProvider } from '../../components/ResponsiveLayout';
import type { MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import { MobileProjectConversationsList } from './MobileProjectConversationsSheet';
import { MobileSlidingSegmentedControl } from './MobileProjectPrimitives';
import { ProjectAdaptiveStage } from './ProjectAdaptiveStage';
import type { MobileProjectConversationSummary } from './projectClient';
import { projectDetailStyles as styles } from './projectDetailStyles';
import type { useProjectConversationActions } from './useProjectConversationActions';

export type MobileProjectPhoneTab = 'chat' | 'files' | 'flows' | 'tasks';
export type MobileProjectPadRailTab = 'files' | 'history' | 'flows' | 'tasks';

export function MobileProjectWorkspaceBody(props: {
  loading: boolean;
  theme: MobileTheme;
  language: MobileLanguage;
  useWideSplit: boolean;
  hasOpenedFile: boolean;
  padShowSplitChat: boolean;
  phoneImmersiveDocOpen: boolean;
  padRailWidth: number;
  padChatWidth: number;
  padRailTab: MobileProjectPadRailTab;
  phoneTab: MobileProjectPhoneTab;
  padRailOptions: Array<{ value: MobileProjectPadRailTab; label: string }>;
  phoneTabOptions: Array<{ value: MobileProjectPhoneTab; label: string }>;
  allConvs: readonly MobileProjectConversationSummary[];
  boundMembers: Array<{ kind: 'bot' | 'group'; id: string; name: string }>;
  effectiveSessionId?: string;
  openedFileRelPath?: string;
  canChatInProject: boolean;
  canEdit: boolean;
  isOnline: boolean;
  convActions: ReturnType<typeof useProjectConversationActions>;
  onChangePadRailTab: (next: MobileProjectPadRailTab) => void;
  onChangePhoneTab: (next: MobileProjectPhoneTab) => void;
  onSelectConversation: (conv: MobileProjectConversationSummary) => void;
  onOpenRefFile: (relPath: string) => void;
  renderFileBrowser: (selectedPath?: string) => ReactNode;
  renderFileViewer: (wide: boolean) => ReactNode;
  renderChatPane: () => ReactNode;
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

  const navigationNode = props.useWideSplit ? (
    <View
      style={[
        styles.padRail,
        {
          width: props.padRailWidth,
          backgroundColor: theme.colors.surface,
          borderRightColor: theme.colors.border,
        },
      ]}
    >
      <PaneWidthProvider width={props.padRailWidth}>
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
        ) : props.padRailTab === 'history' ? (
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
            onSelectConversation={props.onSelectConversation}
            onSearchConversations={convActions.handleSearchProjectConversations}
            onStop={convActions.handleStopConversation}
            onTogglePin={convActions.handleTogglePinConversation}
            onRename={convActions.handleRenameConversation}
            onMarkRead={convActions.handleMarkConversationRead}
            onCompact={convActions.handleCompactConversation}
            onExport={convActions.handleExportConversation}
            onSaveToNote={convActions.handleSaveConversationToNote}
            onOpenInFullPage={convActions.handleOpenInFullPage}
            onOpenRefFile={props.onOpenRefFile}
            onArchive={convActions.handleArchiveConversation}
            onRestore={convActions.handleRestoreConversation}
            onDelete={convActions.handleDeleteConversation}
            onCleanupEmpty={convActions.handleCleanupEmptyConversations}
          />
        ) : props.padRailTab === 'flows' ? (
          props.renderFlowsView()
        ) : (
          props.renderTasksView()
        )}
      </PaneWidthProvider>
    </View>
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

  return (
    <ProjectAdaptiveStage
      wide={props.useWideSplit}
      split={props.hasOpenedFile}
      chatWidth={props.padChatWidth}
      border={theme.colors.border}
      navigation={navigationNode}
      viewer={
        props.hasOpenedFile && (props.useWideSplit || props.phoneTab === 'files')
          ? props.renderFileViewer(props.useWideSplit)
          : null
      }
      chat={
        (props.useWideSplit ? !props.hasOpenedFile || props.padShowSplitChat : props.phoneTab === 'chat')
          ? props.renderChatPane()
          : null
      }
      other={
        props.useWideSplit
          ? null
          : props.phoneTab === 'files' && !props.hasOpenedFile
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
