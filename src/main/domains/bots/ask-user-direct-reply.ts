/**
 * Direct chat reply resolution for pending `ask_user` input cards.
 *
 * Allows a user typing directly in chat (via `conversations.send`, `runs.steerActive`,
 * or 1:1 external IM DM) to answer a pending `ask_user` clarification card cleanly
 * without weakening security/privacy cards (`approval`, `secret_handoff`,
 * `device_location`, `mcp_setup`, `browser_handoff`, etc.) or cross-principal isolation.
 */

import { parseMentionTokens, renderMentionDisplayText, type StructuredContextRef } from '@tidehand/composer-kit';
import type { MobileLocationSnapshot } from '@tidehand/remote-protocol';
import type { Data, Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  findEligibleAskUserForMessage,
  resolveAskUserByMessageForStore,
  type AskUserDirectReplyResolution,
  type AskUserDirectReplyTarget,
} from '../../runtime/attention';
import { formatLocationDirectReplyAnnotation } from '../device-location-tool';
import type { ConversationRequest } from './types';

const MAX_DIRECT_REPLY_CHARS = 16_000;

export interface DirectReplyPayloadCheck {
  rawText?: string;
  hasAttachments?: boolean;
  hasReplyToMessageId?: boolean;
  hasModelOverride?: boolean;
  hasCardAction?: boolean;
  isRetry?: boolean;
  contextRefs?: readonly StructuredContextRef[];
  attachedLocation?: MobileLocationSnapshot;
}

/**
 * Returns true when `contextRefs` includes any structured reference (such as a `/skill`
 * invocation or tray context ref) not already represented as an inline mention token in `rawText`.
 */
export function hasNonInlineContextRefs(
  rawText: string | undefined,
  contextRefs?: readonly StructuredContextRef[],
): boolean {
  if (!contextRefs || contextRefs.length === 0) return false;
  const inlineKeys = new Set(
    parseMentionTokens(typeof rawText === 'string' ? rawText : '').map((token) => `${token.kind}:${token.id}`),
  );
  return contextRefs.some((ref) => !inlineKeys.has(`${ref.kind}:${ref.id}`));
}

/**
 * Plain text messages (including inline `@mentions`) are eligible to answer a pending
 * `ask_user` card. Messages carrying binary attachments, non-inline/tray context refs
 * (e.g. `/skill`), explicit reply quotes, model overrides, retries, or oversized text
 * safely fall back to normal queueing.
 */
export function isEligibleDirectReplyPayload(payload: DirectReplyPayloadCheck): boolean {
  if (payload.isRetry) return false;
  if (payload.hasAttachments) return false;
  if (payload.hasReplyToMessageId) return false;
  if (payload.hasModelOverride) return false;
  if (payload.hasCardAction) return false;
  if (hasNonInlineContextRefs(payload.rawText, payload.contextRefs)) return false;
  const raw = typeof payload.rawText === 'string' ? payload.rawText.trim() : '';
  if (!raw) {
    return Boolean(payload.attachedLocation);
  }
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
    attachedLocation?: MobileLocationSnapshot;
    callerPrincipalId: string;
    callerOrigin?: Data;
  },
): AskUserDirectReplyResolution | undefined {
  const baseText = renderMentionDisplayText(params.rawText).trim();
  const locationAnnotation = params.attachedLocation
    ? formatLocationDirectReplyAnnotation(params.attachedLocation)
    : '';
  const renderedText = [baseText, locationAnnotation].filter(Boolean).join('\n\n').trim();
  if (!renderedText || renderedText.length > MAX_DIRECT_REPLY_CHARS) return undefined;
  return resolveAskUserByMessageForStore(store, {
    botId: params.botId,
    sessionId: params.sessionId,
    callerPrincipalId: params.callerPrincipalId,
    callerOrigin: params.callerOrigin,
    requestId: `direct-reply:${params.botId}:${params.requestId}`,
    messageId: params.messageId,
    renderedText,
    rawText: params.rawText || locationAnnotation,
  });
}

export function tryHandleDirectReplyInSend(
  store: Store,
  params: DirectReplyPayloadCheck & {
    requestedSession?: string;
    botId: string;
    sessionId: string;
    requestKey: string;
    fingerprint: string;
    messageText: string;
    callerPrincipalId: string;
    callerOrigin?: Data;
    makeMessageId: () => string;
    persistUserMessage: (messageId: string, runId: string, answeredAttentionId: string) => void;
  },
): { sessionId: string; messageId: string; runId: string; resolvedAttentionId: string } | undefined {
  if (!params.requestedSession || !isEligibleDirectReplyPayload(params)) return undefined;
  const directMessageId = params.makeMessageId();
  const resolved = tryResolvePendingAskUserByMessage(store, {
    botId: params.botId,
    sessionId: params.sessionId,
    requestId: params.requestKey,
    messageId: directMessageId,
    rawText: params.messageText,
    attachedLocation: params.attachedLocation,
    callerPrincipalId: params.callerPrincipalId,
    callerOrigin: params.callerOrigin,
  });
  if (!resolved) return undefined;
  params.persistUserMessage(directMessageId, resolved.sessionRunId, resolved.attentionId);
  const result = {
    sessionId: params.sessionId,
    messageId: directMessageId,
    runId: resolved.sessionRunId,
    resolvedAttentionId: resolved.attentionId,
  };
  store.put<ConversationRequest>(STORE_TABLES.conversation_requests, {
    id: `${params.botId}:${params.requestKey}`,
    fingerprint: params.fingerprint,
    ...result,
  });
  return result;
}
