import { MobileBotAvatar } from '../../components/EntityAvatar';
import { useEffect, useState } from 'react';
import { translateForShared } from '@tidehand/i18n';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { useModalStepBack } from '../navigation/useModalStepBack';
import { Reicon } from '../../components/Reicon';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { formatRemoteErrorMessage } from '../security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import {
  buildMobileBotTemplateBlueprint,
  buildMobileFlowTemplateBlueprint,
  ensureMobileBlueprintBot,
  ensureMobileBlueprintFlow,
  fallbackMobileBotTemplates,
  fallbackMobileFlowTemplates,
  type MobileBotTemplate,
  type MobileOnboardingBlueprint,
  type MobileOnboardingEntityKind,
  type MobileOnboardingFlowTemplate,
  type MobileOnboardingPreferredKind,
} from './onboardingTypes';

/**
 * Mobile one-sentence guided creation sheet aligned with Desktop WorkspaceLaunchpad.
 */
export function MobileGuidedCreateSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  preferredKind?: MobileOnboardingPreferredKind;
  onClose: () => void;
}) {
  const router = useRouter();
  const { theme } = useMobileTheme();
  const { fetchOnboardingTemplateCatalog, planOnboardingBlueprint, commitOnboardingBlueprint } = useRemoteActions();

  const [prompt, setPrompt] = useState('');
  const [selectedKind, setSelectedKind] = useState<MobileOnboardingPreferredKind>(props.preferredKind ?? 'auto');
  const [botTemplates, setBotTemplates] = useState<MobileBotTemplate[]>(() =>
    fallbackMobileBotTemplates(props.language),
  );
  const [flowTemplates, setFlowTemplates] = useState<MobileOnboardingFlowTemplate[]>(() =>
    fallbackMobileFlowTemplates(props.language),
  );
  const [blueprint, setBlueprint] = useState<MobileOnboardingBlueprint | null>(null);
  const [planning, setPlanning] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  useEffect(() => {
    if (!props.visible) return;
    let active = true;
    setErrorText(null);
    setBlueprint(null);
    setPrompt('');
    setSelectedKind(props.preferredKind ?? 'auto');
    setBotTemplates(fallbackMobileBotTemplates(props.language));
    setFlowTemplates(fallbackMobileFlowTemplates(props.language));
    void fetchOnboardingTemplateCatalog().then((catalog) => {
      if (!active) return;
      setBotTemplates(catalog.bots);
      setFlowTemplates(catalog.flows);
    });
    return () => {
      active = false;
    };
  }, [props.visible, props.language, props.preferredKind, fetchOnboardingTemplateCatalog]);

  async function handleDraft() {
    const trimmed = prompt.trim();
    if (!trimmed || planning) return;
    setPlanning(true);
    setErrorText(null);
    try {
      const res = await planOnboardingBlueprint({
        prompt: trimmed,
        preferredKind: selectedKind,
      });
      if (res?.blueprint) {
        const nextBlueprint =
          selectedKind === 'flow'
            ? ensureMobileBlueprintFlow(res.blueprint, props.language)
            : selectedKind === 'bot'
              ? ensureMobileBlueprintBot(res.blueprint, props.language)
              : res.blueprint;
        setBlueprint(nextBlueprint);
      }
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setPlanning(false);
    }
  }

  function handleSelectBotTemplate(tpl: MobileBotTemplate) {
    setErrorText(null);
    setBlueprint(buildMobileBotTemplateBlueprint(tpl, props.language));
  }

  function handleSelectFlowTemplate(tpl: MobileOnboardingFlowTemplate) {
    setErrorText(null);
    setBlueprint(buildMobileFlowTemplateBlueprint(tpl, props.language));
  }

  function handleSwitchBlueprintKind(nextKind: MobileOnboardingEntityKind) {
    if (!blueprint) return;
    if (nextKind === 'flow') {
      setBlueprint(ensureMobileBlueprintFlow(blueprint, props.language));
      return;
    }
    setBlueprint(ensureMobileBlueprintBot(blueprint, props.language));
  }

  const canCommit =
    Boolean(blueprint) &&
    !committing &&
    (blueprint?.recommendedKind === 'bot'
      ? blueprint.bot.name.trim().length > 0 && blueprint.bot.role.trim().length > 0
      : Boolean(blueprint?.flow?.name.trim() && blueprint?.flow?.goal.trim()));

  async function handleCommit() {
    if (!blueprint || !canCommit) return;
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

  const isFlowFocused = selectedKind === 'flow';
  const showBotTemplates = selectedKind === 'auto' || selectedKind === 'bot';
  const visibleFlowTemplates =
    selectedKind === 'flow' ? flowTemplates : selectedKind === 'auto' ? flowTemplates.slice(0, 2) : [];

  const handleGuidedCreateRequestClose = useModalStepBack({
    canStepBack: Boolean(blueprint),
    onStepBack: () => setBlueprint(null),
    onClose: props.onClose,
    busy: committing,
  });

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onRequestClose={handleGuidedCreateRequestClose}
      maxHeightRatio={0.88}
    >
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 16, fontWeight: '700', flex: 1 }}>
          {isFlowFocused
            ? tMobile(props.language, 'mobile.onboarding.sheetTitleFlow')
            : tMobile(props.language, 'mobile.onboarding.sheetTitle')}
        </Text>
        <Pressable onPress={props.onClose} hitSlop={8}>
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        {errorText ? <Text style={[styles.errorText, { color: theme.colors.danger }]}>{errorText}</Text> : null}

        {!blueprint ? (
          <>
            <View style={styles.kindRow}>
              {(
                [
                  { id: 'auto', label: tMobile(props.language, 'mobile.onboarding.modeAuto') },
                  { id: 'bot', label: tMobile(props.language, 'mobile.onboarding.kindBot') },
                  { id: 'flow', label: tMobile(props.language, 'mobile.onboarding.kindFlow') },
                ] as const
              ).map((mode) => {
                const active = selectedKind === mode.id;
                return (
                  <Pressable
                    key={mode.id}
                    onPress={() => setSelectedKind(mode.id)}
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
                        fontWeight: active ? '600' : '500',
                      }}
                    >
                      {mode.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <TextInput
              multiline
              numberOfLines={3}
              value={prompt}
              onChangeText={setPrompt}
              placeholder={
                isFlowFocused
                  ? tMobile(props.language, 'mobile.onboarding.sheetPlaceholderFlow')
                  : tMobile(props.language, 'mobile.onboarding.sheetPlaceholder')
              }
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
                  backgroundColor: theme.colors.action,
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
              {isFlowFocused
                ? tMobile(props.language, 'mobile.onboarding.quickFlowTemplates')
                : tMobile(props.language, 'mobile.onboarding.quickTemplates')}
            </Text>
            <View style={styles.chipWrap}>
              {showBotTemplates
                ? botTemplates.map((tpl) => (
                    <Pressable
                      key={`bot:${tpl.id}`}
                      onPress={() => handleSelectBotTemplate(tpl)}
                      style={[styles.chip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                    >
                      <MobileBotAvatar bot={tpl} size={20} />
                      <Text style={{ color: theme.colors.text, fontSize: 13 }}>{tpl.name}</Text>
                    </Pressable>
                  ))
                : null}
              {visibleFlowTemplates.map((tpl) => (
                <Pressable
                  key={`flow:${tpl.id}`}
                  onPress={() => handleSelectFlowTemplate(tpl)}
                  style={[styles.chip, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
                >
                  <Text style={{ color: theme.colors.text, fontSize: 13 }}>{tpl.name}</Text>
                  {selectedKind === 'auto' ? (
                    <Text style={{ color: theme.colors.muted, fontSize: 11, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.onboarding.kindFlow')}
                    </Text>
                  ) : null}
                </Pressable>
              ))}
            </View>
          </>
        ) : (
          <>
            <View style={styles.kindRow}>
              {(['bot', 'flow'] as const).map((k) => {
                const active = blueprint.recommendedKind === k;
                return (
                  <Pressable
                    key={k}
                    onPress={() => handleSwitchBlueprintKind(k)}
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

            {blueprint.recommendedKind === 'flow' && blueprint.flow && blueprint.flow.steps.length > 0 ? (
              <View style={styles.stepsSection}>
                <Text style={[styles.sectionLabel, { color: theme.colors.muted, marginTop: 0 }]}>
                  {tMobile(props.language, 'mobile.onboarding.stepsLabel', { count: blueprint.flow.steps.length })}
                </Text>
                <View style={[styles.stepsRail, { borderLeftColor: theme.colors.border }]}>
                  {blueprint.flow.steps.map((step, idx) => {
                    const genericStepLabel = translateForShared(props.language)('onboarding.heuristic.stepLabel', {
                      index: idx + 1,
                    });
                    const trimmedTitle = step.title?.trim() ?? '';
                    const trimmedInstruction = step.instruction?.trim() ?? '';
                    const displayLabel =
                      trimmedTitle && trimmedTitle !== genericStepLabel
                        ? trimmedTitle
                        : trimmedInstruction || trimmedTitle || genericStepLabel;
                    return (
                      <View key={step.id || `step-${idx}`} style={styles.stepRow}>
                        <Text style={[styles.stepIndex, { color: theme.colors.muted }]}>{idx + 1}.</Text>
                        <Text style={[styles.stepTitle, { color: theme.colors.text }]} numberOfLines={2}>
                          {displayLabel}
                        </Text>
                      </View>
                    );
                  })}
                </View>
              </View>
            ) : null}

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
                disabled={!canCommit}
                onPress={() => void handleCommit()}
                style={[
                  styles.primaryBtn,
                  { flex: 1, backgroundColor: theme.colors.action, opacity: canCommit ? 1 : 0.45 },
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
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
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
  stepsSection: {
    gap: 8,
  },
  stepsRail: {
    borderLeftWidth: 1.5,
    paddingLeft: 12,
    gap: 8,
  },
  stepRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
  },
  stepIndex: {
    fontSize: 12.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  stepTitle: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  footerRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 4,
  },
});
