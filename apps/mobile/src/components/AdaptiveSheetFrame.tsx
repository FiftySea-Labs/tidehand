import type React from 'react';
import { useRef } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import { initialWindowMetrics, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { currentMobileLanguage, tMobile } from '../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../theme/adaptiveLayout';
import { MOBILE_OVERLAY_COLORS } from '../theme/tokens';
import { useMobileTheme } from '../theme/ThemeProvider';
import { useKeyboardHeight } from './KeyboardAwareBottomSheet';
import { useMeasuredViewport } from './useMeasuredViewport';
import { useReliableWindowDimensions } from './ResponsiveLayout';
import { SafeModal } from './SafeModal';

/**
 * Adaptive full-featured sheet modal container:
 * - On iOS (iPhone & iPad): uses native `pageSheet` presentation (automatically centered card on iPad).
 * - On Android phones (`width < 600`): uses `fullScreen` presentation with safe-area insets.
 * - On Android tablets (`width >= 600`): renders a dimmed backdrop with a centered floating card
 *   (`maxWidth: 820`) that adjusts height cleanly above the soft keyboard.
 *
 * Latches the Android `transparent` presentation mode while the modal is open so resizing a
 * split-screen window across 600dp mid-presentation never toggles native `ReactModalHostView`
 * transparency attributes on the fly.
 */
export function AdaptiveSheetModal(props: {
  visible: boolean;
  onClose: () => void;
  /** Optional hardware-back / Escape / iOS pageSheet dismiss handler; defaults to `onClose`. */
  onRequestClose?: () => void;
  onDismiss?: () => void;
  maxWidth?: number;
  showIosGrabber?: boolean;
  testID?: string;
  children: React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const { width: rootWidth } = useReliableWindowDimensions();
  const { viewport, onLayout: handleTabletRootLayout } = useMeasuredViewport();
  const isIos = Platform.OS === 'ios';
  const liveAndroidTabletCard = !isIos && rootWidth >= CENTERED_MODAL_MIN_WIDTH;

  const latchedCardModeRef = useRef<boolean | null>(null);
  if (!props.visible) {
    latchedCardModeRef.current = null;
  } else if (latchedCardModeRef.current === null) {
    latchedCardModeRef.current = liveAndroidTabletCard;
  }
  const useAndroidTabletCard = latchedCardModeRef.current ?? liveAndroidTabletCard;
  const keyboardHeight = useKeyboardHeight(props.visible && useAndroidTabletCard, viewport);

  const cardWidth = Math.min(props.maxWidth ?? 820, Math.max(320, viewport.width - 48));
  const verticalPadTop = 24;
  const verticalPadBottom = keyboardHeight > 0 ? keyboardHeight + 16 : 24;
  const availableCardHeight = Math.max(240, viewport.height - verticalPadTop - verticalPadBottom);
  const cardHeight = Math.min(Math.round(viewport.height * 0.88), availableCardHeight, 860);

  return (
    <SafeModal
      visible={props.visible}
      animationType={useAndroidTabletCard ? 'fade' : 'slide'}
      transparent={useAndroidTabletCard}
      presentationStyle={isIos ? 'pageSheet' : useAndroidTabletCard ? 'overFullScreen' : 'fullScreen'}
      onRequestClose={props.onRequestClose ?? props.onClose}
      onDismiss={props.onDismiss}
    >
      {() => (
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          {useAndroidTabletCard ? (
            <View style={styles.tabletRoot} onLayout={handleTabletRootLayout}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tMobile(currentMobileLanguage(), 'common.action.dismiss')}
                style={styles.tabletBackdrop}
                onPress={props.onClose}
              />
              <View
                pointerEvents="box-none"
                style={[styles.tabletCardHost, { paddingTop: verticalPadTop, paddingBottom: verticalPadBottom }]}
              >
                <View
                  testID={props.testID}
                  style={[
                    styles.tabletCard,
                    {
                      width: cardWidth,
                      height: cardHeight,
                      backgroundColor: theme.colors.background,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  {props.children}
                </View>
              </View>
            </View>
          ) : (
            <SafeAreaView
              testID={props.testID}
              style={[styles.screen, { backgroundColor: theme.colors.background }]}
              edges={isIos ? ['bottom'] : ['top', 'bottom']}
            >
              {isIos && props.showIosGrabber ? (
                <View style={styles.grabberWrap}>
                  <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
                </View>
              ) : null}
              {props.children}
            </SafeAreaView>
          )}
        </SafeAreaProvider>
      )}
    </SafeModal>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
  },
  grabberWrap: {
    alignItems: 'center',
    paddingTop: 8,
    paddingBottom: 2,
  },
  grabber: {
    width: 38,
    height: 4,
    borderRadius: 2,
    opacity: 0.8,
  },
  tabletRoot: {
    flex: 1,
  },
  tabletBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: MOBILE_OVERLAY_COLORS.scrim,
  },
  tabletCardHost: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  tabletCard: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
