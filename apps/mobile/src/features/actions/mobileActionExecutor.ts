/**
 * On-device executor for safe allowlisted `MobileHandoffAction` items (P1-1).
 *
 * Security & privacy invariants:
 * - Only runs in direct response to a user tap on `MobileActionsBlockCard`.
 * - Calendar writes use the OS-provided creation sheet (`createEventInCalendarAsync`),
 *   requesting Calendar permission JIT on iOS as required by `expo-calendar@14.1.x`
 *   while keeping Android zero-permission via `ACTION_INSERT`.
 * - Local reminders use `expo-notifications` with a foreground display handler and
 *   dedicated Android channel so they fire reliably whether the app is foregrounded,
 *   backgrounded, or the Mac host is asleep/offline.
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
import { ensureForegroundNotificationHandler } from '../notifications/notificationRuntime';

export const LOCAL_REMINDER_CHANNEL_ID = 'tidehand_reminders';

let reminderChannelSetupDone = false;

function formatActionErrorCause(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? 'unknown');
  return raw.replace(/\s+/g, ' ').trim().slice(0, 160) || 'unknown';
}

function loadReactNative(): typeof import('react-native') | null {
  try {
    // Use CommonJS `require` rather than `await import('react-native')`: Metro compiles
    // dynamic `import()` to `metroImportAll`, which eagerly evaluates every lazy getter on
    // `react-native` (including removed `PushNotificationIOS` -> `new NativeEventEmitter(null)`
    // fatal crash under React Native New Architecture).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('react-native') as typeof import('react-native');
  } catch {
    return null;
  }
}

export type MobileActionExecutionResult =
  | { ok: true; kind: MobileHandoffAction['kind'] }
  | {
      ok: false;
      code: 'PERMISSION_DENIED' | 'INVALID_TIME' | 'UNAVAILABLE' | 'CANCELED' | 'FAILED';
      cause?: string;
    };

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

/**
 * Ensures the foreground notification handler is registered and creates the
 * dedicated Android high-priority reminder channel. Idempotent and safe in
 * non-native test runtimes.
 */
export async function ensureLocalReminderNotificationSetup(): Promise<void> {
  ensureForegroundNotificationHandler();
  if (reminderChannelSetupDone) return;
  try {
    const Notifications = await import('expo-notifications');
    const rn = loadReactNative();
    if (rn?.Platform.OS === 'android' && typeof Notifications.setNotificationChannelAsync === 'function') {
      await Notifications.setNotificationChannelAsync(LOCAL_REMINDER_CHANNEL_ID, {
        name: 'Reminders',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
        vibrationPattern: [0, 200, 150, 200],
      }).catch((err: unknown) => {
        console.warn('[mobile-actions] failed to configure Android reminder channel:', formatActionErrorCause(err));
      });
    }
    reminderChannelSetupDone = true;
  } catch {
    // Non-native runtime (unit tests / web).
  }
}

async function executeOpenMaps(action: MobileMapsAction): Promise<MobileActionExecutionResult> {
  const rn = loadReactNative();
  if (!rn) return { ok: false, code: 'UNAVAILABLE' };
  const { Linking, Platform } = rn;
  const platform = Platform.OS === 'android' ? 'android' : Platform.OS === 'ios' ? 'ios' : 'web';
  const primaryUrl = buildSafeMapsUrl(action, platform);
  try {
    // Invoke Linking.openURL directly instead of pre-gating on canOpenURL, which
    // returns false on Android 11+ without `<queries>` declarations.
    await Linking.openURL(primaryUrl);
    return { ok: true, kind: 'open_maps' };
  } catch {
    try {
      const fallbackUrl = buildSafeMapsUrl(action, Platform.OS === 'android' ? 'google_web' : 'web');
      await Linking.openURL(fallbackUrl);
      return { ok: true, kind: 'open_maps' };
    } catch (err) {
      const cause = formatActionErrorCause(err);
      console.warn('[mobile-actions] open_maps failed:', cause);
      return { ok: false, code: 'FAILED', cause };
    }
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
    const rn = loadReactNative();
    if (!rn) return { ok: false, code: 'UNAVAILABLE' };
    const { Platform } = rn;
    const eventPayload = {
      title: action.title,
      startDate: new Date(action.startAt),
      endDate: new Date(action.endAt),
      ...(action.location ? { location: action.location } : {}),
      ...(action.notes ? { notes: action.notes } : {}),
    };

    // On iOS, `expo-calendar@14.1.x` enforces calendar permission inside
    // `createEventInCalendarAsync` before presenting EKEventEditViewController.
    // Request JIT on iOS so first tap prompts properly instead of throwing.
    // On Android, `createEventInCalendarAsync` fires ACTION_INSERT with zero permissions.
    if (Platform.OS === 'ios') {
      const currentPerm = await Calendar.getCalendarPermissionsAsync().catch(() => null);
      let granted = Boolean(currentPerm?.granted);
      if (!granted) {
        const asked = await Calendar.requestCalendarPermissionsAsync();
        granted = asked.granted;
      }
      if (!granted) {
        return { ok: false, code: 'PERMISSION_DENIED' };
      }
    }

    if (typeof Calendar.createEventInCalendarAsync === 'function') {
      const dialogResult = await Calendar.createEventInCalendarAsync(eventPayload);
      if (dialogResult.action === 'canceled') {
        return { ok: false, code: 'CANCELED' };
      }
      return { ok: true, kind: 'add_calendar_event' };
    }

    // Fallback for runtimes where OS-provided creation sheet is unavailable.
    if (Platform.OS !== 'ios') {
      const perm = await Calendar.requestCalendarPermissionsAsync();
      if (!perm.granted) {
        return { ok: false, code: 'PERMISSION_DENIED' };
      }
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
  } catch (err) {
    const cause = formatActionErrorCause(err);
    console.warn('[mobile-actions] add_calendar_event failed:', cause);
    return { ok: false, code: 'FAILED', cause };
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
    await ensureLocalReminderNotificationSetup();
    const existing = await Notifications.getPermissionsAsync();
    let granted = existing.granted;
    if (!granted) {
      const asked = await Notifications.requestPermissionsAsync();
      granted = asked.granted;
    }
    if (!granted) {
      return { ok: false, code: 'PERMISSION_DENIED' };
    }

    const rn = loadReactNative();
    if (!rn) return { ok: false, code: 'UNAVAILABLE' };
    const { Platform } = rn;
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
        ...(Platform.OS === 'android' ? { channelId: LOCAL_REMINDER_CHANNEL_ID } : {}),
      },
    });
    return { ok: true, kind: 'schedule_local_reminder' };
  } catch (err) {
    const cause = formatActionErrorCause(err);
    console.warn('[mobile-actions] schedule_local_reminder failed:', cause);
    return { ok: false, code: 'FAILED', cause };
  }
}

async function executeShareText(action: MobileShareTextAction): Promise<MobileActionExecutionResult> {
  try {
    const rn = loadReactNative();
    if (!rn) return { ok: false, code: 'UNAVAILABLE' };
    const { Share } = rn;
    await Share.share({
      ...(action.title ? { title: action.title } : {}),
      message: action.text,
    });
    return { ok: true, kind: 'share_text' };
  } catch (err) {
    const cause = formatActionErrorCause(err);
    console.warn('[mobile-actions] share_text failed:', cause);
    return { ok: false, code: 'FAILED', cause };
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
