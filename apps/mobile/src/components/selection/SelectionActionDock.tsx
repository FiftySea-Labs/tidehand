import React from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MobileSelectionActionId } from '../../features/selection/selectionActionPlan';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon, type ReiconName } from '../Reicon';

export interface SelectionActionDockProps {
  language: MobileLanguage;
  hasSelection: boolean;
  selectedCharCount: number;
  dockActions: readonly MobileSelectionActionId[];
  onAction: (action: MobileSelectionActionId) => void;
  onCopyAll: () => void;
  onClearSelection: () => void;
}

function resolveActionMeta(
  action: MobileSelectionActionId,
  language: MobileLanguage,
): { icon: ReiconName; label: string; isPrimary: boolean } {
  switch (action) {
    case 'copy':
      return {
        icon: 'copy',
        label: tMobile(language, 'mobile.bots.copySelection'),
        isPrimary: true,
      };
    case 'quote':
      return {
        icon: 'reply',
        label: tMobile(language, 'mobile.bots.quoteSelection'),
        isPrimary: false,
      };
    case 'side_question':
      return {
        icon: 'messageSquare',
        label: tMobile(language, 'mobile.bots.askAboutSelection'),
        isPrimary: false,
      };
    case 'ask_ai':
      return {
        icon: 'sparkles',
        label: tMobile(language, 'mobile.bots.askBotAboutSelection'),
        isPrimary: false,
      };
    case 'fact_check':
      return {
        icon: 'shieldCheck',
        label: tMobile(language, 'mobile.projects.factCheckSelection'),
        isPrimary: false,
      };
    case 'extract_note':
      return {
        icon: 'fileText',
        label: tMobile(language, 'mobile.projects.extractToNewNote'),
        isPrimary: false,
      };
    case 'append_daily':
      return {
        icon: 'calendar',
        label: tMobile(language, 'mobile.projects.shareAppendDaily'),
        isPrimary: false,
      };
    case 'copy_markdown':
      return {
        icon: 'fileCode',
        label: tMobile(language, 'mobile.projects.copyMarkdown'),
        isPrimary: false,
      };
    case 'share':
      return {
        icon: 'share',
        label: tMobile(language, 'common.action.share'),
        isPrimary: false,
      };
  }
}

/**
 * Calm Editorial bottom selection dock for `MobileTextSelectionSheet`.
 * Displays a quiet drag hint + Copy All while idle, and transitions smoothly
 * to character count + primary Copy CTA (`ctaNeutral`) and secondary actions
 * (`Quote`, `Ask`, `Share`) whenever text is highlighted.
 */
export const SelectionActionDock = React.memo(function SelectionActionDock(props: SelectionActionDockProps) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const bottomPad = Math.max(insets.bottom, 12);

  const handlePress = (action: MobileSelectionActionId) => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {});
    }
    props.onAction(action);
  };

  return (
    <View
      style={[
        styles.dock,
        {
          borderTopColor: theme.colors.border,
          backgroundColor: theme.colors.surface,
          paddingBottom: bottomPad,
        },
      ]}
      accessibilityLiveRegion="polite"
      testID="selectionSheet.dock"
    >
      {props.hasSelection ? (
        <View style={styles.selectedWrap}>
          <View style={styles.metaRow}>
            <Text
              maxFontSizeMultiplier={1.35}
              style={[styles.countText, { color: theme.colors.textSecondary }]}
              numberOfLines={1}
            >
              {tMobile(props.language, 'mobile.bots.selectionCharCount', {
                count: props.selectedCharCount.toLocaleString(),
              })}
            </Text>
            <Pressable
              onPress={props.onClearSelection}
              hitSlop={8}
              accessibilityRole="button"
              testID="selectionSheet.clearSelection"
            >
              <Text maxFontSizeMultiplier={1.35} style={[styles.clearText, { color: theme.colors.muted }]}>
                {tMobile(props.language, 'mobile.bots.clearSelection')}
              </Text>
            </Pressable>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.actionRow}
            keyboardShouldPersistTaps="handled"
          >
            {props.dockActions.map((action) => {
              const meta = resolveActionMeta(action, props.language);
              return (
                <Pressable
                  key={action}
                  onPress={() => handlePress(action)}
                  accessibilityRole="button"
                  accessibilityLabel={meta.label}
                  testID={`selectionSheet.action.${action}`}
                  style={({ pressed }) => [
                    styles.actionBtn,
                    meta.isPrimary
                      ? {
                          backgroundColor: theme.colors.ctaNeutral,
                          borderColor: theme.colors.ctaNeutral,
                        }
                      : {
                          backgroundColor: theme.colors.surfaceL2,
                          borderColor: theme.colors.border,
                        },
                    pressed ? { opacity: 0.78 } : undefined,
                  ]}
                >
                  <Reicon
                    name={meta.icon}
                    color={meta.isPrimary ? theme.colors.onCtaNeutral : theme.colors.text}
                    size={14}
                    boxSize={16}
                  />
                  <Text
                    maxFontSizeMultiplier={1.35}
                    numberOfLines={1}
                    style={[
                      styles.actionLabel,
                      { color: meta.isPrimary ? theme.colors.onCtaNeutral : theme.colors.text },
                    ]}
                  >
                    {meta.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : (
        <View style={styles.idleRow}>
          <Text maxFontSizeMultiplier={1.35} style={[styles.hintText, { color: theme.colors.muted }]} numberOfLines={2}>
            {tMobile(props.language, 'mobile.bots.selectionHint')}
          </Text>
          <Pressable
            onPress={() => {
              if (Platform.OS === 'ios') {
                void Haptics.selectionAsync().catch(() => {});
              }
              props.onCopyAll();
            }}
            accessibilityRole="button"
            testID="selectionSheet.copyAll"
            style={({ pressed }) => [
              styles.copyAllBtn,
              {
                backgroundColor: theme.colors.surfaceL2,
                borderColor: theme.colors.border,
              },
              pressed ? { opacity: 0.78 } : undefined,
            ]}
          >
            <Reicon name="copy" color={theme.colors.text} size={13.5} boxSize={16} />
            <Text maxFontSizeMultiplier={1.35} style={[styles.copyAllLabel, { color: theme.colors.text }]}>
              {tMobile(props.language, 'mobile.bots.copyAllText')}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
});

const styles = StyleSheet.create({
  dock: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    paddingHorizontal: 16,
  },
  idleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    minHeight: 40,
  },
  hintText: {
    fontSize: 13,
    lineHeight: 18,
    flex: 1,
  },
  copyAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
  },
  copyAllLabel: {
    fontSize: 13,
    fontWeight: '600',
  },
  selectedWrap: {
    gap: 8,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 2,
  },
  countText: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  clearText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 2,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionLabel: {
    fontSize: 13.5,
    fontWeight: '600',
  },
});
