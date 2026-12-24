import { Children, isValidElement, type ReactNode } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useRouter } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAdaptiveLayout } from '../../../components/ResponsiveLayout';
import { Reicon, type ReiconName } from '../../../components/Reicon';
import { tMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';

export function tapSettingsHaptic() {
  if (Platform.OS === 'ios') {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }
}

export interface SettingsSectionMessage {
  text: string;
  tone?: 'muted' | 'success' | 'warning' | 'danger';
  testID?: string;
}

/**
 * Grouped settings section aligned with TideHand Stone minimalism:
 * - Quiet uppercase/caption heading outside the surface container
 * - Single continuous-radius surface container with inset row dividers (zero nested cards)
 * - Explanatory copy and live status receipts placed outside below the container
 */
export function SettingsSection(props: {
  title?: string;
  footer?: string | null;
  messages?: ReadonlyArray<SettingsSectionMessage | null | undefined | false>;
  testID?: string;
  children: ReactNode;
}) {
  const { theme } = useMobileTheme();
  const rows = Children.toArray(props.children).filter(Boolean);
  const activeMessages = (props.messages ?? []).filter(
    (msg): msg is SettingsSectionMessage => typeof msg === 'object' && msg !== null && Boolean(msg.text),
  );

  if (rows.length === 0) return null;

  return (
    <View style={styles.sectionWrap} testID={props.testID}>
      {props.title ? (
        <Text
          accessibilityRole="header"
          style={[
            styles.sectionTitle,
            {
              color: theme.colors.muted,
              fontFamily: theme.typography.fontSemiBold,
            },
          ]}
        >
          {props.title}
        </Text>
      ) : null}

      <View
        style={[
          styles.sectionCard,
          {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.border,
            borderRadius: theme.radius.lg,
          },
        ]}
      >
        {rows.map((row, index) => (
          <View key={isValidElement(row) && row.key != null ? String(row.key) : `row-${index}`}>
            {index > 0 ? <View style={[styles.insetDivider, { backgroundColor: theme.colors.border }]} /> : null}
            {row}
          </View>
        ))}
      </View>

      {props.footer || activeMessages.length > 0 ? (
        <View style={styles.footerStack}>
          {props.footer ? <Text style={[styles.footerText, { color: theme.colors.muted }]}>{props.footer}</Text> : null}
          {activeMessages.map((msg, idx) => (
            <Text
              key={msg.testID ?? `msg-${idx}`}
              testID={msg.testID}
              accessibilityLiveRegion="polite"
              style={[
                styles.footerText,
                {
                  color:
                    msg.tone === 'danger'
                      ? theme.colors.dangerFg
                      : msg.tone === 'warning'
                        ? theme.colors.warningFg
                        : msg.tone === 'success'
                          ? theme.colors.successFg
                          : theme.colors.textSecondary,
                  fontWeight: msg.tone && msg.tone !== 'muted' ? '600' : '400',
                },
              ]}
            >
              {msg.text}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Standard navigation row for top-level settings directory & sub-page links.
 * Displays a leading Reicon, single-line title, right-aligned live summary, and chevron.
 */
export function SettingsNavRow(props: {
  icon?: ReiconName;
  iconColor?: string;
  title: string;
  value?: string | null;
  valueTone?: 'muted' | 'accent' | 'danger' | 'warning' | 'success';
  dotColor?: string;
  selected?: boolean;
  chevron?: 'right' | 'down' | 'none';
  disabled?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const chevron = props.chevron ?? 'right';
  const valueColor =
    props.valueTone === 'accent'
      ? theme.colors.accent
      : props.valueTone === 'danger'
        ? theme.colors.dangerFg
        : props.valueTone === 'warning'
          ? theme.colors.warningFg
          : props.valueTone === 'success'
            ? theme.colors.successFg
            : theme.colors.muted;

  return (
    <Pressable
      testID={props.testID}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityState={{ selected: props.selected, disabled: props.disabled }}
      onPress={() => {
        tapSettingsHaptic();
        props.onPress();
      }}
      style={({ pressed }) => [
        styles.row,
        {
          backgroundColor: props.selected ? theme.colors.selected : pressed ? theme.colors.quiet : 'transparent',
          opacity: props.disabled ? 0.5 : 1,
        },
      ]}
    >
      {props.icon ? (
        <Reicon
          name={props.icon}
          color={props.selected ? theme.colors.accent : (props.iconColor ?? theme.colors.textSecondary)}
          size={18}
          boxSize={22}
        />
      ) : null}
      <Text
        numberOfLines={1}
        style={[
          styles.rowTitle,
          {
            color: props.selected ? theme.colors.accent : theme.colors.text,
            fontWeight: props.selected ? '600' : '500',
          },
        ]}
      >
        {props.title}
      </Text>
      <View style={styles.rowTrailing}>
        {props.dotColor ? <View style={[styles.summaryDot, { backgroundColor: props.dotColor }]} /> : null}
        {props.value ? (
          <Text numberOfLines={1} style={[styles.rowValue, { color: valueColor }]}>
            {props.value}
          </Text>
        ) : null}
        {chevron !== 'none' ? (
          <Reicon
            name={chevron === 'down' ? 'chevronDown' : 'chevronRight'}
            color={props.selected ? theme.colors.accent : theme.colors.muted}
            size={14}
            boxSize={16}
          />
        ) : null}
      </View>
    </Pressable>
  );
}

/**
 * Unified native Switch row for all binary settings across Mobile Settings.
 */
export function SettingsSwitchRow(props: {
  icon?: ReiconName;
  title: string;
  subtitle?: string;
  value: boolean;
  disabled?: boolean;
  onValueChange: (next: boolean) => void;
  testID?: string;
  rowTestID?: string;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={[styles.row, { opacity: props.disabled ? 0.55 : 1 }]} testID={props.rowTestID}>
      {props.icon ? <Reicon name={props.icon} color={theme.colors.textSecondary} size={18} boxSize={22} /> : null}
      <View style={styles.rowLabelStack}>
        <Text numberOfLines={2} style={[styles.rowTitlePlain, { color: theme.colors.text }]}>
          {props.title}
        </Text>
        {props.subtitle ? (
          <Text numberOfLines={1} style={[styles.rowSubtitle, { color: theme.colors.muted }]}>
            {props.subtitle}
          </Text>
        ) : null}
      </View>
      <Switch
        testID={props.testID}
        value={props.value}
        disabled={props.disabled}
        onValueChange={(next) => {
          tapSettingsHaptic();
          props.onValueChange(next);
        }}
        trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
      />
    </View>
  );
}

/**
 * In-place action row (no disclosure chevron).
 */
export function SettingsActionRow(props: {
  icon?: ReiconName;
  title: string;
  value?: string | null;
  tone?: 'default' | 'accent' | 'danger';
  disabled?: boolean;
  centered?: boolean;
  onPress: () => void;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const titleColor =
    props.tone === 'danger' ? theme.colors.dangerFg : props.tone === 'accent' ? theme.colors.accent : theme.colors.text;

  return (
    <Pressable
      testID={props.testID}
      disabled={props.disabled}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled }}
      onPress={() => {
        tapSettingsHaptic();
        props.onPress();
      }}
      style={({ pressed }) => [
        styles.row,
        props.centered && { justifyContent: 'center' },
        {
          backgroundColor: pressed ? theme.colors.quiet : 'transparent',
          opacity: props.disabled ? 0.45 : 1,
        },
      ]}
    >
      {props.icon ? <Reicon name={props.icon} color={titleColor} size={17} boxSize={22} /> : null}
      <Text
        numberOfLines={1}
        style={[
          props.centered ? styles.centeredActionTitle : styles.rowTitle,
          { color: titleColor, fontWeight: props.tone === 'default' ? '500' : '600' },
        ]}
      >
        {props.title}
      </Text>
      {props.value && !props.centered ? (
        <Text numberOfLines={1} style={[styles.rowValue, { color: theme.colors.muted }]}>
          {props.value}
        </Text>
      ) : null}
    </Pressable>
  );
}

/**
 * Read-only key-value row with optional press action (e.g. copy).
 */
export function SettingsInfoRow(props: {
  icon?: ReiconName;
  label: string;
  value: string;
  valueTone?: 'muted' | 'text' | 'success' | 'danger' | 'warning';
  onPress?: () => void;
  testID?: string;
}) {
  const { theme } = useMobileTheme();
  const valueColor =
    props.valueTone === 'text'
      ? theme.colors.text
      : props.valueTone === 'success'
        ? theme.colors.successFg
        : props.valueTone === 'danger'
          ? theme.colors.dangerFg
          : props.valueTone === 'warning'
            ? theme.colors.warningFg
            : theme.colors.muted;

  const content = (
    <>
      {props.icon ? <Reicon name={props.icon} color={theme.colors.textSecondary} size={17} boxSize={22} /> : null}
      <Text numberOfLines={1} style={[styles.infoLabel, { color: theme.colors.text }]}>
        {props.label}
      </Text>
      <Text numberOfLines={1} style={[styles.infoValue, { color: valueColor }]}>
        {props.value}
      </Text>
    </>
  );

  if (props.onPress) {
    return (
      <Pressable
        testID={props.testID}
        onPress={() => {
          tapSettingsHaptic();
          props.onPress?.();
        }}
        style={({ pressed }) => [styles.row, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
      >
        {content}
      </Pressable>
    );
  }

  return (
    <View style={styles.row} testID={props.testID}>
      {content}
    </View>
  );
}

/**
 * Single-select option list rendered inside a SettingsSection.
 */
export function SettingsOptionList<T extends string>(props: {
  options: ReadonlyArray<{ value: T; label: string; subtitle?: string; testID?: string }>;
  selectedValue: T;
  disabled?: boolean;
  onSelect: (value: T) => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <View>
      {props.options.map((opt, idx) => {
        const selected = opt.value === props.selectedValue;
        return (
          <View key={opt.value}>
            {idx > 0 ? <View style={[styles.insetDivider, { backgroundColor: theme.colors.border }]} /> : null}
            <Pressable
              testID={opt.testID}
              disabled={props.disabled}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled: props.disabled }}
              onPress={() => {
                tapSettingsHaptic();
                props.onSelect(opt.value);
              }}
              style={({ pressed }) => [
                styles.row,
                {
                  backgroundColor: pressed ? theme.colors.quiet : 'transparent',
                  opacity: props.disabled ? 0.5 : 1,
                },
              ]}
            >
              <View style={styles.rowLabelStack}>
                <Text
                  numberOfLines={1}
                  style={[
                    styles.rowTitlePlain,
                    { color: selected ? theme.colors.accent : theme.colors.text, fontWeight: selected ? '600' : '500' },
                  ]}
                >
                  {opt.label}
                </Text>
                {opt.subtitle ? (
                  <Text numberOfLines={1} style={[styles.rowSubtitle, { color: theme.colors.muted }]}>
                    {opt.subtitle}
                  </Text>
                ) : null}
              </View>
              {selected ? <Reicon name="check" color={theme.colors.accent} size={16} boxSize={20} /> : null}
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

/**
 * Compact pill segmented control for 2-4 mutually exclusive choices.
 */
export function SettingsSegmentedControl<T extends string>(props: {
  options: ReadonlyArray<{ value: T; label: string; testID?: string }>;
  value: T;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <View
      style={[
        styles.segTrack,
        {
          backgroundColor: theme.colors.quiet,
          borderRadius: theme.radius.pill,
          opacity: props.disabled ? 0.55 : 1,
        },
      ]}
    >
      {props.options.map((opt) => {
        const active = opt.value === props.value;
        return (
          <Pressable
            key={opt.value}
            testID={opt.testID}
            disabled={props.disabled}
            accessibilityRole="radio"
            accessibilityState={{ checked: active, disabled: props.disabled }}
            onPress={() => {
              tapSettingsHaptic();
              props.onChange(opt.value);
            }}
            style={[
              styles.segBtn,
              {
                backgroundColor: active ? theme.colors.surface : 'transparent',
                borderRadius: theme.radius.pill,
              },
            ]}
          >
            <Text
              numberOfLines={1}
              style={{
                color: active ? theme.colors.text : theme.colors.muted,
                fontSize: 13,
                fontWeight: active ? '600' : '500',
              }}
            >
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/**
 * Standard scaffold for secondary settings stack routes (`app/settings/*.tsx`).
 * Provides a calm top navigation header with native back button and responsive centered scroll canvas.
 */
export function SettingsSubScreenScaffold(props: {
  title: string;
  headerRight?: ReactNode;
  testID?: string;
  children: ReactNode;
}) {
  const router = useRouter();
  const adaptive = useAdaptiveLayout();
  const insets = useSafeAreaInsets();
  const language = useHostSessionStore((s) => s.language);
  const { theme } = useMobileTheme();

  return (
    <SafeAreaView
      style={[styles.screen, { backgroundColor: theme.colors.background }]}
      edges={['top']}
      testID={props.testID}
    >
      <View
        style={[
          styles.subHeader,
          {
            borderBottomColor: theme.colors.border,
            paddingHorizontal: Math.max(12, adaptive.horizontalPadding - 4),
          },
        ]}
      >
        <Pressable
          testID="settings.subScreen.back"
          accessibilityRole="button"
          accessibilityLabel={tMobile(language, 'common.action.back')}
          hitSlop={10}
          onPress={() => {
            tapSettingsHaptic();
            if (router.canGoBack()) {
              router.back();
            } else {
              router.replace('/(tabs)/settings');
            }
          }}
          style={({ pressed }) => [styles.backBtn, { backgroundColor: pressed ? theme.colors.quiet : 'transparent' }]}
        >
          <Reicon name="back" color={theme.colors.text} size={20} boxSize={24} />
        </Pressable>
        <Text
          numberOfLines={1}
          style={[
            styles.subHeaderTitle,
            {
              color: theme.colors.text,
              fontFamily: theme.typography.fontSemiBold,
            },
          ]}
        >
          {props.title}
        </Text>
        <View style={styles.headerRightSlot}>{props.headerRight}</View>
      </View>

      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          paddingHorizontal: adaptive.horizontalPadding,
          paddingTop: 16,
          paddingBottom: 40 + insets.bottom,
          gap: 20,
          width: '100%',
          maxWidth: adaptive.isWide ? Math.min(adaptive.maxContentWidth, 720) : undefined,
          alignSelf: 'center',
        }}
      >
        {props.children}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  subHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 52,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  backBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  subHeaderTitle: {
    flex: 1,
    minWidth: 0,
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  headerRightSlot: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 0,
  },
  sectionWrap: {
    gap: 8,
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: 0.2,
    paddingHorizontal: 14,
  },
  sectionCard: {
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 16,
  },
  footerStack: {
    gap: 4,
    paddingHorizontal: 14,
  },
  footerText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 48,
    paddingHorizontal: 16,
    paddingVertical: 12,
    gap: 12,
  },
  rowTitle: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: 0,
    fontSize: 15,
    fontWeight: '500',
  },
  rowTitlePlain: {
    fontSize: 15,
    fontWeight: '500',
  },
  rowLabelStack: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  rowSubtitle: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  rowTrailing: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 4,
    maxWidth: '42%',
  },
  rowValue: {
    fontSize: 13.5,
    fontWeight: '400',
    flexShrink: 1,
  },
  summaryDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    flexShrink: 0,
  },
  centeredActionTitle: {
    fontSize: 15,
    fontWeight: '600',
    textAlign: 'center',
  },
  infoLabel: {
    fontSize: 14.5,
    fontWeight: '500',
    flexShrink: 0,
  },
  infoValue: {
    flex: 1,
    minWidth: 0,
    fontSize: 13.5,
    textAlign: 'right',
  },
  segTrack: {
    flexDirection: 'row',
    padding: 4,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
