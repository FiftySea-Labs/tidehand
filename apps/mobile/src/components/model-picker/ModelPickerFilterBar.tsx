import React, { useRef } from 'react';
import { Keyboard, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileModelPickerTab } from '../../features/bots/modelPickerModel';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { modelPickerStyles as styles } from './modelPickerStyles';

/**
 * Zone 2 — Search bar with one-tap Cancel exit + horizontal Favorites-first filter pills.
 * All horizontal ScrollViews explicitly set `keyboardShouldPersistTaps="handled"` so
 * switching tabs or clearing search while the keyboard is open never takes two taps.
 */
export const ModelPickerFilterBar = React.memo(function ModelPickerFilterBar(props: {
  language: MobileLanguage;
  searchQuery: string;
  searchFocused: boolean;
  onChangeSearch: (next: string) => void;
  onSearchFocusChange: (focused: boolean) => void;
  tabs: readonly MobileModelPickerTab[];
  activeTab: string;
  onSelectTab: (tabKey: string) => void;
}) {
  const { theme } = useMobileTheme();
  const inputRef = useRef<TextInput>(null);
  const isSearching = props.searchQuery.trim().length > 0;
  const showCancel = props.searchFocused || props.searchQuery.length > 0;

  return (
    <View style={[styles.filterBarWrap, { borderBottomColor: theme.colors.border }]}>
      <View style={styles.searchRow}>
        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: props.searchFocused ? theme.colors.surface : theme.colors.quiet,
              borderColor: props.searchFocused ? theme.colors.accent : 'transparent',
            },
          ]}
        >
          <Reicon
            name="search"
            color={props.searchFocused ? theme.colors.accent : theme.colors.muted}
            size={15}
            boxSize={18}
          />
          <TextInput
            ref={inputRef}
            testID="chat.modelPicker.searchInput"
            value={props.searchQuery}
            onChangeText={props.onChangeSearch}
            onFocus={() => props.onSearchFocusChange(true)}
            onBlur={() => props.onSearchFocusChange(false)}
            placeholder={tMobile(props.language, 'mobile.bots.searchModels')}
            placeholderTextColor={theme.colors.muted}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={[styles.searchInput, { color: theme.colors.text }]}
          />
          {props.searchQuery.length > 0 ? (
            <Pressable
              testID="chat.modelPicker.searchClear"
              onPress={() => props.onChangeSearch('')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={tMobile(props.language, 'common.action.clear')}
            >
              <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          ) : null}
        </View>

        {showCancel ? (
          <Pressable
            testID="chat.modelPicker.searchCancel"
            accessibilityRole="button"
            onPress={() => {
              props.onChangeSearch('');
              props.onSearchFocusChange(false);
              inputRef.current?.blur();
              Keyboard.dismiss();
            }}
            hitSlop={6}
            style={({ pressed }) => [styles.cancelSearchBtn, pressed ? { opacity: 0.65 } : null]}
          >
            <Text style={[styles.cancelSearchText, { color: theme.colors.accent }]}>
              {tMobile(props.language, 'common.action.cancel')}
            </Text>
          </Pressable>
        ) : null}
      </View>

      {!isSearching && props.tabs.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={styles.filterPillsContent}
        >
          {props.tabs.map((tab) => {
            const active = props.activeTab === tab.key;
            const fgColor = active ? theme.colors.onCtaNeutral : theme.colors.textSecondary;
            return (
              <Pressable
                key={tab.key}
                testID={`chat.modelPicker.tab.${tab.key}`}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  props.onSelectTab(tab.key);
                }}
                style={({ pressed }) => [
                  styles.filterPill,
                  {
                    backgroundColor: active ? theme.colors.ctaNeutral : theme.colors.quiet,
                  },
                  pressed && !active ? { opacity: 0.72 } : null,
                ]}
              >
                {tab.kind === 'favorites' ? (
                  <Reicon name="star" color={fgColor} size={12} boxSize={14} filled={active} />
                ) : tab.kind === 'recent' ? (
                  <Reicon name="clock" color={fgColor} size={12} boxSize={14} />
                ) : tab.kind === 'routes' ? (
                  <Reicon name="layers" color={fgColor} size={12} boxSize={14} />
                ) : null}
                <Text
                  style={[styles.filterPillLabel, { color: fgColor, fontWeight: active ? '600' : '500' }]}
                  numberOfLines={1}
                >
                  {tab.label}
                </Text>
                {typeof tab.count === 'number' && tab.count > 0 ? (
                  <Text style={[styles.filterPillCount, { color: fgColor }]}>{tab.count}</Text>
                ) : null}
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
});
