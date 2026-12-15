import type { ShareCardThemeColors } from '@tidehand/composer-kit';
import { createCardActionDisplayOptions, formatLocalizedSystemNotice, type SystemNoticePayload } from '@tidehand/i18n';
import { collectA2uiBlocksFromMessages, resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import type { MobileChatAttachment, MobileChatMessage } from './botChatStore';
import type { MobileGroupMessage } from '../groups/groupChatStore';

export interface MobileShareableMessage {
  id: string;
  role: 'user' | 'assistant';
  senderName: string;
  text: string;
  createdAt?: number;
  attachments?: readonly MobileChatAttachment[];
  shareTitle?: string;
}

export interface MobileShareSelectionState {
  active: boolean;
  selectedIds: ReadonlySet<string>;
  onToggle: (messageId: string) => void;
}

export interface MobileShareChoiceTarget {
  id: string;
  text: string;
  shareTitle?: string;
}

/**
 * Returns whether a 1:1 BOT transcript message can be included in long-image sharing.
 * Excludes system notices, compaction dividers, delegation summaries, and unsent outbox rows.
 */
export function isMobileBotMessageShareable(msg: MobileChatMessage): boolean {
  if (msg.role !== 'user' && msg.role !== 'assistant') return false;
  if (msg.pending || msg.outboxEntryId || msg.outboxStatus) return false;
  if (msg.kind === 'compaction' || msg.kind === 'delegation_result') return false;
  return msg.text.trim().length > 0 || Boolean(msg.attachments?.length);
}

/**
 * Returns whether a Group Chat message can be included in long-image sharing.
 */
export function isMobileGroupMessageShareable(msg: MobileGroupMessage): boolean {
  if (msg.sender.kind !== 'user' && msg.sender.kind !== 'bot') return false;
  return msg.text.trim().length > 0 || Boolean(msg.attachments?.length);
}

/**
 * Projects 1:1 BOT messages into normalized shareable records for the shared renderer.
 */
export function projectMobileBotShareMessages(
  messages: readonly MobileChatMessage[],
  options: { botName: string; userLabel: string; language: MobileLanguage },
): MobileShareableMessage[] {
  const surfaceBlocks = collectA2uiBlocksFromMessages(messages);
  const cardDisplayOpts = { ...createCardActionDisplayOptions(options.language), surfaceBlocks };
  const out: MobileShareableMessage[] = [];
  for (const msg of messages) {
    if (!isMobileBotMessageShareable(msg)) continue;
    const text =
      msg.role === 'assistant'
        ? formatLocalizedSystemNotice(
            msg.text,
            (msg as { systemNotice?: SystemNoticePayload }).systemNotice,
            options.language,
          )
        : resolveUserMessagePlainDisplayText(msg, cardDisplayOpts);
    out.push({
      id: msg.id,
      role: msg.role === 'user' ? 'user' : 'assistant',
      senderName: msg.role === 'user' ? options.userLabel : options.botName,
      text,
      createdAt: msg.createdAt,
      attachments: msg.attachments,
      shareTitle: options.botName,
    });
  }
  return out;
}

/**
 * Projects Group Chat messages into normalized shareable records for the shared renderer.
 */
export function projectMobileGroupShareMessages(
  messages: readonly MobileGroupMessage[],
  options: { userLabel: string; groupName?: string; language?: MobileLanguage },
): MobileShareableMessage[] {
  const surfaceBlocks = collectA2uiBlocksFromMessages(messages);
  const cardDisplayOpts = { ...createCardActionDisplayOptions(options.language), surfaceBlocks };
  const out: MobileShareableMessage[] = [];
  for (const msg of messages) {
    if (!isMobileGroupMessageShareable(msg)) continue;
    const isUser = msg.sender.kind === 'user';
    out.push({
      id: msg.id,
      role: isUser ? 'user' : 'assistant',
      senderName: isUser ? options.userLabel : msg.sender.displayName,
      text: isUser ? resolveUserMessagePlainDisplayText(msg, cardDisplayOpts) : msg.text,
      createdAt: msg.createdAt,
      attachments: msg.attachments,
      shareTitle: isUser ? options.groupName : msg.sender.displayName,
    });
  }
  return out;
}

/**
 * Toggles a single message ID in the selection list while preserving order.
 */
export function toggleShareSelectionId(current: readonly string[], id: string): string[] {
  if (current.includes(id)) {
    return current.filter((item) => item !== id);
  }
  return [...current, id];
}

/**
 * Toggles between selecting all shareable messages and clearing the selection.
 */
export function toggleShareSelectAll(current: readonly string[], allIds: readonly string[]): string[] {
  if (allIds.length === 0) return [];
  const currentSet = new Set(current);
  const allSelected = allIds.every((id) => currentSet.has(id));
  return allSelected ? [] : [...allIds];
}

/**
 * Maps active Mobile theme tokens directly into the shared long-image card palette
 * so exported PNGs reflect the user's current Stone/Paper/Slate/Sage/High-Contrast theme.
 */
export function mapMobileThemeToShareColors(theme: MobileTheme): ShareCardThemeColors {
  return {
    background: theme.colors.surface,
    surfaceL2: theme.colors.surfaceL2,
    userBubbleBg: theme.colors.selected,
    userBubbleBorder: theme.colors.border,
    border: theme.colors.border,
    text: theme.colors.text,
    textSecondary: theme.colors.textSecondary,
    muted: theme.colors.muted,
    accent: theme.colors.accent,
    codeBg: theme.colors.codeBg,
    codeText: theme.colors.codeText,
    isDark: theme.scheme === 'dark',
  };
}
