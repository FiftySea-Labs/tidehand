import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { getCachedAttachmentThumbnailUri, isImageAttachment } from '../../components/ChatAttachmentGallery';
import { KeyboardAwareBottomSheet } from '../../components/KeyboardAwareBottomSheet';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { renderMobileMentionText } from '../groups/groupChatStore';
import type { MobileChatMessage } from './botChatStore';
import { canRegenerateMobileAssistantMessage } from './failedTurnRecovery';
import { botChatScreenStyles as styles } from './botChatScreenStyles';

export interface BotMessageActionSheetProps {
  visible: boolean;
  message: MobileChatMessage | null;
  language: MobileLanguage;
  activeHostId?: string;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  hasBotAndSession: boolean;
  onClose: () => void;
  onDismiss: () => void;
  onCopied: () => void;
  onQuoteReply: (payload: { id: string; text: string; imageUri?: string; imageName?: string }) => void;
  onEditResend: (msg: MobileChatMessage) => void;
  onRegenerate: (messageId: string, runId: string) => void;
  onInspectRun: (runId: string) => void;
  onForkHere: (messageId: string) => void;
  onAskSideQuestion: (msg: MobileChatMessage) => void;
  onRewind: (messageId: string) => void;
  onDeleteMessage: (messageId: string) => void;
}

export function BotMessageActionSheet(props: BotMessageActionSheetProps) {
  const { theme } = useMobileTheme();
  const menuMsg = props.message;
  const isOutboxMessage = Boolean(menuMsg?.outboxEntryId);
  const rowBorderStyle = { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border };

  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxWidth={460}
      maxHeightRatio={0.78}
    >
      <ScrollView style={{ flexShrink: 1 }} nestedScrollEnabled>
        <Pressable
          onPress={async () => {
            if (menuMsg?.text) {
              await Clipboard.setStringAsync(renderMobileMentionText(menuMsg.text)).catch(() => {
                // Best-effort clipboard copy
              });
              props.onCopied();
            }
            props.onClose();
          }}
          style={styles.sheetRow}
        >
          <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
            {tMobile(props.language, 'mobile.bots.copyText')}
          </Text>
        </Pressable>

        {!isOutboxMessage && props.canChat && (menuMsg?.text || menuMsg?.attachments?.length) ? (
          <Pressable
            onPress={() => {
              const firstImg = menuMsg.attachments?.find((a) => isImageAttachment(a));
              const cachedImgUri = firstImg
                ? (firstImg.localUri ?? getCachedAttachmentThumbnailUri(firstImg.id, props.activeHostId))
                : undefined;
              props.onQuoteReply({
                id: menuMsg.id,
                text: menuMsg.text,
                ...(cachedImgUri ? { imageUri: cachedImgUri } : {}),
                ...(firstImg ? { imageName: firstImg.name } : {}),
              });
            }}
            style={[styles.sheetRow, rowBorderStyle]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.quoteReply')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage && props.canChat && menuMsg?.role === 'user' && props.hasBotAndSession ? (
          <Pressable onPress={() => props.onEditResend(menuMsg)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.editResend')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage &&
        props.canChat &&
        !props.isStreaming &&
        canRegenerateMobileAssistantMessage(menuMsg) &&
        props.hasBotAndSession ? (
          <Pressable
            onPress={() => props.onRegenerate(menuMsg!.id, menuMsg!.runId!)}
            style={[styles.sheetRow, rowBorderStyle]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.regenerate')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage && menuMsg?.role === 'assistant' && menuMsg.runId ? (
          <Pressable onPress={() => props.onInspectRun(menuMsg.runId!)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.inspectReasoningToolSteps')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage && props.canCreateSession && menuMsg && props.hasBotAndSession ? (
          <Pressable onPress={() => props.onForkHere(menuMsg.id)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.forkConversationHere')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage && props.canChat && props.allowManageV1 && menuMsg && props.hasBotAndSession ? (
          <Pressable onPress={() => props.onAskSideQuestion(menuMsg)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.askSideQuestion')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage &&
        props.canChat &&
        !props.isStreaming &&
        menuMsg?.role === 'user' &&
        props.hasBotAndSession ? (
          <Pressable onPress={() => props.onRewind(menuMsg.id)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.rewindToThisMessage')}
            </Text>
          </Pressable>
        ) : null}

        {!isOutboxMessage &&
        props.canChat &&
        props.allowManageV1 &&
        !props.isStreaming &&
        menuMsg &&
        props.hasBotAndSession ? (
          <Pressable onPress={() => props.onDeleteMessage(menuMsg.id)} style={[styles.sheetRow, rowBorderStyle]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 15, fontWeight: '500' }}>
              {tMobile(props.language, 'mobile.bots.deleteMessage')}
            </Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </KeyboardAwareBottomSheet>
  );
}
