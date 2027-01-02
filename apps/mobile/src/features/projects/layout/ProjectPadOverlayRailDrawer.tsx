import { type ReactNode, useEffect } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import Animated, { FadeIn, FadeOut, SlideInLeft, SlideOutLeft } from 'react-native-reanimated';
import { MOBILE_EASE_IN, MOBILE_EASE_OUT } from '../../../theme/motion';
import { MOBILE_OVERLAY_COLORS, type MobileTheme } from '../../../theme/tokens';
import { enterModalKeyScope } from '../../keyboard/keyCommands';
import { useKeyCommand } from '../../keyboard/useKeyCommand';

export function ProjectPadOverlayRailDrawer(props: {
  visible: boolean;
  width: number;
  theme: MobileTheme;
  onClose: () => void;
  children: ReactNode;
}) {
  const { visible, width, theme, onClose } = props;
  const c = theme.colors;

  useEffect(() => {
    if (!visible) return;
    return enterModalKeyScope();
  }, [visible]);

  useKeyCommand(
    'escape',
    () => {
      if (!visible) return false;
      onClose();
      return true;
    },
    visible,
  );

  if (!visible) return null;

  return (
    <View style={styles.overlayRoot} pointerEvents="box-none" testID="projectPad.overlayRailDrawer">
      <Animated.View
        entering={FadeIn.duration(160).easing(MOBILE_EASE_OUT)}
        exiting={FadeOut.duration(130).easing(MOBILE_EASE_IN)}
        style={[StyleSheet.absoluteFill, { backgroundColor: MOBILE_OVERLAY_COLORS.scrimSheet }]}
      >
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} accessibilityRole="button" />
      </Animated.View>

      <Animated.View
        entering={SlideInLeft.duration(200).easing(MOBILE_EASE_OUT)}
        exiting={SlideOutLeft.duration(160).easing(MOBILE_EASE_IN)}
        style={[
          styles.drawerSheet,
          {
            width,
            backgroundColor: c.surface,
            borderRightColor: c.border,
            shadowColor: MOBILE_OVERLAY_COLORS.shadow,
          },
        ]}
      >
        {props.children}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 45,
    flexDirection: 'row',
  },
  drawerSheet: {
    height: '100%',
    borderRightWidth: StyleSheet.hairlineWidth,
    shadowOffset: { width: 6, height: 0 },
    shadowOpacity: 0.14,
    shadowRadius: 18,
    elevation: 10,
  },
});
