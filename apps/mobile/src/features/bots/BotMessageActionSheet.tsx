import { useEffect } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { Reicon, type ReiconName } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import type { MobileChatMessage } from './botChatStore';
import {
  buildBotMessageActions,
  isBotOverflowActionDestructive,
  type BotMessageOverflowActionId,
} from './messageActionBarModel';

export interface BotMessageActionSheetProps {
  visible: boolean;
  message: MobileChatMessage | null;
  language: MobileLanguage;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  hasBotAndSession: boolean;
  speakingMessageId?: string | null;
  onClose: () => void;
  onDismiss: () => void;
  onSelectText?: (msg: MobileChatMessage) => void;
  onReadAloud?: (msg: MobileChatMessage) => void;
  onInspectRun: (runId: string) => void;
  onForkHere: (messageId: string) => void;
  onAskSideQuestion: (msg: MobileChatMessage) => void;
  onRewind: (messageId: string) => void;
  onDeleteMessage: (messageId: string) => void;
}

/**
 * Secondary `More ⋯` action sheet for 1:1 BOT messages.
 * Primary actions (Copy, Quote reply, Regenerate/Edit, Share) live directly in
 * `MessageActionBar` at the bottom of each message; this sheet renders only the
 * remaining secondary & destructive actions derived from `buildBotMessageActions`.
 */
export function BotMessageActionSheet(props: BotMessageActionSheetProps) {
  const { theme } = useMobileTheme();
  const menuMsg = props.message;
  const { overflow } = buildBotMessageActions({
    message: menuMsg,
    canChat: props.canChat,
    canCreateSession: props.canCreateSession,
    allowManageV1: props.allowManageV1,
    isStreaming: props.isStreaming,
    hasBotAndSession: props.hasBotAndSession,
  });

  // Sync parent state when overflow actions drop to 0 while open so `anyModalOpen` never locks up.
  const onClose = props.onClose;
  useEffect(() => {
    if (props.visible && overflow.length === 0) {
      onClose();
    }
  }, [onClose, overflow.length, props.visible]);

  const regularItems = overflow.filter((id) => !isBotOverflowActionDestructive(id));
  const destructiveItems = overflow.filter((id) => isBotOverflowActionDestructive(id));

  const renderItem = (id: BotMessageOverflowActionId, index: number, destructive: boolean) => {
    if (!menuMsg) return null;

    let icon: ReiconName;
    let label: string;
    let onPress: () => void;
    const isSpeakingThis =
      id === 'read_aloud' && Boolean(props.speakingMessageId && props.speakingMessageId === menuMsg.id);

    switch (id) {
      case 'select_text':
        icon = 'textCursor';
        label = tMobile(props.language, 'mobile.bots.selectText');
        onPress = () => props.onSelectText?.(menuMsg);
        break;
      case 'read_aloud':
        icon = isSpeakingThis ? 'stop' : 'volume';
        label = tMobile(props.language, isSpeakingThis ? 'mobile.bots.stopReading' : 'mobile.bots.readAloud');
        onPress = () => props.onReadAloud?.(menuMsg);
        break;
      case 'inspect_run':
        icon = 'activity';
        label = tMobile(props.language, 'mobile.bots.inspectReasoningToolSteps');
        onPress = () => {
          if (menuMsg.runId) props.onInspectRun(menuMsg.runId);
        };
        break;
      case 'fork':
        icon = 'fork';
        label = tMobile(props.language, 'mobile.bots.forkConversationHere');
        onPress = () => props.onForkHere(menuMsg.id);
        break;
      case 'side_question':
        icon = 'messageSquare';
        label = tMobile(props.language, 'mobile.bots.askSideQuestion');
        onPress = () => props.onAskSideQuestion(menuMsg);
        break;
      case 'rewind':
        icon = 'undo';
        label = tMobile(props.language, 'mobile.bots.rewindToThisMessage');
        onPress = () => props.onRewind(menuMsg.id);
        break;
      case 'delete':
        icon = 'trash';
        label = tMobile(props.language, 'mobile.bots.deleteMessage');
        onPress = () => props.onDeleteMessage(menuMsg.id);
        break;
    }

    const fgColor = destructive ? theme.colors.dangerFg : isSpeakingThis ? theme.colors.accent : theme.colors.text;
    const iconColor = destructive
      ? theme.colors.dangerFg
      : isSpeakingThis
        ? theme.colors.accent
        : theme.colors.textSecondary;

    return (
      <Pressable
        key={id}
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID={`botMessageMore.${id}`}
        style={({ pressed }) => [
          localStyles.row,
          index > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border } : undefined,
          pressed ? { backgroundColor: theme.colors.quiet } : undefined,
        ]}
      >
        <Reicon name={icon} color={iconColor} size={16} boxSize={20} />
        <Text style={[localStyles.rowText, { color: fgColor }]}>{label}</Text>
      </Pressable>
    );
  };

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible && overflow.length > 0}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxWidth={460}
      maxHeightRatio={0.72}
    >
      <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
        {regularItems.map((id, idx) => renderItem(id, idx, false))}
        {regularItems.length > 0 && destructiveItems.length > 0 ? (
          <View style={[localStyles.sectionDivider, { backgroundColor: theme.colors.border }]} />
        ) : null}
        {destructiveItems.map((id, idx) => renderItem(id, idx, true))}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}

const localStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 8,
    paddingVertical: 14,
    borderRadius: 10,
  },
  rowText: {
    fontSize: 15,
    fontWeight: '500',
    flex: 1,
  },
  sectionDivider: {
    height: StyleSheet.hairlineWidth,
    marginVertical: 6,
  },
});
