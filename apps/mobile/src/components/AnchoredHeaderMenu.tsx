import { useEffect, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Animated,
  BackHandler,
  Easing,
  Keyboard,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { currentMobileLanguage, tMobile } from '../i18n';
import { enterModalKeyScope } from '../features/keyboard/keyCommands';
import { useKeyCommand } from '../features/keyboard/useKeyCommand';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon, type ReiconName } from './Reicon';

export interface AnchoredHeaderMenuItem {
  key: string;
  label: string;
  subtitle?: string;
  icon?: ReiconName;
  destructive?: boolean;
  testID?: string;
  onPress: () => void;
}

/**
 * Lightweight in-screen anchored header menu popover.
 *
 * Rendered inside the screen's root view hierarchy rather than a native `<Modal>` so opening
 * the top-right menu never triggers a UIKit `UIViewController` cross-dissolve, never participates
 * in Fabric modal view recycling, and lets selecting an option open a follow-up sheet immediately
 * without a modal-to-modal delay.
 */
export function AnchoredHeaderMenu(props: {
  visible: boolean;
  topOffset: number;
  rightOffset?: number;
  items: readonly AnchoredHeaderMenuItem[];
  onClose: () => void;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const [reduceMotion, setReduceMotion] = useState(false);
  const progress = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    let active = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (active) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener('reduceMotionChanged', (enabled) => {
      setReduceMotion(Boolean(enabled));
    });
    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    if (!props.visible) {
      progress.stopAnimation();
      progress.setValue(0);
      return;
    }

    Keyboard.dismiss();

    if (theme.reduceMotion || reduceMotion) {
      progress.setValue(1);
    } else {
      progress.setValue(0);
      Animated.timing(progress, {
        toValue: 1,
        duration: 150,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start();
    }

    if (Platform.OS !== 'android') return;
    const backSub = BackHandler.addEventListener('hardwareBackPress', () => {
      props.onClose();
      return true;
    });
    return () => {
      backSub.remove();
    };
  }, [progress, props.onClose, props.visible, reduceMotion, theme.reduceMotion]);

  useEffect(() => {
    if (!props.visible) return;
    return enterModalKeyScope();
  }, [props.visible]);

  useKeyCommand(
    'escape',
    () => {
      props.onClose();
      return true;
    },
    props.visible,
  );

  if (!props.visible || props.items.length === 0) return null;

  const scale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0.95, 1],
  });
  const translateY = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [-4, 0],
  });

  return (
    <View
      pointerEvents="box-none"
      accessibilityViewIsModal
      style={styles.overlayRoot}
      testID={props.testID ? `${props.testID}.overlay` : undefined}
    >
      <Animated.View style={[styles.backdrop, { opacity: progress }]}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={tMobile(currentMobileLanguage(), 'common.action.dismiss')}
          style={StyleSheet.absoluteFill}
          onPress={props.onClose}
          testID={props.testID ? `${props.testID}.backdrop` : undefined}
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.popover,
          {
            top: props.topOffset,
            right: props.rightOffset ?? 16,
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
            opacity: progress,
            transform: [{ translateY }, { scale }],
          },
        ]}
        testID={props.testID}
      >
        {props.items.map((item, idx) => (
          <Pressable
            key={item.key}
            accessibilityRole="menuitem"
            onPress={() => {
              props.onClose();
              item.onPress();
            }}
            style={({ pressed }) => [
              styles.row,
              {
                backgroundColor: pressed ? theme.colors.selected : 'transparent',
                borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                borderTopColor: theme.colors.border,
              },
            ]}
            testID={item.testID}
          >
            {item.icon ? (
              <Reicon
                name={item.icon}
                color={item.destructive ? theme.colors.dangerFg : theme.colors.text}
                size={16}
                boxSize={20}
              />
            ) : null}
            <View style={{ flex: 1, gap: 2 }}>
              <Text
                style={{
                  color: item.destructive ? theme.colors.dangerFg : theme.colors.text,
                  fontSize: 15,
                  fontWeight: '500',
                }}
                numberOfLines={1}
              >
                {item.label}
              </Text>
              {item.subtitle ? (
                <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                  {item.subtitle}
                </Text>
              ) : null}
            </View>
          </Pressable>
        ))}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 100,
    elevation: 16,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrimSubtle,
  },
  popover: {
    position: 'absolute',
    minWidth: 204,
    borderRadius: 16,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
    shadowColor: MOBILE_OVERLAY_COLORS.shadow,
    shadowOpacity: 0.14,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 12,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 13,
  },
});
