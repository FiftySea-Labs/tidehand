import {
  groupedAvatarPresets,
  presetAvatar,
  type AvatarEntityKind,
  type EntityAvatarConfig,
} from '@tidehand/avatar-kit';
import { memo, useEffect, useRef } from 'react';
import { FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileEntityAvatar } from '../EntityAvatar';

const SECTION_HEIGHT = 200;
type PresetSection = ReturnType<typeof groupedAvatarPresets>[number];

const PresetSectionView = memo(function PresetSectionView({
  section,
  entity,
  language,
  selected,
  onSelect,
}: {
  section: PresetSection;
  entity: AvatarEntityKind;
  language: MobileLanguage;
  selected?: string;
  onSelect: (config: EntityAvatarConfig) => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={{ height: SECTION_HEIGHT }}>
      <Text accessibilityRole="header" style={[styles.title, { color: theme.colors.textSecondary }]} numberOfLines={1}>
        {tMobile(language, section.title)}
      </Text>
      <View style={styles.grid}>
        {section.items.map((item) => {
          const config = presetAvatar(item.id);
          const active = selected === item.id;
          const label = tMobile(language, item.nameKey);
          return (
            <Pressable
              key={item.id}
              onPress={() => onSelect(config)}
              accessibilityLabel={label}
              accessibilityRole="button"
              accessibilityState={{ selected: active }}
              style={({ pressed }) => [
                styles.cell,
                {
                  borderColor: active ? theme.colors.action : 'transparent',
                  backgroundColor: pressed || active ? theme.colors.selected : 'transparent',
                },
              ]}
            >
              <MobileEntityAvatar entity={entity} config={config} size={44} />
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.78}
                style={{
                  fontSize: 12,
                  fontWeight: '500',
                  color: active ? theme.colors.text : theme.colors.textSecondary,
                }}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
});

export function PresetGrid({
  entity,
  language,
  value,
  onSelect,
}: {
  entity: AvatarEntityKind;
  language: MobileLanguage;
  value: EntityAvatarConfig;
  onSelect: (config: EntityAvatarConfig) => void;
}) {
  const sections = groupedAvatarPresets(entity);
  const current = value.kind === 'preset' ? value.id : undefined;
  const active = sections.findIndex((section) => section.items.some((item) => item.id === current));
  const viewport = useRef<FlatList<PresetSection>>(null);
  const chosenInGrid = useRef<string | undefined>(undefined);
  // Reveal externally selected presets on open, reset, or shuffle. Tapping a tile keeps the scroll position.
  useEffect(() => {
    if (active >= 0 && chosenInGrid.current !== current) {
      viewport.current?.scrollToOffset({ offset: active * SECTION_HEIGHT, animated: false });
    }
    chosenInGrid.current = undefined;
  }, [active, current]);
  return (
    <FlatList
      ref={viewport}
      data={sections}
      initialNumToRender={2}
      initialScrollIndex={Math.max(active, 0)}
      keyExtractor={(item) => item.group}
      getItemLayout={(_, index) => ({ length: SECTION_HEIGHT, offset: index * SECTION_HEIGHT, index })}
      windowSize={3}
      style={styles.list}
      renderItem={({ item, index }) => (
        <PresetSectionView
          section={item}
          entity={entity}
          language={language}
          selected={index === active ? current : undefined}
          onSelect={(config) => {
            chosenInGrid.current = config.kind === 'preset' ? config.id : undefined;
            onSelect(config);
          }}
        />
      )}
    />
  );
}

const styles = StyleSheet.create({
  list: { maxHeight: 392, flexShrink: 1 },
  title: { fontSize: 14, fontWeight: '600', lineHeight: 32, height: 32 },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: {
    width: '25%',
    height: 80,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 4,
    gap: 4,
  },
});
