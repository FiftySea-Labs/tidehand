import { projectTopicLabels } from '@tidehand/composer-kit';
import * as Haptics from 'expo-haptics';
import { useEffect, useState } from 'react';
import { Alert, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MobileBotAvatar, MobileGroupAvatar } from '../../components/EntityAvatar';
import { Reicon } from '../../components/Reicon';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { mobileToast } from '../../components/toast';
import { useHostSessionStore } from '../../stores/remoteStores';
import type { MobileBotSummary } from '../bots/botChatStore';
import type { MobileGroupChat } from '../groups/groupChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { ProjectPadTopTab } from './layout/projectPadLayoutTypes';
import type { MobileProjectDetail } from './projectClient';
import { projectDetailStyles as styles } from './projectDetailStyles';
import { MobileProjectIdentityBadge, MobileSlidingSegmentedControl } from './MobileProjectPrimitives';

export function MobileProjectDetailHeader(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  detail: MobileProjectDetail | null;
  pendingConsentCount: number;
  useWideSplit: boolean;
  viewportWidth?: number;
  padTopTab?: ProjectPadTopTab;
  padTopTabOptions?: Array<{ value: ProjectPadTopTab; label: string; dot?: boolean }>;
  padRailOpen?: boolean;
  zenMode?: boolean;
  canEnterZenMode?: boolean;
  showNewChat: boolean;
  showTodayJournal?: boolean;
  showHistory?: boolean;
  showSettings: boolean;
  hasMembers: boolean;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers: readonly MobileBotSummary[];
  activeName: string;
  onBack: () => void;
  onTogglePadRail?: () => void;
  onChangePadTopTab?: (tab: ProjectPadTopTab) => void;
  onOpenQuickSearch?: () => void;
  onToggleZenMode?: () => void;
  onSwitchProject?: () => void;
  onOpenTodayJournal?: () => void;
  onCreateFreshSession: () => void;
  onOpenHistory?: () => void;
  onOpenSwitcher: () => void;
  onOpenSettings: () => void;
}) {
  const { theme, language, detail, useWideSplit } = props;
  const insets = useSafeAreaInsets();

  if (useWideSplit && props.zenMode) {
    return (
      <View
        pointerEvents="box-none"
        style={{
          position: 'absolute',
          top: Math.max(8, insets.top + 6),
          right: 14,
          zIndex: 55,
        }}
      >
        <Pressable
          onPress={props.onToggleZenMode}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.zenModeExit')}
          testID="projectHeader.zenExitPill"
          style={{
            flexDirection: 'row',
            alignItems: 'center',
            gap: 5,
            height: 30,
            paddingHorizontal: 11,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: theme.colors.fieldBorder,
            backgroundColor: theme.colors.surfaceL3,
          }}
        >
          <Reicon name="x" color={theme.colors.textSecondary} size={13} boxSize={15} />
          <Text style={{ fontSize: 12, fontWeight: '600', color: theme.colors.text }}>
            {tMobile(language, 'mobile.projects.zenModeExit')}
          </Text>
        </Pressable>
      </View>
    );
  }
  const compactJournalHeader = !useWideSplit && Boolean(props.showTodayJournal && props.onOpenTodayJournal);
  const compactWideHeader = useWideSplit && (props.viewportWidth ?? 1024) < 840;
  const compactBtnStyle = compactJournalHeader ? { width: 31, height: 31, borderRadius: 16 } : undefined;
  const showSubFolder =
    !compactWideHeader &&
    Boolean(detail?.folderLabel) &&
    detail!.folderLabel.toLowerCase().replace(/[-_\s]+/g, '') !==
      detail!.project.name.toLowerCase().replace(/[-_\s]+/g, '');

  return (
    <View
      style={[
        styles.header,
        compactJournalHeader || compactWideHeader ? { paddingHorizontal: 10, gap: 5 } : undefined,
        { borderBottomColor: theme.colors.border },
      ]}
    >
      <Pressable
        onPress={props.onBack}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={tMobile(language, 'mobile.onboarding.voyage.previous')}
        testID="projectDetail.back"
        style={[
          styles.iconBtn,
          compactBtnStyle,
          { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
      >
        <Reicon name="back" color={theme.colors.text} size={16} boxSize={20} />
      </Pressable>

      {useWideSplit && props.padTopTab === 'home' && props.onTogglePadRail ? (
        <Pressable
          onPress={props.onTogglePadRail}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.toggleLeftRail')}
          testID="projectHeader.toggleLeftRail"
          style={[
            styles.iconBtn,
            {
              backgroundColor: props.padRailOpen ? theme.colors.selected : theme.colors.surface,
              borderColor: theme.colors.border,
            },
          ]}
        >
          <Reicon name="sidebar" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {detail ? (
        <MobileProjectIdentityBadge
          theme={theme}
          projectId={detail.project.id}
          icon={detail.project.icon}
          color={detail.project.color}
          templateId={detail.project.templateId}
          pending={props.pendingConsentCount > 0}
          size="sm"
        />
      ) : null}

      <Pressable disabled={!props.onSwitchProject} onPress={props.onSwitchProject} style={styles.headerTitleBox}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <Text style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
            {detail?.project.name ?? tMobile(language, 'mobile.projects.title')}
          </Text>
          {props.onSwitchProject ? (
            <Reicon name="chevronDown" color={theme.colors.muted} size={11} boxSize={14} />
          ) : null}
        </View>
        {showSubFolder ? (
          <Text style={[styles.subTitle, { color: theme.colors.muted }]} numberOfLines={1}>
            {detail?.folderLabel}
          </Text>
        ) : null}
      </Pressable>

      {useWideSplit && props.padTopTab && props.padTopTabOptions && props.onChangePadTopTab ? (
        <View style={compactWideHeader ? { minWidth: 168, maxWidth: 214 } : { minWidth: 220, maxWidth: 280 }}>
          <MobileSlidingSegmentedControl
            theme={theme}
            options={props.padTopTabOptions}
            value={props.padTopTab}
            onChange={props.onChangePadTopTab}
          />
        </View>
      ) : null}

      {useWideSplit ? <View style={{ flex: 1 }} /> : null}

      {props.showTodayJournal && props.onOpenTodayJournal ? (
        <Pressable
          onPress={props.onOpenTodayJournal}
          hitSlop={8}
          accessibilityLabel={tMobile(language, 'mobile.projects.openTodayJournal')}
          style={[
            styles.iconBtn,
            compactBtnStyle,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
          testID="projectHeader.todayJournal"
        >
          <Reicon name="calendar" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {useWideSplit && props.onOpenQuickSearch ? (
        <Pressable
          onPress={props.onOpenQuickSearch}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.quickOpenTitle')}
          testID="projectHeader.quickOpen"
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="search" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {useWideSplit && props.canEnterZenMode && props.onToggleZenMode ? (
        <Pressable
          onPress={props.onToggleZenMode}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.zenMode')}
          testID="projectHeader.zenMode"
          style={[styles.iconBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="maximize" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {!useWideSplit && props.showHistory && props.onOpenHistory ? (
        <Pressable
          onPress={props.onOpenHistory}
          hitSlop={8}
          accessibilityLabel={tMobile(language, 'mobile.projects.historyTitle')}
          style={[
            styles.iconBtn,
            compactBtnStyle,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
          testID="projectHeader.history"
        >
          <Reicon name="clock" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {!useWideSplit && props.showNewChat ? (
        <Pressable
          onPress={props.onCreateFreshSession}
          hitSlop={8}
          accessibilityLabel={tMobile(language, 'mobile.projects.newChat')}
          style={[
            styles.iconBtn,
            compactBtnStyle,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <Reicon name="squarePen" color={theme.colors.text} size={15} boxSize={20} />
        </Pressable>
      ) : null}

      {!useWideSplit && props.hasMembers ? (
        <Pressable
          onPress={() => {
            void Haptics.selectionAsync().catch(() => {});
            props.onOpenSwitcher();
          }}
          accessibilityLabel={props.activeName || 'BOT'}
          style={[
            styles.memberPill,
            !useWideSplit
              ? compactJournalHeader
                ? { paddingHorizontal: 6, height: 31, maxWidth: 44 }
                : { paddingHorizontal: 8, maxWidth: 52 }
              : undefined,
            { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.border },
          ]}
        >
          {props.activeBot ? (
            <MobileBotAvatar bot={props.activeBot} size={18} />
          ) : props.activeGroup && props.activeGroupMembers.length > 0 ? (
            <MobileGroupAvatar
              members={props.activeGroupMembers}
              fallbackId={props.activeGroup.id}
              fallbackName={props.activeGroup.name}
              size={18}
            />
          ) : null}
          {useWideSplit ? (
            <Text style={[styles.memberPillText, { color: theme.colors.text }]} numberOfLines={1}>
              {props.activeName || 'BOT'}
            </Text>
          ) : null}
          <Reicon name="chevronDown" color={theme.colors.muted} size={12} boxSize={14} />
        </Pressable>
      ) : null}

      {props.showSettings ? (
        <Pressable
          onPress={props.onOpenSettings}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'mobile.projects.settingsTitle')}
          testID="projectDetail.settings"
          style={[
            styles.iconBtn,
            compactBtnStyle,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
          ]}
        >
          <Reicon name="moreHorizontal" color={theme.colors.text} size={16} boxSize={20} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function MobileProjectComposerCollar(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  activeFocusRelPath?: string;
  nudge?: { currentFocusDir?: string; newTargetDir?: string; newFileRelPath?: string } | null;
  onDismissFocus: (relPath: string) => void;
  onAcceptNudge: (newFileRelPath?: string) => void;
  onDismissNudge: (newFileRelPath?: string) => void;
}) {
  const { theme, language, activeFocusRelPath, nudge } = props;
  if (!activeFocusRelPath && !nudge) return null;
  return (
    <View
      style={[styles.collarCard, { backgroundColor: theme.colors.surfaceL2, borderColor: theme.colors.fieldBorder }]}
    >
      {activeFocusRelPath ? (
        <View style={styles.collarRow}>
          <Reicon name="fileText" color={theme.colors.muted} size={13} boxSize={16} />
          <Text style={[styles.focusLabel, { color: theme.colors.muted }]} numberOfLines={1}>
            {tMobile(language, 'mobile.projects.readingFocus')}:{' '}
            {activeFocusRelPath.replace(/\/+$/, '').split('/').pop() || activeFocusRelPath}
          </Text>
          <Pressable hitSlop={8} onPress={() => props.onDismissFocus(activeFocusRelPath)}>
            <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
          </Pressable>
        </View>
      ) : null}
      {nudge ? (
        <View style={styles.nudgeRow}>
          <Text
            style={{ fontSize: 12, color: theme.colors.textSecondary }}
            numberOfLines={2}
            accessibilityLabel={tMobile(language, 'mobile.projects.nudgePrefix', {
              dir: nudge.currentFocusDir ?? '',
              target: nudge.newTargetDir ?? '',
            })}
          >
            {tMobile(
              language,
              'mobile.projects.nudgePrefix',
              projectTopicLabels(nudge.currentFocusDir ?? '', nudge.newTargetDir ?? ''),
            )}
          </Text>
          <View style={styles.nudgeActions}>
            <Pressable
              onPress={() => props.onDismissNudge(nudge.newFileRelPath)}
              style={[styles.nudgeBtn, { borderColor: theme.colors.border }]}
            >
              <Text style={[styles.nudgeBtnText, { color: theme.colors.muted }]}>
                {tMobile(language, 'mobile.projects.nudgeStay')}
              </Text>
            </Pressable>
            <Pressable
              onPress={() => props.onAcceptNudge(nudge.newFileRelPath)}
              style={[styles.nudgeBtn, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
            >
              <Text style={[styles.nudgeBtnText, { color: theme.colors.text }]} numberOfLines={1}>
                {tMobile(language, 'mobile.projects.nudgeNewChat')}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

export function MobileProjectOfflineBanner(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  visible: boolean;
  detail?: MobileProjectDetail | null;
}) {
  const { archiveProject } = useRemoteActions();
  const isOnline = useHostSessionStore((s) => s.connectionState.kind === 'online');
  const isOwner = useHostSessionStore((s) => s.effectiveAcl?.isOwner === true);
  const [restoring, setRestoring] = useState(false);
  const [restoredProjectId, setRestoredProjectId] = useState<string | null>(null);
  const project = props.detail?.project;
  const projectId = project?.id;
  useEffect(() => {
    if (!project?.archived && restoredProjectId === projectId) {
      setRestoredProjectId(null);
    }
  }, [project?.archived, projectId, restoredProjectId]);
  const isArchived = Boolean(project?.archived) && restoredProjectId !== projectId;
  const canRestore = Boolean(isOnline && (isOwner || project?.remoteGrantMode === 'manage'));

  if (props.visible) {
    return (
      <View style={[styles.offlineBanner, { borderBottomColor: props.theme.colors.border }]}>
        <View style={[styles.offlineRail, { borderLeftColor: props.theme.colors.fieldBorder }]}>
          <Text style={[styles.offlineText, { color: props.theme.colors.muted }]}>
            {tMobile(props.language, 'mobile.projects.offlineReadOnlyBanner')}
          </Text>
        </View>
      </View>
    );
  }
  if (!isArchived) return null;
  return (
    <View
      style={[
        styles.offlineBanner,
        {
          borderBottomColor: props.theme.colors.border,
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
        },
      ]}
      testID="projectDetail.archivedBanner"
    >
      <View style={[styles.offlineRail, { borderLeftColor: props.theme.colors.warning, flex: 1 }]}>
        <Text style={[styles.offlineText, { color: props.theme.colors.textSecondary }]}>
          {tMobile(props.language, 'mobile.projects.archivedBannerNotice')}
        </Text>
      </View>
      {canRestore && projectId ? (
        <Pressable
          disabled={restoring}
          onPress={() => {
            if (restoring || !projectId) return;
            setRestoring(true);
            void archiveProject({ projectId, archived: false })
              .then(() => {
                setRestoredProjectId(projectId);
                mobileToast.success(tMobile(props.language, 'mobile.projects.projectRestoredToast'));
              })
              .catch((err) => {
                Alert.alert(
                  tMobile(props.language, 'mobile.projects.unarchiveProject'),
                  err instanceof Error ? err.message : String(err),
                );
              })
              .finally(() => setRestoring(false));
          }}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            borderWidth: 1,
            borderColor: props.theme.colors.fieldBorder,
            backgroundColor: props.theme.colors.surfaceL3,
            opacity: restoring ? 0.5 : 1,
          }}
          testID="projectDetail.restoreArchivedBtn"
        >
          <Text style={{ fontSize: 12, fontWeight: '600', color: props.theme.colors.text }}>
            {tMobile(props.language, 'mobile.projects.unarchiveProject')}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export function MobileProjectRolloverNotice(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  rolloverFromSessionId?: string;
  onViewPrevious: (sessionId: string) => void;
}) {
  const { theme, language, rolloverFromSessionId } = props;
  return (
    <View style={[styles.rolloverRail, { borderLeftColor: theme.colors.fieldBorder }]}>
      <Text style={[styles.rolloverText, { color: theme.colors.muted }]}>
        {tMobile(language, 'mobile.projects.rolloverShort')}
      </Text>
      {rolloverFromSessionId ? (
        <Pressable hitSlop={6} onPress={() => props.onViewPrevious(rolloverFromSessionId)} style={styles.rolloverLink}>
          <Text style={[styles.rolloverLinkText, { color: theme.colors.textSecondary }]}>
            · {tMobile(language, 'mobile.projects.rolloverViewPrev')}
          </Text>
          <Reicon name="chevronRight" color={theme.colors.textSecondary} size={12} boxSize={14} />
        </Pressable>
      ) : null}
    </View>
  );
}
