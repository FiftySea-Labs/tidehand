import { KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { useKeyboardHeight } from '../KeyboardAwareBottomSheet';

/**
 * Full-height distraction-free Role & Instructions writing subview rendered inside `BotEditorModal`,
 * avoiding nested scroll traps for long system prompts.
 */
export function BotEditorRoleSubView(props: {
  language: MobileLanguage;
  value: string;
  busy: boolean;
  onChange: (value: string) => void;
}) {
  const { theme } = useMobileTheme();
  const androidKeyboardLift = useKeyboardHeight(Platform.OS === 'android');

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 56 : 0}
    >
      <View style={[styles.body, androidKeyboardLift > 0 ? { paddingBottom: 16 + androidKeyboardLift } : null]}>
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
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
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
