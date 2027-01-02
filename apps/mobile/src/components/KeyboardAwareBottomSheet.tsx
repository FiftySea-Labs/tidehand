import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { currentMobileLanguage, tMobile } from '../i18n';
import {
  Keyboard,
  LayoutAnimation,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type KeyboardEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Animated, { useAnimatedStyle, useSharedValue, withSpring, withTiming } from 'react-native-reanimated';
import {
  computeModalKeyboardLift,
  computeModalPresentation,
  updateTrackedFullHeight,
  type KeyboardFrameMetrics,
} from '../features/ui/keyboardGeometry';
import { EXPANDED_MIN_WIDTH } from '../theme/adaptiveLayout';
import { MOBILE_EASE_OUT, MOBILE_MOTION, MOBILE_SPRING_SHEET } from '../theme/motion';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useMeasuredViewport } from './useMeasuredViewport';
import { useReliableWindowDimensions } from './ResponsiveLayout';
import { SafeModal } from './SafeModal';

/**
 * Tracks the live docked software keyboard clearance across both normal screens and iOS `<Modal>` windows.
 * Uses pure keyboard geometry rules so iPad floating keyboards, hardware keyboard shortcut bars,
 * and Android edge-to-edge layouts never produce bogus bottom padding.
 */
export function useKeyboardHeight(enabled = true, viewport?: { width: number; height: number }): number {
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const window = useReliableWindowDimensions();
  const { width: windowWidth, height: windowHeight } = viewport ?? window;
  const insets = useSafeAreaInsets();
  const trackedRef = useRef({ fullHeight: windowHeight, width: windowWidth });
  const metricsRef = useRef({ windowWidth, windowHeight, systemBarBottom: insets.bottom });
  const lastFrameRef = useRef<KeyboardFrameMetrics | null>(null);

  trackedRef.current = updateTrackedFullHeight(
    trackedRef.current.fullHeight,
    trackedRef.current.width,
    windowWidth,
    windowHeight,
  );
  metricsRef.current = {
    windowWidth,
    windowHeight,
    systemBarBottom: insets.bottom,
  };

  useEffect(() => {
    if (!enabled) {
      lastFrameRef.current = null;
      setKeyboardHeight(0);
      return;
    }

    const isPad = Platform.OS === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);
    const platformKind: 'ios' | 'android' | 'other' =
      Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'other';

    const recompute = (frame: KeyboardFrameMetrics | null) => {
      const live = metricsRef.current;
      const computed = computeModalKeyboardLift({
        platform: platformKind,
        frame,
        viewportWidth: live.windowWidth,
        viewportHeight: live.windowHeight,
        fullViewportHeight: trackedRef.current.fullHeight,
        systemBarBottom: live.systemBarBottom,
        isPad,
      });
      setKeyboardHeight(computed);
    };

    const animateWithEvent = (event: KeyboardEvent) => {
      if (Platform.OS === 'ios' && event.duration && event.duration > 0) {
        LayoutAnimation.configureNext({
          duration: Math.min(event.duration, 280),
          update: {
            type: LayoutAnimation.Types.keyboard,
          },
        });
      }
    };

    const handleShow = (event: KeyboardEvent) => {
      animateWithEvent(event);
      const coords = event.endCoordinates;
      const frame: KeyboardFrameMetrics | null = coords
        ? {
            screenX: coords.screenX,
            screenY: coords.screenY,
            width: coords.width,
            height: coords.height,
          }
        : null;
      lastFrameRef.current = frame;
      recompute(frame);
    };

    const handleHide = (event: KeyboardEvent) => {
      animateWithEvent(event);
      lastFrameRef.current = null;
      setKeyboardHeight(0);
    };

    const subs =
      Platform.OS === 'ios'
        ? [
            Keyboard.addListener('keyboardWillShow', handleShow),
            Keyboard.addListener('keyboardWillChangeFrame', handleShow),
            Keyboard.addListener('keyboardWillHide', handleHide),
          ]
        : [Keyboard.addListener('keyboardDidShow', handleShow), Keyboard.addListener('keyboardDidHide', handleHide)];

    return () => {
      for (const sub of subs) sub.remove();
    };
  }, [enabled]);

  useEffect(() => {
    if (!enabled || !lastFrameRef.current) return;
    const isPad = Platform.OS === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);
    const platformKind: 'ios' | 'android' | 'other' =
      Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'other';
    setKeyboardHeight(
      computeModalKeyboardLift({
        platform: platformKind,
        frame: lastFrameRef.current,
        viewportWidth: windowWidth,
        viewportHeight: windowHeight,
        fullViewportHeight: trackedRef.current.fullHeight,
        systemBarBottom: insets.bottom,
        isPad,
      }),
    );
  }, [enabled, insets.bottom, windowHeight, windowWidth]);

  return keyboardHeight;
}

