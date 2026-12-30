import { useState } from 'react';
import { Keyboard, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { translateForMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';

const types = [
  ['all', 'mobile.projects.filterAll'],
  ['md', 'mobile.projects.filterMd'],
  ['pdf', 'mobile.projects.filterPdf'],
  ['media', 'mobile.projects.filterMedia'],
  ['sheet', 'mobile.projects.filterSheet'],
] as const;

type FileType = (typeof types)[number][0];

export function ProjectFileTypePicker(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  value: FileType;
  sort: 'name' | 'recent';
  onSortToggle?: () => void;
  onSelect: (type: FileType) => void;
}) {
  const [open, setOpen] = useState(false);
  const c = props.theme.colors;
  const t = translateForMobile(props.language);
  const label = t(types.find(([type]) => type === props.value)![1]);
  const title = t('mobile.projects.filterType');
  return (
    <View style={styles.slot}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityValue={{ text: label }}
        accessibilityState={{ expanded: open }}
        testID="projectFiles.filter"
        onPress={() => {
          Keyboard.dismiss();
          setOpen(true);
        }}
        style={({ pressed }) => [styles.trigger, { backgroundColor: pressed ? c.quiet : 'transparent' }]}
      >
        {!props.onSortToggle && (
          <Reicon name="sliders" size={15} boxSize={18} color={props.value === 'all' ? c.textSecondary : c.accent} />
        )}
        <Text style={[styles.label, { color: c.text }]} numberOfLines={1}>
          {label}
        </Text>
        <Reicon
          name="chevronDown"
          size={12}
          boxSize={14}
          color={props.value !== 'all' || props.sort === 'recent' ? c.accent : c.muted}
        />
      </Pressable>
      <KeyboardAwareBottomSheet
        visible={open}
        onClose={() => setOpen(false)}
        maxWidth={420}
        testID="projectFiles.filterSheet"
      >
        <View style={styles.header}>
          <Text style={[styles.title, { color: c.text }]}>{title}</Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('common.action.close')}
            onPress={() => setOpen(false)}
            style={styles.close}
          >
            <Reicon name="x" size={18} color={c.muted} />
          </Pressable>
        </View>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.options}>
          {types.map(([type, key]) => (
            <Pressable
              key={type}
              testID={`projectFiles.filter.${type}`}
              accessibilityRole="radio"
              accessibilityState={{ checked: props.value === type }}
              onPress={() => {
                setOpen(false);
                if (props.value !== type) props.onSelect(type);
              }}
              style={({ pressed }) => [styles.option, { backgroundColor: pressed ? c.quiet : 'transparent' }]}
            >
              <Text style={[styles.optionText, { color: c.text }]}>{t(key)}</Text>
              {props.value === type && <Reicon name="check" size={18} color={c.accent} />}
            </Pressable>
          ))}
          {props.onSortToggle ? (
            <>
              <Text style={[styles.sortHeading, { color: c.textSecondary }]}>{t('mobile.projects.sortOrder')}</Text>
              {(['name', 'recent'] as const).map((mode) => (
                <Pressable
                  key={mode}
                  testID={`projectFiles.sort.${mode}`}
                  accessibilityRole="radio"
                  accessibilityState={{ checked: props.sort === mode }}
                  onPress={() => {
                    setOpen(false);
                    if (mode !== props.sort) props.onSortToggle?.();
                  }}
                  style={({ pressed }) => [styles.option, { backgroundColor: pressed ? c.quiet : 'transparent' }]}
                >
                  <Text style={[styles.optionText, { color: c.text }]}>
                    {t(mode === 'name' ? 'mobile.projects.sortName' : 'mobile.projects.sortRecent')}
                  </Text>
                  {mode === props.sort && <Reicon name="check" color={c.accent} size={18} />}
                </Pressable>
              ))}
            </>
          ) : null}
        </ScrollView>
      </KeyboardAwareBottomSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  slot: { flex: 1, minWidth: 0, alignItems: 'flex-start' },
  trigger: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 44,
    minWidth: 44,
    maxWidth: '100%',
    borderRadius: 10,
    paddingHorizontal: 4,
  },
  label: { flexShrink: 1, fontWeight: '600', fontSize: 14 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingLeft: 20,
    paddingRight: 8,
    paddingTop: 8,
  },
  title: { fontSize: 17, fontWeight: '600' },
  close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
  options: { paddingHorizontal: 8, paddingBottom: 12 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 48,
    borderRadius: 10,
    paddingHorizontal: 12,
  },
  sortHeading: { fontSize: 14, fontWeight: '600', paddingHorizontal: 12, marginTop: 12, marginBottom: 4 },
  optionText: { fontSize: 16, fontWeight: '500' },
});
