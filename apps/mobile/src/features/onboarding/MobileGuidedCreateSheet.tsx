import { useEffect, useState } from 'react';
import { translateForShared } from '@tidehand/i18n';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon } from '../../components/Reicon';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { fallbackMobileBotTemplates, type MobileBotTemplate, type MobileOnboardingBlueprint } from './onboardingTypes';

/**
 * Mobile one-sentence guided creation sheet aligned with Desktop WorkspaceLaunchpad.
 */
export function MobileGuidedCreateSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  preferredKind?: 'auto' | 'bot' | 'flow';
  onClose: () => void;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const { fetchOnboardingTemplates, planOnboardingBlueprint, commitOnboardingBlueprint } = useRemoteActions();

  const [prompt, setPrompt] = useState('');
  const [templates, setTemplates] = useState<MobileBotTemplate[]>(() => fallbackMobileBotTemplates(props.language));
  const [blueprint, setBlueprint] = useState<MobileOnboardingBlueprint | null>(null);
  const [planning, setPlanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    setErrorText(null);
    setBlueprint(null);
    setPrompt('');
    void fetchOnboardingTemplates().then(setTemplates);
  }, [props.visible, props.language, fetchOnboardingTemplates]);

  async function handleDraft() {
    const trimmed = prompt.trim();
    if (!trimmed || planning) return;
    setPlanning(true);
    setErrorText(null);
    try {
      const res = await planOnboardingBlueprint({
        prompt: trimmed,
        preferredKind: props.preferredKind ?? 'auto',
      });
      if (res?.blueprint) {
        setBlueprint(res.blueprint);
      }
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setPlanning(false);
    }
  }

  function handleSelectTemplate(tpl: MobileBotTemplate) {
    setErrorText(null);
    setBlueprint({
      recommendedKind: 'bot',
      kindReason: translateForShared(props.language)('onboarding.heuristic.botKindReason'),
      confidence: 'high',
      source: 'template',
      bot: {
        name: tpl.name,
        summary: tpl.summary,
        role: tpl.role,
        avatar: tpl.avatar,
        starterPrompts: [...tpl.starterPrompts],
        permissionPolicy: 'workspace_auto',
        allowShell: false,
        allowWebSearch: tpl.allowWebSearch,
      },
    });
  }

  async function handleCommit() {
    if (!blueprint || committing) return;
    setCommitting(true);
    setErrorText(null);
    try {
      const result = await commitOnboardingBlueprint({ blueprint, runInitialTask: false });
      props.onClose();
      if (result?.kind === 'bot') {
        router.push(`/bots/${encodeURIComponent(result.id)}` as never);
      } else if (result?.kind === 'flow') {
        router.push(`/flows/${encodeURIComponent(result.id)}` as never);
      }
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setCommitting(false);
    }
  }

  return (
    <KeyboardAwareBottomSheet visible={props.visible} onClose={props.onClose} maxHeightRatio={0.88}>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {tMobile(props.language, 'mobile.onboarding.sheetTitle')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {errorText ? <Text style={[styles.errorText, { color: theme.colors.danger }]}>{errorText}</Text> : null}

        {!blueprint ? (
          <>
            <TextInput
              multiline
              numberOfLines={3}
              value={prompt}
              onChangeText={setPrompt}
              placeholder={tMobile(props.language, 'mobile.onboarding.sheetPlaceholder')}
              placeholderTextColor={theme.colors.muted}
              style={[
                styles.input,
                {
                  backgroundColor: theme.colors.quiet,
                  borderColor: theme.colors.border,
                  color: theme.colors.text,
                },
              ]}
            />
            <Pressable
              disabled={!prompt.trim() || planning}
              onPress={() => void handleDraft()}
              style={[
                styles.primaryBtn,
                {
                  backgroundColor: theme.colors.accent,
                  opacity: !prompt.trim() || planning ? 0.45 : 1,
                },
              ]}
            >
              <Reicon name="sparkles" color={theme.colors.onAction} size={15} boxSize={18} />
              <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
                {planning
                  ? tMobile(props.language, 'mobile.onboarding.planning')
                  : tMobile(props.language, 'mobile.onboarding.generateBtn')}
              </Text>
            </Pressable>

            <Text style={[styles.sectionLabel, { color: theme.colors.muted }]}>
              {tMobile(props.language, 'mobile.onboarding.quickTemplates')}
            </Text>
            <View style={styles.chipWrap}>
              {templates.map((tpl) => (
                <Pressable
                  key={tpl.id}
                  onPress={() => handleSelectTemplate(tpl)}
                  style={[styles.chip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13 }}>{tpl.name}</Text>
                </Pressable>
              ))}
            </View>
          </>
        ) : (
          <>
            <View style={styles.kindRow}>
              {(['bot', 'flow'] as const).map((k) => {
                const active = blueprint.recommendedKind === k;
                const canPick = k === 'bot' || Boolean(blueprint.flow);
                if (!canPick) return null;
                return (
                  <Pressable
                    key={k}
                    onPress={() => setBlueprint({ ...blueprint, recommendedKind: k })}
                    style={[
                      styles.kindPill,
                      {
                        backgroundColor: active ? theme.colors.surface : theme.colors.quiet,
                        borderColor: active ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={{
                        color: active ? theme.colors.accent : theme.colors.text,
                        fontSize: 13,
                        fontWeight: '600',
                      }}
                    >
                      {k === 'bot'
                        ? tMobile(props.language, 'mobile.onboarding.kindBot')
                        : tMobile(props.language, 'mobile.onboarding.kindFlow')}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Text style={[styles.reasonText, { color: theme.colors.textSecondary }]}>{blueprint.kindReason}</Text>

            <TextInput
              value={blueprint.recommendedKind === 'bot' ? blueprint.bot.name : (blueprint.flow?.name ?? '')}
              onChangeText={(val) => {
                if (blueprint.recommendedKind === 'bot') {
                  setBlueprint({ ...blueprint, bot: { ...blueprint.bot, name: val } });
                } else if (blueprint.flow) {
                  setBlueprint({ ...blueprint, flow: { ...blueprint.flow, name: val } });
                }
              }}
              style={[
                styles.singleInput,
                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, color: theme.colors.text },
              ]}
            />

            <TextInput
              multiline
              numberOfLines={4}
              value={blueprint.recommendedKind === 'bot' ? blueprint.bot.role : (blueprint.flow?.goal ?? '')}
              onChangeText={(val) => {
                if (blueprint.recommendedKind === 'bot') {
                  setBlueprint({ ...blueprint, bot: { ...blueprint.bot, role: val } });
                } else if (blueprint.flow) {
                  setBlueprint({ ...blueprint, flow: { ...blueprint.flow, goal: val } });
                }
              }}
              style={[
                styles.input,
                { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border, color: theme.colors.text },
              ]}
            />

            <View style={styles.footerRow}>
              <Pressable
                disabled={committing}
                onPress={() => setBlueprint(null)}
                style={[styles.secondaryBtn, { borderColor: theme.colors.border }]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '500' }}>
                  {tMobile(props.language, 'common.action.back')}
                </Text>
              </Pressable>
              <Pressable
                disabled={committing}
                onPress={() => void handleCommit()}
                style={[
                  styles.primaryBtn,
                  { flex: 1, backgroundColor: theme.colors.accent, opacity: committing ? 0.5 : 1 },
                ]}
              >
                <Text style={[styles.primaryBtnText, { color: theme.colors.onAction }]}>
                  {committing
                    ? tMobile(props.language, 'mobile.onboarding.creating')
                    : tMobile(props.language, 'mobile.onboarding.createAndOpen')}
                </Text>
              </Pressable>
            </View>
          </>
        )}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetHead: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  content: {
    padding: 16,
    paddingBottom: 24,
    gap: 12,
  },
  errorText: {
    fontSize: 12.5,
  },
  singleInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
    fontWeight: '600',
  },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 84,
    fontSize: 14,
    textAlignVertical: 'top',
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 999,
    paddingVertical: 11,
    paddingHorizontal: 16,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: '600',
  },
  secondaryBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingVertical: 11,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 4,
  },
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
  kindRow: {
    flexDirection: 'row',
    gap: 8,
  },
  kindPill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  reasonText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
});
