import type React from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import type { SlashCommandSpec } from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  formatCardActionSingleLineSummary,
  resolveUserMessageCardActionView,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import {
  AttachSheetGrabber,
  AttachSheetSectionLabel,
  AttachSheetShortcutRow,
  attachSheetSharedStyles,
} from '../composer/ComposerAttachSheetParts';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { LiquidGlassSurface } from '../LiquidGlassSurface';
import { MobileComposerMentionStrip } from '../MobileComposerMentionStrip';
import { MobileMentionPalette } from '../MobileMentionPalette';
import { Reicon } from '../Reicon';
import type { PostSendClearGuard } from '../../features/bots/postSendClearGuard';
import { resolveComposerMentionSegmentColors } from '../../features/composer/composerInputMetrics';
import { useMobileComposerLayout } from '../../features/composer/useMobileComposerLayout';
import type { useMobileComposerKit } from '../../features/composer/useMobileComposerKit';
import {
  renderMobileMentionText,
  type MobileGroupChat,
  type MobileGroupMessage,
} from '../../features/groups/groupChatStore';
import { tMobile, translateMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { groupChatScreenStyles as styles } from './groupChatScreenStyles';

export type GroupChatReplyTarget = MobileGroupMessage & { quotedExcerpt?: string };

export interface GroupChatFloatingComposerProps {
  maxWidth: number | undefined;
  language: MobileLanguage;
  writable: boolean;
  groupChat: MobileGroupChat | undefined;
  draft: string;
  sending: boolean;
  activeRoundId: string | undefined;
  voiceListening: boolean;
  replyTo: GroupChatReplyTarget | null;
  sessionA2uiBlocks?: readonly A2uiSurfaceLookupBlock[];
  showGroupShortcutStrip: boolean;
  inputRef: React.RefObject<TextInput | null>;
  postSendGuard?: PostSendClearGuard;
  composerFocused?: boolean;
  onComposerCardHeightChange?: (height: number) => void;
  composerKit: ReturnType<typeof useMobileComposerKit>;
  onClearReply: () => void;
  onSelectSlashCommand: (cmd: SlashCommandSpec, options?: { preserveDraft?: boolean }) => void;
  onOpenShortcutSheet: () => void;
  onComposerFocusChange: (focused: boolean) => void;
  onToggleVoice: () => void;
  onCancelRound: (roundId: string) => void;
  onSend: () => void;
  quickActionsSlot?: React.ReactNode;
  composerCollarSlot?: React.ReactNode;
}

/**
 * Floating composer body for Multi-BOT Group Chats on Mobile.
 * Matches 1:1 BOT chat ergonomics: single-line capsule (`+`, wide input, voice, send) that
 * seamlessly expands into a full-width two-row stacked card for multiline drafts without
 * unmounting `<TextInput>`, focused `/` and `@` shortcut strip, and palette `@ | /` switching.
 */
export function GroupChatFloatingComposer(props: GroupChatFloatingComposerProps) {
  const { theme } = useMobileTheme();
  const {
    maxWidth,
    language,
    writable,
    groupChat,
    draft,
    sending,
    activeRoundId,
    voiceListening,
    replyTo,
    showGroupShortcutStrip,
    inputRef,
    postSendGuard,
    composerFocused = false,
    composerKit,
  } = props;

  const composerLayout = useMobileComposerLayout({
    draft,
    baseFontSize: theme.typography.base,
    hasLeadingButton: true,
    hasVoiceButton: true,
    maxWidth,
    composerFocused,
    onCardHeightChange: props.onComposerCardHeightChange,
  });

  return (
    <View style={{ width: '100%', maxWidth, gap: 8 }}>
      {props.quickActionsSlot ?? null}
      {props.composerCollarSlot ?? null}
      {composerKit.trigger && writable ? (
        <MobileMentionPalette
          mode={composerKit.trigger.mode}
          isGroupChat
          hasWorkspace={composerKit.hasWorkspace}
          language={language}
          category={composerKit.category}
          onCategoryChange={composerKit.setCategory}
          drillDir={composerKit.drillDir}
          onStepBackDir={composerKit.stepBackDir}
          onDrillDir={composerKit.setDrillDir}
          mentionItems={composerKit.mentionItems}
          slashItems={composerKit.slashItems}
          loading={composerKit.loading}
          onSelectMention={composerKit.selectMention}
          onSelectSlash={(cmd) => props.onSelectSlashCommand(cmd, { preserveDraft: composerKit.syntheticSlashOpen })}
          onSwitchMode={(mode) => {
            const res = composerKit.switchPaletteMode(mode);
            if (res.opened && !res.synthetic) inputRef.current?.focus();
          }}
          onDismiss={composerKit.dismissPalette}
        />
      ) : null}

      {composerKit.trayContextRefs.length > 0 && writable ? (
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
                {ctx.label}
              </Text>
              <Pressable onPress={() => composerKit.removeTrayRef(ctx.kind, ctx.id)} hitSlop={6}>
                <Reicon name="x" color={theme.colors.muted} size={12} boxSize={14} />
              </Pressable>
            </View>
          ))}
        </ScrollView>
      ) : null}

      {replyTo ? (
        <View
          style={[
            styles.noticePill,
            {
              backgroundColor: theme.colors.surface,
              borderColor: theme.colors.border,
              flexDirection: 'row',
              alignItems: 'center',
              gap: 8,
            },
          ]}
        >
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, flex: 1 }} numberOfLines={1}>
            {replyTo.quotedExcerpt
              ? `${tMobile(language, 'mobile.bots.quotingExcerpt')}${replyTo.quotedExcerpt}`
              : `${tMobile(language, 'mobile.bots.replyingTo', { displayName: replyTo.sender.displayName })}${(() => {
                  const cardOpts = {
                    ...createCardActionDisplayOptions(language),
                    surfaceBlocks: props.sessionA2uiBlocks,
                  };
                  const cardMeta =
                    replyTo.sender.kind === 'user' ? resolveUserMessageCardActionView(replyTo, cardOpts) : null;
                  return cardMeta
                    ? formatCardActionSingleLineSummary(cardMeta, { ...cardOpts, includeCardTitle: true })
                    : renderMobileMentionText(replyTo.text);
                })()}`}
          </Text>
          <Pressable onPress={props.onClearReply} hitSlop={6}>
            <Reicon name="x" color={theme.colors.muted} size={13} boxSize={16} />
          </Pressable>
        </View>
      ) : null}

      {writable && composerKit.trackedMentions.length > 0 ? (
        <MobileComposerMentionStrip mentions={composerKit.trackedMentions} />
      ) : null}

      {showGroupShortcutStrip ? (
        <View style={styles.composerShortcutRow} testID="group.composerShortcutStrip">
          <Pressable
            testID="group.slashButton"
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
                backgroundColor: composerKit.trigger?.mode === 'slash' ? theme.colors.accentWash : theme.colors.surface,
                borderColor: composerKit.trigger?.mode === 'slash' ? theme.colors.accent : theme.colors.border,
              },
            ]}
          >
            <Text
              allowFontScaling={false}
              style={[
                styles.composerSigilText,
                { color: composerKit.trigger?.mode === 'slash' ? theme.colors.accent : theme.colors.textSecondary },
              ]}
            >
              /
            </Text>
          </Pressable>
          <Pressable
            testID="group.mentionButton"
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
                { color: composerKit.trigger?.mode === 'mention' ? theme.colors.accent : theme.colors.textSecondary },
              ]}
            >
              @
            </Text>
          </Pressable>
        </View>
      ) : null}

      {!writable ? (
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
            {groupChat?.archived
              ? tMobile(language, 'mobile.bots.thisGroupChatIsArchived')
              : tMobile(language, 'mobile.bots.readOnlyAccess')}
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
              <TextInput
                ref={inputRef}
                value={composerKit.trackedMentions.length === 0 ? draft : undefined}
                style={[styles.input, composerLayout.metrics, { color: theme.colors.text }]}
                onFocus={() => {
                  postSendGuard?.disarm();
                  props.onComposerFocusChange(true);
                }}
                onBlur={() => props.onComposerFocusChange(false)}
                onChangeText={(nextText) => {
                  if (Platform.OS === 'ios' && postSendGuard?.shouldSuppressChange(nextText)) {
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
                multiline
                scrollEnabled={composerLayout.scrollEnabled}
                returnKeyType="default"
                submitBehavior="newline"
                maxFontSizeMultiplier={composerLayout.maxFontSizeMultiplier}
                textBreakStrategy={Platform.OS === 'android' ? 'simple' : undefined}
                placeholder={
                  voiceListening
                    ? translateMobile(language, 'chatVoiceListening')
                    : tMobile(language, 'common.composer.placeholder.mobileGroup')
                }
                placeholderTextColor={voiceListening ? theme.colors.accent : theme.colors.muted}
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
            </View>

            <View pointerEvents="box-none" style={styles.composerControlsRow}>
              <Pressable
                testID="group.addButton"
                onPress={() => {
                  if (Platform.OS === 'ios') {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
                  }
                  props.onOpenShortcutSheet();
                }}
                accessibilityLabel={tMobile(language, 'common.composer.mention.title')}
                style={[styles.iconBtn, { backgroundColor: theme.colors.quiet }]}
              >
                <Reicon name="plus" color={theme.colors.textSecondary} size={17} boxSize={22} />
              </Pressable>

              <View pointerEvents="box-none" style={styles.composerTrailingControls}>
                <Pressable
                  onPress={props.onToggleVoice}
                  style={[styles.iconBtn, { backgroundColor: voiceListening ? theme.colors.selected : 'transparent' }]}
                >
                  <Reicon
                    name="mic"
                    color={voiceListening ? theme.colors.accent : theme.colors.textSecondary}
                    size={17}
                    boxSize={22}
                  />
                </Pressable>

                {!draft.trim() && composerKit.trayContextRefs.length === 0 && activeRoundId ? (
                  <Pressable
                    onPress={() => props.onCancelRound(activeRoundId)}
                    style={[styles.sendCircle, { backgroundColor: theme.colors.text }]}
                  >
                    <Reicon name="stop" color={theme.colors.background} size={15} boxSize={20} />
                  </Pressable>
                ) : (
                  <Pressable
                    onPress={props.onSend}
                    disabled={sending || (!draft.trim() && composerKit.trayContextRefs.length === 0)}
                    style={[
                      styles.sendCircle,
                      {
                        backgroundColor:
                          draft.trim() || composerKit.trayContextRefs.length > 0
                            ? theme.colors.action
                            : theme.colors.quiet,
                      },
                    ]}
                  >
                    <Reicon
                      name="arrowUp"
                      color={
                        draft.trim() || composerKit.trayContextRefs.length > 0
                          ? theme.colors.onAction
                          : theme.colors.muted
                      }
                      size={16}
                      boxSize={20}
                    />
                  </Pressable>
                )}
              </View>
            </View>
          </LiquidGlassSurface>
        </View>
      )}
    </View>
  );
}

/** Bottom fallback sheet for unfocused Group Chat `+` button. */
export function GroupComposerShortcutSheet(props: {
  visible: boolean;
  language: MobileLanguage;
  onClose: () => void;
  onDismiss?: () => void;
  onTriggerMention: () => void;
  onTriggerSlash: () => void;
  onNewConversation?: () => void;
}) {
  const { theme } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxWidth={460}
      maxHeightRatio={0.5}
    >
      <ScrollView
        style={{ flexShrink: 1 }}
        contentContainerStyle={attachSheetSharedStyles.sheetBody}
        nestedScrollEnabled
        bounces={false}
      >
        <AttachSheetGrabber />
        <AttachSheetSectionLabel label={tMobile(props.language, 'mobile.bots.attachSectionQuickInput')} />
        <AttachSheetShortcutRow
          testID="group.shortcutSheet.mention"
          sigil="@"
          label={tMobile(props.language, 'common.composer.mention.title')}
          onPress={() => {
            props.onClose();
            props.onTriggerMention();
          }}
        />
        <AttachSheetShortcutRow
          testID="group.shortcutSheet.slash"
          sigil="/"
          label={tMobile(props.language, 'common.composer.slash.title')}
          showTopDivider
          onPress={() => {
            props.onClose();
            props.onTriggerSlash();
          }}
        />
        {props.onNewConversation ? (
          <Pressable
            testID="group.shortcutSheet.newConversation"
            accessibilityRole="button"
            accessibilityLabel={tMobile(props.language, 'common.session.newConversation')}
            onPress={() => {
              props.onClose();
              props.onNewConversation?.();
            }}
            style={({ pressed }) => [
              {
                flexDirection: 'row',
                alignItems: 'center',
                gap: 12,
                paddingVertical: 11,
                paddingHorizontal: 4,
                borderTopWidth: 0.5,
                borderTopColor: theme.colors.border,
                backgroundColor: pressed ? theme.colors.selected : 'transparent',
              },
            ]}
          >
            <View style={attachSheetSharedStyles.leadingSlot}>
              <Reicon name="squarePen" color={theme.colors.textSecondary} size={16} boxSize={22} />
            </View>
            <Text style={{ flex: 1, fontSize: 15, fontWeight: '500', color: theme.colors.text }} numberOfLines={1}>
              {tMobile(props.language, 'common.session.newConversation')}
            </Text>
            <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={16} />
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
