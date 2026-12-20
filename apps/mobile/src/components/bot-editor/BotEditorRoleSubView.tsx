import { Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { tMobile, type MobileLanguage } from '../../i18n';
import { CENTERED_MODAL_MIN_WIDTH } from '../../theme/adaptiveLayout';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { useKeyboardHeight } from '../KeyboardAwareBottomSheet';
import { useReliableWindowDimensions } from '../ResponsiveLayout';

/**
 * Full-height distraction-free Role & Instructions writing subview rendered inside `BotEditorModal`,
 * avoiding nested scroll traps for long system prompts.
 *
 * Uses live `useKeyboardHeight` exclusively on phones (`width < CENTERED_MODAL_MIN_WIDTH`) so
 * Android tablets (already lifted by `AdaptiveSheetModal`) and iPad floating/hardware keyboards
 * never suffer double keyboard inset subtraction.
 */
export function BotEditorRoleSubView(props: {
  language: MobileLanguage;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const { theme } = useMobileTheme();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useReliableWindowDimensions();
  const isPhone = windowWidth < CENTERED_MODAL_MIN_WIDTH;
  const keyboardHeight = useKeyboardHeight(isPhone);
  // On phones, `AdaptiveSheetModal`'s `SafeAreaView` already applies `insets.bottom`, so subtract
  // it when the docked keyboard covers the home indicator / gesture bar.
  const bottomLift =
    isPhone && keyboardHeight > 0
      ? Platform.OS === 'ios'
        ? Math.max(0, keyboardHeight - insets.bottom)
        : keyboardHeight
      : 0;

  return (
    <View style={[styles.body, bottomLift > 0 ? { paddingBottom: 16 + bottomLift } : null]}>
      <View style={[styles.editorCard, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
        <TextInput
          autoFocus
          editable={!props.busy}
          multiline
          scrollEnabled
          value={props.value}
          onChangeText={props.onChange}
          placeholder={tMobile(props.language, 'mobile.bots.describeWhatThisBotOwns')}
          placeholderTextColor={theme.colors.muted}
          testID="botEditor.roleFullscreenInput"
          style={[styles.input, { color: theme.colors.text }]}
        />
      </View>
      <View style={styles.metaRow}>
        <Text style={[styles.metaText, { color: theme.colors.muted }]}>
          {tMobile(props.language, 'mobile.bots.characterCount', { count: props.value.length })}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    flex: 1,
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 16,
    gap: 10,
  },
  editorCard: {
    flex: 1,
    borderRadius: 14,
    borderCurve: 'continuous',
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  input: {
    flex: 1,
    paddingHorizontal: 14,
    paddingVertical: 14,
    fontSize: 15,
    lineHeight: 22,
    textAlignVertical: 'top',
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: 4,
  },
  metaText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
});
