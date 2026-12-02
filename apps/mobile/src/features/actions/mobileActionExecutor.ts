/**
 * On-device executor for safe allowlisted `MobileHandoffAction` items (P1-1).
 *
 * Security & privacy invariants:
 * - Only runs in direct response to a user tap on `MobileActionsBlockCard`.
 * - Calendar writes prefer iOS 17+ Write-Only permission so TideHand NEVER reads
 *   existing user calendar events when adding a suggested event.
 * - Local reminders use `expo-notifications` so they fire even if the Mac sleeps
 *   or the phone goes offline.
 */

import {
  buildSafeMapsUrl,
  resolveReminderTriggerDate,
  type MobileCalendarAction,
  type MobileHandoffAction,
  type MobileMapsAction,
  type MobileReminderAction,
  type MobileShareTextAction,
} from '@tidehand/remote-protocol';

export type MobileActionExecutionResult =
  | { ok: true; kind: MobileHandoffAction['kind'] }
  | { ok: false; code: 'PERMISSION_DENIED' | 'INVALID_TIME' | 'UNAVAILABLE' | 'CANCELED' | 'FAILED' };

/**
 * Pure helper computing future local reminder delay in seconds for testing and
 * cross-platform notification scheduling.
 */
export function resolveLocalReminderDelaySeconds(
  action: Pick<MobileReminderAction, 'triggerAt' | 'delayMinutes'>,
  nowMs = Date.now(),
): number | null {
  const triggerDate = resolveReminderTriggerDate(action, nowMs);
  if (!triggerDate) return null;
  const diffSec = Math.ceil((triggerDate.getTime() - nowMs) / 1000);
  return diffSec >= 5 ? diffSec : 5;
}

async function executeOpenMaps(action: MobileMapsAction): Promise<MobileActionExecutionResult> {
  const { Linking, Platform } = await import('react-native');
  const platform = Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'web';
  const primaryUrl = buildSafeMapsUrl(action, platform);
  try {
    const supported = await Linking.canOpenURL(primaryUrl).catch(() => false);
    if (supported) {
      await Linking.openURL(primaryUrl);
      return { ok: true, kind: 'open_maps' };
    }
    const webUrl = buildSafeMapsUrl(action, 'web');
    await Linking.openURL(webUrl);
    return { ok: true, kind: 'open_maps' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

async function executeAddCalendarEvent(action: MobileCalendarAction): Promise<MobileActionExecutionResult> {
  let Calendar: typeof import('expo-calendar');
  try {
    Calendar = await import('expo-calendar');
  } catch {
    return { ok: false, code: 'UNAVAILABLE' };
  }

  try {
    const eventPayload = {
      title: action.title,
      startDate: new Date(action.startAt),
      endDate: new Date(action.endAt),
      ...(action.location ? { location: action.location } : {}),
      ...(action.notes ? { notes: action.notes } : {}),
    };

    // Prefer the OS-provided event creation sheet (EKEventEditViewController on iOS 17+ /
    // ACTION_INSERT intent on Android): it never requires full-calendar read permission and
    // lets the user confirm or adjust the calendar before saving.
    if (typeof Calendar.createEventInCalendarAsync === 'function') {
      const dialogResult = await Calendar.createEventInCalendarAsync(eventPayload);
      if (dialogResult.action === 'canceled') {
        return { ok: false, code: 'CANCELED' };
      }
      return { ok: true, kind: 'add_calendar_event' };
    }

    const { Platform } = await import('react-native');
    const perm = await Calendar.requestCalendarPermissionsAsync();
    if (!perm.granted) {
      return { ok: false, code: 'PERMISSION_DENIED' };
    }

    let calendarId: string | undefined;
    if (Platform.OS === 'ios' && typeof Calendar.getDefaultCalendarAsync === 'function') {
      const def = await Calendar.getDefaultCalendarAsync().catch(() => null);
      calendarId = def?.id;
    }
    if (!calendarId) {
      const calendars = await Calendar.getCalendarsAsync(Calendar.EntityTypes.EVENT).catch(() => []);
      const writable = calendars.find((c) => c.allowsModifications) ?? calendars[0];
      calendarId = writable?.id;
    }
    if (!calendarId) {
      return { ok: false, code: 'UNAVAILABLE' };
    }

    await Calendar.createEventAsync(calendarId, eventPayload);
    return { ok: true, kind: 'add_calendar_event' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

async function executeScheduleLocalReminder(action: MobileReminderAction): Promise<MobileActionExecutionResult> {
  const triggerDate = resolveReminderTriggerDate(action);
  if (!triggerDate) {
    return { ok: false, code: 'INVALID_TIME' };
  }

  let Notifications: typeof import('expo-notifications');
  try {
    Notifications = await import('expo-notifications');
  } catch {
    return { ok: false, code: 'UNAVAILABLE' };
  }

  try {
    const existing = await Notifications.getPermissionsAsync();
    let granted = existing.granted;
    if (!granted) {
      const asked = await Notifications.requestPermissionsAsync();
      granted = asked.granted;
    }
    if (!granted) {
      return { ok: false, code: 'PERMISSION_DENIED' };
    }

    await Notifications.scheduleNotificationAsync({
      content: {
        title: action.title,
        ...(action.body ? { body: action.body } : {}),
        sound: true,
        data: { source: 'tidehand_local_reminder', actionId: action.id },
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: triggerDate,
      },
    });
    return { ok: true, kind: 'schedule_local_reminder' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

async function executeShareText(action: MobileShareTextAction): Promise<MobileActionExecutionResult> {
  try {
    const { Share } = await import('react-native');
    await Share.share({
      ...(action.title ? { title: action.title } : {}),
      message: action.text,
    });
    return { ok: true, kind: 'share_text' };
  } catch {
    return { ok: false, code: 'FAILED' };
  }
}

export async function executeMobileHandoffAction(action: MobileHandoffAction): Promise<MobileActionExecutionResult> {
  switch (action.kind) {
    case 'open_maps':
      return executeOpenMaps(action);
    case 'add_calendar_event':
      return executeAddCalendarEvent(action);
    case 'schedule_local_reminder':
      return executeScheduleLocalReminder(action);
    case 'share_text':
      return executeShareText(action);
  }
}
