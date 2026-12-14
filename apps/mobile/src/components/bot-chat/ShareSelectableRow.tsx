import React from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileShareSelectionState } from '../../features/bots/mobileConversationShareModel';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

export interface ShareSelectableRowProps {
  messageId: string;
  selection?: MobileShareSelectionState;
  /** Whether this row is eligible for selection (system/outbox rows stay unselectable). */
  selectable?: boolean;
  children: React.ReactNode;
}

/**
 * Wraps a chat message row when multi-select long-image sharing is active, adding a
 * leading circular selection checkbox and making the full row tap-to-toggle.
 */
export const ShareSelectableRow = React.memo(function ShareSelectableRow(props: ShareSelectableRowProps) {
  const { theme } = useMobileTheme();
  const { messageId, selection, selectable = true, children } = props;

  if (!selection?.active) {
    return <>{children}</>;
  }

  if (!selectable) {
    return (
      <View pointerEvents="none" style={styles.dimmedRow}>
        {children}
      </View>
    );
  }

  const isSelected = selection.selectedIds.has(messageId);

  return (
    <Pressable
      onPress={() => {
        if (Platform.OS === 'ios') {
          void Haptics.selectionAsync().catch(() => {
            // Best-effort haptic feedback.
          });
        }
        selection.onToggle(messageId);
      }}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: isSelected }}
      testID={`shareSelectRow.${messageId}`}
      style={({ pressed }) => [
        styles.row,
        isSelected ? { backgroundColor: theme.colors.quiet } : undefined,
        pressed ? { opacity: 0.85 } : undefined,
      ]}
    >
      <View
        style={[
          styles.checkbox,
          isSelected
            ? { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent }
            : { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
        ]}
      >
        {isSelected ? <Reicon name="check" color={theme.colors.onAction} size={13} boxSize={14} /> : null}
      </View>
      <View pointerEvents="none" style={styles.content}>
        {children}
      </View>
    </Pressable>
  );
});

const styles = StyleSheet.create({
  dimmedRow: {
    opacity: 0.45,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    borderRadius: 14,
    paddingHorizontal: 6,
    paddingTop: 6,
    marginHorizontal: -6,
  },
  checkbox: {
    width: 22,
    height: 22,
    borderRadius: 999,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 8,
    flexShrink: 0,
  },
  content: {
    flex: 1,
    minWidth: 0,
  },
});
