import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { Keyboard, Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { MobileLocationSnapshot } from '@tidehand/remote-protocol';
import { parseSlashInvocation, type SlashCommandSpec } from '@tidehand/composer-kit';
import {
  ComposerPasteView,
  type PastedNativeError,
  type PastedNativeFile,
} from '../../../modules/tidehand-composer-paste';
import {
  BotChatComposerAttachmentsBar,
  type BotChatComposerQuote,
} from '../../components/bot-chat/BotChatComposerAttachmentsBar';
import { ContextRing } from '../../components/ContextRing';
import { LiquidGlassSurface } from '../../components/LiquidGlassSurface';
import { MobileComposerMentionStrip } from '../../components/MobileComposerMentionStrip';
import { MobileMentionPalette } from '../../components/MobileMentionPalette';
import { Reicon } from '../../components/Reicon';
import { useReliableWindowDimensions } from '../../components/ResponsiveLayout';
import { useRemoteActions } from '../../context/RemoteAppContext';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { resolveComposerMentionSegmentColors } from '../composer/composerInputMetrics';
import { COMPOSER_CONTROL_GAP } from '../composer/composerMultilineLayout';
import { useMobileComposerLayout } from '../composer/useMobileComposerLayout';
import type { useMobileComposerKit } from '../composer/useMobileComposerKit';
import { BotDelegationsBanner } from './BotDelegationsBanner';
import {
  isMobileDirectAskUserContextEligible,
  isMobileDirectAskUserReplyReady,
  resolveMobileComposerPrimaryMode,
  shouldShowMobileSteerButton,
} from './botComposerSendMode';
import type { MobileAsyncBotTask } from './botChatStore';
import { botChatScreenStyles as styles, type ComposerAttachmentItem } from './botChatScreenStyles';
import type { MobileSessionContextSnapshot } from './controlAndInsightsStore';
import { formatCompactTokens } from './modelSelection';
import { applySendCommitToClearGuard, createPostSendClearGuard, type PostSendClearGuard } from './postSendClearGuard';

export interface BotChatFloatingComposerBodyProps {
  maxWidth: number | undefined;
  language: MobileLanguage;
  canChat: boolean;
  canSend: boolean;
  canUploadAttach: boolean;
  canSwitchModel: boolean;
  isStreaming: boolean;
  pendingAskUser?: boolean;
  extraContextRefCount?: number;
  draft: string;
  /** Optional synchronously-armed post-send clear guard shared with `handleSend`. */
  postSendGuard?: PostSendClearGuard;
  /** Monotonic sequence bumped only when `onSend` commits and clears a real send (or disarms on rollback). */
  sendCommitSeq?: number;
  /** Draft text cleared by the latest committed send; empty string disarms the guard on rollback. */
  lastSentText?: string;
  inputRef: React.RefObject<TextInput | null>;
  composerFocused?: boolean;
  onComposerCardHeightChange?: (height: number) => void;
  composerKit: ReturnType<typeof useMobileComposerKit>;
  stagedAttachmentMimeById: ReadonlyMap<string, string>;
  quotedMessage: BotChatComposerQuote | null;
  editingMessageId: string | null;
  voiceListening: boolean;
  showScreenshotPill: boolean;
  attachedLocation: MobileLocationSnapshot | null;
  attachments: ComposerAttachmentItem[];
  activeDelegations: MobileAsyncBotTask[];
  delegationsExpanded: boolean;
  showComposerStatusStrip: boolean;
  resolvedModelUnavailable: boolean;
  isSessionModelOverride?: boolean;
  composerModelLabel: string;
  sessionContextSnap: MobileSessionContextSnapshot | null;
  composerCtxPct: number;
  onClearQuoteOrEdit: () => void;
  onToggleVoice: () => void;
  onAttachRecentScreenshot: () => void;
  onDismissScreenshotPill: () => void;
  onClearLocation: () => void;
  onRetryAttachment: (localId: string) => void;
  onRemoveAttachment: (localId: string) => void;
  onToggleDelegationsExpanded: () => void;
  onCancelDelegationTask: (taskId: string) => void;
  onSelectSlashCommand: (cmd: SlashCommandSpec) => void;
  onOpenModelPicker: () => void;
  onOpenInspector: () => void;
  onOpenAttachSheet: () => void;
  onPasteFiles?: (files: readonly PastedNativeFile[]) => void;
  onPasteError?: (error: PastedNativeError) => void;
  onComposerFocusChange: (focused: boolean) => void;
  onSend: () => void;
  onSteer?: () => void;
  quickActionsSlot?: React.ReactNode;
  composerCollarSlot?: React.ReactNode;
}

const COMPOSER_STEER_PILL_FALLBACK_WIDTH = 64;

export function BotChatFloatingComposerBody(props: BotChatFloatingComposerBodyProps) {
  const { theme } = useMobileTheme();
  const { sendSessionTypingSignal } = useRemoteActions();
  const { width: windowWidth } = useReliableWindowDimensions();
  const typingTargetRef = useRef<{ botId: string; sessionId: string; lastSentAt: number } | null>(null);
  const firstActiveDelegation = props.activeDelegations[0];
  const typingBotId = firstActiveDelegation?.parentBotId;
  const typingSessionId = firstActiveDelegation?.parentSessionId;
  const hasTypingDraft = props.draft.trim().length > 0;

  useEffect(() => {
    const prev = typingTargetRef.current;
    if (prev && (prev.botId !== typingBotId || prev.sessionId !== typingSessionId)) {
      void sendSessionTypingSignal(prev.botId, prev.sessionId, false);
      typingTargetRef.current = null;
    }
    if (!typingBotId || !typingSessionId || !hasTypingDraft) {
      if (typingTargetRef.current) {
        void sendSessionTypingSignal(typingTargetRef.current.botId, typingTargetRef.current.sessionId, false);
        typingTargetRef.current = null;
      }
      return;
    }
    const now = Date.now();
    if (!typingTargetRef.current || now - typingTargetRef.current.lastSentAt >= 2_500) {
      typingTargetRef.current = { botId: typingBotId, sessionId: typingSessionId, lastSentAt: now };
      void sendSessionTypingSignal(typingBotId, typingSessionId, true);
    }
  }, [hasTypingDraft, sendSessionTypingSignal, typingBotId, typingSessionId]);

  useEffect(() => {
    return () => {
      if (typingTargetRef.current) {
        void sendSessionTypingSignal(typingTargetRef.current.botId, typingTargetRef.current.sessionId, false);
        typingTargetRef.current = null;
      }
    };
  }, [sendSessionTypingSignal]);
  const isCompactPhone = windowWidth < 410;
  const {
    maxWidth,
    language,
    canChat,
    canSend,
    canUploadAttach,
    canSwitchModel,
    isStreaming,
    pendingAskUser = false,
    extraContextRefCount = 0,
    draft,
    postSendGuard,
    sendCommitSeq = 0,
    lastSentText = '',
    inputRef,
    composerFocused = false,
    composerKit,
    stagedAttachmentMimeById,
    quotedMessage,
    editingMessageId,
    voiceListening,
    showScreenshotPill,
    attachedLocation,
    attachments,
    activeDelegations,
    delegationsExpanded,
    showComposerStatusStrip,
    resolvedModelUnavailable,
    composerModelLabel,
    sessionContextSnap,
    composerCtxPct,
  } = props;

  const [measuredSteerWidth, setMeasuredSteerWidth] = useState(0);
  const trimmedDraft = draft.trim();
  const hasDraftText = trimmedDraft.length > 0;
  const attachmentCount = attachments.length;
  const contextRefCount =
    composerKit.trackedMentions.length + composerKit.trayContextRefs.length + Math.max(0, extraContextRefCount);
  const hasLocation = Boolean(attachedLocation);
  const hasQuote = Boolean(quotedMessage);
  const isEditing = Boolean(editingMessageId);
  const isSlashCommandDraft =
    composerKit.trigger?.mode === 'slash' ||
    (attachmentCount === 0 && Boolean(parseSlashInvocation(trimmedDraft, { isGroupChat: false })));

  const directAskUserContextEligible = isMobileDirectAskUserContextEligible({
    pendingAskUser,
    attachmentCount,
    contextRefCount,
    hasLocation,
    hasQuote,
    isEditing,
  });
  const directAskUserReplyReady = isMobileDirectAskUserReplyReady({
    pendingAskUser,
    canSend,
    hasDraftText,
    attachmentCount,
    contextRefCount,
    hasLocation,
    hasQuote,
    isEditing,
  });
  const primaryMode = resolveMobileComposerPrimaryMode({
    isStreaming,
    canSend,
    directAskUserReplyReady,
    isEditing,
    isSlashCommandDraft,
  });
  const showSteerButton =
    Boolean(props.onSteer) &&
    shouldShowMobileSteerButton({
      isStreaming,
      canSend,
      directAskUserReplyReady,
      isEditing,
      hasDraftText,
      attachmentCount,
      contextRefCount,
      hasLocation,
      isSlashCommandDraft,
    });

  const composerLayout = useMobileComposerLayout({
    draft,
    baseFontSize: theme.typography.base,
    hasLeadingButton: canUploadAttach,
    hasVoiceButton: true,
    extraTrailingWidth: showSteerButton
      ? (measuredSteerWidth || COMPOSER_STEER_PILL_FALLBACK_WIDTH) + COMPOSER_CONTROL_GAP
      : 0,
    maxWidth,
    composerFocused,
    onCardHeightChange: props.onComposerCardHeightChange,
  });

  const internalPostSendGuardRef = useRef<PostSendClearGuard | null>(null);
  if (!postSendGuard && !internalPostSendGuardRef.current) {
    internalPostSendGuardRef.current = createPostSendClearGuard({ windowMs: 600 });
  }
  const activePostSendGuard = postSendGuard ?? internalPostSendGuardRef.current!;
  const lastHandledSendSeqRef = useRef(0);

  useEffect(() => {
    if (postSendGuard) {
      // Shared guard is armed/cleared/disarmed synchronously inside handleSend.
      lastHandledSendSeqRef.current = sendCommitSeq;
      return;
    }
    lastHandledSendSeqRef.current = applySendCommitToClearGuard({
      platformOs: Platform.OS,
      sendCommitSeq,
      lastHandledSeq: lastHandledSendSeqRef.current,
      sentText: lastSentText,
      guard: activePostSendGuard,
      clearNativeInput: () => {
        inputRef.current?.clear?.();
        inputRef.current?.setNativeProps?.({ text: '' });
      },
    });
  }, [activePostSendGuard, inputRef, lastSentText, postSendGuard, sendCommitSeq]);

  return (
    <View style={{ width: '100%', maxWidth, gap: 8 }}>
      {props.quickActionsSlot ?? null}
      {props.composerCollarSlot ?? null}
      <BotChatComposerAttachmentsBar
        language={language}
        quotedMessage={quotedMessage}
        editingMessageId={editingMessageId}
        voiceListening={voiceListening}
        showScreenshotPill={showScreenshotPill}
        attachedLocation={attachedLocation}
        attachments={attachments}
        onClearQuoteOrEdit={props.onClearQuoteOrEdit}
        onToggleVoice={props.onToggleVoice}
        onAttachRecentScreenshot={props.onAttachRecentScreenshot}
        onDismissScreenshotPill={props.onDismissScreenshotPill}
        onClearLocation={props.onClearLocation}
        onInsertAttachmentRef={(att) => {
          composerKit.insertAttachmentRef(att);
          inputRef.current?.focus();
        }}
        onRetryAttachment={props.onRetryAttachment}
        onRemoveAttachment={props.onRemoveAttachment}
      />

      <BotDelegationsBanner
        activeDelegations={activeDelegations}
        expanded={delegationsExpanded}
        language={language}
        onToggleExpanded={props.onToggleDelegationsExpanded}
        onCancelTask={props.onCancelDelegationTask}
      />

      {canChat && composerKit.trigger ? (
        <MobileMentionPalette
          mode={composerKit.trigger.mode}
          isGroupChat={false}
          hasWorkspace={composerKit.hasWorkspace}
          language={language}
          category={composerKit.category}
          onCategoryChange={composerKit.setCategory}
          drillDir={composerKit.drillDir}
          onStepBackDir={composerKit.stepBackDir}
          onDrillDir={composerKit.setDrillDir}
          mentionItems={composerKit.mentionItems}
          slashItems={composerKit.slashItems}
          slashSkills={composerKit.slashSkills}
          loading={composerKit.loading}
          onSelectMention={composerKit.selectMention}
          onSelectSlash={props.onSelectSlashCommand}
          onSelectSlashSkill={composerKit.selectSlashSkill}
          onSwitchMode={(mode) => {
            const res = composerKit.switchPaletteMode(mode);
            if (res.opened && !res.synthetic) inputRef.current?.focus();
          }}
          onDismiss={composerKit.dismissPalette}
        />
      ) : null}

      {canChat && composerKit.trackedMentions.length > 0 ? (
        <MobileComposerMentionStrip
          mentions={composerKit.trackedMentions}
          attachmentMimeById={stagedAttachmentMimeById}
        />
      ) : null}

      {canChat && composerKit.trayContextRefs.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={styles.contextTray}
        >
          {composerKit.trayContextRefs.map((ctx) => (
            <View
              key={`${ctx.kind}:${ctx.id}`}
              style={[
                styles.contextTrayChip,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border },
              ]}
            >
              <Reicon
                name={ctx.kind === 'skill' ? 'sparkles' : 'fileText'}
                color={theme.colors.textSecondary}
                size={13}
                boxSize={16}
              />
              <Text
                style={{ color: theme.colors.text, fontSize: 12, fontWeight: '500', maxWidth: 160 }}
                numberOfLines={1}
              >
                {ctx.kind === 'skill' ? `/${ctx.label}` : ctx.label}
              </Text>
              <Pressable onPress={() => composerKit.removeTrayRef(ctx.kind, ctx.id)} hitSlop={6}>
                <Reicon name="x" color={theme.colors.muted} size={12} boxSize={14} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}

      {showComposerStatusStrip ? (
        <View style={styles.composerStatusRow} testID="bot.composerModelContextStrip">
          <View style={styles.composerStatusStart}>
            <Pressable
              testID="bot.slashButton"
              accessibilityLabel={tMobile(language, 'common.composer.trigger.slashButton')}
              accessibilityState={{ selected: composerKit.trigger?.mode === 'slash' }}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                const res = composerKit.toggleSlashTrigger();
                if (res.opened && !res.synthetic) inputRef.current?.focus();
              }}
              style={[
                styles.composerSigilPill,
                {
                  backgroundColor:
                    composerKit.trigger?.mode === 'slash' ? theme.colors.accentWash : theme.colors.surface,
                  borderColor: composerKit.trigger?.mode === 'slash' ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                allowFontScaling={false}
                style={[
                  styles.composerSigilText,
                  {
                    color: composerKit.trigger?.mode === 'slash' ? theme.colors.accent : theme.colors.textSecondary,
                  },
                ]}
              >
                /
              </Text>
            </Pressable>

            <Pressable
              testID="bot.mentionButton"
              accessibilityLabel={tMobile(language, 'common.composer.trigger.mentionButton')}
              accessibilityState={{ selected: composerKit.trigger?.mode === 'mention' }}
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                const res = composerKit.toggleMentionTrigger();
                if (res.opened) inputRef.current?.focus();
              }}
              style={[
                styles.composerSigilPill,
                {
                  backgroundColor:
                    composerKit.trigger?.mode === 'mention' ? theme.colors.accentWash : theme.colors.surface,
                  borderColor: composerKit.trigger?.mode === 'mention' ? theme.colors.accent : theme.colors.border,
                },
              ]}
            >
              <Text
                allowFontScaling={false}
                style={[
                  styles.composerSigilText,
                  {
                    color: composerKit.trigger?.mode === 'mention' ? theme.colors.accent : theme.colors.textSecondary,
                  },
                ]}
              >
                @
              </Text>
            </Pressable>

            <Pressable
              disabled={!canSwitchModel}
              onPress={() => {
                Keyboard.dismiss();
                props.onComposerFocusChange(false);
                props.onOpenModelPicker();
              }}
              testID="bot.composerModelPill"
              style={[
                styles.composerStatusPill,
                {
                  backgroundColor: resolvedModelUnavailable
                    ? theme.colors.dangerBg
                    : props.isSessionModelOverride
                      ? theme.colors.selected
                      : theme.colors.surface,
                  borderColor: resolvedModelUnavailable
                    ? theme.colors.danger
                    : props.isSessionModelOverride
                      ? theme.colors.accent
                      : theme.colors.border,
                  flexShrink: 1,
                  minWidth: 0,
                },
              ]}
            >
              <Reicon
                name={resolvedModelUnavailable ? 'alertCircle' : 'sparkles'}
                color={
                  resolvedModelUnavailable
                    ? theme.colors.dangerFg
                    : props.isSessionModelOverride
                      ? theme.colors.accent
                      : theme.colors.muted
                }
                size={13}
                boxSize={15}
              />
              <Text
                style={{
                  color: resolvedModelUnavailable
                    ? theme.colors.dangerFg
                    : props.isSessionModelOverride
                      ? theme.colors.accent
                      : theme.colors.textSecondary,
                  fontSize: 11.5,
                  fontWeight: '600',
                  flexShrink: 1,
                }}
                numberOfLines={1}
              >
                {composerModelLabel}
              </Text>
              {canSwitchModel ? (
                <Reicon
                  name="chevronDown"
                  color={props.isSessionModelOverride ? theme.colors.accent : theme.colors.muted}
                  size={11}
                  boxSize={13}
                />
              ) : null}
            </Pressable>
          </View>

          {sessionContextSnap ? (
            <Pressable
              onPress={() => {
                Keyboard.dismiss();
                props.onComposerFocusChange(false);
                props.onOpenInspector();
              }}
              testID="bot.composerContextPill"
              style={[
                styles.composerStatusPill,
                { backgroundColor: theme.colors.surface, borderColor: theme.colors.border, flexShrink: 0 },
              ]}
            >
              <ContextRing percent={composerCtxPct} size={13} strokeWidth={2} />
              <Text
                style={{
                  color:
                    composerCtxPct >= 90
                      ? theme.colors.dangerFg
                      : composerCtxPct >= 75
                        ? theme.colors.warningFg
                        : theme.colors.textSecondary,
                  fontSize: 11.5,
                  fontWeight: '600',
                }}
                numberOfLines={1}
              >
                {isCompactPhone
                  ? `${composerCtxPct}%`
                  : `${composerCtxPct}% · ${formatCompactTokens(sessionContextSnap.usedTokens)}`}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {!canChat ? (
        <LiquidGlassSurface
          cornerRadius={24}
          glassStyle="regular"
          contentStyle={{
            paddingHorizontal: 18,
            paddingVertical: 14,
            flexDirection: 'row',
            alignItems: 'center',
            gap: 8,
          }}
        >
          <Reicon name="lock" color={theme.colors.muted} size={15} boxSize={18} />
          <Text style={{ color: theme.colors.textSecondary, fontSize: 13.5, flex: 1 }}>
            {tMobile(language, 'mobile.bots.readOnlyAccessToThis')}
          </Text>
        </LiquidGlassSurface>
      ) : (
        <View style={{ width: '100%' }} onLayout={composerLayout.onCardLayout}>
          <LiquidGlassSurface
            cornerRadius={composerLayout.cornerRadius}
            glassStyle="regular"
            interactive={composerLayout.glassInteractive}
            contentStyle={styles.composerInner}
          >
            <Text
              accessible={false}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
              pointerEvents="none"
              maxFontSizeMultiplier={composerLayout.maxFontSizeMultiplier}
              textBreakStrategy={Platform.OS === 'android' ? 'simple' : undefined}
              onTextLayout={composerLayout.onMeasureTextLayout}
              style={[
                styles.measureText,
                {
                  left: composerLayout.measureHorizontalInset,
                  right: composerLayout.measureHorizontalInset,
                  fontSize: composerLayout.metrics.fontSize,
                  lineHeight: composerLayout.metrics.lineHeight,
                  ...(Platform.OS === 'android' ? { includeFontPadding: false } : undefined),
                },
              ]}
            >
              {composerLayout.measureText}
            </Text>

            <View style={[styles.composerInputWrap, composerLayout.inputInsets]}>
              <ComposerPasteView
                enabled={canUploadAttach}
                onPasteFiles={props.onPasteFiles}
                onPasteError={props.onPasteError}
                style={styles.composerPasteWrap}
              >
                <TextInput
                  testID="bot.composerInput"
                  ref={inputRef}
                  value={composerKit.trackedMentions.length === 0 ? draft : undefined}
                  onChangeText={(nextText) => {
                    if (Platform.OS === 'ios' && activePostSendGuard.shouldSuppressChange(nextText)) {
                      inputRef.current?.clear?.();
                      inputRef.current?.setNativeProps?.({ text: '' });
                      return;
                    }
                    composerKit.onChangeText(nextText);
                  }}
                  onSelectionChange={(e) => {
                    const { start, end } = e.nativeEvent.selection;
                    composerKit.onSelectionChange(start, end);
                  }}
                  onContentSizeChange={composerLayout.onInputContentSizeChange}
                  onFocus={() => {
                    activePostSendGuard.disarm();
                    props.onComposerFocusChange(true);
                  }}
                  onBlur={() => props.onComposerFocusChange(false)}
                  multiline
                  scrollEnabled={composerLayout.scrollEnabled}
                  returnKeyType="default"
                  submitBehavior="newline"
                  maxFontSizeMultiplier={composerLayout.maxFontSizeMultiplier}
                  textBreakStrategy={Platform.OS === 'android' ? 'simple' : undefined}
                  placeholder={
                    voiceListening
                      ? translateMobile(language, 'chatVoiceListening')
                      : isStreaming && !directAskUserContextEligible && !isEditing
                        ? translateMobile(language, 'chatQueuePlaceholder')
                        : tMobile(language, 'common.composer.placeholder.mobile')
                  }
                  placeholderTextColor={voiceListening ? theme.colors.accent : theme.colors.muted}
                  style={[styles.input, composerLayout.metrics, { color: theme.colors.text }]}
                >
                  {composerKit.trackedMentions.length > 0
                    ? composerKit.draftSegments.map((seg, idx) =>
                        seg.kind === 'mention' ? (
                          <Text
                            key={idx}
                            maxFontSizeMultiplier={composerLayout.maxFontSizeMultiplier}
                            style={{
                              fontSize: composerLayout.metrics.fontSize,
                              lineHeight: composerLayout.metrics.lineHeight,
                              ...resolveComposerMentionSegmentColors(seg.mention.kind, theme),
                              fontWeight: '600',
                              ...(Platform.OS === 'android' ? { includeFontPadding: false } : undefined),
                            }}
                          >
                            {seg.text}
                          </Text>
                        ) : (
                          <Text
                            key={idx}
                            maxFontSizeMultiplier={composerLayout.maxFontSizeMultiplier}
                            style={{
                              color: theme.colors.text,
                              fontSize: composerLayout.metrics.fontSize,
                              lineHeight: composerLayout.metrics.lineHeight,
                              ...(Platform.OS === 'android' ? { includeFontPadding: false } : undefined),
                            }}
                          >
                            {seg.text}
                          </Text>
                        ),
                      )
                    : null}
                </TextInput>
              </ComposerPasteView>
            </View>

            <View pointerEvents="box-none" style={styles.composerControlsRow}>
              {canUploadAttach ? (
                <Pressable
                  testID="bot.attachButton"
                  accessibilityLabel={translateMobile(language, 'chatAttach')}
                  onPress={() => {
                    if (Platform.OS === 'ios') {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                    }
                    props.onOpenAttachSheet();
                  }}
                  style={[styles.attachBtn, { backgroundColor: theme.colors.quiet }]}
                >
                  <Reicon name="plus" color={theme.colors.textSecondary} size={17} boxSize={22} />
                </Pressable>
              ) : (
                <View style={styles.composerControlSpacer} />
              )}

              <View pointerEvents="box-none" style={styles.composerTrailingControls}>
                <Pressable
                  testID="bot.voiceButton"
                  accessibilityLabel={translateMobile(language, 'chatVoice')}
                  onPress={props.onToggleVoice}
                  style={[
                    styles.attachBtn,
                    { backgroundColor: voiceListening ? theme.colors.selected : 'transparent' },
                  ]}
                >
                  <Reicon
                    name="mic"
                    color={voiceListening ? theme.colors.accent : theme.colors.textSecondary}
                    size={17}
                    boxSize={22}
                  />
                </Pressable>

                {showSteerButton ? (
                  <Pressable
                    testID="bot.steerButton"
                    accessibilityRole="button"
                    accessibilityLabel={translateMobile(language, 'chatSteer')}
                    onLayout={(event) => {
                      const nextWidth = Math.ceil(event.nativeEvent.layout.width);
                      if (nextWidth > 0) {
                        setMeasuredSteerWidth((prev) => (Math.abs(prev - nextWidth) >= 1 ? nextWidth : prev));
                      }
                    }}
                    onPress={props.onSteer}
                    style={({ pressed }) => [
                      styles.steerPill,
                      {
                        backgroundColor: pressed ? theme.colors.selected : theme.colors.surface,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      maxFontSizeMultiplier={1.15}
                      numberOfLines={1}
                      style={[styles.steerPillText, { color: theme.colors.text }]}
                    >
                      {tMobile(language, 'mobile.bots.steer')}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID="bot.sendButton"
                  accessibilityRole="button"
                  accessibilityLabel={
                    primaryMode === 'stop'
                      ? translateMobile(language, 'chatStop')
                      : primaryMode === 'queue'
                        ? translateMobile(language, 'chatQueue')
                        : translateMobile(language, 'chatSend')
                  }
                  onPress={props.onSend}
                  style={[
                    styles.sendCircle,
                    {
                      backgroundColor:
                        primaryMode === 'stop' ? theme.colors.text : canSend ? theme.colors.action : theme.colors.quiet,
                    },
                  ]}
                >
                  <Reicon
                    name={primaryMode === 'stop' ? 'stop' : primaryMode === 'queue' ? 'clock' : 'arrowUp'}
                    color={
                      primaryMode === 'stop'
                        ? theme.colors.background
                        : canSend
                          ? theme.colors.onAction
                          : theme.colors.muted
                    }
                    size={16}
                    boxSize={20}
                  />
                </Pressable>
              </View>
            </View>
          </LiquidGlassSurface>
        </View>
      )}
    </View>
  );
}
