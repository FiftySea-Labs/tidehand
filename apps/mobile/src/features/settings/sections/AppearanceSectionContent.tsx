import { Pressable, StyleSheet, Text, View } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { tMobile, translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import {
  MOBILE_ACCENTS,
  MOBILE_PRESETS,
  type MobileAppearanceMode,
  type MobileConcreteAccentId,
  type MobileDensityPreset,
  type MobileFontSizePreset,
  type MobileThemePresetId,
} from '../../../theme/tokens';
import { useMobileAppIcon } from '../../appearance/appIcon';
import { MOBILE_APP_ICON_PREVIEWS } from '../../appearance/appIconPreviews';
import {
  SettingsSection,
  SettingsSegmentedControl,
  SettingsSwitchRow,
  tapSettingsHaptic,
} from '../components/SettingsPrimitives';

const PRESETS: readonly MobileThemePresetId[] = ['stone', 'paper', 'slate', 'sage', 'high-contrast'];
const ACCENTS: readonly MobileConcreteAccentId[] = ['coral', 'cobalt', 'forest', 'amber', 'violet', 'graphite'];
const FONT_SIZES: readonly MobileFontSizePreset[] = ['small', 'default', 'large', 'xlarge'];
const DENSITIES: readonly MobileDensityPreset[] = ['compact', 'standard', 'spacious'];

const DENSITY_LABEL_KEYS: Record<
  MobileDensityPreset,
  'domain.appearance.density.compact' | 'domain.appearance.density.standard' | 'domain.appearance.density.spacious'
> = {
  compact: 'domain.appearance.density.compact',
  standard: 'domain.appearance.density.standard',
  spacious: 'domain.appearance.density.spacious',
};

const PRESET_LABEL_KEYS: Record<
  MobileThemePresetId,
  | 'domain.appearance.preset.stone'
  | 'domain.appearance.preset.paper'
  | 'domain.appearance.preset.slate'
  | 'domain.appearance.preset.sage'
  | 'domain.appearance.preset.highContrast'
> = {
  stone: 'domain.appearance.preset.stone',
  paper: 'domain.appearance.preset.paper',
  slate: 'domain.appearance.preset.slate',
  sage: 'domain.appearance.preset.sage',
  'high-contrast': 'domain.appearance.preset.highContrast',
};

const FONT_LABEL_KEYS: Record<
  MobileFontSizePreset,
  | 'domain.appearance.font.small'
  | 'domain.appearance.font.default'
  | 'domain.appearance.font.large'
  | 'domain.appearance.font.xlarge'
> = {
  small: 'domain.appearance.font.small',
  default: 'domain.appearance.font.default',
  large: 'domain.appearance.font.large',
  xlarge: 'domain.appearance.font.xlarge',
};

/**
 * Full visual appearance & accessibility controls:
 * Theme mode, 5 dual-mode palettes, 6 curated accents, selectable App Icon,
 * 4 bounded font sizes, 3 layout densities, High Contrast boost, and Reduce Motion.
 */
export function AppearanceSectionContent() {
  const language = useHostSessionStore((s) => s.language);
  const {
    theme,
    mode,
    presetId,
    fontSize,
    density,
    highContrastBoost,
    reduceMotion,
    setMode,
    setPresetId,
    setAccent,
    setFontSize,
    setDensity,
    setHighContrastBoost,
    setReduceMotion,
  } = useMobileTheme();
  const { state: appIconState, selectIcon: selectMobileAppIcon } = useMobileAppIcon();

  const modeOptions: ReadonlyArray<{ value: MobileAppearanceMode; label: string }> = [
    { value: 'auto', label: translateMobile(language, 'settingsModeAuto') },
    { value: 'light', label: translateMobile(language, 'settingsModeLight') },
    { value: 'dark', label: translateMobile(language, 'settingsModeDark') },
  ];

  return (
    <View style={styles.stack} testID="settings.appearance.screen">
      <SettingsSection title={tMobile(language, 'mobile.settings.sectionThemeStyle')}>
        <View style={styles.blockPad}>
          <SettingsSegmentedControl value={mode} options={modeOptions} onChange={setMode} />
        </View>

        <View style={styles.blockPad}>
          <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
            {translateMobile(language, 'settingsPreset')}
          </Text>
          <View style={styles.swatchRow}>
            {PRESETS.map((p) => {
              const selected = presetId === p;
              const variant = MOBILE_PRESETS[p].variants[theme.scheme];
              const defaultAcc = MOBILE_ACCENTS[MOBILE_PRESETS[p].defaultAccent][theme.scheme].action;
              return (
                <Pressable
                  key={p}
                  onPress={() => {
                    tapSettingsHaptic();
                    setPresetId(p);
                  }}
                  style={[
                    styles.presetChip,
                    {
                      backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                      borderColor: selected ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <View
                    style={[styles.dualSwatch, { backgroundColor: variant.background, borderColor: variant.border }]}
                  >
                    <View style={[styles.swatchDot, { backgroundColor: defaultAcc }]} />
                  </View>
                  <Text
                    style={{
                      color: selected ? theme.colors.text : theme.colors.textSecondary,
                      fontSize: 12.5,
                      fontWeight: selected ? '600' : '500',
                    }}
                  >
                    {tMobile(language, PRESET_LABEL_KEYS[p])}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.blockPad}>
          <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
            {translateMobile(language, 'settingsAccent')}
          </Text>
          <View style={styles.accentRow}>
            {ACCENTS.map((a) => {
              const color = MOBILE_ACCENTS[a][theme.scheme].action;
              const selected = theme.accentId === a;
              return (
                <Pressable
                  key={a}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={a}
                  onPress={() => {
                    tapSettingsHaptic();
                    setAccent(a);
                  }}
                  style={[styles.accentRing, { borderColor: selected ? color : 'transparent' }]}
                >
                  <View style={[styles.accentCircle, { backgroundColor: color }]} />
                </Pressable>
              );
            })}
          </View>
        </View>
      </SettingsSection>

      {appIconState.supported ? (
        <SettingsSection
          title={tMobile(language, 'mobile.settings.appIcon')}
          footer={appIconState.pendingRestartHint ? tMobile(language, 'mobile.settings.appliesWhenYouReturnTo') : null}
          messages={[appIconState.error ? { text: appIconState.error, tone: 'danger' } : null]}
          testID="settings.appIcon"
        >
          <View style={styles.appIconGrid} accessibilityRole="radiogroup">
            {appIconState.icons.map((item) => {
              const selected = appIconState.current === item.id;
              const label = tMobile(language, item.labelKey);
              return (
                <Pressable
                  key={item.id}
                  testID={`settings.appIcon.${item.id}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: selected }}
                  accessibilityLabel={label}
                  onPress={() => {
                    tapSettingsHaptic();
                    void selectMobileAppIcon(item.id);
                  }}
                  style={styles.appIconTile}
                >
                  <View
                    style={[
                      styles.appIconRing,
                      {
                        borderColor: selected ? theme.colors.accent : 'transparent',
                        backgroundColor: selected ? theme.colors.selected : 'transparent',
                      },
                    ]}
                  >
                    <ExpoImage
                      source={MOBILE_APP_ICON_PREVIEWS[item.id]}
                      contentFit="cover"
                      cachePolicy="memory-disk"
                      style={[styles.appIconArtwork, { borderColor: theme.colors.border }]}
                    />
                  </View>
                  <Text
                    style={{
                      color: selected ? theme.colors.text : theme.colors.muted,
                      fontSize: 11,
                      fontWeight: selected ? '600' : '500',
                    }}
                    numberOfLines={1}
                  >
                    {label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </SettingsSection>
      ) : null}

      <SettingsSection title={tMobile(language, 'mobile.settings.sectionTypographyDensity')}>
        <View style={styles.blockPad}>
          <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
            {translateMobile(language, 'settingsFontSize')}
          </Text>
          <View style={styles.pills}>
            {FONT_SIZES.map((sz) => {
              const active = fontSize === sz;
              return (
                <Pressable
                  key={sz}
                  onPress={() => {
                    tapSettingsHaptic();
                    setFontSize(sz);
                  }}
                  style={[
                    styles.sizePill,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {tMobile(language, FONT_LABEL_KEYS[sz])}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.blockPad}>
          <Text style={[styles.subLabel, { color: theme.colors.muted }]}>
            {tMobile(language, 'mobile.settings.layoutDensity')}
          </Text>
          <View style={styles.pills}>
            {DENSITIES.map((d) => {
              const active = density === d;
              return (
                <Pressable
                  key={d}
                  testID={`settings.density.${d}`}
                  onPress={() => {
                    tapSettingsHaptic();
                    setDensity(d);
                  }}
                  style={[
                    styles.sizePill,
                    {
                      backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                      borderColor: active ? theme.colors.accent : 'transparent',
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: active ? theme.colors.accent : theme.colors.textSecondary,
                      fontSize: 12.5,
                      fontWeight: active ? '600' : '500',
                    }}
                  >
                    {tMobile(language, DENSITY_LABEL_KEYS[d])}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      </SettingsSection>

      <SettingsSection
        title={tMobile(language, 'mobile.settings.sectionAccessibility')}
        footer={tMobile(language, 'mobile.settings.accessibilityFooter')}
      >
        <SettingsSwitchRow
          title={tMobile(language, 'mobile.settings.highContrastLabel')}
          value={highContrastBoost}
          onValueChange={setHighContrastBoost}
          testID="settings.highContrastToggle"
        />
        <SettingsSwitchRow
          title={tMobile(language, 'mobile.settings.reduceMotionLabel')}
          value={reduceMotion}
          onValueChange={setReduceMotion}
          testID="settings.reduceMotionToggle"
        />
      </SettingsSection>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 20 },
  blockPad: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    gap: 10,
  },
  subLabel: { fontSize: 12, fontWeight: '600' },
  swatchRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  presetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1.2,
  },
  dualSwatch: {
    width: 16,
    height: 16,
    borderRadius: 8,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatchDot: { width: 7, height: 7, borderRadius: 4 },
  accentRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  accentRing: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  accentCircle: { width: 22, height: 22, borderRadius: 11 },
  appIconGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  appIconTile: { alignItems: 'center', gap: 4, width: 58 },
  appIconRing: {
    width: 52,
    height: 52,
    borderRadius: 15,
    borderCurve: 'continuous',
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  appIconArtwork: {
    width: 44,
    height: 44,
    borderRadius: 11,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
  },
  pills: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  sizePill: {
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1.2,
  },
});
