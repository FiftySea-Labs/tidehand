import React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { formatEntityHeaderTitle, type ConnectionState } from '@tidehand/remote-protocol';
import { computeBotHeaderRunSummary } from '../../features/bots/bot-chat-helpers';
import { botChatScreenStyles as styles } from '../../features/bots/botChatScreenStyles';
import type { MobileBotSummary, MobileConversationItem } from '../../features/bots/botChatStore';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { BotHeaderAvatar } from '../avatar/BotHeaderAvatar';
import { ConnectionDot } from '../ConnectionDot';
import { LiquidGlassSurface } from '../LiquidGlassSurface';
import { Reicon } from '../Reicon';
import { useFloatingHeaderCentering } from '../useFloatingHeaderCentering';
import { useVisualConnectionIndicator } from '../useVisualConnectionIndicator';

export interface BotChatFloatingHeaderProps {
  readonly topOffset: number;
  readonly showRail: boolean;
  readonly leadingIcon: 'sidebar' | 'back';
  readonly language: MobileLanguage;
  readonly bot: MobileBotSummary | undefined;
  readonly botId: string | undefined;
  readonly activeConversation: MobileConversationItem | undefined;
  readonly conversations: readonly MobileConversationItem[];
  readonly connectionState: ConnectionState;
  readonly isStreaming: boolean;
  readonly isWaiting: boolean;
  readonly canCreateSession?: boolean;
  readonly onBackOrToggleSidebar: () => void;
  readonly onOpenSessions: () => void;
  readonly onCreateSession?: () => void;
  readonly onOpenMoreMenu: () => void;
}

/**
 * Floating Liquid Glass top bar for 1:1 BOT conversations:
 * leading back/sidebar control, geometrically centered entity + session pill, and trailing overflow button.
 */
export const BotChatFloatingHeader = React.memo(function BotChatFloatingHeader(props: BotChatFloatingHeaderProps) {
  const {
    topOffset,
    showRail,
    leadingIcon,
    language,
    bot,
    botId,
    activeConversation,
    conversations,
    connectionState,
    isStreaming,
    isWaiting,
    canCreateSession,
    onBackOrToggleSidebar,
    onOpenSessions,
    onCreateSession,
    onOpenMoreMenu,
  } = props;
  const { theme } = useMobileTheme();
  const centering = useFloatingHeaderCentering();

  const { runningCount, hasAwaiting, hasErr } = computeBotHeaderRunSummary(conversations, isStreaming);
  const connIndicator = useVisualConnectionIndicator(connectionState);
  const headerTitle = formatEntityHeaderTitle(
    bot?.name,
    activeConversation?.title,
    botId ?? 'BOT',
    conversations.length > 1,
    activeConversation?.titleSource,
  );
  const showQuickNew = Boolean(canCreateSession && onCreateSession);

  return (
    <View
      pointerEvents="box-none"
      onLayout={centering.onHeaderLayout}
      style={[styles.floatingHeader, { top: topOffset }]}
    >
      <Pressable
        onPress={() => {
          if (Platform.OS === 'ios') {
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
          }
          onBackOrToggleSidebar();
        }}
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
          <Reicon name={leadingIcon} color={theme.colors.text} size={18} />
        </LiquidGlassSurface>
      </Pressable>

      <View pointerEvents="box-none" onLayout={centering.onSlotLayout} style={styles.titlePillCenterLayer}>
        <Pressable
          testID="chat.headerSessionSwitcher"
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
            {bot ? (
              <BotHeaderAvatar
                bot={bot}
                running={isStreaming || runningCount > 0}
                waiting={hasAwaiting || isWaiting}
                failed={hasErr}
              />
            ) : null}
            <ConnectionDot status={connIndicator.status} size={8} />
            <Text
              style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600', flexShrink: 1 }}
              numberOfLines={1}
            >
              {headerTitle}
            </Text>
            {runningCount > 0 ? (
              <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }}>
                · {tMobile(language, 'common.session.runningCount', { count: runningCount })}
              </Text>
            ) : null}
            <Reicon name="chevronDown" color={theme.colors.muted} size={13} boxSize={15} />
          </LiquidGlassSurface>
        </Pressable>
      </View>

      <View style={[styles.headerRightActions, styles.headerEdgeControl]}>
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
              testID="chat.headerNewSessionButton"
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
                onOpenMoreMenu();
              }}
              hitSlop={{ top: 6, bottom: 6, left: 0, right: 6 }}
              accessibilityRole="button"
              accessibilityLabel={tMobile(language, 'common.action.moreActions')}
              testID="chat.headerMoreButton"
              style={styles.dualGlassHalfBtn}
            >
              <Reicon name="moreHorizontal" color={theme.colors.text} size={18} />
            </Pressable>
          </LiquidGlassSurface>
        ) : (
          <Pressable
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              }
              onOpenMoreMenu();
            }}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.moreActions')}
            testID="chat.headerMoreButton"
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
  );
});
