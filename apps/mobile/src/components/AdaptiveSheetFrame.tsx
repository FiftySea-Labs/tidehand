import type React from 'react';
import { Platform, Pressable, StyleSheet, useWindowDimensions, View } from 'react-native';
import { initialWindowMetrics, SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { currentMobileLanguage, tMobile } from '../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../theme/adaptiveLayout';
import { useMobileTheme } from '../theme/ThemeProvider';
import { SafeModal } from './SafeModal';

/**
 * Adaptive full-featured sheet modal container:
 * - On iOS (iPhone & iPad): uses native `pageSheet` presentation (automatically centered card on iPad).
 * - On Android phones (`width < 600`): uses `fullScreen` presentation with safe-area insets.
 * - On Android tablets (`width >= 600`): renders a dimmed backdrop with a centered floating card
 *   (`maxWidth: 820`) so wide tablet screens never stretch search/preview/diff modals edge-to-edge.
 */
export function AdaptiveSheetModal(props: {
  visible: boolean;
  onClose: () => void;
  onDismiss?: () => void;
  maxWidth?: number;
  showIosGrabber?: boolean;
  testID?: string;
  children: React.ReactNode;
}) {
  const { theme } = useMobileTheme();
  const { width, height } = useWindowDimensions();
  const isIos = Platform.OS === 'ios';
  const useAndroidTabletCard = !isIos && width >= CENTERED_MODAL_MIN_WIDTH;

  const cardWidth = Math.min(props.maxWidth ?? 820, Math.max(480, width - 48));
  const cardHeight = Math.min(Math.round(height * 0.88), 860);

  return (
    <SafeModal
      visible={props.visible}
      animationType={useAndroidTabletCard ? 'fade' : 'slide'}
      transparent={useAndroidTabletCard}
      presentationStyle={isIos ? 'pageSheet' : useAndroidTabletCard ? 'overFullScreen' : 'fullScreen'}
      onRequestClose={props.onClose}
      onDismiss={props.onDismiss}
    >
      {() => (
        <SafeAreaProvider initialMetrics={initialWindowMetrics}>
          {useAndroidTabletCard ? (
            <View style={styles.tabletRoot}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={tMobile(currentMobileLanguage(), 'common.action.dismiss')}
                style={styles.tabletBackdrop}
                onPress={props.onClose}
              />
              <View pointerEvents="box-none" style={styles.tabletCardHost}>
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
    backgroundColor: 'rgba(0, 0, 0, 0.36)',
  },
  tabletCardHost: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  tabletCard: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
