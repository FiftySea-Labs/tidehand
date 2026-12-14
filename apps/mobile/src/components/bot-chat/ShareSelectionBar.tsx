import React from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

export interface ShareSelectionBarProps {
  selectedCount: number;
  allSelected: boolean;
  busy: boolean;
  language: MobileLanguage;
  maxWidth?: number;
  onCancel: () => void;
  onToggleSelectAll: () => void;
  onGenerate: () => void;
}

/**
 * Calm floating L3 action dock shown while selecting transcript messages for long-image export.
 * Uses TideHand's neutral inverse primary CTA (`ctaNeutral` / `onCtaNeutral`).
 */
export const ShareSelectionBar = React.memo(function ShareSelectionBar(props: ShareSelectionBarProps) {
  const { theme } = useMobileTheme();
  const { selectedCount, allSelected, busy, language, maxWidth, onCancel, onToggleSelectAll, onGenerate } = props;
  const canGenerate = selectedCount > 0 && !busy;

  const haptic = () => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {
        // Best-effort haptic feedback.
      });
    }
  };

  return (
    <View
      testID="shareSelectionBar"
      style={[
        styles.bar,
        {
          backgroundColor: theme.colors.surfaceL3,
          borderColor: theme.colors.border,
          maxWidth,
        },
      ]}
    >
      <Pressable
        onPress={() => {
          haptic();
          onCancel();
        }}
        disabled={busy}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={tMobile(language, 'common.action.cancel')}
        testID="shareSelectionBar.cancel"
        style={({ pressed }) => [styles.closeBtn, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
      >
        <Reicon name="x" color={theme.colors.textSecondary} size={16} boxSize={18} />
      </Pressable>

      <View style={styles.metaCol}>
        <Text style={[styles.countText, { color: theme.colors.text }]} numberOfLines={1}>
          {tMobile(language, 'common.share.selectedCount', { count: selectedCount })}
        </Text>
        <Pressable
          onPress={() => {
            haptic();
            onToggleSelectAll();
          }}
          disabled={busy}
          hitSlop={6}
          accessibilityRole="button"
          testID="shareSelectionBar.toggleAll"
        >
          <Text style={[styles.toggleAllText, { color: theme.colors.textSecondary }]} numberOfLines={1}>
            {allSelected ? tMobile(language, 'common.action.clear') : tMobile(language, 'common.action.selectAll')}
          </Text>
        </Pressable>
      </View>

      <Pressable
        onPress={() => {
          haptic();
          onGenerate();
        }}
        disabled={!canGenerate}
        accessibilityRole="button"
        testID="shareSelectionBar.generate"
        style={({ pressed }) => [
          styles.primaryBtn,
          {
            backgroundColor: canGenerate ? theme.colors.ctaNeutral : theme.colors.quiet,
            opacity: pressed && canGenerate ? 0.85 : 1,
          },
        ]}
      >
        {busy ? (
          <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
        ) : (
          <Reicon
            name="image"
            color={canGenerate ? theme.colors.onCtaNeutral : theme.colors.muted}
            size={15}
            boxSize={16}
          />
        )}
        <Text
          style={[styles.primaryBtnText, { color: canGenerate ? theme.colors.onCtaNeutral : theme.colors.muted }]}
          numberOfLines={1}
        >
          {busy ? tMobile(language, 'common.share.generating') : tMobile(language, 'common.share.generateImage')}
        </Text>
      </Pressable>
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 4,
  },
  closeBtn: {
    width: 34,
    height: 34,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaCol: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  countText: {
    fontSize: 13.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  toggleAllText: {
    fontSize: 12,
    fontWeight: '500',
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 999,
    flexShrink: 0,
  },
  primaryBtnText: {
    fontSize: 13.5,
    fontWeight: '600',
  },
});
