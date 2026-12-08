import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  buildFallbackAttentionPresentation,
  DEVICE_LOCATION_REQUEST_TYPE,
  encodeLocationAttentionAnswer,
  extractAttentionPresentation,
  formatBytesCompact,
  parseAskUserQuestions,
  resolveLocalizedText,
  sensitiveBadgeKey,
  type LocalizedText,
  type MobileLocationPrecision,
} from '@tidehand/remote-protocol';
import { isHighRiskAttention, type MobileAttentionItem } from '../features/attention/attentionStore';
import {
  formatMobileAttentionExpiry,
  resolveMobileAttentionActorSubtitle,
  resolveMobileAttentionHeaderTitle,
  resolveMobileAttentionSourceIds,
} from '../features/attention/lineageHelpers';
import { canUpgradeAttentionToTrusted } from '../features/attention/trustUpgradeEligibility';
import { AttentionSecondaryApprovalPills, useAttentionActionGuard } from './attention/AttentionTrustUpgradeButton';
import { readCurrentDeviceLocation } from '../features/location/locationClient';
import {
  isSessionCityLocationAllowed,
  setSessionCityLocationAllowed,
  useLocationPreferences,
} from '../features/location/locationPreferences';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';
import { extractLegacyOptions, mapMobileAttentionIcon } from './attention-card/helpers';
import { attentionCardStyles as styles } from './attention-card/styles';

export { InteractiveUiBlockCard } from './attention-card/InteractiveUiBlockCard';

/**
 * Unified mobile semantic card for F10 tool approvals, structured inputs
 * (`ask_user`, `secret_handoff`, `mcp_setup`), `model_handoff`, `browser_handoff`,
 * and `SwitchOffer` model routing proposals.
 */
