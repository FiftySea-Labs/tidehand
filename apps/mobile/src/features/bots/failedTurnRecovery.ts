import type { MessageTriggerMeta } from '@tidehand/remote-protocol';
import type { MobileChatMessage, MobileFailedRunSummary } from './botChatStore';

export interface LiveFailedRunTriggerFields {
  retryable: boolean;
  trigger?: MessageTriggerMeta;
  triggerKind?: string;
  scheduleId?: string;
}

/**
 * Derives failed-run trigger metadata and retryability from a live stream's
 * trigger attribution so automated turns (schedules, proactive runs, webhooks,
 * delegation wakeups) never flash invalid Retry or Edit & resend buttons prior
 * to `conversations.openBot` hydration.
 */
export function deriveLiveFailedRunTriggerFields(trigger?: MessageTriggerMeta): LiveFailedRunTriggerFields {
  if (!trigger) {
    return { retryable: true };
  }
  const triggerKind = trigger.kind;
  const scheduleId =
    (triggerKind === 'schedule' || triggerKind === 'schedule_trial') && trigger.sourceId?.trim()
      ? trigger.sourceId.trim()
      : undefined;
  return {
    retryable: false,
    trigger,
    triggerKind,
    ...(scheduleId ? { scheduleId } : {}),
  };
}

/**
 * Returns true when a failed run originated from a schedule (or schedule trial)
 * and carries a concrete schedule identifier that can be opened in the editor.
 */
export function isScheduleFailedTurn(failedRun: Pick<MobileFailedRunSummary, 'triggerKind' | 'scheduleId'>): boolean {
  return Boolean(
    failedRun.scheduleId?.trim() &&
      (failedRun.triggerKind === 'schedule' || failedRun.triggerKind === 'schedule_trial'),
  );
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
  if (!message.runId?.trim()) return false;
  return !message.trigger;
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
  if (failedRun.retryable === false) return null;
  if (failedRun.triggerKind && failedRun.triggerKind !== 'bot_message') return null;

  const targetId = failedRun.userMessageId?.trim();
  if (targetId) {
    const matched = messages.find((msg) => msg.id === targetId && msg.role === 'user' && msg.text.trim().length > 0);
    return matched ?? null;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (!item) continue;
    if (item.role === 'assistant' && item.runId === failedRun.runId) {
      continue;
    }
    if (item.role === 'user' && item.text.trim().length > 0 && (!item.runId || item.runId === failedRun.runId)) {
      return item;
    }
    return null;
  }
  return null;
}
