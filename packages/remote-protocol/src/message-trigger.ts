/**
 * Shared automated-trigger provenance metadata and turn-boundary resolution
 * for BOT conversation messages across Host, Desktop, and Mobile.
 */

export const MESSAGE_TRIGGER_KINDS = [
  'schedule',
  'schedule_trial',
  'schedule_push',
  'proactive_heartbeat',
  'proactive_watcher',
  'proactive_notice',
  'follow_up',
  'delegation_wakeup',
] as const;

export type MessageTriggerKind = (typeof MESSAGE_TRIGGER_KINDS)[number];

const MESSAGE_TRIGGER_KIND_SET: ReadonlySet<string> = new Set(MESSAGE_TRIGGER_KINDS);

export interface MessageTriggerMeta {
  kind: MessageTriggerKind;
  /** Human-readable trigger source name (schedule name, watcher name, follow-up title, target BOT name). */
  label?: string;
  /** Stable entity/run identifier for deep-linking (scheduleId, watcherId, followUpId, childRunId). */
  sourceId?: string;
  /** Optional nominal scheduled timestamp in epoch ms. */
  scheduledAt?: number;
}

const MAX_TRIGGER_LABEL_CHARS = 120;
const MAX_TRIGGER_SOURCE_ID_CHARS = 200;

