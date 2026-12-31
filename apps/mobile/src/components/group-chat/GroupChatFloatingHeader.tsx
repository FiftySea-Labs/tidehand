import { Platform, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { ConnectionState } from '@tidehand/remote-protocol';
import type { MobileBotSummary } from '../../features/bots/botChatStore';
import { formatGroupHeaderTitle } from '../../features/groups/group-chat-helpers';
import type { MobileGroupChat, MobileGroupSession } from '../../features/groups/groupChatStore';
import type { MobileLanguage } from '../../i18n';
import { tMobile } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { GroupHeaderAvatar } from '../avatar/GroupHeaderAvatar';
import { ConnectionDot } from '../ConnectionDot';
import { LiquidGlassSurface } from '../LiquidGlassSurface';
import { MobileChatTopScrim } from '../MobileChatTopScrim';
import { Reicon } from '../Reicon';
import { useFloatingHeaderCentering } from '../useFloatingHeaderCentering';
import { useVisualConnectionIndicator } from '../useVisualConnectionIndicator';
import { resolveMobileChatTopScrimHeight } from '../../features/bots/mobileChatChromeLayers';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

export interface GroupChatFloatingHeaderProps {
  topInset: number;
  topChromeHeight: number;
  showRail: boolean;
  language: MobileLanguage;
  groupChat: MobileGroupChat | undefined;
  memberBots: readonly MobileBotSummary[];
  activeSession: MobileGroupSession | undefined;
  sessionsCount: number;
  connectionState: ConnectionState | null | undefined;
  canCreateSession?: boolean;
  onBackOrToggleSidebar: () => void;
  onOpenSessions: () => void;
  onCreateSession?: () => void;
  onOpenInspector: () => void;
}

/**
 * Floating iOS Liquid Glass header + top scrim for standalone Multi-BOT Group Chat screens.
 * Omitted automatically when `EmbeddedGroupChatView` is mounted inside Projects.
 */
export function GroupChatFloatingHeader(props: GroupChatFloatingHeaderProps) {
  const { theme } = useMobileTheme();
  const centering = useFloatingHeaderCentering();
  const {
    topInset,
    topChromeHeight,
    showRail,
    language,
    groupChat,
    memberBots,
    activeSession,
    sessionsCount,
    connectionState,
    canCreateSession,
    onBackOrToggleSidebar,
    onOpenSessions,
    onCreateSession,
    onOpenInspector,
  } = props;
  const connIndicator = useVisualConnectionIndicator(connectionState ?? undefined);
  const showQuickNew = Boolean(canCreateSession && onCreateSession);

  return (
    <>
      <MobileChatTopScrim height={resolveMobileChatTopScrimHeight(topChromeHeight)} />

      <View
        pointerEvents="box-none"
        onLayout={centering.onHeaderLayout}
        style={[styles.floatingHeader, { top: topInset + 8 }]}
      >
        <Pressable
          onPress={onBackOrToggleSidebar}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={showRail ? tMobile(language, 'mobile.base.tabletToggleSidebar') : undefined}
          style={styles.headerEdgeControl}
        >
          <LiquidGlassSurface
            cornerRadius={22}
            glassStyle="regular"
            tintColor={theme.glass.tint}
            contentStyle={styles.circleGlassBtn}
          >
            <Reicon name={showRail ? 'sidebar' : 'back'} color={theme.colors.text} size={18} />
          </LiquidGlassSurface>
        </Pressable>

        <View pointerEvents="box-none" onLayout={centering.onSlotLayout} style={styles.titlePillCenterLayer}>
          <Pressable
            testID="group.headerSessionSwitcher"
            accessibilityRole="button"
            onPress={onOpenSessions}
            onLayout={centering.onPillLayout}
            style={[
              styles.titlePillWrap,
              centering.shiftX !== 0 ? { transform: [{ translateX: centering.shiftX }] } : null,
            ]}
          >
            <LiquidGlassSurface
              cornerRadius={999}
              glassStyle="regular"
              tintColor={theme.glass.tintStrong}
              contentStyle={styles.titlePillContent}
            >
              {groupChat ? <GroupHeaderAvatar groupChat={groupChat} members={memberBots} /> : null}
              <ConnectionDot status={connIndicator.status} size={8} />
              <Text
                style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
                numberOfLines={1}
              >
                {formatGroupHeaderTitle({
                  groupName: groupChat?.name,
                  fallbackGroupLabel: tMobile(language, 'mobile.bots.group'),
                  activeSessionTitle: activeSession?.title,
                  activeSessionTitleSource: activeSession?.titleSource,
                  sessionCount: sessionsCount,
                  memberCount: memberBots.length,
                })}
              </Text>
              <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
            </LiquidGlassSurface>
          </Pressable>
        </View>

        <View style={styles.headerEdgeControl}>
          {showQuickNew ? (
            <LiquidGlassSurface
              cornerRadius={20}
              glassStyle="regular"
              interactive={false}
              tintColor={theme.glass.tint}
              contentStyle={styles.dualGlassCapsule}
            >
              <Pressable
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  onCreateSession?.();
                }}
                hitSlop={{ top: 6, bottom: 6, left: 6, right: 0 }}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'common.session.newConversation')}
                testID="group.headerNewSessionButton"
                style={styles.dualGlassHalfBtn}
              >
                <Reicon name="squarePen" color={theme.colors.text} size={17} />
              </Pressable>
              <View style={[styles.dualGlassDivider, { backgroundColor: theme.colors.border }]} />
              <Pressable
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  onOpenInspector();
                }}
                hitSlop={{ top: 6, bottom: 6, left: 0, right: 6 }}
                accessibilityRole="button"
                accessibilityLabel={tMobile(language, 'mobile.bots.groupDetails')}
                testID="group.headerMoreButton"
                style={styles.dualGlassHalfBtn}
              >
                <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
              </Pressable>
            </LiquidGlassSurface>
          ) : (
            <Pressable
              onPress={onOpenInspector}
              hitSlop={8}
              accessibilityLabel={tMobile(language, 'mobile.bots.groupDetails')}
              testID="group.headerMoreButton"
            >
              <LiquidGlassSurface
                cornerRadius={20}
                glassStyle="regular"
                tintColor={theme.glass.tint}
                contentStyle={styles.circleGlassBtn}
              >
                <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
              </LiquidGlassSurface>
            </Pressable>
          )}
        </View>
      </View>
    </>
  );
}
