import type React from 'react';
import { useEffect, useState } from 'react';
import { currentMobileLanguage, tMobile } from '../i18n';
import {
  Keyboard,
  LayoutAnimation,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type KeyboardEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMobileTheme } from '../theme/ThemeProvider';

/**
 * Tracks the live software keyboard height across both normal screens and iOS `<Modal>` windows.
 * Uses native keyboard frame notifications so bottom sheets inside separate UIWindows never get buried.
 */
export function useKeyboardHeight(enabled = true): number {
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const { height: windowHeight } = useWindowDimensions();

  useEffect(() => {
    if (!enabled) {
      setKeyboardHeight(0);
      return;
    }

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
      const endY = event.endCoordinates?.screenY;
      const reportedHeight = event.endCoordinates?.height ?? 0;
      const computed =
        Platform.OS === 'ios' && typeof endY === 'number' && endY > 0
          ? Math.max(0, Math.round(windowHeight - endY))
          : Math.max(0, Math.round(reportedHeight));
      setKeyboardHeight(computed);
    };

    const handleHide = (event: KeyboardEvent) => {
      animateWithEvent(event);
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
  }, [enabled, windowHeight]);

  return keyboardHeight;
}

function KeyboardAwareBottomSheetContent(props: {
  onClose: () => void;
  children: React.ReactNode;
  sheetStyle?: StyleProp<ViewStyle>;
  maxHeightRatio?: number;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const keyboardHeight = useKeyboardHeight(true);

  const bottomPadding = keyboardHeight > 0 ? keyboardHeight + 12 : Math.max(insets.bottom, 16);
  const topReserve = insets.top + 28;
  const availableHeight = Math.max(200, windowHeight - bottomPadding - topReserve);
  const ratioCap = Math.round(windowHeight * (props.maxHeightRatio ?? 0.86));
  const maxHeight = Math.min(availableHeight, ratioCap);

  return (
    <Modal visible transparent animationType="fade" onRequestClose={props.onClose}>
      {/* Keep the scrim Pressable as a sibling behind a box-none sheet host so scrollable
          lists and interactive rows inside the sheet never sit inside nested Pressables. */}
      <View style={styles.modalRoot}>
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
        <View
          pointerEvents="box-none"
          style={[styles.sheetHost, { paddingBottom: bottomPadding, paddingTop: topReserve }]}
        >
          <View
            testID={props.testID}
            style={[
              styles.sheet,
              {
                backgroundColor: theme.colors.surface,
                borderColor: theme.colors.border,
                maxHeight,
              },
              props.sheetStyle,
            ]}
          >
            <View style={{ maxHeight, overflow: 'hidden' }}>{props.children}</View>
          </View>
        </View>
      </View>
    </Modal>
  );
}

/**
 * Shared bottom-sheet `<Modal>` container that lifts cleanly above the software keyboard
 * and clamps sheet height within the remaining visible viewport.
 * Returns `null` when hidden so offscreen sheets never mount hooks or diff children.
 */
export function KeyboardAwareBottomSheet(props: {
  visible: boolean;
  onClose: () => void;
  children: React.ReactNode;
  sheetStyle?: StyleProp<ViewStyle>;
  maxHeightRatio?: number;
  testID?: string;
}) {
  if (!props.visible) return null;
  return (
    <KeyboardAwareBottomSheetContent
      onClose={props.onClose}
      sheetStyle={props.sheetStyle}
      maxHeightRatio={props.maxHeightRatio}
      testID={props.testID}
    >
      {props.children}
    </KeyboardAwareBottomSheetContent>
  );
}

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.34)',
  },
  sheetHost: {
    flex: 1,
    justifyContent: 'flex-end',
    paddingHorizontal: 16,
  },
  sheet: {
    borderRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
});