function cleanString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars - 1)}…` : trimmed;
}

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

export function isValidMessageTriggerKind(value: unknown): value is MessageTriggerKind {
  return typeof value === 'string' && MESSAGE_TRIGGER_KIND_SET.has(value);
}

/**
 * Shallow structural equality check for optional `MessageTriggerMeta` values.
 */
export function isSameMessageTriggerMeta(
  a: MessageTriggerMeta | undefined,
  b: MessageTriggerMeta | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.kind === b.kind && a.label === b.label && a.sourceId === b.sourceId && a.scheduledAt === b.scheduledAt;
}

/**
 * Validates and normalizes a persisted or wire `MessageTriggerMeta` object.
 */
export function normalizeMessageTriggerMeta(raw: unknown): MessageTriggerMeta | undefined {
  const obj = asPlainRecord(raw);
  if (!obj || !isValidMessageTriggerKind(obj.kind)) return undefined;
  const label = cleanString(obj.label, MAX_TRIGGER_LABEL_CHARS);
  const sourceId = cleanString(obj.sourceId, MAX_TRIGGER_SOURCE_ID_CHARS);
  const scheduledAt =
    typeof obj.scheduledAt === 'number' && Number.isFinite(obj.scheduledAt) && obj.scheduledAt > 0
      ? obj.scheduledAt
      : undefined;
  return {
    kind: obj.kind,
    ...(label ? { label } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(scheduledAt !== undefined ? { scheduledAt } : {}),
  };
}

function extractFollowUpTitleFromInstruction(input: Record<string, unknown> | undefined): string | undefined {
  const raw = typeof input?.instruction === 'string' ? input.instruction : undefined;
  if (!raw) return undefined;
  const firstLine = raw.split('\n')[0]?.trim() ?? '';
  const match = /^Follow up on:\s*(.+)$/i.exec(firstLine);
  return match ? cleanString(match[1], MAX_TRIGGER_LABEL_CHARS) : undefined;
}

/**
 * Derives `MessageTriggerMeta` from a `RunRequest`-shaped payload for automated
 * BOT turns that run without a visible user prompt bubble. Returns `undefined`
 * for standard user-authored interactive turns.
 */
export function deriveMessageTriggerMeta(request: unknown): MessageTriggerMeta | undefined {
  const req = asPlainRecord(request);
  if (!req) return undefined;
  const trigger = typeof req.trigger === 'string' ? req.trigger : '';
  const origin = asPlainRecord(req.origin);
  const input = asPlainRecord(req.input);

  if (trigger === 'schedule' || trigger === 'schedule_trial') {
    const label = cleanString(origin?.sourceLabel, MAX_TRIGGER_LABEL_CHARS);
    const sourceId = cleanString(origin?.scheduleId, MAX_TRIGGER_SOURCE_ID_CHARS);
    const scheduledAt =
      typeof origin?.scheduledForUtc === 'number' &&
      Number.isFinite(origin.scheduledForUtc) &&
      origin.scheduledForUtc > 0
        ? origin.scheduledForUtc
        : undefined;
    return {
      kind: trigger,
      ...(label ? { label } : {}),
      ...(sourceId ? { sourceId } : {}),
      ...(scheduledAt !== undefined ? { scheduledAt } : {}),
    };
  }

  if (trigger === 'proactive') {
    if (origin?.kind === 'watcher') {
      const label = cleanString(origin.sourceLabel, MAX_TRIGGER_LABEL_CHARS);
      const sourceId = cleanString(origin.watcherId, MAX_TRIGGER_SOURCE_ID_CHARS);
      return {
        kind: 'proactive_watcher',
        ...(label ? { label } : {}),
        ...(sourceId ? { sourceId } : {}),
      };
    }
    const rawLabel = cleanString(origin?.sourceLabel, MAX_TRIGGER_LABEL_CHARS);
    const label = rawLabel && !/^proactive check-?in$/i.test(rawLabel) ? rawLabel : undefined;
    return {
      kind: 'proactive_heartbeat',
      ...(label ? { label } : {}),
    };
  }

  if (trigger === 'follow_up') {
    const label =
      cleanString(origin?.sourceLabel, MAX_TRIGGER_LABEL_CHARS) ?? extractFollowUpTitleFromInstruction(input);
    const sourceId = cleanString(origin?.followUpId, MAX_TRIGGER_SOURCE_ID_CHARS);
    return {
      kind: 'follow_up',
      ...(label ? { label } : {}),
      ...(sourceId ? { sourceId } : {}),
    };
  }

  if (trigger === 'bot_message' && origin?.delegationWakeup === true) {
    const label = cleanString(origin.targetBotName, MAX_TRIGGER_LABEL_CHARS);
    const sourceId =
      cleanString(origin.childRunId, MAX_TRIGGER_SOURCE_ID_CHARS) ??
      cleanString(origin.taskId, MAX_TRIGGER_SOURCE_ID_CHARS);
    return {
      kind: 'delegation_wakeup',
      ...(label ? { label } : {}),
      ...(sourceId ? { sourceId } : {}),
    };
  }

  return undefined;
}

export interface AssistantBoundaryInput {
  prevMessage?: { role?: string; kind?: string } | null;
  trigger?: MessageTriggerMeta;
  hasPrecedingMessage?: boolean;
}

export interface AssistantBoundaryDecision {
  showBoundary: boolean;
  showDivider: boolean;
  trigger?: MessageTriggerMeta;
  isConsecutiveAssistant: boolean;
}

/**
 * Resolves whether an assistant turn (settled or live streaming) needs a visual
 * turn boundary in a 1:1 BOT conversation stream.
 *
 * - Automated turns always show their trigger attribution header, plus a top
 *   hairline divider whenever preceded by any earlier message.
 * - Non-automated assistant turns immediately following another assistant turn
 *   show a quiet hairline + timestamp fallback divider so replies never fuse.
 * - Standard `user -> assistant` turns return `showBoundary: false`.
 */
export function resolveAssistantTurnBoundary(input: AssistantBoundaryInput): AssistantBoundaryDecision {
  const prev = input.prevMessage;
  const isConsecutiveAssistant = Boolean(
    prev &&
      prev.role === 'assistant' &&
      prev.kind !== 'delegation_result' &&
      prev.kind !== 'compaction' &&
      prev.kind !== 'handoff',
  );
  const hasPreceding = input.hasPrecedingMessage ?? Boolean(prev);

  if (input.trigger) {
    return {
      showBoundary: true,
      showDivider: hasPreceding,
      trigger: input.trigger,
      isConsecutiveAssistant,
    };
  }

  if (isConsecutiveAssistant) {
    return {
      showBoundary: true,
      showDivider: true,
      isConsecutiveAssistant: true,
    };
  }

  return {
    showBoundary: false,
    showDivider: false,
    isConsecutiveAssistant: false,
  };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * Formats a compact, tabular-numeral turn timestamp (`HH:mm` for today,
 * `MM/DD HH:mm` for earlier days).
 */
export function formatCompactTurnTime(timestampMs: number | undefined, nowMs = Date.now()): string | undefined {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return undefined;
  }
  const date = new Date(timestampMs);
  const now = new Date(nowMs);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameDay =
    date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return hhmm;
  return `${pad2(date.getMonth() + 1)}/${pad2(date.getDate())} ${hhmm}`;
}