function KeyboardAwareBottomSheetContent(props: {
  onClose: () => void;
  children: React.ReactNode;
  sheetStyle?: StyleProp<ViewStyle>;
  maxHeightRatio?: number;
  maxWidth?: number;
  alignRightOnExpanded?: boolean;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const { viewport, onLayout } = useMeasuredViewport();
  const { width: windowWidth, height: windowHeight } = viewport;
  const keyboardHeight = useKeyboardHeight(true, viewport);

  const alignRight = props.alignRightOnExpanded && windowWidth >= EXPANDED_MIN_WIDTH;
  const presentation = computeModalPresentation({
    width: windowWidth,
    height: windowHeight,
    keyboardHeight,
    topInset: insets.top,
    bottomInset: insets.bottom,
    maxHeightRatio: props.maxHeightRatio,
    preferredMaxWidth: alignRight ? Math.min(460, Math.floor(windowWidth * 0.45) - 32) : props.maxWidth,
  });

  const enterOpacity = useSharedValue(theme.reduceMotion ? 1 : 0);
  const enterTranslateY = useSharedValue(theme.reduceMotion ? 0 : presentation.centered ? 10 : 28);
  const enterScale = useSharedValue(theme.reduceMotion ? 1 : presentation.centered ? 0.97 : 1);

  useEffect(() => {
    if (theme.reduceMotion) {
      enterOpacity.value = 1;
      enterTranslateY.value = 0;
      enterScale.value = 1;
      return;
    }
    enterOpacity.value = withTiming(1, { duration: MOBILE_MOTION.fast, easing: MOBILE_EASE_OUT });
    enterTranslateY.value = withSpring(0, MOBILE_SPRING_SHEET);
    enterScale.value = withSpring(1, MOBILE_SPRING_SHEET);
  }, [enterOpacity, enterScale, enterTranslateY, theme.reduceMotion]);

  const sheetMotionStyle = useAnimatedStyle(() => ({
    opacity: enterOpacity.value,
    transform: [{ translateY: enterTranslateY.value }, { scale: enterScale.value }],
  }));

  return (
    /* Keep the scrim Pressable as a sibling behind a box-none sheet host so scrollable
       lists and interactive rows inside the sheet never sit inside nested Pressables. */
    <View onLayout={onLayout} style={styles.modalRoot}>
      <Pressable
        testID={props.testID ? `${props.testID}.backdrop` : undefined}
        accessibilityRole="button"
        accessibilityLabel={tMobile(currentMobileLanguage(), 'common.action.dismiss')}
        style={styles.backdrop}
        onPress={() => {
          Keyboard.dismiss();
          props.onClose();
        }}
      />
      <Animated.View
        pointerEvents="box-none"
        style={[
          styles.sheetHost,
          {
            justifyContent: presentation.centered ? 'center' : 'flex-end',
            alignItems: alignRight ? 'flex-end' : presentation.centered ? 'center' : 'stretch',
            paddingTop: presentation.paddingTop,
            paddingBottom: presentation.paddingBottom,
            paddingHorizontal: presentation.paddingHorizontal,
          },
          sheetMotionStyle,
        ]}
      >
        <View
          testID={props.testID}
          style={[
            styles.sheet,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              maxHeight: presentation.maxHeight,
              width: presentation.centered ? presentation.cardWidth : '100%',
            },
            props.sheetStyle,
          ]}
        >
          <View style={{ maxHeight: presentation.maxHeight, flexShrink: 1, overflow: 'hidden' }}>{props.children}</View>
        </View>
      </Animated.View>
    </View>
  );
}

/**
 * Shared bottom-sheet `<SafeModal>` container that lifts cleanly above the docked keyboard
 * on phones and transitions to a centered floating card on tablets (`width >= 600`).
 *
 * Keeps the underlying `<Modal>` mounted so iOS Fabric transitions `visible` cleanly to `false`
 * without triggering stale recycled view snapshots, while lazily mounting `KeyboardAwareBottomSheetContent`
 * only while visible or playing its native dismiss animation.
 */
export function KeyboardAwareBottomSheet(props: {
  visible: boolean;
  onClose: () => void;
  /** Optional hardware-back / Escape handler; defaults to `onClose` when omitted. */
  onRequestClose?: () => void;
  onDismiss?: () => void;
  children: React.ReactNode;
  sheetStyle?: StyleProp<ViewStyle>;
  maxHeightRatio?: number;
  maxWidth?: number;
  alignRightOnExpanded?: boolean;
  testID?: string;
}) {
  return (
    <SafeModal
      visible={props.visible}
      transparent
      animationType="fade"
      onRequestClose={props.onRequestClose ?? props.onClose}
      onDismiss={props.onDismiss}
    >
      {() => (
        <KeyboardAwareBottomSheetContent
          onClose={props.onClose}
          sheetStyle={props.sheetStyle}
          maxHeightRatio={props.maxHeightRatio}
          maxWidth={props.maxWidth}
          alignRightOnExpanded={props.alignRightOnExpanded}
          testID={props.testID}
        >
          {props.children}
        </KeyboardAwareBottomSheetContent>
      )}
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet,
  },
  sheetHost: {
    flex: 1,
  },
  sheet: {
    borderRadius: 24,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
