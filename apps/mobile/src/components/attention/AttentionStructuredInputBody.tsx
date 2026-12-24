import React, { useEffect, useMemo, useState } from 'react';
import { Platform, Pressable, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { AskUserQuestion } from '@tidehand/remote-protocol';
import { translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import { extractLegacyOptions } from '../attention-card/helpers';
import { attentionCardStyles as styles } from '../attention-card/styles';
import { computeStructuredInputResult, translateAttentionKey } from './attentionCardHelpers';

export interface AttentionStructuredInputBodyProps {
  itemId: string;
  language: MobileLanguage;
  details: Readonly<Record<string, unknown>>;
  isSecretHandoff: boolean;
  isMcpSetup: boolean;
  isAskUser: boolean;
  askQuestions: readonly AskUserQuestion[];
  submitting: boolean;
  actionError?: string | null;
  runGuarded: (fn: () => Promise<void>) => Promise<void>;
  onRespondAllow: (answer: string) => Promise<void>;
  onDeny: () => Promise<void>;
}

/**
 * Structured input form body for `secret_handoff`, `mcp_setup`, `ask_user`,
 * and legacy option/freeform prompts inside `AttentionCard`.
 */
export const AttentionStructuredInputBody = React.memo(function AttentionStructuredInputBody(
  props: AttentionStructuredInputBodyProps,
) {
  const {
    itemId,
    language,
    details,
    isSecretHandoff,
    isMcpSetup,
    isAskUser,
    askQuestions,
    submitting,
    actionError,
    runGuarded,
    onRespondAllow,
    onDeny,
  } = props;
  const { theme } = useMobileTheme();

  const [answerDraft, setAnswerDraft] = useState('');
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const [askSingles, setAskSingles] = useState<Record<string, string>>({});
  const [askMultis, setAskMultis] = useState<Record<string, string[]>>({});
  const [askTexts, setAskTexts] = useState<Record<string, string>>({});
  const [askOthers, setAskOthers] = useState<Record<string, string>>({});

  useEffect(() => {
    setAnswerDraft('');
    setSelectedOptions([]);
    setAskSingles({});
    setAskMultis({});
    setAskTexts({});
    setAskOthers({});
  }, [itemId]);

  const translateAny = (key: string, params?: Record<string, string | number>) =>
    translateAttentionKey(language, key, params);

  const legacyOptions = !isAskUser && !isSecretHandoff && !isMcpSetup ? extractLegacyOptions(details) : [];
  const multiSelect = details.multiSelect === true || details.multiple === true;

  function toggleLegacyOption(opt: string) {
    if (multiSelect) {
      setSelectedOptions((prev) => (prev.includes(opt) ? prev.filter((x) => x !== opt) : [...prev, opt]));
    } else {
      setSelectedOptions([opt]);
    }
  }

  function toggleAskMulti(qId: string, val: string) {
    setAskMultis((prev) => {
      const cur = prev[qId] ?? [];
      return { ...prev, [qId]: cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val] };
    });
  }

  const structuredInputResult = useMemo(
    () =>
      computeStructuredInputResult({
        isSecretHandoff,
        isMcpSetup,
        isAskUser,
        allowEmptyAnswer: details.allowEmptyAnswer === true,
        askQuestions,
        answerDraft,
        selectedOptions,
        askSingles,
        askMultis,
        askTexts,
        askOthers,
      }),
    [
      answerDraft,
      askMultis,
      askOthers,
      askQuestions,
      askSingles,
      askTexts,
      details.allowEmptyAnswer,
      isAskUser,
      isMcpSetup,
      isSecretHandoff,
      selectedOptions,
    ],
  );

  async function submitInput() {
    if (!structuredInputResult.canSubmit || submitting) return;
    await runGuarded(async () => {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {
          // Best-effort haptics
        });
      }
      await onRespondAllow(structuredInputResult.answer);
    });
  }

  return (
    <View style={{ gap: 10 }}>
      {isSecretHandoff ? (
        <>
          <TextInput
            value={answerDraft}
            onChangeText={setAnswerDraft}
            secureTextEntry
            autoCorrect={false}
            autoCapitalize="none"
            textContentType="password"
            placeholder={
              typeof details.placeholder === 'string' && details.placeholder
                ? details.placeholder
                : translateMobile(language, 'attentionInputPlaceholder')
            }
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.inputBox,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.fieldBorder,
                color: theme.colors.text,
                fontSize: theme.typography.base,
              },
            ]}
          />
          <View style={[styles.privacyBox, { backgroundColor: theme.colors.successBg }]}>
            <Reicon name="shieldCheck" color={theme.colors.successFg} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.successFg, fontSize: 11.5, flex: 1, lineHeight: 16 }}>
              {translateAny('attention.ui.secretPrivacyNote')}
            </Text>
          </View>
        </>
      ) : isMcpSetup ? (
        <>
          <TextInput
            value={answerDraft}
            onChangeText={setAnswerDraft}
            secureTextEntry
            autoCorrect={false}
            autoCapitalize="none"
            placeholder={translateAny('attention.ui.mcpTokenOptional')}
            placeholderTextColor={theme.colors.muted}
            style={[
              styles.inputBox,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.fieldBorder,
                color: theme.colors.text,
                fontSize: theme.typography.base,
              },
            ]}
          />
          <View style={[styles.privacyBox, { backgroundColor: theme.colors.successBg }]}>
            <Reicon name="shieldCheck" color={theme.colors.successFg} size={14} boxSize={16} />
            <Text style={{ color: theme.colors.successFg, fontSize: 11.5, flex: 1, lineHeight: 16 }}>
              {translateAny('attention.ui.secretPrivacyNote')}
            </Text>
          </View>
        </>
      ) : isAskUser ? (
        <View style={{ gap: 12 }}>
          {askQuestions.map((q) => (
            <View key={q.id} style={{ gap: 8 }}>
              <View style={styles.metaTagRow}>
                {q.header ? (
                  <View style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                    <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>{q.header}</Text>
                  </View>
                ) : null}
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500', flexShrink: 1 }}>
                  {q.question}
                </Text>
              </View>
              {q.type === 'single_select' || q.type === 'multi_select' ? (
                <>
                  <View style={styles.optionRow}>
                    {(q.options ?? []).map((opt) => {
                      const selected =
                        q.type === 'single_select'
                          ? askSingles[q.id] === opt.value
                          : (askMultis[q.id] ?? []).includes(opt.value);
                      return (
                        <Pressable
                          key={opt.value}
                          onPress={() =>
                            q.type === 'single_select'
                              ? setAskSingles((prev) => ({ ...prev, [q.id]: opt.value }))
                              : toggleAskMulti(q.id, opt.value)
                          }
                          style={[
                            styles.optionChip,
                            {
                              backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                              borderColor: selected ? theme.colors.accent : theme.colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: selected ? theme.colors.accent : theme.colors.text,
                              fontSize: 13,
                              fontWeight: selected ? '600' : '500',
                            }}
                          >
                            {opt.label}
                          </Text>
                          {opt.description ? (
                            <Text style={{ color: theme.colors.muted, fontSize: 11.5, marginTop: 2 }}>
                              {opt.description}
                            </Text>
                          ) : null}
                        </Pressable>
                      );
                    })}
                    {q.allowOther ? (
                      <Pressable
                        onPress={() =>
                          q.type === 'single_select'
                            ? setAskSingles((prev) => ({ ...prev, [q.id]: '__other__' }))
                            : toggleAskMulti(q.id, '__other__')
                        }
                        style={[
                          styles.optionChip,
                          {
                            backgroundColor: (
                              q.type === 'single_select'
                                ? askSingles[q.id] === '__other__'
                                : (askMultis[q.id] ?? []).includes('__other__')
                            )
                              ? theme.colors.selected
                              : theme.colors.quiet,
                            borderColor: (
                              q.type === 'single_select'
                                ? askSingles[q.id] === '__other__'
                                : (askMultis[q.id] ?? []).includes('__other__')
                            )
                              ? theme.colors.accent
                              : theme.colors.border,
                          },
                        ]}
                      >
                        <Text style={{ color: theme.colors.text, fontSize: 13 }}>
                          {translateAny('attention.ui.otherOption')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                  {q.allowOther &&
                  (q.type === 'single_select'
                    ? askSingles[q.id] === '__other__'
                    : (askMultis[q.id] ?? []).includes('__other__')) ? (
                    <TextInput
                      value={askOthers[q.id] ?? ''}
                      onChangeText={(txt) => setAskOthers((prev) => ({ ...prev, [q.id]: txt }))}
                      placeholder={translateAny('attention.ui.otherPlaceholder')}
                      placeholderTextColor={theme.colors.muted}
                      style={[
                        styles.inputBox,
                        {
                          backgroundColor: theme.colors.background,
                          borderColor: theme.colors.fieldBorder,
                          color: theme.colors.text,
                          fontSize: theme.typography.base,
                        },
                      ]}
                    />
                  ) : null}
                </>
              ) : (
                <TextInput
                  value={askTexts[q.id] ?? ''}
                  onChangeText={(txt) => setAskTexts((prev) => ({ ...prev, [q.id]: txt }))}
                  secureTextEntry={q.isSecret === true}
                  autoCorrect={!q.isSecret}
                  autoCapitalize={q.isSecret ? 'none' : 'sentences'}
                  placeholder={translateAny('attention.ui.otherPlaceholder')}
                  placeholderTextColor={theme.colors.muted}
                  style={[
                    styles.inputBox,
                    {
                      backgroundColor: theme.colors.background,
                      borderColor: theme.colors.fieldBorder,
                      color: theme.colors.text,
                      fontSize: theme.typography.base,
                    },
                  ]}
                />
              )}
            </View>
          ))}
        </View>
      ) : (
        <>
          {legacyOptions.length > 0 ? (
            <View style={styles.optionRow}>
              {legacyOptions.map((opt) => {
                const selected = selectedOptions.includes(opt);
                return (
                  <Pressable
                    key={opt}
                    onPress={() => toggleLegacyOption(opt)}
                    style={[
                      styles.optionChip,
                      {
                        backgroundColor: selected ? theme.colors.selected : theme.colors.quiet,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: selected ? theme.colors.accent : theme.colors.text,
                        fontSize: 13,
                        fontWeight: selected ? '600' : '500',
                      }}
                    >
                      {opt}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          <TextInput
            value={answerDraft}
            onChangeText={setAnswerDraft}
            placeholder={translateMobile(language, 'attentionInputPlaceholder')}
            placeholderTextColor={theme.colors.muted}
            multiline
            style={[
              styles.inputBox,
              {
                backgroundColor: theme.colors.background,
                borderColor: theme.colors.fieldBorder,
                color: theme.colors.text,
                fontSize: theme.typography.base,
              },
            ]}
          />
        </>
      )}

      <View style={styles.actionsPrimaryRow}>
        <Pressable
          disabled={submitting}
          onPress={() => void onDeny()}
          style={[
            styles.btn,
            styles.btnSecondary,
            { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
          ]}
        >
          <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
            {translateAny('attention.ui.cancel')}
          </Text>
        </Pressable>

        <Pressable
          disabled={submitting || !structuredInputResult.canSubmit}
          onPress={() => void submitInput()}
          style={[
            styles.btn,
            styles.btnPrimary,
            {
              backgroundColor: theme.colors.ctaNeutral,
              borderRadius: theme.radius.pill,
              opacity: submitting || !structuredInputResult.canSubmit ? 0.45 : 1,
            },
          ]}
        >
          <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
            {isSecretHandoff
              ? translateAny('attention.ui.saveToVault')
              : isMcpSetup
                ? translateAny('attention.ui.connectMcp')
                : translateAny('attention.ui.sendAnswer')}
          </Text>
        </Pressable>
      </View>

      {actionError ? (
        <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{actionError}</Text>
      ) : null}
    </View>
  );
});
