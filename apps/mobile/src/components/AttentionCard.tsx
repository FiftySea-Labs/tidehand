import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import { WebView } from 'react-native-webview';
import {
  DEVICE_LOCATION_REQUEST_TYPE,
  encodeLocationAttentionAnswer,
  type MobileLocationPrecision,
} from '@tidehand/remote-protocol';
import {
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
  isHighRiskAttention,
  type MobileAttentionItem,
} from '../features/attention/attentionStore';
import { readCurrentDeviceLocation } from '../features/location/locationClient';
import {
  isSessionCityLocationAllowed,
  setSessionCityLocationAllowed,
  useLocationPreferences,
} from '../features/location/locationPreferences';
import { tMobile, translateMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { ArtifactPreviewModal, type MobileArtifactPreviewPayload } from './ArtifactPreviewModal';
import { MobileImageGenerationBlock, type MobileImageGenerationBlockData } from './ImageGenerationBlock';
import { Reicon } from './Reicon';

function extractCommandHint(details?: Record<string, unknown>, summary?: string): string | null {
  if (typeof details?.command === 'string' && details.command.trim()) return details.command.trim();
  if (summary) {
    const match = /\b(pnpm|npm|git|sh|bash|rm|docker|kubectl)\s+[a-zA-Z0-9._/-]+(?:\s+[a-zA-Z0-9._/-]+)?/.exec(summary);
    if (match) return match[0];
  }
  return null;
}

function extractOptions(details?: Record<string, unknown>): string[] {
  const raw = details?.options ?? details?.choices;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && typeof (item as { label?: unknown }).label === 'string') {
        return (item as { label: string }).label;
      }
      return '';
    })
    .filter((v) => v.length > 0);
}

/**
 * Unified mobile card for F10 tool approvals, model `waiting_input` questions,
 * and `SwitchOffer` model routing proposals (M10 + M16).
 */