export const AttentionCard = React.memo(function AttentionCard(props: {
  item: MobileAttentionItem;
  language: MobileLanguage;
  compact?: boolean;
  omitThroughRunIds?: ReadonlySet<string> | readonly string[];
  hideDelegationBanner?: boolean;
  onRespond: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onRespondSwitchOffer?: (params: { runId: string; accept: boolean }) => Promise<void>;
  onLoadFullPayload?: (attentionId: string) => Promise<{
    attentionId: string;
    rawArguments: string;
    fullByteLength: number;
    truncated: boolean;
    capped?: boolean;
  } | null>;
  onOpenSource?: (botId?: string, flowId?: string, sessionId?: string) => void;
  onUpgradeTrusted?: () => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { item, language } = props;
  const [armedHighRisk, setArmedHighRisk] = useState(false);
  const [showFullParams, setShowFullParams] = useState(false);
  const [loadedFullJson, setLoadedFullJson] = useState<string | null>(null);
  const [fullPayloadUnlocked, setFullPayloadUnlocked] = useState(false);
  const [loadingFull, setLoadingFull] = useState(false);
  const [answerDraft, setAnswerDraft] = useState('');
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const [askSingles, setAskSingles] = useState<Record<string, string>>({});
  const [askMultis, setAskMultis] = useState<Record<string, string[]>>({});
  const [askTexts, setAskTexts] = useState<Record<string, string>>({});
  const [askOthers, setAskOthers] = useState<Record<string, string>>({});
  const { submitting, setSubmitting, actionError, runGuarded } = useAttentionActionGuard(language);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [manualLocationMode, setManualLocationMode] = useState(false);
  const [rememberCityForSession, setRememberCityForSession] = useState(false);
  const autoSharedRef = useRef<string | null>(null);
  const locationPrefs = useLocationPreferences();

  useEffect(() => {
    setArmedHighRisk(false);
    setShowFullParams(false);
    setLoadedFullJson(null);
    setFullPayloadUnlocked(false);
    setLoadingFull(false);
    setAnswerDraft('');
    setSelectedOptions([]);
    setAskSingles({});
    setAskMultis({});
    setAskTexts({});
    setAskOthers({});
  }, [item.id]);

  const translateAny = (key: string, params?: Record<string, string | number>) =>
    (tMobile as (lang: MobileLanguage, k: string, p?: Record<string, string | number>) => string)(
      language,
      key,
      params,
    );
  const trLoc = (text: LocalizedText | undefined) => resolveLocalizedText(text, translateAny);

  const details = item.details ?? {};
  const isSwitchOffer = details.kind === 'switch_offer' || Boolean(details.switchOffer);
  const isInput = item.kind === 'input';
  const isLocationRequest = isInput && details.type === DEVICE_LOCATION_REQUEST_TYPE;
  const delegatedToOwner = !isInput && !isSwitchOffer && item.delegatedToOwner === true;
  const requestedByName =
    !props.hideDelegationBanner && typeof item.requestedByDisplayName === 'string' && item.requestedByDisplayName.trim()
      ? item.requestedByDisplayName.trim()
      : undefined;

  const presentation = useMemo(
    () => extractAttentionPresentation(details) ?? buildFallbackAttentionPresentation({ kind: item.kind, details }),
    [details, item.kind],
  );

  const highRisk =
    !isInput &&
    !isSwitchOffer &&
    !delegatedToOwner &&
    (presentation.capabilities.requireStrongConfirm || isHighRiskAttention(item));
  const isTruncatedLocked =
    !isInput && !isSwitchOffer && !delegatedToOwner && presentation.technical.truncated && !fullPayloadUnlocked;

  const sessionScope =
    !isInput && !isSwitchOffer && !delegatedToOwner && !highRisk ? presentation.capabilities.sessionScope : undefined;
  const canRememberForSession =
    Boolean(sessionScope) ||
    (!isInput && !isSwitchOffer && !delegatedToOwner && !highRisk && details.sessionApprovalEligible === true);

  const isSecretHandoff =
    isInput && (details.type === 'secret_handoff' || (details.secretHandoff === true && details.type !== 'mcp_setup'));
  const isMcpSetup = isInput && details.type === 'mcp_setup';
  const askQuestions = useMemo(
    () => (isInput && details.type === 'ask_user' ? parseAskUserQuestions(details.questions) : []),
    [details.questions, details.type, isInput],
  );
  const isAskUser = askQuestions.length > 0;
  const legacyOptions = isInput && !isAskUser && !isSecretHandoff && !isMcpSetup ? extractLegacyOptions(details) : [];
  const multiSelect = details.multiSelect === true || details.multiple === true;

  const rawArgsText = loadedFullJson ?? presentation.technical.rawArguments;

  const { sourceBotId, sourceFlowId, sourceSessionId } = resolveMobileAttentionSourceIds(details);
  const expiryText = useMemo(
    () => formatMobileAttentionExpiry(item.expiresAt, translateAny),
    [item.expiresAt, language],
  );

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

  const structuredInputResult = useMemo(() => {
    if (isSecretHandoff) {
      const val = answerDraft.trim();
      return { answer: val, canSubmit: val.length > 0 };
    }
    if (isMcpSetup) {
      const token = answerDraft.trim();
      return { answer: JSON.stringify({ token }), canSubmit: details.allowEmptyAnswer === true || token.length > 0 };
    }
    if (isAskUser) {
      const answers: Record<string, string | string[]> = {};
      let valid = askQuestions.length > 0;
      for (const q of askQuestions) {
        if (q.type === 'single_select') {
          const picked = askSingles[q.id] ?? '';
          const finalVal = picked === '__other__' ? (askOthers[q.id] ?? '').trim() : picked;
          if (finalVal) answers[q.id] = finalVal;
          else if (q.required) valid = false;
        } else if (q.type === 'multi_select') {
          const picked = askMultis[q.id] ?? [];
          const extra = (askOthers[q.id] ?? '').trim();
          const list = picked.filter((v) => v !== '__other__');
          if (picked.includes('__other__') && extra) list.push(extra);
          if (list.length > 0) answers[q.id] = list;
          else if (q.required) valid = false;
        } else {
          const val = (askTexts[q.id] ?? '').trim();
          if (val) answers[q.id] = val;
          else if (q.required) valid = false;
        }
      }
      return { answer: JSON.stringify({ answers }), canSubmit: valid };
    }
    const composed = [selectedOptions.join(', '), answerDraft.trim()].filter(Boolean).join('\n').trim();
    return { answer: composed, canSubmit: composed.length > 0 || details.allowEmptyAnswer === true };
  }, [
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
  ]);

  async function submitInput() {
    if (!structuredInputResult.canSubmit || submitting) return;
    setSubmitting(true);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }
      await props.onRespond(item.id, 'allow', { answer: structuredInputResult.answer });
    } finally {
      setSubmitting(false);
    }
  }

  async function handleLoadFull() {
    if (!props.onLoadFullPayload || loadingFull) return;
    setLoadingFull(true);
    try {
      const res = await props.onLoadFullPayload(item.id);
      if (res) {
        setLoadedFullJson(res.rawArguments);
        setFullPayloadUnlocked(res.truncated === false || res.capped === true);
        setShowFullParams(true);
      }
    } finally {
      setLoadingFull(false);
    }
  }

  const handleShareLocation = useCallback(
    async (precision: MobileLocationPrecision, automatic = false) => {
      if (submitting || locating) return;
      setLocationError(null);
      setLocating(true);
      try {
        const reading = await readCurrentDeviceLocation({
          precision,
          mayAskPermission: !automatic,
        });
        if (reading.status === 'found') {
          setSubmitting(true);
          if (!automatic && Platform.OS === 'ios') {
            void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
          }
          const encoded = encodeLocationAttentionAnswer(reading.snapshot);
          await props.onRespond(item.id, 'allow', { answer: encoded });
          if (precision === 'city' && rememberCityForSession && sourceBotId && sourceSessionId) {
            setSessionCityLocationAllowed({ botId: sourceBotId, sessionId: sourceSessionId }, true);
          }
          return;
        }
        if (automatic) return;
        if (Platform.OS === 'ios') {
          void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
        }
        if (reading.status === 'disabled') {
          setManualLocationMode(true);
          setLocationError(tMobile(language, 'mobile.bots.locationDisabledInSettings'));
          return;
        }
        if (reading.status === 'blocked') {
          Alert.alert(
            tMobile(language, 'mobile.inbox.locationBlockedTitle'),
            tMobile(language, 'mobile.inbox.locationBlockedMessage'),
            [
              { text: tMobile(language, 'mobile.inbox.decline'), style: 'cancel' },
              {
                text: tMobile(language, 'mobile.inbox.locationOpenSettings'),
                onPress: () => void Linking.openSettings().catch(() => {}),
              },
            ],
          );
          setManualLocationMode(true);
          return;
        }
        setLocationError(tMobile(language, 'mobile.inbox.locationUnavailable'));
      } finally {
        setLocating(false);
        setSubmitting(false);
      }
    },
    [item.id, language, locating, props, rememberCityForSession, sourceBotId, sourceSessionId, submitting],
  );

  // Foreground-only automatic city-level share when the user opted in for this session.
  useEffect(() => {
    if (!isLocationRequest || !locationPrefs.enabled || !sourceBotId || !sourceSessionId) return;
    if (AppState.currentState !== 'active') return;
    if (autoSharedRef.current === item.id) return;
    if (!isSessionCityLocationAllowed({ botId: sourceBotId, sessionId: sourceSessionId })) return;
    autoSharedRef.current = item.id;
    void handleShareLocation('city', true);
  }, [handleShareLocation, isLocationRequest, item.id, locationPrefs.enabled, sourceBotId, sourceSessionId]);

  const canUpgradeTrusted = canUpgradeAttentionToTrusted({
    hasUpgradeHandler: Boolean(props.onUpgradeTrusted),
    kind: item.kind,
    highRisk,
    isSwitchOffer,
    isLocationRequest,
    delegatedToOwner,
    category: presentation.category,
    details,
  });

  async function handleApproval(decision: 'allow' | 'deny', rememberForSession = false) {
    if (submitting || (decision === 'allow' && isTruncatedLocked)) return;
    if (decision === 'allow' && highRisk && !armedHighRisk) {
      if (Platform.OS === 'ios')
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      setArmedHighRisk(true);
      return;
    }
    await runGuarded(async () => {
      if (Platform.OS === 'ios') void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      setArmedHighRisk(false);
      await props.onRespond(item.id, decision, {
        confirmedHighRisk: decision === 'allow' && highRisk,
        ...(rememberForSession && decision === 'allow' && canRememberForSession ? { rememberForSession: true } : {}),
      });
    });
  }

  const headerTitle = resolveMobileAttentionHeaderTitle({
    isSwitchOffer,
    isLocationRequest,
    intentTitle: trLoc(presentation.intentTitle),
    switchOfferLabel: tMobile(language, 'mobile.inbox.modelSwitchOffer'),
    locationLabel: tMobile(language, 'mobile.inbox.locationRequested'),
  });

  const renderScenarioPreview = () => {
    if (isSwitchOffer) {
      const swSummary = String(details.summary ?? details.question ?? details.message ?? '');
      return swSummary ? (
        <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 21 }}>{swSummary}</Text>
      ) : null;
    }

    const pv = presentation.preview;
    if (pv.kind === 'shell') {
      return (
        <View style={{ gap: 8 }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
          >
            <Text
              selectable
              style={{
                color: theme.colors.codeText,
                fontSize: theme.typography.code - 0.5,
                fontFamily: theme.typography.fontMono,
                lineHeight: 19,
              }}
            >
              $ {pv.command}
            </Text>
          </ScrollView>
          <View style={styles.metaTagRow}>
            {pv.directory ? (
              <Text
                style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                numberOfLines={1}
              >
                {pv.directory}
              </Text>
            ) : null}
            {typeof pv.sandboxed === 'boolean' ? (
              <View style={styles.metaDotItem}>
                <View
                  style={[
                    styles.statusDot,
                    { backgroundColor: pv.sandboxed ? theme.colors.success : theme.colors.danger },
                  ]}
                />
                <Text
                  style={{
                    color: pv.sandboxed ? theme.colors.muted : theme.colors.dangerFg,
                    fontSize: 11.5,
                    fontWeight: '500',
                  }}
                >
                  {pv.sandboxed ? translateAny('attention.ui.sandboxed') : translateAny('attention.ui.unsandboxed')}
                </Text>
              </View>
            ) : null}
            <View style={styles.metaDotItem}>
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: pv.allowNetwork ? theme.colors.warning : theme.colors.muted },
                ]}
              />
              <Text
                style={{
                  color: pv.allowNetwork ? theme.colors.warningFg : theme.colors.muted,
                  fontSize: 11.5,
                  fontWeight: '500',
                }}
              >
                {pv.allowNetwork
                  ? translateAny('attention.ui.networkAllowed')
                  : translateAny('attention.ui.networkOffline')}
              </Text>
            </View>
          </View>
        </View>
      );
    }

    if (pv.kind === 'file') {
      const opKey =
        pv.operation === 'create'
          ? 'attention.ui.fileCreate'
          : pv.operation === 'delete'
            ? 'attention.ui.fileDelete'
            : pv.operation === 'export'
              ? 'attention.ui.fileExport'
              : 'attention.ui.fileEdit';
      return (
        <View style={{ gap: 8 }}>
          <View style={styles.metaTagRow}>
            <View style={[styles.pillTag, { backgroundColor: theme.colors.infoBg }]}>
              <Text style={{ color: theme.colors.infoFg, fontSize: 11, fontWeight: '600' }}>{translateAny(opKey)}</Text>
            </View>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: 12.5,
                fontFamily: theme.typography.fontMono,
                fontWeight: '500',
                flexShrink: 1,
              }}
              numberOfLines={1}
            >
              {pv.path}
            </Text>
            {pv.diffPreview ? (
              <>
                <View style={[styles.pillTag, { backgroundColor: theme.colors.successBg }]}>
                  <Text style={{ color: theme.colors.successFg, fontSize: 11, fontWeight: '600' }}>
                    +{pv.diffPreview.addedLines}
                  </Text>
                </View>
                {pv.diffPreview.removedLines > 0 ? (
                  <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
                    <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
                      -{pv.diffPreview.removedLines}
                    </Text>
                  </View>
                ) : null}
              </>
            ) : null}
          </View>
          {pv.diffPreview?.hunks ? (
            <View style={[styles.diffBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}>
              {pv.diffPreview.hunks.split('\n').map((line, idx) => {
                const isAdd = line.startsWith('+');
                const isDel = line.startsWith('-');
                return (
                  <View
                    key={`d-${idx}`}
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 1.5,
                      backgroundColor: isAdd ? theme.colors.successBg : isDel ? theme.colors.dangerBg : 'transparent',
                    }}
                  >
                    <Text
                      style={{
                        fontFamily: theme.typography.fontMono,
                        fontSize: 11.5,
                        color: isAdd ? theme.colors.successFg : isDel ? theme.colors.dangerFg : theme.colors.muted,
                      }}
                      numberOfLines={2}
                    >
                      {line}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      );
    }

    if (pv.kind === 'mcp') {
      return (
        <View style={{ gap: 8 }}>
          <View style={styles.metaTagRow}>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.serverName}</Text>
            <Text style={{ color: theme.colors.muted, fontSize: 12 }}>·</Text>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontFamily: theme.typography.fontMono }}>
              {pv.actionName}
            </Text>
            <View
              style={[
                styles.pillTag,
                { backgroundColor: pv.readOnly ? theme.colors.successBg : theme.colors.warningBg },
              ]}
            >
              <Text
                style={{
                  color: pv.readOnly ? theme.colors.successFg : theme.colors.warningFg,
                  fontSize: 11,
                  fontWeight: '600',
                }}
              >
                {pv.readOnly ? translateAny('attention.ui.readOnly') : translateAny('attention.ui.writesExternal')}
              </Text>
            </View>
          </View>
          {pv.highlights.length > 0 ? (
            <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
              {pv.highlights.map((h) => (
                <View key={h.label} style={styles.kvRow}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                    {h.label}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.text,
                      fontSize: 12.5,
                      fontWeight: '500',
                      flex: 1,
                      fontFamily: h.mono ? theme.typography.fontMono : undefined,
                    }}
                    numberOfLines={2}
                  >
                    {h.value}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (pv.kind === 'browser') {
      return (
        <View style={{ gap: 8 }}>
          {pv.note ? (
            <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 20 }}>{pv.note}</Text>
          ) : null}
          <View style={styles.metaTagRow}>
            {pv.domain ? (
              <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '700' }}>{pv.domain}</Text>
            ) : null}
            {pv.pathHint ? (
              <Text
                style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                numberOfLines={1}
              >
                {pv.pathHint}
              </Text>
            ) : null}
            {pv.sensitiveField ? (
              <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
                <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
                  {translateAny(sensitiveBadgeKey(pv.sensitiveField))}
                </Text>
              </View>
            ) : null}
            {pv.vaultName ? (
              <View style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                <Text
                  style={{ color: theme.colors.textSecondary, fontSize: 11, fontFamily: theme.typography.fontMono }}
                >
                  {pv.vaultName}
                </Text>
              </View>
            ) : null}
          </View>
          {pv.elementHint ? (
            <View style={styles.metaTagRow}>
              <Text
                style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                numberOfLines={2}
              >
                {pv.elementHint}
              </Text>
            </View>
          ) : null}
        </View>
      );
    }

    if (pv.kind === 'outbound_message') {
      return (
        <View style={{ gap: 8 }}>
          <View style={styles.metaTagRow}>
            <View style={[styles.pillTag, { backgroundColor: theme.colors.infoBg }]}>
              <Text style={{ color: theme.colors.infoFg, fontSize: 11, fontWeight: '600' }}>
                {pv.platform} ·{' '}
                {pv.chatType === 'group'
                  ? translateAny('attention.ui.groupChat')
                  : translateAny('attention.ui.directMessage')}
              </Text>
            </View>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.recipient}</Text>
          </View>
          {pv.messagePreview ? (
            <View style={[styles.quoteBox, { borderLeftColor: theme.colors.fieldBorder }]}>
              <Text style={{ color: theme.colors.text, fontSize: 13.5, lineHeight: 20 }} numberOfLines={4}>
                {pv.messagePreview}
              </Text>
            </View>
          ) : null}
        </View>
      );
    }

    if (pv.kind === 'remote_exec') {
      return (
        <View style={{ gap: 8 }}>
          <View style={styles.metaTagRow}>
            <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
                {pv.protocol === 'ssh'
                  ? translateAny('attention.ui.sshHost')
                  : translateAny('attention.ui.androidDevice')}
              </Text>
            </View>
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.hostLabel}</Text>
            {pv.targetDetail ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}>
                {pv.targetDetail}
              </Text>
            ) : null}
          </View>
          {pv.commandOrAction ? (
            <View
              style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
            >
              <Text
                selectable
                style={{ color: theme.colors.codeText, fontSize: 12, fontFamily: theme.typography.fontMono }}
              >
                {pv.protocol === 'ssh' ? `$ ${pv.commandOrAction}` : pv.commandOrAction}
              </Text>
            </View>
          ) : null}
          {pv.extraFields && pv.extraFields.length > 0 ? (
            <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
              {pv.extraFields.map((row) => (
                <View key={row.label} style={styles.kvRow}>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                    {row.label}
                  </Text>
                  <Text
                    style={{
                      color: theme.colors.text,
                      fontSize: 12,
                      fontWeight: '500',
                      flex: 1,
                      fontFamily: theme.typography.fontMono,
                    }}
                    numberOfLines={2}
                  >
                    {row.value}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      );
    }

    if (pv.kind === 'model_handoff') {
      return (
        <View style={{ gap: 8 }}>
          <View
            style={[
              styles.kvBox,
              {
                backgroundColor: theme.colors.quiet,
                flexDirection: 'row',
                flexWrap: 'wrap',
                alignItems: 'center',
                gap: 6,
              },
            ]}
          >
            {pv.fromLabel ? (
              <>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>
                  {pv.fromLabel}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 13 }}>→</Text>
              </>
            ) : null}
            <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
              {pv.toLabel}
              {pv.modelId ? ` · ${pv.modelId}` : ''}
            </Text>
          </View>
          {pv.dataCategories.length > 0 ? (
            <View style={styles.metaTagRow}>
              {pv.dataCategories.map((cat, i) => (
                <View key={`cat-${i}`} style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 11 }}>{trLoc(cat)}</Text>
                </View>
              ))}
              {typeof pv.messageCount === 'number' ? (
                <View style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                  <Text style={{ color: theme.colors.textSecondary, fontSize: 11 }}>
                    {translateAny('attention.ui.messagesCount', { count: pv.messageCount })}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      );
    }

    return (
      <View style={{ gap: 8 }}>
        {pv.note && !isAskUser ? (
          <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 20 }}>{pv.note}</Text>
        ) : null}
        {pv.messagePreview ? (
          <View style={[styles.quoteBox, { borderLeftColor: theme.colors.fieldBorder }]}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }} numberOfLines={4}>
              {pv.messagePreview}
            </Text>
          </View>
        ) : null}
        {pv.rows.length > 0 ? (
          <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
            {pv.rows.map((row, idx) => (
              <View key={`r-${idx}`} style={styles.kvRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                  {trLoc(row.label)}
                </Text>
                <Text
                  style={{
                    color: theme.colors.text,
                    fontSize: 12.5,
                    fontWeight: '500',
                    flex: 1,
                    fontFamily: row.mono ? theme.typography.fontMono : undefined,
                  }}
                  numberOfLines={2}
                >
                  {row.value}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    );
  };

  const isHighContrast = theme.highContrastBoost || theme.presetId === 'high-contrast';
  const actorSubtitle = resolveMobileAttentionActorSubtitle(item, presentation.actorLabel, translateAny, {
    omitRoot: props.compact === true,
    omitThroughRunIds: props.omitThroughRunIds,
  });

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surfaceL3,
          borderColor: theme.colors.border,
          borderWidth: isHighContrast ? 1 : StyleSheet.hairlineWidth,
          borderRadius: props.compact ? 18 : 20,
        },
      ]}
    >
      {/* Layer 1: Intent Header */}
      <View style={[styles.headerRow, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerLeft}>
          <View style={[styles.headerIconTile, { backgroundColor: theme.colors.quiet }]}>
            <Reicon
              name={isLocationRequest ? 'mapPin' : mapMobileAttentionIcon(presentation.icon, highRisk)}
              color={
                highRisk ? theme.colors.danger : isLocationRequest ? theme.colors.accent : theme.colors.textSecondary
              }
              size={15}
              boxSize={18}
            />
          </View>
          <View style={styles.headerHeading}>
            <Text
              style={{
                color: theme.colors.text,
                fontSize: theme.typography.base + 0.5,
                fontWeight: '600',
                lineHeight: 20,
              }}
              numberOfLines={2}
            >
              {headerTitle}
            </Text>
            {actorSubtitle ? (
              <Text style={{ color: theme.colors.muted, fontSize: 11.5, lineHeight: 15 }} numberOfLines={1}>
                {actorSubtitle}
              </Text>
            ) : null}
          </View>
        </View>
        <View style={styles.headerRight}>
          {highRisk ? (
            <View style={styles.metaDotItem}>
              <View style={[styles.statusDot, { backgroundColor: theme.colors.danger }]} />
              <Text style={{ color: theme.colors.dangerFg, fontSize: 11.5, fontWeight: '500' }}>
                {translateAny('attention.risk.high')}
              </Text>
            </View>
          ) : !isInput && !isSwitchOffer && presentation.risk.level === 'medium' ? (
            <View style={styles.metaDotItem}>
              <View style={[styles.statusDot, { backgroundColor: theme.colors.warning }]} />
              <Text style={{ color: theme.colors.warningFg, fontSize: 11.5, fontWeight: '500' }}>
                {translateAny('attention.risk.medium')}
              </Text>
            </View>
          ) : null}
          {expiryText ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontVariant: ['tabular-nums'] }}>
              {expiryText}
            </Text>
          ) : null}
        </View>
      </View>

      <View style={styles.body}>
        {requestedByName ? (
          <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
            {translateAny('attention.ui.requestedBy', { name: requestedByName })}
          </Text>
        ) : null}

        {/* Layer 1b: Risk / Blocking Reasons */}
        {presentation.risk.reasons.length > 0 ? (
          <View style={[styles.reasonRail, { borderLeftColor: highRisk ? theme.colors.danger : theme.colors.warning }]}>
            <Text
              style={{
                color: highRisk ? theme.colors.dangerFg : theme.colors.warningFg,
                fontSize: 12.5,
                lineHeight: 18,
                fontWeight: '500',
              }}
            >
              {presentation.risk.reasons.map((r) => trLoc(r)).join(' · ')}
            </Text>
          </View>
        ) : null}

        {/* Layer 2: Scenario-Specific Preview */}
        {renderScenarioPreview()}

        {/* Truncation Guard */}
        {isTruncatedLocked ? (
          <View style={[styles.reasonBox, { backgroundColor: theme.colors.warningBg, gap: 8 }]}>
            <Text style={{ color: theme.colors.warningFg, fontSize: 12, lineHeight: 17, fontWeight: '500' }}>
              {translateAny('attention.ui.truncatedWarning', {
                size: formatBytesCompact(presentation.technical.fullByteLength ?? 0),
              })}
            </Text>
            {props.onLoadFullPayload ? (
              <Pressable
                disabled={loadingFull}
                onPress={() => void handleLoadFull()}
                style={[styles.loadFullBtn, { borderColor: theme.colors.warningFg }]}
              >
                <Text style={{ color: theme.colors.warningFg, fontSize: 12, fontWeight: '600' }}>
                  {loadingFull
                    ? translateAny('attention.ui.loadingFullPayload')
                    : translateAny('attention.ui.loadFullPayload')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Layer 3: Collapsed Raw Technical Details */}
        {rawArgsText && !isAskUser && !isSecretHandoff && !isSwitchOffer ? (
          <View style={{ gap: 6 }}>
            <Pressable onPress={() => setShowFullParams((v) => !v)} hitSlop={6} style={styles.techToggleRow}>
              <Reicon
                name={showFullParams ? 'chevronDown' : 'chevronRight'}
                color={theme.colors.muted}
                size={14}
                boxSize={16}
              />
              <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '500' }}>
                {showFullParams
                  ? translateAny('attention.ui.hideRawParams')
                  : translateAny('attention.ui.inspectRawParams')}
              </Text>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 11, fontFamily: theme.typography.fontMono }}>
                {presentation.technical.toolName}
              </Text>
            </Pressable>
            {showFullParams ? (
              <View
                style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
              >
                <Text
                  selectable
                  style={{ color: theme.colors.codeText, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                >
                  {rawArgsText}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Layer 4: Location / Structured Inputs / Decision Actions */}
        {isLocationRequest ? (
          <View style={{ gap: 10 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, lineHeight: 17 }}>
              {locating
                ? tMobile(language, 'mobile.inbox.locationLocating')
                : tMobile(language, 'mobile.inbox.locationPrivacyNote')}
            </Text>

            {locationError ? (
              <Text style={{ color: theme.colors.dangerFg, fontSize: 12, lineHeight: 17 }}>{locationError}</Text>
            ) : null}

            {!manualLocationMode && locationPrefs.enabled ? (
              <>
                <Pressable
                  disabled={submitting || locating}
                  onPress={() => void handleShareLocation('city', false)}
                  style={[
                    styles.btn,
                    {
                      backgroundColor: theme.colors.ctaNeutral,
                      borderRadius: theme.radius.pill,
                      opacity: submitting || locating ? 0.55 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
                    {tMobile(language, 'mobile.inbox.locationShareCity')}
                  </Text>
                </Pressable>

                <View style={styles.actions}>
                  <Pressable
                    disabled={submitting || locating}
                    onPress={() => void handleShareLocation('precise', false)}
                    style={[
                      styles.btn,
                      {
                        backgroundColor: theme.colors.quiet,
                        borderRadius: theme.radius.pill,
                        flex: 1,
                        opacity: submitting || locating ? 0.55 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.inbox.locationSharePrecise')}
                    </Text>
                  </Pressable>

                  <Pressable
                    disabled={submitting || locating}
                    onPress={() => void handleApproval('deny')}
                    style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
                  >
                    <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.inbox.locationDeclined')}
                    </Text>
                  </Pressable>
                </View>

                <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  {sourceBotId && sourceSessionId ? (
                    <Pressable
                      onPress={() => setRememberCityForSession((v) => !v)}
                      hitSlop={6}
                      style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
                    >
                      <View
                        style={{
                          width: 15,
                          height: 15,
                          borderRadius: 4,
                          borderWidth: 1.5,
                          borderColor: rememberCityForSession ? theme.colors.accent : theme.colors.border,
                          backgroundColor: rememberCityForSession ? theme.colors.accent : 'transparent',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        {rememberCityForSession ? (
                          <Reicon name="check" color={theme.colors.onAction} size={10} boxSize={12} />
                        ) : null}
                      </View>
                      <Text style={{ color: theme.colors.textSecondary, fontSize: 12 }}>
                        {tMobile(language, 'mobile.inbox.locationRememberCitySession')}
                      </Text>
                    </Pressable>
                  ) : (
                    <View />
                  )}

                  <Pressable onPress={() => setManualLocationMode(true)} hitSlop={6}>
                    <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '500' }}>
                      {tMobile(language, 'mobile.inbox.locationEnterManually')}
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <>
                <TextInput
                  value={answerDraft}
                  onChangeText={setAnswerDraft}
                  placeholder={tMobile(language, 'mobile.inbox.locationManualPlaceholder')}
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
                <View style={styles.actions}>
                  <Pressable
                    disabled={submitting}
                    onPress={() => void handleApproval('deny')}
                    style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
                  >
                    <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                      {translateMobile(language, 'attentionDeny')}
                    </Text>
                  </Pressable>
                  <Pressable
                    disabled={submitting || !answerDraft.trim()}
                    onPress={() => void submitInput()}
                    style={[
                      styles.btn,
                      {
                        backgroundColor: theme.colors.ctaNeutral,
                        borderRadius: theme.radius.pill,
                        flex: 1,
                        opacity: submitting || !answerDraft.trim() ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.inbox.respond')}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        ) : isInput ? (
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
                onPress={() => void handleApproval('deny')}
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
          </View>
        ) : isSwitchOffer && props.onRespondSwitchOffer ? (
          <View style={styles.actionsPrimaryRow}>
            <Pressable
              disabled={submitting}
              onPress={() => void props.onRespondSwitchOffer!({ runId: item.runId, accept: false })}
              style={[
                styles.btn,
                styles.btnSecondary,
                { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
              ]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                {translateMobile(language, 'attentionSwitchKeep')}
              </Text>
            </Pressable>
            <Pressable
              disabled={submitting}
              onPress={() => void props.onRespondSwitchOffer!({ runId: item.runId, accept: true })}
              style={[
                styles.btn,
                styles.btnPrimary,
                { backgroundColor: theme.colors.ctaNeutral, borderRadius: theme.radius.pill },
              ]}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 14, fontWeight: '600' }}>
                {translateMobile(language, 'attentionSwitchAccept')}
              </Text>
            </Pressable>
          </View>
        ) : delegatedToOwner ? (
          <View style={[styles.commandBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}>
              {translateAny('attention.ui.waitingOwner')}
            </Text>
          </View>
        ) : (
          /* Two-tier ergonomic action layout: spacious primary pair + full-width scoped session pill */
          <View style={{ gap: 8 }}>
            <View style={styles.actionsPrimaryRow}>
              <Pressable
                disabled={submitting}
                onPress={() => void handleApproval('deny')}
                style={[
                  styles.btn,
                  styles.btnSecondary,
                  { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill },
                ]}
              >
                <Text style={{ color: theme.colors.text, fontSize: 14, fontWeight: '600' }}>
                  {presentation.capabilities.denyLabel
                    ? trLoc(presentation.capabilities.denyLabel)
                    : translateAny('attention.ui.deny')}
                </Text>
              </Pressable>

              <Pressable
                disabled={submitting || isTruncatedLocked}
                onPress={() => void handleApproval('allow')}
                style={[
                  styles.btn,
                  styles.btnPrimary,
                  {
                    backgroundColor:
                      highRisk && armedHighRisk
                        ? theme.colors.danger
                        : highRisk
                          ? 'transparent'
                          : theme.colors.ctaNeutral,
                    borderWidth: highRisk && !armedHighRisk ? 1 : 0,
                    borderColor: theme.colors.dangerBorderSoft,
                    borderRadius: theme.radius.pill,
                    opacity: submitting || isTruncatedLocked ? 0.45 : 1,
                  },
                ]}
              >
                <Text
                  style={{
                    color:
                      highRisk && !armedHighRisk
                        ? theme.colors.dangerFg
                        : highRisk && armedHighRisk
                          ? theme.colors.onDanger
                          : theme.colors.onCtaNeutral,
                    fontSize: 14,
                    fontWeight: '600',
                  }}
                  numberOfLines={1}
                >
                  {isTruncatedLocked
                    ? translateAny('attention.ui.loadFullFirst')
                    : highRisk
                      ? armedHighRisk
                        ? translateAny('attention.ui.highRiskMobileStep2')
                        : translateAny('attention.ui.highRiskMobileStep1')
                      : presentation.capabilities.allowOnceLabel
                        ? trLoc(presentation.capabilities.allowOnceLabel)
                        : translateAny('attention.ui.allowOnce')}
                </Text>
              </Pressable>
            </View>

            {!isTruncatedLocked && (canRememberForSession || canUpgradeTrusted || actionError) ? (
              <AttentionSecondaryApprovalPills
                language={language}
                disabled={submitting}
                errorText={actionError}
                sessionRememberLabel={
                  canRememberForSession
                    ? sessionScope
                      ? translateAny('attention.ui.allowSessionScoped', { scope: trLoc(sessionScope.label) })
                      : tMobile(language, 'mobile.inbox.forSession')
                    : undefined
                }
                onRememberForSession={canRememberForSession ? () => void handleApproval('allow', true) : undefined}
                onUpgradeTrusted={
                  canUpgradeTrusted && props.onUpgradeTrusted
                    ? () => void runGuarded(() => props.onUpgradeTrusted!())
                    : undefined
                }
              />
            ) : null}
          </View>
        )}

        {props.onOpenSource && (sourceBotId || sourceFlowId) ? (
          <Pressable
            onPress={() => props.onOpenSource!(sourceBotId, sourceFlowId, sourceSessionId)}
            style={styles.sourceLink}
            hitSlop={6}
          >
            <Text style={{ color: theme.colors.accent, fontSize: 12.5, fontWeight: '600' }}>
              {translateMobile(language, 'attentionOpenSource')} →
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});
