import {
  deriveLiveFailedRunTriggerFields,
  isInteractiveAssistantMessageRetryable,
  isScheduleFailedTurn,
  isUnansweredReply,
  resolveFailedTurnEditableUserMessage,
  type LiveFailedRunTriggerFields,
} from '@tidehand/remote-protocol';
import type { MobileChatMessage, MobileFailedRunSummary } from './botChatStore';

export { deriveLiveFailedRunTriggerFields, isScheduleFailedTurn, type LiveFailedRunTriggerFields };

export function mobileFailedTurnPresentation(
  failed: MobileFailedRunSummary | undefined,
  lastMessage: MobileChatMessage | undefined,
  streaming: boolean,
): 'card' | 'compact' | 'hidden' {
  if (!failed || streaming) return 'hidden';
  if (!failed.errorDismissed) return 'card';
  if (failed.trigger || failed.retryable === false || !isUnansweredReply(failed, lastMessage)) return 'hidden';
  return 'compact';
}

/**
 * Returns true when a settled assistant message in a BOT chat can be regenerated
 * via `conversations.retry`. Requires a concrete `runId` and excludes automated
 * trigger messages (schedules, schedule trials, proactive check-ins, follow-ups,
 * delegations) which the host rejects with `RUN_NOT_RETRYABLE`.
 */
export function canRegenerateMobileAssistantMessage(
  message: Pick<MobileChatMessage, 'role' | 'runId' | 'trigger'> | null | undefined,
): boolean {
  if (message?.role !== 'assistant') return false;
  return isInteractiveAssistantMessageRetryable(message);
}

/**
 * Resolves the exact editable user message belonging to a failed BOT turn.
 *
 * Non-`bot_message` triggers (schedules, proactive triggers, webhooks, etc.)
 * never resolve to a user message so the error card hides Edit & resend instead
 * of silently no-oping or targeting an unrelated historical prompt.
 */
export function resolveMobileFailedTurnEditableUserMessage(
  failedRun: Pick<MobileFailedRunSummary, 'runId' | 'retryable' | 'triggerKind' | 'userMessageId'>,
  messages: readonly MobileChatMessage[],
): MobileChatMessage | null {
  return resolveFailedTurnEditableUserMessage(failedRun, messages);
}