export const AttentionCard = React.memo(function AttentionCard(props: {
  item: MobileAttentionItem;
  language: MobileLanguage;
  compact?: boolean;
  onRespond: (
    attentionId: string,
    decision: 'allow' | 'deny',
    options?: { answer?: string; confirmedHighRisk?: boolean; rememberForSession?: boolean },
  ) => Promise<void>;
  onRespondSwitchOffer?: (params: { runId: string; accept: boolean }) => Promise<void>;
  onOpenSource?: (botId?: string, flowId?: string, sessionId?: string) => void;
}) {
  const { theme } = useMobileTheme();
  const { item, language } = props;
  const [armedHighRisk, setArmedHighRisk] = useState(false);
  const [showFullParams, setShowFullParams] = useState(false);
  const [answerDraft, setAnswerDraft] = useState('');
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [locating, setLocating] = useState(false);
  const [locationError, setLocationError] = useState<string | null>(null);
  const [manualLocationMode, setManualLocationMode] = useState(false);
  const [rememberCityForSession, setRememberCityForSession] = useState(false);
  const autoSharedRef = useRef<string | null>(null);
  const locationPrefs = useLocationPreferences();

  const details = item.details ?? {};
  const isSwitchOffer = details.kind === 'switch_offer' || Boolean(details.switchOffer);
  const isInput = item.kind === 'input';
  const isLocationRequest = isInput && details.type === DEVICE_LOCATION_REQUEST_TYPE;
  const delegatedToOwner = !isInput && !isSwitchOffer && item.delegatedToOwner === true;
  const requestedByName =
    typeof item.requestedByDisplayName === 'string' && item.requestedByDisplayName.trim()
      ? item.requestedByDisplayName.trim()
      : undefined;
  const highRisk = !isInput && !isSwitchOffer && !delegatedToOwner && isHighRiskAttention(item);
  const canRememberForSession =
    !isInput && !isSwitchOffer && !delegatedToOwner && !highRisk && details.sessionApprovalEligible === true;
  const toolName = String(details.toolName ?? details.tool ?? (isInput ? 'Input' : isSwitchOffer ? 'Route' : 'Tool'));
  const summary = String(details.question ?? details.prompt ?? details.summary ?? details.scope ?? '');
  const commandHint = !isInput ? extractCommandHint(details, summary) : null;
  const rawArgs = details.args ?? details.input ?? details.parameters;
  const formattedArgs = rawArgs && typeof rawArgs === 'object' ? JSON.stringify(rawArgs, null, 2) : null;
  const options = isInput ? extractOptions(details) : [];
  const multiSelect = details.multiSelect === true || details.multiple === true;
  const sourceBotId = typeof details.botId === 'string' ? details.botId : undefined;
  const sourceFlowId = typeof details.flowId === 'string' ? details.flowId : undefined;
  const sourceSessionId = typeof details.sessionId === 'string' ? details.sessionId : undefined;
  const sourceLabel =
    typeof details.entityName === 'string'
      ? details.entityName
      : typeof details.botName === 'string'
        ? details.botName
        : undefined;

  function toggleOption(opt: string) {
    if (multiSelect) {
      setSelectedOptions((prev) => (prev.includes(opt) ? prev.filter((x) => x !== opt) : [...prev, opt]));
    } else {
      setSelectedOptions([opt]);
    }
  }

  async function submitInput() {
    const composed = [selectedOptions.join(', '), answerDraft.trim()].filter(Boolean).join('\n').trim();
    if (!composed || submitting) return;
    setSubmitting(true);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      }
      await props.onRespond(item.id, 'allow', { answer: composed });
    } finally {
      setSubmitting(false);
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

  async function handleApproval(decision: 'allow' | 'deny', rememberForSession = false) {
    if (submitting) return;
    if (decision === 'allow' && highRisk && !armedHighRisk) {
      if (Platform.OS === 'ios') {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => {});
      }
      setArmedHighRisk(true);
      return;
    }
    setSubmitting(true);
    try {
      if (Platform.OS === 'ios') {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      }
      setArmedHighRisk(false);
      await props.onRespond(item.id, decision, {
        confirmedHighRisk: decision === 'allow' && highRisk,
        ...(rememberForSession && decision === 'allow' && canRememberForSession ? { rememberForSession: true } : {}),
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: theme.colors.surface,
          borderColor: theme.colors.border,
          borderRadius: props.compact ? 18 : 22,
        },
      ]}
    >
      <View
        style={[
          styles.banner,
          {
            backgroundColor: highRisk ? theme.colors.dangerBg : theme.colors.quiet,
            borderBottomColor: theme.colors.border,
          },
        ]}
      >
        <View style={styles.bannerLeft}>
          <Reicon
            name={isLocationRequest ? 'mapPin' : highRisk ? 'shieldAlert' : 'shieldCheck'}
            color={
              highRisk ? theme.colors.dangerFg : isLocationRequest ? theme.colors.accent : theme.colors.textSecondary
            }
            size={15}
            boxSize={18}
          />
          <Text
            style={{
              color: highRisk ? theme.colors.dangerFg : theme.colors.textSecondary,
              fontSize: 12.5,
              fontWeight: '600',
            }}
            numberOfLines={1}
          >
            {isSwitchOffer
              ? tMobile(language, 'mobile.inbox.modelSwitchOffer')
              : isLocationRequest
                ? tMobile(language, 'mobile.inbox.locationRequested')
                : isInput
                  ? tMobile(language, 'mobile.inbox.inputRequested')
                  : delegatedToOwner
                    ? tMobile(language, 'mobile.inbox.waitingForHostOwner')
                    : highRisk
                      ? tMobile(language, 'mobile.inbox.highRiskConfirmTwice')
                      : tMobile(language, 'mobile.inbox.toolConfirmation')}
          </Text>
          {requestedByName ? (
            <Text style={{ color: theme.colors.accent, fontSize: 11.5, fontWeight: '600' }} numberOfLines={1}>
              · {tMobile(language, 'mobile.inbox.from', { requestedByName })}
            </Text>
          ) : null}
          {sourceLabel ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }} numberOfLines={1}>
              · {sourceLabel}
            </Text>
          ) : null}
        </View>
        <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}>
          {toolName}
        </Text>
      </View>

      <View style={styles.body}>
        <Text style={{ color: theme.colors.text, fontSize: theme.typography.base + 0.5, lineHeight: 22 }}>
          {summary || item.id}
        </Text>

        {commandHint ? (
          <View style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}>
            <Text
              style={{
                color: theme.colors.codeText,
                fontSize: theme.typography.code - 0.5,
                fontFamily: theme.typography.fontMono,
              }}
            >
              $ {commandHint}
            </Text>
          </View>
        ) : null}

        {formattedArgs ? (
          <View style={{ gap: 6 }}>
            <Pressable onPress={() => setShowFullParams((v) => !v)} hitSlop={6}>
              <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                {showFullParams
                  ? tMobile(language, 'mobile.inbox.hideFullArguments')
                  : tMobile(language, 'mobile.inbox.inspectFullArguments')}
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
                  {formattedArgs}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}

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
                      backgroundColor: theme.colors.action,
                      borderRadius: theme.radius.pill,
                      opacity: submitting || locating ? 0.55 : 1,
                    },
                  ]}
                >
                  <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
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
                        backgroundColor: theme.colors.action,
                        borderRadius: theme.radius.pill,
                        flex: 1,
                        opacity: submitting || !answerDraft.trim() ? 0.45 : 1,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                      {tMobile(language, 'mobile.inbox.respond')}
                    </Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        ) : isInput ? (
          <View style={{ gap: 10 }}>
            {options.length > 0 ? (
              <View style={styles.optionRow}>
                {options.map((opt) => {
                  const selected = selectedOptions.includes(opt);
                  return (
                    <Pressable
                      key={opt}
                      onPress={() => toggleOption(opt)}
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
                disabled={submitting || (!answerDraft.trim() && selectedOptions.length === 0)}
                onPress={() => void submitInput()}
                style={[
                  styles.btn,
                  {
                    backgroundColor: theme.colors.action,
                    borderRadius: theme.radius.pill,
                    flex: 1,
                    opacity: submitting || (!answerDraft.trim() && selectedOptions.length === 0) ? 0.45 : 1,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                  {translateMobile(language, 'attentionSubmit')}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : isSwitchOffer && props.onRespondSwitchOffer ? (
          <View style={styles.actions}>
            <Pressable
              disabled={submitting}
              onPress={() => void props.onRespondSwitchOffer!({ runId: item.runId, accept: false })}
              style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
            >
              <Text style={{ color: theme.colors.text, fontSize: 13.5, fontWeight: '600' }}>
                {translateMobile(language, 'attentionSwitchKeep')}
              </Text>
            </Pressable>
            <Pressable
              disabled={submitting}
              onPress={() => void props.onRespondSwitchOffer!({ runId: item.runId, accept: true })}
              style={[styles.btn, { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill, flex: 1 }]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                {translateMobile(language, 'attentionSwitchAccept')}
              </Text>
            </Pressable>
          </View>
        ) : delegatedToOwner ? (
          <View style={[styles.commandBox, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 13, lineHeight: 19 }}>
              {tMobile(language, 'mobile.inbox.thisActionRequiresConfirmationFrom')}
            </Text>
          </View>
        ) : (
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

            {canRememberForSession ? (
              <Pressable
                disabled={submitting}
                onPress={() => void handleApproval('allow', true)}
                style={[styles.btn, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.inbox.forSession')}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              disabled={submitting}
              onPress={() => void handleApproval('allow')}
              style={[
                styles.btn,
                {
                  backgroundColor: highRisk && armedHighRisk ? theme.colors.danger : theme.colors.action,
                  borderRadius: theme.radius.pill,
                  flex: 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.onAction, fontSize: 13.5, fontWeight: '600' }}>
                {highRisk && armedHighRisk
                  ? translateMobile(language, 'attentionHighRiskConfirm')
                  : translateMobile(language, 'attentionAllowOnce')}
              </Text>
            </Pressable>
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

/**
 * Interactive A2UI declarative card & zero-egress HTML Artifact fallback renderer (M10).
 */
export const InteractiveUiBlockCard = React.memo(function InteractiveUiBlockCard(props: {
  block: Record<string, unknown>;
  language: MobileLanguage;
  runId?: string;
  messageId?: string;
  canDownloadAttachments?: boolean;
  onDownloadAttachment?: (
    attachmentId: string,
    owner?: { kind: 'bot' | 'flow'; id: string },
    onProgress?: (percent: number) => void,
  ) => Promise<{ name: string; mimeType: string; bytes: Uint8Array; sha256: string; localUri?: string }>;
  onSubmitA2ui: (input: {
    blockId: string;
    actionName: string;
    values?: Record<string, unknown>;
    summary?: string;
    runId?: string;
    messageId?: string;
  }) => Promise<void>;
}) {
  const { theme } = useMobileTheme();
  const { block, language } = props;
  const [textVal, setTextVal] = useState('');
  const [selectedChoice, setSelectedChoice] = useState<string | null>(null);
  const [submittedLabel, setSubmittedLabel] = useState<string | null>(
    typeof (block.submittedAction as { summary?: unknown } | undefined)?.summary === 'string'
      ? String((block.submittedAction as { summary: string }).summary)
      : null,
  );
  const [showHtmlSource, setShowHtmlSource] = useState(false);
  const [fullscreenArtifact, setFullscreenArtifact] = useState<MobileArtifactPreviewPayload | null>(null);

  const kind = String(block.kind ?? '');
  const title =
    typeof block.title === 'string' ? block.title : kind === 'artifact' ? 'HTML Artifact' : 'Interactive card';

  if (kind === 'image_generation' && props.onDownloadAttachment) {
    return (
      <MobileImageGenerationBlock
        block={block as unknown as MobileImageGenerationBlockData}
        language={language}
        canDownload={props.canDownloadAttachments !== false}
        onDownloadAttachment={props.onDownloadAttachment}
      />
    );
  }

  if (kind === 'artifact' || typeof block.html === 'string') {
    const rawHtml = typeof block.html === 'string' ? block.html : '';
    const sandboxed = buildSandboxedArtifactHtml(rawHtml);
    return (
      <>
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderRadius: 16 },
          ]}
        >
          <View
            style={[styles.banner, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}
          >
            <Text
              style={{ color: theme.colors.textSecondary, fontSize: 12.5, fontWeight: '600', flex: 1 }}
              numberOfLines={1}
            >
              {title}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <Pressable
                onPress={() =>
                  setFullscreenArtifact({
                    name: `${title}.html`,
                    mimeType: 'text/html',
                    kind: 'html',
                    text: rawHtml,
                  })
                }
                hitSlop={8}
              >
                <Text style={{ color: theme.colors.accent, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(language, 'mobile.inbox.expand')}
                </Text>
              </Pressable>
              <Pressable onPress={() => setShowHtmlSource((v) => !v)} hitSlop={8}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, fontWeight: '600' }}>
                  {showHtmlSource
                    ? tMobile(language, 'mobile.inbox.preview')
                    : tMobile(language, 'mobile.inbox.source')}
                </Text>
              </Pressable>
            </View>
          </View>
          {showHtmlSource ? (
            <View style={styles.body}>
              <View
                style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
              >
                <Text
                  selectable
                  style={{ color: theme.colors.codeText, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
                  numberOfLines={18}
                >
                  {sandboxed}
                </Text>
              </View>
            </View>
          ) : (
            <View style={{ height: 220, backgroundColor: '#ffffff' }}>
              <WebView
                originWhitelist={['about:blank', 'data:*']}
                source={{ html: sandboxed }}
                javaScriptEnabled
                domStorageEnabled={false}
                mixedContentMode="never"
                allowFileAccess={false}
                onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
                style={{ flex: 1, backgroundColor: '#ffffff' }}
              />
            </View>
          )}
        </View>
        <ArtifactPreviewModal
          payload={fullscreenArtifact}
          language={language}
          onClose={() => setFullscreenArtifact(null)}
        />
      </>
    );
  }

  if (kind !== 'a2ui') return null;

  const blockId = typeof block.id === 'string' ? block.id : `a2ui-${Date.now()}`;
  const description =
    typeof block.description === 'string' ? block.description : typeof block.text === 'string' ? block.text : '';
  const options = Array.isArray(block.options)
    ? block.options
        .map((o) => (typeof o === 'string' ? o : String((o as { label?: unknown })?.label ?? '')))
        .filter(Boolean)
    : [];
  const actions = Array.isArray(block.actions)
    ? block.actions.map((a) => ({
        name:
          typeof a === 'string'
            ? a
            : String((a as { name?: unknown; id?: unknown })?.name ?? (a as { id?: unknown })?.id ?? 'submit'),
        label:
          typeof a === 'string'
            ? a
            : String((a as { label?: unknown })?.label ?? (a as { name?: unknown })?.name ?? 'Submit'),
      }))
    : [{ name: 'submit', label: translateMobile(language, 'attentionSubmit') }];

  async function fireAction(actionName: string, label: string) {
    const values: Record<string, unknown> = {};
    if (selectedChoice) values.choice = selectedChoice;
    if (textVal.trim()) values.text = textVal.trim();
    const summary = [label, selectedChoice, textVal.trim()].filter(Boolean).join(' · ');
    await props.onSubmitA2ui({
      blockId,
      actionName,
      values,
      summary,
      runId: props.runId,
      messageId: props.messageId,
    });
    setSubmittedLabel(summary);
  }

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, borderRadius: 18 },
      ]}
    >
      <View style={[styles.banner, { backgroundColor: theme.colors.quiet, borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{title}</Text>
      </View>
      <View style={styles.body}>
        {description ? (
          <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, lineHeight: 20 }}>{description}</Text>
        ) : null}

        {submittedLabel ? (
          <Text style={{ color: theme.colors.successFg, fontSize: 13, fontWeight: '600' }}>✓ {submittedLabel}</Text>
        ) : (
          <>
            {options.length > 0 ? (
              <View style={styles.optionRow}>
                {options.map((opt) => {
                  const active = selectedChoice === opt;
                  return (
                    <Pressable
                      key={opt}
                      onPress={() => setSelectedChoice(opt)}
                      style={[
                        styles.optionChip,
                        {
                          backgroundColor: active ? theme.colors.selected : theme.colors.quiet,
                          borderColor: active ? theme.colors.accent : theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={{ color: active ? theme.colors.accent : theme.colors.text, fontSize: 13 }}>
                        {opt}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {block.allowTextInput !== false ? (
              <TextInput
                value={textVal}
                onChangeText={setTextVal}
                placeholder={translateMobile(language, 'attentionInputPlaceholder')}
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

            <View style={styles.actions}>
              {actions.map((act, idx) => (
                <Pressable
                  key={act.name}
                  onPress={() => void fireAction(act.name, act.label)}
                  style={[
                    styles.btn,
                    {
                      backgroundColor: idx === 0 ? theme.colors.action : theme.colors.quiet,
                      borderRadius: theme.radius.pill,
                      flex: 1,
                    },
                  ]}
                >
                  <Text
                    style={{
                      color: idx === 0 ? theme.colors.onAction : theme.colors.text,
                      fontSize: 13.5,
                      fontWeight: '600',
                    }}
                  >
                    {act.label}
                  </Text>
                </Pressable>
              ))}
            </View>
          </>
        )}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  bannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    flexShrink: 1,
  },
  body: {
    padding: 14,
    gap: 12,
  },
  commandBox: {
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  optionRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  optionChip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
  },
  inputBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 42,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  btn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  sourceLink: {
    alignSelf: 'flex-start',
  },
});
