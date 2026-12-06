import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export interface BotSideQuestionSheetProps {
  visible: boolean;
  language: MobileLanguage;
  input: string;
  busy: boolean;
  answer: string | null;
  onChangeInput: (value: string) => void;
  onSubmit: () => void;
  onClose: () => void;
  onDismiss: () => void;
}

export function BotSideQuestionSheet(props: BotSideQuestionSheetProps) {
  const { theme } = useMobileTheme();

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      sheetStyle={{ padding: 16, gap: 12 }}
      testID="chat.sideQuestionSheet"
    >
      <View style={{ gap: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: theme.colors.text, fontSize: 15.5, fontWeight: '700' }}>
            {tMobile(props.language, 'mobile.bots.sideQuestion')}
          </Text>
          <Pressable onPress={props.onClose} hitSlop={8}>
            <Reicon name="x" color={theme.colors.muted} size={16} />
          </Pressable>
        </View>
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TextInput
            autoFocus
            value={props.input}
            onChangeText={props.onChangeInput}
            placeholder={tMobile(props.language, 'mobile.bots.askAQuickSideQuestion')}
            placeholderTextColor={theme.colors.muted}
            style={{
              flex: 1,
              backgroundColor: theme.colors.background,
              borderColor: theme.colors.border,
              borderWidth: StyleSheet.hairlineWidth,
              borderRadius: 12,
              paddingHorizontal: 12,
              paddingVertical: 9,
              color: theme.colors.text,
              fontSize: 14,
            }}
          />
          <Pressable
            disabled={props.busy || !props.input.trim()}
            onPress={props.onSubmit}
            style={{
              backgroundColor: theme.colors.action,
              borderRadius: 999,
              paddingHorizontal: 14,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: props.busy || !props.input.trim() ? 0.45 : 1,
            }}
          >
            <Text style={{ color: theme.colors.onAction, fontSize: 13, fontWeight: '600' }}>
              {props.busy ? '…' : tMobile(props.language, 'mobile.bots.ask')}
            </Text>
          </Pressable>
        </View>
        {props.answer !== null ? (
          <ScrollView style={{ maxHeight: 220 }} keyboardShouldPersistTaps="handled">
            <RichMessageContent text={props.answer} language={props.language} />
          </ScrollView>
        ) : null}
      </View>
    </KeyboardAwareBottomSheet>
  );
}
