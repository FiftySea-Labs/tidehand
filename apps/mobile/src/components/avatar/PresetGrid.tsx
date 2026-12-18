import {
  avatarStylePacks,
  groupedAvatarPresets,
  presetAvatar,
  type AvatarEntityKind,
  type AvatarStyleId,
  type EntityAvatarConfig,
  type PresetSection,
} from '@tidehand/avatar-kit';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import {
  PRESET_CELL_HEIGHT,
  PRESET_COLUMNS,
  PRESET_HEADER_HEIGHT,
  presetLayouts,
  presetScrollOffset,
} from '../../features/avatar/presetLayout';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { MobileEntityAvatar } from '../EntityAvatar';

const PresetSectionView = memo(function PresetSectionView({
  section,
  height,
  entity,
  language,
  selected,
  onSelect,
}: {
  section: PresetSection;
  height: number;
  entity: AvatarEntityKind;
  language: MobileLanguage;
  selected?: string;
  onSelect: (config: EntityAvatarConfig) => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={{ height }}>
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
  style,
  onStyleChange,
  language,
  value,
  onSelect,
  fillHeight = false,
}: {
  entity: AvatarEntityKind;
  style: AvatarStyleId;
  onStyleChange: (next: AvatarStyleId) => void;
  language: MobileLanguage;
  value: EntityAvatarConfig;
  onSelect: (config: EntityAvatarConfig) => void;
  fillHeight?: boolean;
}) {
  const { theme } = useMobileTheme();
  const packs = avatarStylePacks(entity);
  const sections = groupedAvatarPresets(entity, style);
  const layouts = useMemo(() => presetLayouts(sections), [sections]);
  const [listHeight, setListHeight] = useState(0);
  const current = value.kind === 'preset' ? value.id : undefined;
  const active = sections.findIndex((section) => section.items.some((item) => item.id === current));
  const selectedIndex = sections[active]?.items.findIndex((item) => item.id === current) ?? -1;
  const offset = active < 0 ? 0 : presetScrollOffset(layouts[active].offset, selectedIndex, listHeight);
  const viewport = useRef<FlatList<PresetSection>>(null);
  const styleBar = useRef<ScrollView>(null);
  const styleBarWidth = useRef(0);
  const stylePillLayouts = useRef<Partial<Record<AvatarStyleId, { x: number; width: number }>>>({});
  const chosenInGrid = useRef<string | undefined>(undefined);
  const prevStyle = useRef(style);

  function revealStylePill(target: AvatarStyleId) {
    const layout = stylePillLayouts.current[target];
    if (!layout || styleBarWidth.current <= 0) return;
    const x = Math.max(0, layout.x - Math.max(0, (styleBarWidth.current - layout.width) / 2));
    styleBar.current?.scrollTo({ x, animated: false });
  }

  // Reveal externally selected presets on open, style switch, reset, or shuffle. Tapping a tile keeps the scroll position.
  useEffect(() => {
    if (!listHeight) return;
    const styleChanged = prevStyle.current !== style;
    prevStyle.current = style;
    if (styleChanged || chosenInGrid.current !== current) {
      viewport.current?.scrollToOffset({ offset, animated: false });
    }
    chosenInGrid.current = undefined;
  }, [offset, current, style, listHeight]);

  useEffect(() => {
    revealStylePill(style);
  }, [style]);

  return (
    <View style={[styles.container, fillHeight ? styles.containerFill : null]}>
      {packs.length > 1 ? (
        <ScrollView
          ref={styleBar}
          horizontal
          showsHorizontalScrollIndicator={false}
          accessibilityRole="radiogroup"
          accessibilityLabel={tMobile(language, 'common.avatar.styleLabel')}
          style={styles.styleScroll}
          contentContainerStyle={styles.styleBar}
          onLayout={(event) => {
            styleBarWidth.current = event.nativeEvent.layout.width;
            revealStylePill(style);
          }}
        >
          {packs.map((pack) => {
            const isSelected = style === pack.id;
            return (
              <Pressable
                key={pack.id}
                accessibilityRole="radio"
                accessibilityState={{ selected: isSelected }}
                onLayout={(event) => {
                  stylePillLayouts.current[pack.id] = {
                    x: event.nativeEvent.layout.x,
                    width: event.nativeEvent.layout.width,
                  };
                  if (pack.id === style) revealStylePill(style);
                }}
                onPress={() => onStyleChange(pack.id)}
                style={[
                  styles.stylePill,
                  {
                    backgroundColor: isSelected ? theme.colors.ctaNeutral : 'transparent',
                    borderColor: isSelected ? 'transparent' : theme.colors.border,
                  },
                ]}
              >
                <Text
                  style={{
                    fontSize: 12.5,
                    fontWeight: isSelected ? '600' : '500',
                    color: isSelected ? theme.colors.onCtaNeutral : theme.colors.textSecondary,
                  }}
                >
                  {tMobile(language, pack.title)}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      <FlatList
        ref={viewport}
        data={sections}
        initialNumToRender={2}
        initialScrollIndex={Math.max(active, 0)}
        onLayout={(event) => setListHeight(event.nativeEvent.layout.height)}
        keyExtractor={(item) => item.group}
        getItemLayout={(_, index) => layouts[index]}
        windowSize={3}
        style={fillHeight ? styles.listFill : styles.list}
        renderItem={({ item, index }) => (
          <PresetSectionView
            section={item}
            height={layouts[index].length}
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
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flexShrink: 1, gap: 10 },
  containerFill: { flex: 1 },
  styleScroll: { flexGrow: 0 },
  styleBar: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingRight: 4 },
  stylePill: {
    height: 30,
    paddingHorizontal: 14,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  list: { maxHeight: 356, flexShrink: 1 },
  listFill: { flex: 1 },
  title: { fontSize: 14, fontWeight: '600', lineHeight: PRESET_HEADER_HEIGHT, height: PRESET_HEADER_HEIGHT },
  grid: { flexDirection: 'row', flexWrap: 'wrap' },
  cell: {
    width: `${100 / PRESET_COLUMNS}%`,
    height: PRESET_CELL_HEIGHT,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 4,
    gap: 4,
  },
});
