import type { ConversationRuntimeState } from '@tidehand/composer-kit';
import * as Haptics from 'expo-haptics';
import { useCallback, useMemo } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, { runOnJS, useAnimatedStyle, useSharedValue, withSpring } from 'react-native-reanimated';
import { MobileBotAvatar, MobileGroupAvatar } from '../../../components/EntityAvatar';
import { Reicon } from '../../../components/Reicon';
import { SessionStateIndicator } from '../../../components/SessionStateIndicator';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import type { MobileBotSummary } from '../../bots/botChatStore';
import type { MobileGroupChat } from '../../groups/groupChatStore';
import type { ProjectMinimizedCorner } from '../layout/projectPadLayoutTypes';

export interface ProjectMinimizedAssistantPillProps {
  theme: MobileTheme;
  language: MobileLanguage;
  corner: ProjectMinimizedCorner;
  runtimeState: ConversationRuntimeState;
  activeAssistantName: string;
  activeBot?: MobileBotSummary;
  activeGroup?: MobileGroupChat;
  activeGroupMembers?: readonly MobileBotSummary[];
  rightClearanceOffset?: number;
  onExpand: () => void;
  onChangeCorner: (corner: ProjectMinimizedCorner) => void;
}

/**
 * Dynamic 6-state minimized L3 assistant capsule for Pad reading sessions.
 * Surfaces live streaming pulse, `Needs you` badge, unread dot, and error alert icon,
 * and supports horizontal drag/flick snapping between bottom-left and bottom-right corners.
 */
export function ProjectMinimizedAssistantPill(props: ProjectMinimizedAssistantPillProps) {
  const { theme, language, corner, runtimeState } = props;
  const c = theme.colors;
  const dragX = useSharedValue(0);

  const commitCorner = useCallback(
    (dx: number, vx: number) => {
      const projected = dx + vx * 0.12;
      if (corner === 'bottom-right' && projected < -80) {
        props.onChangeCorner('bottom-left');
        void Haptics.selectionAsync().catch(() => {
          // Ignore haptics errors.
        });
      } else if (corner === 'bottom-left' && projected > 80) {
        props.onChangeCorner('bottom-right');
        void Haptics.selectionAsync().catch(() => {
          // Ignore haptics errors.
        });
      }
    },
    [corner, props],
  );

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .activeOffsetX([-12, 12])
        .onUpdate((e) => {
          'worklet';
          dragX.value = e.translationX;
        })
        .onEnd((e) => {
          'worklet';
          dragX.value = withSpring(0, { damping: 22, stiffness: 260 });
          runOnJS(commitCorner)(e.translationX, e.velocityX);
        })
        .onFinalize(() => {
          'worklet';
          dragX.value = withSpring(0, { damping: 22, stiffness: 260 });
        }),
    [commitCorner, dragX],
  );

  const animStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: dragX.value }],
  }));

  const rightInset = 18 + Math.max(0, Math.round(props.rightClearanceOffset ?? 0));

  return (
    <GestureDetector gesture={panGesture}>
      <Animated.View
        style={[styles.anchorWrap, corner === 'bottom-left' ? { left: 18 } : { right: rightInset }, animStyle]}
      >
        <Pressable
          onPress={props.onExpand}
          testID="projectViewer.floatingAssistantPill"
          accessibilityRole="button"
          style={({ pressed }) => [
            styles.pill,
            {
              backgroundColor: pressed ? c.selected : c.surfaceL3,
              borderColor: c.fieldBorder,
              shadowColor: MOBILE_OVERLAY_COLORS.shadow,
            },
          ]}
        >
          {props.activeBot ? (
            <MobileBotAvatar bot={props.activeBot} size={20} />
          ) : props.activeGroup && (props.activeGroupMembers?.length ?? 0) > 0 ? (
            <MobileGroupAvatar
              members={props.activeGroupMembers!}
              fallbackId={props.activeGroup.id}
              fallbackName={props.activeGroup.name}
              size={20}
            />
          ) : (
            <Reicon name="messageSquare" color={c.accent} size={14} boxSize={20} />
          )}

          <Text style={[styles.label, { color: c.text }]} numberOfLines={1}>
            {props.activeAssistantName || tMobile(language, 'mobile.projects.tabChat')}
          </Text>

          {runtimeState === 'awaiting' ? (
            <View style={[styles.awaitBadge, { backgroundColor: c.quiet, borderColor: c.warning }]}>
              <SessionStateIndicator state="awaiting" />
              <Text style={[styles.awaitText, { color: c.warning }]} numberOfLines={1}>
                {tMobile(language, 'common.session.statusAwaiting')}
              </Text>
            </View>
          ) : runtimeState !== 'idle' && runtimeState !== 'draft' ? (
            <SessionStateIndicator state={runtimeState} />
          ) : (
            <Reicon name="arrowUpRight" color={c.muted} size={12} boxSize={15} />
          )}
        </Pressable>
      </Animated.View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  anchorWrap: {
    position: 'absolute',
    bottom: 14,
    zIndex: 40,
  },
  pill: {
    height: 40,
    paddingLeft: 9,
    paddingRight: 13,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    maxWidth: 260,
    shadowOffset: { width: 0, height: 5 },
    shadowOpacity: 0.13,
    shadowRadius: 14,
    elevation: 7,
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    flexShrink: 1,
    maxWidth: 132,
  },
  awaitBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  awaitText: {
    fontSize: 10.5,
    fontWeight: '600',
  },
});
