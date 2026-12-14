import React, { useCallback } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  stopMobileSpeechTts,
  togglePauseMobileSpeechTts,
  useMobileSpeechTtsStore,
} from '../features/media/mobileSpeechTts';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { Reicon } from './Reicon';
import { useMobileToastSnapshot } from './toast/useMobileToast';

function ActiveMobileSpeechTtsPill({ language }: { language: MobileLanguage }) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const keyboard = useReanimatedKeyboardAnimation();
  const toastSnapshot = useMobileToastSnapshot();
  const tts = useMobileSpeechTtsStore();

  const safeBase = insets.bottom + 14;
  const fixedFloor = toastSnapshot.bottomClearance > 0 ? toastSnapshot.bottomClearance + 10 : 0;
  const closedComposerFloor = toastSnapshot.composerClosedBottom > 0 ? toastSnapshot.composerClosedBottom + 10 : 0;
  const toastLift = toastSnapshot.items.length > 0 ? 50 : 0;
  const closedBottom = Math.max(safeBase, fixedFloor, closedComposerFloor) + toastLift;
  const composerHeight = toastSnapshot.composerHeight;

  const containerStyle = useAnimatedStyle(() => {
    const kbHeight = Math.max(0, -keyboard.height.value);
    if (kbHeight > 1) {
      const openComposerFloor = composerHeight > 0 ? kbHeight + composerHeight + 10 : kbHeight + 12;
      return { bottom: Math.max(safeBase, fixedFloor, openComposerFloor) + toastLift };
    }
    return { bottom: closedBottom };
  }, [closedBottom, composerHeight, fixedFloor, safeBase, toastLift]);

  const handleOpenSource = useCallback(() => {
    if (!tts.entityId || !tts.targetKind) return;
    if (tts.targetKind === 'bot') {
      router.push({
        pathname: '/bots/[botId]',
        params: {
          botId: tts.entityId,
          ...(tts.sessionId ? { sessionId: tts.sessionId } : {}),
        },
      });
    } else if (tts.targetKind === 'group') {
      router.push({
        pathname: '/groups/[groupId]',
        params: {
          groupId: tts.entityId,
          ...(tts.sessionId ? { sessionId: tts.sessionId } : {}),
        },
      });
    }
  }, [tts.entityId, tts.sessionId, tts.targetKind]);

  const isPaused = tts.status === 'paused';
  const sourceLabel =
    tts.entityName || tMobile(language, isPaused ? 'mobile.bots.readAloudPaused' : 'mobile.bots.readingAloud');

  return (
    <Animated.View pointerEvents="box-none" style={[styles.region, containerStyle]}>
      <View
        style={[
          styles.pill,
          {
            backgroundColor: theme.colors.surfaceL3,
            borderColor: theme.colors.fieldBorder,
          },
        ]}
        testID="mobileSpeechTts.bar"
      >
        <Pressable
          onPress={handleOpenSource}
          disabled={!tts.entityId || !tts.targetKind}
          style={styles.infoArea}
          accessibilityRole="button"
          accessibilityLabel={sourceLabel}
        >
          <View style={[styles.iconBadge, { backgroundColor: theme.colors.quiet }]}>
            <Reicon name="volume" color={theme.colors.accent} size={14} boxSize={16} />
          </View>
          <View style={styles.textCol}>
            <Text style={[styles.sourceText, { color: theme.colors.text }]} numberOfLines={1}>
              {sourceLabel}
              {tts.chunkCount > 1 ? ` · ${tts.chunkIndex + 1}/${tts.chunkCount}` : ''}
            </Text>
            {tts.excerpt ? (
              <Text style={[styles.excerptText, { color: theme.colors.muted }]} numberOfLines={1}>
                {tts.excerpt}
              </Text>
            ) : null}
          </View>
        </Pressable>

        <View style={styles.controls}>
          <Pressable
            onPress={togglePauseMobileSpeechTts}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, isPaused ? 'mobile.bots.resumeReading' : 'mobile.bots.pauseReading')}
            testID="mobileSpeechTts.togglePause"
            style={({ pressed }) => [
              styles.ctrlBtn,
              { backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet },
            ]}
          >
            <Reicon name={isPaused ? 'play' : 'pause'} color={theme.colors.text} size={14} boxSize={16} />
          </Pressable>
          <Pressable
            onPress={stopMobileSpeechTts}
            hitSlop={6}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'mobile.bots.stopReading')}
            testID="mobileSpeechTts.stop"
            style={({ pressed }) => [
              styles.ctrlBtn,
              { backgroundColor: pressed ? theme.colors.selected : theme.colors.quiet },
            ]}
          >
            <Reicon name="stop" color={theme.colors.text} size={13} boxSize={16} />
          </Pressable>
        </View>
      </View>
    </Animated.View>
  );
}

/**
 * Global L3 floating Read Aloud control pill mounted beside `MobileToastHost`.
 * Renders nothing while idle so keyboard hooks incur zero overhead during normal usage.
 */
export const MobileSpeechTtsBar = React.memo(function MobileSpeechTtsBar({ language }: { language: MobileLanguage }) {
  const status = useMobileSpeechTtsStore((s) => s.status);
  if (status === 'idle') return null;
  return <ActiveMobileSpeechTtsPill language={language} />;
});

const styles = StyleSheet.create({
  region: {
    position: 'absolute',
    left: 16,
    right: 16,
    alignItems: 'center',
    zIndex: 155,
  },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    width: '100%',
    maxWidth: 460,
    minHeight: 46,
    paddingVertical: 7,
    paddingLeft: 10,
    paddingRight: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    ...Platform.select({
      ios: {
        shadowColor: MOBILE_OVERLAY_COLORS.shadow,
        shadowOpacity: 0.12,
        shadowRadius: 14,
        shadowOffset: { width: 0, height: 6 },
      },
      android: {
        elevation: 6,
      },
    }),
  },
  infoArea: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
  },
  iconBadge: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  textCol: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  sourceText: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  excerptText: {
    fontSize: 11.5,
  },
  controls: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  ctrlBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
