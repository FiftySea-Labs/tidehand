import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { MobileModelPickerChoice } from '../../features/bots/modelPickerModel';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { modelPickerStyles as styles } from './modelPickerStyles';

/**
 * Zone 3 list item — sibling main selection pressable + independent trailing star toggle
 * (zero nested Pressables, no misleading trailing chevron).
 */
export const ModelPickerRow = React.memo(function ModelPickerRow(props: {
  choice: MobileModelPickerChoice;
  mixedView: boolean;
  isSelected: boolean;
  isDefaultMarker: boolean;
  first: boolean;
  language: MobileLanguage;
  onPress: (choice: MobileModelPickerChoice) => void;
  onToggleFavorite: (choice: MobileModelPickerChoice) => void;
}) {
  const { theme } = useMobileTheme();
  const { choice, mixedView, isSelected, isDefaultMarker, first, language } = props;

  const subParts: string[] = [];
  if (mixedView && choice.sourceName) {
    subParts.push(choice.sourceName);
  }
  if (choice.detail && choice.detail !== choice.sourceName) {
    subParts.push(choice.detail);
  }
  if (isDefaultMarker) {
    subParts.push(tMobile(language, 'mobile.bots.modelPickerBotDefaultTag'));
  }
  const subtitle = subParts.join(' · ');

  const quotaText = typeof choice.quotaRemainingPercent === 'number' ? `${choice.quotaRemainingPercent}%` : undefined;
  const quotaLow = typeof choice.quotaRemainingPercent === 'number' && choice.quotaRemainingPercent <= 15;

  const starLabel = choice.isFavorite
    ? tMobile(language, 'mobile.bots.modelPickerRemoveFavorite', { model: choice.label })
    : tMobile(language, 'mobile.bots.modelPickerAddFavorite', { model: choice.label });

  return (
    <View
      style={[
        styles.rowWrap,
        {
          backgroundColor: isSelected ? theme.colors.selected : 'transparent',
          borderTopWidth: first ? 0 : StyleSheet.hairlineWidth,
          borderTopColor: theme.colors.border,
        },
      ]}
    >
      <Pressable
        testID={`chat.modelPicker.row.${choice.identity}`}
        accessibilityRole="button"
        accessibilityState={{ selected: isSelected }}
        onPress={() => props.onPress(choice)}
        style={({ pressed }) => [
          styles.rowMainPress,
          pressed && !isSelected ? { backgroundColor: theme.colors.quiet } : null,
        ]}
      >
        <View style={styles.rowCopy}>
          <Text
            style={[
              styles.rowTitle,
              {
                color: theme.colors.text,
                fontWeight: isSelected ? '600' : '500',
              },
            ]}
            numberOfLines={1}
          >
            {choice.label}
          </Text>
          {subtitle ? (
            <Text style={[styles.rowSubtitle, { color: theme.colors.muted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>

        {quotaText ? (
          <Text
            style={[
              styles.rowQuota,
              {
                color: quotaLow ? theme.colors.dangerFg : theme.colors.muted,
                fontWeight: quotaLow ? '600' : '500',
              },
            ]}
          >
            {quotaText}
          </Text>
        ) : null}

        {isSelected ? <Reicon name="check" color={theme.colors.accent} size={15} boxSize={18} /> : null}
      </Pressable>

      <Pressable
        testID={`chat.modelPicker.star.${choice.identity}`}
        accessibilityRole="button"
        accessibilityLabel={starLabel}
        accessibilityState={{ selected: choice.isFavorite }}
        onPress={() => props.onToggleFavorite(choice)}
        hitSlop={4}
        style={({ pressed }) => [styles.starBtn, pressed ? { opacity: 0.6 } : null]}
      >
        <View style={choice.isFavorite ? undefined : { opacity: 0.65 }}>
          <Reicon
            name="star"
            color={choice.isFavorite ? theme.colors.accent : theme.colors.muted}
            size={16}
            boxSize={20}
            filled={choice.isFavorite}
          />
        </View>
      </Pressable>
    </View>
  );
});

export const ModelPickerSectionHeader = React.memo(function ModelPickerSectionHeader(props: {
  title: string;
  first?: boolean;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={[styles.sectionHeader, { paddingTop: props.first ? 10 : 14 }]}>
      <Text style={[styles.sectionTitle, { color: theme.colors.muted }]} numberOfLines={1}>
        {props.title}
      </Text>
    </View>
  );
});
