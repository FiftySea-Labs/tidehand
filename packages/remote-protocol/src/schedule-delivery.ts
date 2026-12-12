/**
 * Shared protocol constants and helpers for BOT schedule conversation delivery
 * and explicit per-schedule external IM channel delivery.
 *
 * When a user selects "Send to conversation" on a BOT schedule that has no active
 * chat conversation (or explicitly chooses to create a fresh conversation), clients
 * use `AUTO_CREATE_SCHEDULE_SESSION` strictly as an in-memory UI sentinel and send
 * `autoCreateSession: true` (without a `sessionId`) to `schedules.save`.
 */
export const SCHEDULE_AUTO_SESSION_CAPABILITY = 'schedule-auto-session-v1';

export const AUTO_CREATE_SCHEDULE_SESSION = '__auto_create_conversation__';

export const MAX_SCHEDULE_DELIVERY_CHANNELS = 10;

export type ScheduleChannelDelivery =
  | { mode: 'none' }
  | { mode: 'bound_channel' }
  | { mode: 'selected'; channelIds: string[] };

export interface ScheduleChannelOption {
  id: string;
  name: string;
  platform: string;
  status?: string;
  enabled?: boolean;
  hasOwnerDm?: boolean;
}

export interface ScheduleChannelDeliveryReceipt {
  channelId: string;
  channelName?: string;
  platform?: string;
  status: 'sending' | 'sent' | 'failed';
  deliveredAt?: number;
  failedAt?: number;
  errorCode?: string;
}

export function isAutoCreateScheduleSession(value: string | undefined | null): boolean {
  return typeof value === 'string' && value.trim() === AUTO_CREATE_SCHEDULE_SESSION;
}

/**
 * Derives a clean default title for a chat conversation auto-created for a BOT schedule.
 */
export function resolveScheduleAutoSessionTitle(scheduleName: string | undefined): string {
  const trimmed = typeof scheduleName === 'string' ? scheduleName.trim().slice(0, 120) : '';
  return trimmed || 'New conversation';
}

/**
 * Validates and normalizes a `ScheduleChannelDelivery` payload from storage, RPC,
 * or UI state. Returns `undefined` when the input is absent or malformed.
 */
export function normalizeScheduleChannelDelivery(raw: unknown): ScheduleChannelDelivery | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'none') return { mode: 'none' };
  if (obj.mode === 'bound_channel') return { mode: 'bound_channel' };
  if (obj.mode === 'selected') {
    if (!Array.isArray(obj.channelIds)) return { mode: 'none' };
    const unique: string[] = [];
    for (const entry of obj.channelIds) {
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!trimmed || trimmed.length > 180 || unique.includes(trimmed)) continue;
      unique.push(trimmed);
      if (unique.length >= MAX_SCHEDULE_DELIVERY_CHANNELS) break;
    }
    return unique.length > 0 ? { mode: 'selected', channelIds: unique } : { mode: 'none' };
  }
  return undefined;
}

/**
 * Shallow structural equality check for optional `ScheduleChannelDelivery` values.
 */
export function isSameScheduleChannelDelivery(
  a: ScheduleChannelDelivery | undefined,
  b: ScheduleChannelDelivery | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.mode !== b.mode) return false;
  if (a.mode === 'selected' && b.mode === 'selected') {
    if (a.channelIds.length !== b.channelIds.length) return false;
    return a.channelIds.every((id, index) => id === b.channelIds[index]);
  }
  return true;
}
