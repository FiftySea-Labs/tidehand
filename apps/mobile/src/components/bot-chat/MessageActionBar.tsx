import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Platform, Pressable, Share, StyleSheet, View } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { formatMobileMessageShareText } from '../../features/bots/messageActionBarModel';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon, type ReiconName } from '../Reicon';

export type MessageActionBarActionKind =
  | 'copy'
  | 'reply'
  | 'regenerate'
  | 'retry'
  | 'edit'
  | 'read_aloud'
  | 'share'
  | 'select_text'
  | 'more';

export interface MessageActionBarProps {
  /** Ordered list of inline action identifiers to display. */
  actions: readonly MessageActionBarActionKind[];
  /** Visual alignment: left for assistant/BOT replies, right for user prompts. */
  align: 'left' | 'right';
  /** Raw message text used by `copy` and `share` actions. */
  rawText: string;
  /** Optional display title passed to the OS share sheet (e.g. BOT name). */
  shareTitle?: string;
  language: MobileLanguage;
  /** Whether this message is currently being read aloud by Mobile TTS. */
  isSpeaking?: boolean;
  /** Optional stable prefix for E2E testIDs (e.g. `msg-action-${msg.id}`). */
  testIDPrefix?: string;
  onCopied?: () => void;
  /** Optional custom share handler (e.g. two-choice text / long-image sheet); falls back to OS Share.share. */
  onShare?: () => void;
  onShareError?: () => void;
  onReply?: () => void;
  onRegenerate?: () => void;
  onRetry?: () => void;
  onEdit?: () => void;
  onReadAloud?: () => void;
  onSelectText?: () => void;
  onMore?: () => void;
}

const COPY_FEEDBACK_MS = 1_500;

/**
 * Quiet, borderless bottom action bar rendered at the end of settled chat messages
 * across 1:1 BOT chats and Group chats. Mirrors TideHand Desktop's scannable icon row
 * with generous touch targets and optical edge alignment.
 */
export const MessageActionBar = React.memo(function MessageActionBar(props: MessageActionBarProps) {
  const { theme } = useMobileTheme();
  const { actions, align, rawText, shareTitle, language, testIDPrefix } = props;
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const sharingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    const clean = formatMobileMessageShareText(rawText, language);
    if (!clean) return;
    try {
      await Clipboard.setStringAsync(clean);
      if (!mountedRef.current) return;
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {
          // Best-effort haptic feedback.
        });
      }
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopied(false);
        }
      }, COPY_FEEDBACK_MS);
      props.onCopied?.();
    } catch {
      // Best-effort clipboard write; leave icon in default state on failure.
    }
  }, [language, props.onCopied, rawText]);

  const handleShare = useCallback(async () => {
    if (Platform.OS === 'ios') {
      void Haptics.selectionAsync().catch(() => {
        // Best-effort haptic feedback.
      });
    }
    if (props.onShare) {
      props.onShare();
      return;
    }
    if (sharingRef.current) return;
    const clean = formatMobileMessageShareText(rawText, language);
    if (!clean) return;
    sharingRef.current = true;
    try {
      await Share.share(shareTitle ? { message: clean, title: shareTitle } : { message: clean });
    } catch {
      if (mountedRef.current) {
        props.onShareError?.();
      }
    } finally {
      sharingRef.current = false;
    }
  }, [language, props.onShare, props.onShareError, rawText, shareTitle]);

  const handleActionPress = useCallback(
    (action: MessageActionBarActionKind) => {
      if (action === 'copy') {
        void handleCopy();
        return;
      }
      if (action === 'share') {
        void handleShare();
        return;
      }
      if (Platform.OS === 'ios') {
        void Haptics.selectionAsync().catch(() => {});
      }
      if (action === 'reply') props.onReply?.();
      else if (action === 'regenerate') props.onRegenerate?.();
      else if (action === 'retry') props.onRetry?.();
      else if (action === 'edit') props.onEdit?.();
      else if (action === 'read_aloud') props.onReadAloud?.();
      else if (action === 'select_text') props.onSelectText?.();
      else if (action === 'more') props.onMore?.();
    },
    [
      handleCopy,
      handleShare,
      props.onEdit,
      props.onMore,
      props.onReadAloud,
      props.onRegenerate,
      props.onReply,
      props.onRetry,
      props.onSelectText,
    ],
  );

  if (actions.length === 0) return null;

  return (
    <View
      style={[styles.bar, align === 'right' ? styles.alignRight : styles.alignLeft]}
      testID={testIDPrefix ? `${testIDPrefix}.bar` : undefined}
    >
      {actions.map((action) => {
        let iconName: ReiconName;
        let label: string;
        let iconColor = theme.colors.muted;

        switch (action) {
          case 'copy':
            iconName = copied ? 'check' : 'copy';
            iconColor = copied ? theme.colors.successFg : theme.colors.muted;
            label = copied ? tMobile(language, 'common.action.copied') : tMobile(language, 'common.action.copy');
            break;
          case 'reply':
            iconName = 'reply';
            label = tMobile(language, 'mobile.bots.quoteReply');
            break;
          case 'regenerate':
            iconName = 'refresh';
            label = tMobile(language, 'mobile.bots.regenerate');
            break;
          case 'retry':
            iconName = 'refresh';
            label = tMobile(language, 'mobile.bots.retryThisBotReply');
            break;
          case 'edit':
            iconName = 'edit';
            label = tMobile(language, 'mobile.bots.editResend');
            break;
          case 'read_aloud':
            iconName = props.isSpeaking ? 'stop' : 'volume';
            iconColor = props.isSpeaking ? theme.colors.accent : theme.colors.muted;
            label = tMobile(language, props.isSpeaking ? 'mobile.bots.stopReading' : 'mobile.bots.readAloud');
            break;
          case 'share':
            iconName = 'share';
            label = tMobile(language, 'common.action.share');
            break;
          case 'select_text':
            iconName = 'textCursor';
            label = tMobile(language, 'mobile.bots.selectText');
            break;
          case 'more':
            iconName = 'moreHorizontal';
            label = tMobile(language, 'common.action.moreActions');
            break;
        }

        return (
          <Pressable
            key={action}
            onPress={() => handleActionPress(action)}
            hitSlop={4}
            accessibilityRole="button"
            accessibilityLabel={label}
            testID={testIDPrefix ? `${testIDPrefix}.${action}` : undefined}
            style={({ pressed }) => [
              styles.btn,
              pressed ? { backgroundColor: theme.colors.quiet, opacity: 0.72 } : undefined,
            ]}
          >
            <Reicon name={iconName} color={iconColor} size={15} boxSize={18} />
          </Pressable>
        );
      })}
    </View>
  );
});

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
  },
  alignLeft: {
    justifyContent: 'flex-start',
    marginTop: 2,
    marginLeft: -8,
  },
  alignRight: {
    justifyContent: 'flex-end',
    marginTop: 2,
    marginRight: -6,
  },
  btn: {
    width: 34,
    height: 34,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
