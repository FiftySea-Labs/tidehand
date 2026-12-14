import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

/**
 * Fires light selection haptic feedback across iOS and Android (no-op on web).
 */
export function triggerAttachSheetSelectionHaptic(): void {
  if (Platform.OS === 'ios' || Platform.OS === 'android') {
    void Haptics.selectionAsync().catch(() => {});
  }
}

/**
 * Minimalist top grabber indicator shared across composer `+` bottom sheets.
 */
export function AttachSheetGrabber() {
  const { theme } = useMobileTheme();
  return (
    <View
      style={styles.grabberWrap}
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <View style={[styles.grabber, { backgroundColor: theme.colors.border }]} />
    </View>
  );
}

/**
 * Quiet section title for grouped bottom-sheet sections.
 */
export function AttachSheetSectionLabel(props: { label: string }) {
  const { theme } = useMobileTheme();
  return (
    <Text accessibilityRole="header" style={[styles.sectionLabel, { color: theme.colors.muted }]}>
      {props.label}
    </Text>
  );
}

/**
 * Uniform quick-input row (`/` or `@`) shared between 1:1 BOT and Group Chat `+` sheets.
 * Uses a fixed 22x22 leading icon slot so all sheet rows align on a straight vertical axis,
 * and keeps a trailing `>` chevron because selecting the row opens the corresponding palette.
 */
export function AttachSheetShortcutRow(props: {
  sigil: '/' | '@';
  label: string;
  testID?: string;
  showTopDivider?: boolean;
  onPress: () => void;
}) {
  const { theme } = useMobileTheme();

  return (
    <>
      {props.showTopDivider ? <View style={[styles.insetDivider, { backgroundColor: theme.colors.border }]} /> : null}
      <Pressable
        testID={props.testID}
        accessibilityRole="button"
        accessibilityLabel={props.label}
        onPress={() => {
          triggerAttachSheetSelectionHaptic();
          props.onPress();
        }}
        style={({ pressed }) => [styles.shortcutRow, pressed ? { backgroundColor: theme.colors.quiet } : undefined]}
      >
        <View style={styles.leadingSlot}>
          <Text
            allowFontScaling={false}
            style={[
              styles.sigilGlyph,
              {
                color: theme.colors.textSecondary,
                fontFamily: theme.typography.fontMono,
              },
            ]}
          >
            {props.sigil}
          </Text>
        </View>
        <Text style={[styles.rowLabel, { color: theme.colors.text }]} numberOfLines={1}>
          {props.label}
        </Text>
        <Reicon name="chevronRight" color={theme.colors.muted} size={15} boxSize={18} />
      </Pressable>
    </>
  );
}

export const attachSheetSharedStyles = StyleSheet.create({
  sheetBody: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 14,
  },
  leadingSlot: {
    width: 22,
    height: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowLabel: {
    flex: 1,
    fontSize: 15,
    fontWeight: '500',
  },
});

const styles = StyleSheet.create({
  grabberWrap: {
    alignItems: 'center',
    paddingBottom: 14,
  },
  grabber: {
    width: 36,
    height: 4,
    borderRadius: 2,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '600',
    paddingHorizontal: 4,
    marginBottom: 4,
  },
  shortcutRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    marginHorizontal: -6,
    paddingHorizontal: 10,
    paddingVertical: 12,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  leadingSlot: attachSheetSharedStyles.leadingSlot,
  sigilGlyph: {
    fontSize: 16,
    fontWeight: '700',
    lineHeight: 20,
    textAlign: 'center',
  },
  rowLabel: attachSheetSharedStyles.rowLabel,
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 38,
    marginRight: 4,
  },
});
