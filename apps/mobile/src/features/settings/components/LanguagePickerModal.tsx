import { Pressable, StyleSheet, Text, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../../i18n';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import { SettingsOptionList } from './SettingsPrimitives';

/**
 * Lightweight bottom picker sheet for immediate 2-option language switching (D4 = A).
 */
export function LanguagePickerModal(props: {
  visible: boolean;
  language: MobileLanguage;
  onSelect: (next: MobileLanguage) => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const options: ReadonlyArray<{ value: MobileLanguage; label: string; testID: string }> = [
    {
      value: 'zh-CN',
      label: tMobile(props.language, 'mobile.settings.langZhWithBrand'),
      testID: 'settings.language.zh-CN',
    },
    {
      value: 'en',
      label: tMobile(props.language, 'mobile.settings.langEnWithBrand'),
      testID: 'settings.language.en',
    },
  ];

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} testID="settings.languagePicker">
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.title, { color: theme.colors.text }]}>
          {tMobile(props.language, 'mobile.settings.selectLanguageTitle')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <View style={styles.listWrap}>
        <SettingsOptionList
          options={options}
          selectedValue={props.language}
          onSelect={(next) => {
            props.onSelect(next);
            props.onClose();
          }}
        />
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: {
    fontSize: 16,
    fontWeight: '600',
  },
  listWrap: {
    paddingVertical: 6,
  },
});
