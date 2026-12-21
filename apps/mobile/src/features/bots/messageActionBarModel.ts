import { renderMentionDisplayText, stripMarkdownForSpeech } from '@tidehand/composer-kit';
import { createCardActionDisplayOptions } from '@tidehand/i18n';
import { resolveUserMessagePlainDisplayText } from '@tidehand/remote-protocol';
import type { MobileChatMessage } from './botChatStore';
import { canRegenerateMobileAssistantMessage } from './failedTurnRecovery';
import type { MobileGroupMessage } from '../groups/groupChatStore';

export type BotMessagePrimaryActionId = 'copy' | 'reply' | 'regenerate' | 'edit' | 'share' | 'more';

export type BotMessageOverflowActionId =
  | 'select_text'
  | 'read_aloud'
  | 'inspect_run'
  | 'fork'
  | 'side_question'
  | 'rewind'
  | 'delete';

export interface BotMessageActionsInput {
  message:
    | Pick<
        MobileChatMessage,
        'id' | 'role' | 'kind' | 'text' | 'attachments' | 'location' | 'runId' | 'trigger' | 'outboxEntryId' | 'pending'
      >
    | null
    | undefined;
  canChat: boolean;
  canCreateSession: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  hasBotAndSession: boolean;
}

export interface BotMessageActionsPlan {
  primary: BotMessagePrimaryActionId[];
  overflow: BotMessageOverflowActionId[];
}

export type GroupMessagePrimaryActionId = 'copy' | 'reply' | 'retry' | 'read_aloud' | 'share' | 'select_text';

export interface GroupMessageActionsInput {
  message: Pick<MobileGroupMessage, 'id' | 'sender' | 'text' | 'attachments' | 'runId'> | null | undefined;
  writable: boolean;
}

export interface GroupMessageActionsPlan {
  primary: GroupMessagePrimaryActionId[];
}

/**
 * Formats message text into clean, human-readable text suitable for clipboard copy
 * or OS Share Sheet handoff by resolving structured `@[Label](kind:id)` mention tokens.
 */
export function formatMobileMessageShareText(rawText: string | null | undefined, locale?: string): string {
  if (!rawText) return '';
  return renderMentionDisplayText(
    resolveUserMessagePlainDisplayText({ text: rawText }, createCardActionDisplayOptions(locale)),
  ).trim();
}

/**
 * Computes the desktop-aligned inline bottom action bar and secondary `More` sheet
 * items for a settled 1:1 BOT chat message.
 *
 * Keeps primary inline actions focused (Copy, Reply, Regenerate/Edit, Share, More)
 * and moves secondary/destructive actions exclusively into the overflow sheet with
 * zero duplication between inline controls and the sheet.
 */
export function buildBotMessageActions(input: BotMessageActionsInput): BotMessageActionsPlan {
  const { message, canChat, canCreateSession, allowManageV1, isStreaming, hasBotAndSession } = input;
  if (!message) return { primary: [], overflow: [] };
  if (message.role === 'system' || message.kind === 'compaction' || message.kind === 'delegation_result') {
    return { primary: [], overflow: [] };
  }

  if (message.outboxEntryId || message.pending) {
    return { primary: [], overflow: [] };
  }

  const hasText = formatMobileMessageShareText(message.text).length > 0;
  const hasSpokenText = Boolean(message.text && stripMarkdownForSpeech(message.text).length > 0);
  const hasQuotableContent = Boolean(message.text?.trim() || message.attachments?.length || message.location);
  const primary: BotMessagePrimaryActionId[] = [];
  const overflow: BotMessageOverflowActionId[] = [];

  if (message.role === 'assistant') {
    if (hasText) primary.push('copy');
    if (canChat && hasQuotableContent) primary.push('reply');
    if (canChat && !isStreaming && hasBotAndSession && canRegenerateMobileAssistantMessage(message)) {
      primary.push('regenerate');
    }
    if (hasText) primary.push('share');

    if (hasText) overflow.push('select_text');
    if (hasSpokenText) overflow.push('read_aloud');
    if (message.runId) overflow.push('inspect_run');
    if (canCreateSession && hasBotAndSession) overflow.push('fork');
    if (canChat && allowManageV1 && hasBotAndSession) overflow.push('side_question');
    if (canChat && allowManageV1 && !isStreaming && hasBotAndSession) overflow.push('delete');
  } else if (message.role === 'user') {
    if (hasText || message.location) primary.push('copy');
    if (canChat && hasQuotableContent) primary.push('reply');
    if (canChat && !isStreaming && hasBotAndSession) primary.push('edit');

    if (hasText) overflow.push('select_text');
    if (canChat && allowManageV1 && hasBotAndSession) overflow.push('side_question');
    if (canCreateSession && hasBotAndSession) overflow.push('fork');
    if (canChat && !isStreaming && hasBotAndSession) overflow.push('rewind');
    if (canChat && allowManageV1 && !isStreaming && hasBotAndSession) overflow.push('delete');
  }

  if (overflow.length > 0) {
    primary.push('more');
  }

  return { primary, overflow };
}

/**
 * Computes the desktop-aligned inline bottom action bar for a settled Group Chat message.
 * All supported actions fit directly inline without a secondary overflow sheet.
 */
export function buildGroupMessageActions(input: GroupMessageActionsInput): GroupMessageActionsPlan {
  const { message, writable } = input;
  if (!message || message.sender.kind === 'system') {
    return { primary: [] };
  }

  const hasText = formatMobileMessageShareText(message.text).length > 0;
  const hasSpokenText = Boolean(message.text && stripMarkdownForSpeech(message.text).length > 0);
  const hasQuotableContent = Boolean(message.text?.trim() || message.attachments?.length);
  const primary: GroupMessagePrimaryActionId[] = [];

  if (message.sender.kind === 'bot') {
    if (hasText) primary.push('copy');
    if (writable && hasQuotableContent) primary.push('reply');
    if (writable && message.runId) primary.push('retry');
    if (hasSpokenText) primary.push('read_aloud');
    if (hasText) primary.push('share');
    if (hasText) primary.push('select_text');
  } else if (message.sender.kind === 'user') {
    if (hasText) primary.push('copy');
    if (writable && hasQuotableContent) primary.push('reply');
    if (hasText) primary.push('select_text');
  }

  return { primary };
}

export function isBotOverflowActionDestructive(id: BotMessageOverflowActionId): boolean {
  return id === 'rewind' || id === 'delete';
}
