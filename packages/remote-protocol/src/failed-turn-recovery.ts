import { normalizeMessageTriggerMeta, type MessageTriggerMeta } from './message-trigger';

export interface FailedTurnTranscriptMessageLike {
  readonly id: string;
  readonly role: string;
  readonly text: string;
  readonly runId?: string;
  readonly trigger?: unknown;
}

export interface LiveFailedRunTriggerFields {
  retryable: boolean;
  trigger?: MessageTriggerMeta;
  triggerKind?: string;
  scheduleId?: string;
}

export interface FailedTurnTargetInput {
  readonly runId: string;
  readonly retryable?: boolean;
  readonly triggerKind?: string;
  readonly userMessageId?: string;
}

/** Compact acknowledgement sent independently of the full, actionable error card. */
export interface DismissedBotReply {
  runId: string;
  status: 'failed' | 'interrupted';
  error: string;
  userMessageId?: string;
  triggerKind: 'bot_message';
  errorDismissed: true;
}

export function isRetryRestricted(error: string | undefined): boolean {
  return error === 'REMOTE_HOST_ACTION_LOCAL_ONLY' || error === 'REMOTE_PRIVILEGE_REQUIRED';
}

/** Retries can rebind the same message ID to a new run. Prefer the run ID when present. */
export function isUnansweredReply(
  failure: FailedTurnTargetInput,
  lastMessage: Pick<FailedTurnTranscriptMessageLike, 'id' | 'role' | 'runId'> | undefined,
): boolean {
  if (!failure.runId || lastMessage?.role !== 'user') return false;
  if (failure.triggerKind && failure.triggerKind !== 'bot_message') return false;
  return lastMessage.runId ? lastMessage.runId === failure.runId : lastMessage.id === failure.userMessageId;
}

/**
 * Returns true when a trigger string represents a scheduled or schedule-trial turn.
 */
export function isScheduleTriggerKind(triggerKind: string | undefined): boolean {
  return triggerKind === 'schedule' || triggerKind === 'schedule_trial';
}

/**
 * Derives failed-run trigger metadata and retryability from a live stream's
 * trigger attribution so automated turns (schedules, proactive runs, webhooks,
 * delegation wakeups) never flash invalid Retry or Edit & resend buttons prior
 * to full session hydration.
 */
export function deriveLiveFailedRunTriggerFields(trigger?: MessageTriggerMeta): LiveFailedRunTriggerFields {
  if (!trigger) {
    return { retryable: true };
  }
  const triggerKind = trigger.kind;
  const scheduleId =
    isScheduleTriggerKind(triggerKind) && trigger.sourceId?.trim() ? trigger.sourceId.trim() : undefined;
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
export function isScheduleFailedTurn(failedRun: {
  readonly triggerKind?: string;
  readonly scheduleId?: string;
}): boolean {
  return Boolean(failedRun.scheduleId?.trim() && isScheduleTriggerKind(failedRun.triggerKind));
}

/**
 * Returns true when a settled assistant transcript message originated from an interactive
 * `bot_message` turn and can be safely retried/regenerated via `conversations.retry`.
 */
export function isInteractiveAssistantMessageRetryable(
  message:
    | {
        readonly role?: string;
        readonly runId?: string;
        readonly trigger?: unknown;
      }
    | null
    | undefined,
  runRequest?: {
    readonly trigger?: string;
    readonly origin?: { readonly delegationWakeup?: unknown };
  },
): boolean {
  if (!message) return false;
  if (message.role !== undefined && message.role !== 'assistant') return false;
  if (!message.runId?.trim()) return false;
  if (normalizeMessageTriggerMeta(message.trigger) !== undefined) return false;
  if (runRequest) {
    return runRequest.trigger === 'bot_message' && runRequest.origin?.delegationWakeup !== true;
  }
  return true;
}

/**
 * Resolves the exact editable user message belonging to a failed BOT turn.
 *
 * Non-`bot_message` triggers (schedules, proactive runs, webhooks, etc.) never
 * resolve to a user message so the error card hides Edit & resend instead of
 * silently no-oping or targeting an unrelated historical prompt.
 */
export function resolveFailedTurnEditableUserMessage<T extends FailedTurnTranscriptMessageLike>(
  target: FailedTurnTargetInput,
  messages: readonly T[],
): T | null {
  if (target.retryable === false) return null;
  if (target.triggerKind && target.triggerKind !== 'bot_message') return null;

  const targetId = target.userMessageId?.trim();
  if (targetId) {
    return messages.find((msg) => msg.id === targetId && msg.role === 'user' && msg.text.trim().length > 0) ?? null;
  }

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const item = messages[i];
    if (!item) continue;
    if (item.role === 'assistant' && item.runId === target.runId) {
      continue;
    }
    if (item.role === 'user' && item.text.trim().length > 0 && (!item.runId || item.runId === target.runId)) {
      return item;
    }
    return null;
  }
  return null;
}
