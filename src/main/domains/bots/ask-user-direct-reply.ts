/**
 * Direct chat reply resolution for pending `ask_user` input cards.
 *
 * Allows a user typing directly in chat (via `conversations.send`, `runs.steerActive`,
 * or 1:1 external IM DM) to answer a pending `ask_user` clarification card cleanly
 * without weakening security/privacy cards (`approval`, `secret_handoff`,
 * `device_location`, `mcp_setup`, `browser_handoff`, etc.) or cross-principal isolation.
 */

import { renderMentionDisplayText } from '@tidehand/composer-kit';
import type { Data, Store } from '../../../shared/host';
import {
  findEligibleAskUserForMessage,
  resolveAskUserByMessageForStore,
  type AskUserDirectReplyResolution,
  type AskUserDirectReplyTarget,
} from '../../runtime/attention';

const MAX_DIRECT_REPLY_CHARS = 16_000;

export interface DirectReplyPayloadCheck {
  rawText?: string;
  hasAttachments?: boolean;
  hasReplyToMessageId?: boolean;
  hasModelOverride?: boolean;
  isRetry?: boolean;
}

/**
 * Plain text messages (including inline `@mentions`) are eligible to answer a pending
 * `ask_user` card. Messages carrying binary attachments, explicit reply quotes, model
 * overrides, retries, or oversized text safely fall back to normal queueing.
 */
export function isEligibleDirectReplyPayload(payload: DirectReplyPayloadCheck): boolean {
  if (payload.isRetry) return false;
  if (payload.hasAttachments) return false;
  if (payload.hasReplyToMessageId) return false;
  if (payload.hasModelOverride) return false;
  const raw = typeof payload.rawText === 'string' ? payload.rawText.trim() : '';
  if (!raw) return false;
  const rendered = renderMentionDisplayText(raw).trim();
  return rendered.length > 0 && rendered.length <= MAX_DIRECT_REPLY_CHARS;
}

export function findPendingAskUserForChatReply(
  store: Store,
  params: {
    botId: string;
    sessionId: string;
    callerPrincipalId: string;
    callerOrigin?: Data;
  },
): AskUserDirectReplyTarget | undefined {
  return findEligibleAskUserForMessage(store, params);
}

export function hasEligiblePendingAskUserForSession(
  store: Store,
  params: {
    botId: string;
    sessionId: string;
    callerPrincipalId: string;
    callerOrigin?: Data;
  },
): boolean {
  return Boolean(findEligibleAskUserForMessage(store, params));
}

export function tryResolvePendingAskUserByMessage(
  store: Store,
  params: {
    botId: string;
    sessionId: string;
    requestId: string;
    messageId: string;
    rawText: string;
    callerPrincipalId: string;
    callerOrigin?: Data;
  },
): AskUserDirectReplyResolution | undefined {
  const renderedText = renderMentionDisplayText(params.rawText).trim();
  if (!renderedText || renderedText.length > MAX_DIRECT_REPLY_CHARS) return undefined;
  return resolveAskUserByMessageForStore(store, {
    botId: params.botId,
    sessionId: params.sessionId,
    callerPrincipalId: params.callerPrincipalId,
    callerOrigin: params.callerOrigin,
    requestId: `direct-reply:${params.botId}:${params.requestId}`,
    messageId: params.messageId,
    renderedText,
    rawText: params.rawText,
  });
}
