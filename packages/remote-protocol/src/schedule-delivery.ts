/**
 * Shared protocol constants and helpers for BOT schedule conversation delivery.
 *
 * When a user selects "Send to conversation" on a BOT schedule that has no active
 * chat conversation (or explicitly chooses to create a fresh conversation), clients
 * use `AUTO_CREATE_SCHEDULE_SESSION` strictly as an in-memory UI sentinel and send
 * `autoCreateSession: true` (without a `sessionId`) to `schedules.save`.
 */
export const SCHEDULE_AUTO_SESSION_CAPABILITY = 'schedule-auto-session-v1';

export const AUTO_CREATE_SCHEDULE_SESSION = '__auto_create_conversation__';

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
