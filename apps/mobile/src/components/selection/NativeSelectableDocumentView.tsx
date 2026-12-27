import React, { useMemo } from 'react';
import { Platform, ScrollView, StyleSheet, Text, TextInput, type StyleProp, type ViewStyle } from 'react-native';
import {
  isNativeSelectableDocumentAvailable,
  SelectableDocumentNativeView,
  type SelectableCommand,
  type SelectableMenuActionEvent,
  type SelectableMenuActionSpec,
  type SelectableSegment,
  type SelectableSelectionEvent,
  type SelectableThemePalette,
} from 'tidehand-selectable-text';
import { resolveBodyTextTypography, resolveInlineCodeBackground } from '../../features/bots/inlineTextLayout';
import { sanitizeSelectedText } from '../../features/selection/sanitizeSelectedText';
import { selectableSegmentsToPlainText } from '../../features/selection/selectableDocumentProjection';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileTheme } from '../../theme/tokens';

export function buildSelectableThemePalette(theme: MobileTheme): SelectableThemePalette {
  return {
    text: theme.colors.proseBody,
    textStrong: theme.colors.text,
    textSecondary: theme.colors.textSecondary,
    muted: theme.colors.muted,
    accent: theme.colors.accent,
    codeText: theme.colors.codeText,
    codeBg: resolveInlineCodeBackground(theme),
    quoteBorder: theme.colors.fieldBorder,
    selectionTint: theme.colors.accent,
  };
}

export interface NativeSelectableDocumentViewProps {
  segments: readonly SelectableSegment[];
  menuActions: readonly SelectableMenuActionSpec[];
  command?: SelectableCommand | null;
  bottomInset?: number;
  style?: StyleProp<ViewStyle>;
  onSelectionChange?: (event: SelectableSelectionEvent) => void;
  onMenuAction?: (event: SelectableMenuActionEvent) => void;
  onLinkPress?: (url: string) => void;
}

/**
 * Renders a full-document read-only native selectable view (`UITextView` on iOS,
 * `AppCompatTextView` in `NestedScrollView` on Android). Falls back cleanly to a
 * read-only `TextInput` / selectable `Text` when running in Expo Go or Node tests.
 */
export const NativeSelectableDocumentView = React.memo(function NativeSelectableDocumentView(
  props: NativeSelectableDocumentViewProps,
) {
  const { theme } = useMobileTheme();
  const palette = useMemo(() => buildSelectableThemePalette(theme), [theme]);
  const bodyTypography = resolveBodyTextTypography(theme.typography.base, theme.density);
  const baseFontSize = bodyTypography.fontSize;
  const nativeReady = isNativeSelectableDocumentAvailable();
  const fallbackPlain = useMemo(
    () => (nativeReady ? '' : selectableSegmentsToPlainText(props.segments)),
    [nativeReady, props.segments],
  );

  if (nativeReady) {
    return (
      <SelectableDocumentNativeView
        segments={props.segments}
        themePalette={palette}
        baseFontSize={baseFontSize}
        bottomInset={props.bottomInset ?? 28}
        menuActions={props.menuActions}
        command={props.command}
        style={[styles.fill, props.style]}
        onSelectionChange={props.onSelectionChange}
        onMenuAction={props.onMenuAction}
        onLinkPress={props.onLinkPress}
      />
    );
  }

  // Fallback for unlinked dev clients / Expo Go / test runtimes.
  return (
    <ScrollView
      style={[styles.fill, props.style]}
      contentContainerStyle={[styles.fallbackContent, { paddingBottom: props.bottomInset ?? 28 }]}
      keyboardShouldPersistTaps="handled"
    >
      {Platform.OS === 'ios' ? (
        <TextInput
          value={fallbackPlain}
          editable={false}
          multiline
          scrollEnabled={false}
          showSoftInputOnFocus={false}
          onSelectionChange={(e) => {
            const { start, end } = e.nativeEvent.selection;
            const selected = sanitizeSelectedText(fallbackPlain.slice(start, end));
            props.onSelectionChange?.({
              start,
              end,
              selectedText: selected,
              hasSelection: selected.trim().length > 0,
            });
          }}
          style={[
            styles.fallbackText,
            {
              color: theme.colors.proseBody,
              fontSize: bodyTypography.fontSize,
              lineHeight: bodyTypography.lineHeight,
            },
          ]}
        />
      ) : (
        <Text
          selectable
          style={[
            styles.fallbackText,
            {
              color: theme.colors.proseBody,
              fontSize: bodyTypography.fontSize,
              lineHeight: bodyTypography.lineHeight,
            },
          ]}
        >
          {fallbackPlain}
        </Text>
      )}
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  fallbackContent: {
    paddingHorizontal: 18,
    paddingTop: 16,
  },
  fallbackText: {
    padding: 0,
  },
});
