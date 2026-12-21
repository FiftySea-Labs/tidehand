import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { RichMessageContent } from '../../components/RichMessageContent';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';

export interface BotSideQuestionSheetProps {
  visible: boolean;
  language: MobileLanguage;
  excerpt?: string | null;
  input: string;
  busy: boolean;
  answer: string | null;
  onChangeInput: (value: string) => void;
  onSubmit: (overrideQuestion?: string) => void;
  onClose: () => void;
  onDismiss: () => void;
}

export function BotSideQuestionSheet(props: BotSideQuestionSheetProps) {
  const { theme } = useMobileTheme();
  const [excerptExpanded, setExcerptExpanded] = useState(false);

  useEffect(() => {
    setExcerptExpanded(false);
  }, [props.excerpt, props.visible]);

  const cleanExcerpt = props.excerpt?.trim() || '';
  const quickChips = cleanExcerpt
    ? [
        {
          id: 'explain',
          label: tMobile(props.language, 'mobile.bots.quickExplain'),
          prompt: tMobile(props.language, 'mobile.bots.quickExplainPrompt'),
        },
        {
          id: 'summarize',
          label: tMobile(props.language, 'mobile.bots.quickSummarize'),
          prompt: tMobile(props.language, 'mobile.bots.quickSummarizePrompt'),
        },
        {
          id: 'translate',
          label: tMobile(props.language, 'mobile.bots.quickTranslate'),
          prompt: tMobile(props.language, 'mobile.bots.quickTranslatePrompt'),
        },
      ]
    : [];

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
        {cleanExcerpt ? (
          <View style={{ gap: 8 }}>
            <Pressable
              onPress={() => setExcerptExpanded((v) => !v)}
              style={[localStyles.excerptRail, { borderLeftColor: theme.colors.fieldBorder }]}
              testID="chat.sideQuestionExcerpt"
            >
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                {tMobile(props.language, 'mobile.bots.selectedExcerptLabel')}
              </Text>
              <Text
                numberOfLines={excerptExpanded ? undefined : 3}
                style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}
              >
                {cleanExcerpt}
              </Text>
            </Pressable>
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={localStyles.quickRow}
              keyboardShouldPersistTaps="handled"
            >
              {quickChips.map((chip) => (
                <Pressable
                  key={chip.id}
                  disabled={props.busy}
                  onPress={() => props.onSubmit(chip.prompt)}
                  testID={`chat.sideQuestionQuick.${chip.id}`}
                  style={({ pressed }) => [
                    localStyles.quickChip,
                    {
                      backgroundColor: theme.colors.surfaceL2,
                      borderColor: theme.colors.border,
                      opacity: props.busy ? 0.45 : pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 12.5, fontWeight: '600' }}>{chip.label}</Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        ) : null}
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TextInput
            autoFocus={!cleanExcerpt}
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
            onPress={() => props.onSubmit()}
            style={{
              backgroundColor: theme.colors.ctaNeutral,
              borderRadius: 999,
              paddingHorizontal: 14,
              alignItems: 'center',
              justifyContent: 'center',
              opacity: props.busy || !props.input.trim() ? 0.45 : 1,
            }}
          >
            <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13, fontWeight: '600' }}>
              {props.busy ? '…' : tMobile(props.language, 'mobile.bots.ask')}
            </Text>
          </Pressable>
        </View>
        {props.answer !== null ? (
          <ScrollView style={{ maxHeight: 240 }} keyboardShouldPersistTaps="handled">
            <RichMessageContent text={props.answer} language={props.language} />
          </ScrollView>
        ) : null}
      </View>
    </KeyboardAwareBottomSheet>
  );
}

const localStyles = StyleSheet.create({
  excerptRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 10,
    gap: 2,
  },
  quickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  quickChip: {
    paddingHorizontal: 11,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
