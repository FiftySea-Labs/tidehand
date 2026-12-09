import { normalizeMessageTriggerMeta } from '@tidehand/remote-protocol';
import type { Run } from '../../../shared/host';

export interface TranscriptMessageLike {
  id: string;
  role: string;
  text: string;
  runId?: string;
  trigger?: unknown;
}

/**
 * Returns true when an assistant transcript message originated from an interactive
 * `bot_message` turn and can be safely retried via `conversations.retry`.
 * Automated turns (schedules, schedule trials, proactive runs, follow-ups, delegations)
 * return false so the hover Retry action never hits `RUN_NOT_RETRYABLE`.
 */
export function isDesktopBotMessageRetryable(
  message: Pick<TranscriptMessageLike, 'runId' | 'trigger'>,
  run?: Pick<Run, 'request'>,
): boolean {
  if (!message.runId?.trim()) return false;
  if (normalizeMessageTriggerMeta(message.trigger) !== undefined) return false;
  if (run) {
    return run.request.trigger === 'bot_message' && run.request.origin?.delegationWakeup !== true;
  }
  return true;
}

/**
 * Returns the schedule rule ID when a failed/interrupted run originated from a
 * schedule (or manual schedule trial).
 */
export function resolveDesktopFailedTurnScheduleId(run: Run): string | undefined {
  if (run.request.trigger !== 'schedule' && run.request.trigger !== 'schedule_trial') {
    return undefined;
  }
  const raw = run.request.origin?.scheduleId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

/**
 * Resolves the exact editable user message belonging to a failed BOT turn.
 *
 * Non-`bot_message` triggers (schedules, proactive runs, webhooks, etc.) never
 * resolve to a user message so the error card hides Edit & resend instead of
 * silently no-oping or filling an unrelated historical prompt.
 */
export function resolveDesktopFailedTurnEditableUserMessage<T extends TranscriptMessageLike>(
  run: Run,
  transcript: readonly T[],
): T | null {
  if (run.request.trigger !== 'bot_message') return null;

  const rawMessageId = run.request.input?.messageId;
  const userMessageId = typeof rawMessageId === 'string' && rawMessageId.trim() ? rawMessageId.trim() : undefined;
  if (userMessageId) {
    return (
      transcript.find((item) => item.id === userMessageId && item.role === 'user' && item.text.trim().length > 0) ??
      null
    );
  }

  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    const item = transcript[i];
    if (!item) continue;
    if (item.role === 'assistant' && item.runId === run.id) {
      continue;
    }
    if (item.role === 'user' && item.text.trim().length > 0 && (!item.runId || item.runId === run.id)) {
      return item;
    }
    return null;
  }
  return null;
}
