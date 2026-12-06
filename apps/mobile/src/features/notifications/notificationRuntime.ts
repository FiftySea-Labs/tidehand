import { tMobile } from '../../i18n';
export const APPROVAL_L2_CATEGORY_ID = 'TIDEHAND_APPROVAL_L2';
export const ACTION_ALLOW_ONCE = 'allow_once';
export const ACTION_DENY = 'deny';

export type ParsedNotificationAction =
  | {
      kind: 'open_deeplink';
      deepLink: string;
      hostId?: string;
    }
  | {
      kind: 'quick_approval';
      hostId: string;
      attentionId: string;
      decision: 'allow' | 'deny';
      requiresUnlock: boolean;
      requestId: string;
    };

export interface NotificationResponseLike {
  actionIdentifier?: string;
  notification?: {
    request?: {
      identifier?: string;
      content?: {
        data?: Record<string, unknown>;
      };
    };
  };
}

const DEFAULT_TAP_ACTION = 'expo.modules.notifications.actions.DEFAULT';

/**
 * Maps an OS notification tap or lock-screen quick action into a strongly-typed
 * TideHand navigation or L2 quick-approval intent (M14 §4).
 *
 * Security invariant (AC-M14-4): High-risk approvals (`requiresUnlock === true`)
 * NEVER produce an `allow` quick-approval intent; they fall back to opening the
 * app for unlocked in-app confirmation.
 */
export function parseNotificationResponseAction(
  response: NotificationResponseLike | null | undefined,
): ParsedNotificationAction | null {
  const data = response?.notification?.request?.content?.data;
  if (!data || typeof data !== 'object') return null;

  const actionId = typeof response?.actionIdentifier === 'string' ? response.actionIdentifier : DEFAULT_TAP_ACTION;
  const hostId = typeof data.hostId === 'string' && data.hostId.trim() ? data.hostId.trim() : undefined;
  const deepLink = typeof data.deepLink === 'string' && data.deepLink.trim() ? data.deepLink.trim() : undefined;
  const attentionId =
    typeof data.attentionId === 'string' && data.attentionId.trim() ? data.attentionId.trim() : undefined;
  const requiresUnlock = data.requiresUnlock === true;

  if (actionId === ACTION_ALLOW_ONCE || actionId === ACTION_DENY) {
    const decision: 'allow' | 'deny' = actionId === ACTION_ALLOW_ONCE ? 'allow' : 'deny';
    if (decision === 'allow' && requiresUnlock) {
      return deepLink ? { kind: 'open_deeplink', deepLink, hostId } : null;
    }
    if (hostId && attentionId) {
      const notifId = response?.notification?.request?.identifier ?? attentionId;
      return {
        kind: 'quick_approval',
        hostId,
        attentionId,
        decision,
        requiresUnlock,
        requestId: `push-${notifId}-${actionId}`,
      };
    }
  }

  if (deepLink && deepLink.startsWith('tidehand://')) {
    return { kind: 'open_deeplink', deepLink, hostId };
  }
  return null;
}

export interface IncomingNotificationLike {
  request?: {
    content?: {
      data?: Record<string, unknown>;
    };
  };
}

export interface ForegroundNotificationBehavior {
  shouldShowAlert: boolean;
  shouldShowBanner: boolean;
  shouldShowList: boolean;
  shouldPlaySound: boolean;
  shouldSetBadge: boolean;
}

/**
 * Resolves foreground OS presentation behavior for an incoming notification.
 * Only scheduled local reminders (`source === 'tidehand_local_reminder'`) force
 * a foreground banner & sound; remote pushes stay quiet while the user is
 * already active inside the foregrounded app.
 */
export function resolveForegroundNotificationBehavior(
  notification: IncomingNotificationLike | null | undefined,
): ForegroundNotificationBehavior {
  const source = notification?.request?.content?.data?.source;
  const isLocalReminder = source === 'tidehand_local_reminder';
  return {
    shouldShowAlert: isLocalReminder,
    shouldShowBanner: isLocalReminder,
    shouldShowList: isLocalReminder,
    shouldPlaySound: isLocalReminder,
    shouldSetBadge: false,
  };
}

interface OptionalNotificationsRuntime {
  setNotificationHandler?: (handler: {
    handleNotification: (notification?: IncomingNotificationLike) => Promise<ForegroundNotificationBehavior>;
  }) => void;
  setNotificationCategoryAsync?: (
    identifier: string,
    actions: Array<{
      identifier: string;
      buttonTitle: string;
      options?: { opensAppToForeground?: boolean; isDestructive?: boolean; isAuthenticationRequired?: boolean };
    }>,
  ) => Promise<unknown>;
  addNotificationResponseReceivedListener?: (listener: (response: NotificationResponseLike) => void) => {
    remove: () => void;
  };
  getLastNotificationResponseAsync?: () => Promise<NotificationResponseLike | null>;
  scheduleNotificationAsync?: (input: {
    content: { title?: string; body?: string; data?: Record<string, unknown> };
    trigger: null;
  }) => Promise<string>;
  getPresentedNotificationsAsync?: () => Promise<
    Array<{
      request?: {
        identifier?: string;
        content?: { data?: Record<string, unknown> };
      };
    }>
  >;
  dismissNotificationAsync?: (identifier: string) => Promise<void>;
}

function loadNotificationsRuntime(): OptionalNotificationsRuntime | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-notifications') as OptionalNotificationsRuntime | undefined;
    return mod ?? null;
  } catch {
    return null;
  }
}

let foregroundHandlerRegistered = false;

/**
 * Registers the app-wide foreground notification presentation policy once at
 * startup so local reminders display visibly while foregrounded without
 * disrupting active in-app sessions with redundant remote push banners.
 */
export function ensureForegroundNotificationHandler(): boolean {
  if (foregroundHandlerRegistered) return true;
  const mod = loadNotificationsRuntime();
  if (!mod?.setNotificationHandler) return false;
  try {
    mod.setNotificationHandler({
      handleNotification: async (notification) => resolveForegroundNotificationBehavior(notification),
    });
    foregroundHandlerRegistered = true;
    return true;
  } catch (err) {
    console.warn(
      '[notifications] failed to register foreground handler:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * Registers the `TIDEHAND_APPROVAL_L2` interactive notification category for
 * low-risk approvals (high-risk L1 approvals never attach this category).
 */
export async function registerNotificationCategories(language: 'en' | 'zh-CN' = 'en'): Promise<boolean> {
  ensureForegroundNotificationHandler();
  const mod = loadNotificationsRuntime();
  if (!mod?.setNotificationCategoryAsync) return false;
  try {
    await mod.setNotificationCategoryAsync(APPROVAL_L2_CATEGORY_ID, [
      {
        identifier: ACTION_ALLOW_ONCE,
        buttonTitle: tMobile(language, 'mobile.inbox.allowOnce'),
        options: {
          opensAppToForeground: false,
          isAuthenticationRequired: false,
        },
      },
      {
        identifier: ACTION_DENY,
        buttonTitle: tMobile(language, 'mobile.inbox.decline'),
        options: {
          opensAppToForeground: false,
          isDestructive: true,
        },
      },
    ]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Attaches live + cold-start OS notification response listeners safely.
 */
export function startNotificationResponseListener(onAction: (action: ParsedNotificationAction) => void): () => void {
  ensureForegroundNotificationHandler();
  const mod = loadNotificationsRuntime();
  if (!mod?.addNotificationResponseReceivedListener) return () => {};
  const seen = new Set<string>();
  const dispatch = (response: NotificationResponseLike | null | undefined) => {
    const key = `${response?.notification?.request?.identifier ?? ''}:${response?.actionIdentifier ?? ''}`;
    if (key !== ':' && seen.has(key)) return;
    const parsed = parseNotificationResponseAction(response);
    if (!parsed) return;
    if (key !== ':') seen.add(key);
    onAction(parsed);
  };

  const sub = mod.addNotificationResponseReceivedListener(dispatch);
  void mod
    .getLastNotificationResponseAsync?.()
    .then(dispatch)
    .catch(() => {});
  return () => sub?.remove?.();
}

/**
 * Posts a short, non-sensitive local receipt notification (e.g. after a
 * background lock-screen quick approval completes or fails).
 */
export async function presentLocalNotification(title: string, body: string): Promise<void> {
  const mod = loadNotificationsRuntime();
  if (!mod?.scheduleNotificationAsync) return;
  try {
    await mod.scheduleNotificationAsync({
      content: { title, body },
      trigger: null,
    });
  } catch {
    // Ignore notification permission / simulator errors.
  }
}

export interface PresentedNotificationLike {
  request?: {
    identifier?: string;
    content?: {
      data?: Record<string, unknown>;
    };
  };
}

/**
 * Pure selector returning OS notification identifiers matching either a set of
 * settled `attentionId` values or a target `hostId` (P2-2 cross-device dismissal).
 */
export function selectDismissibleNotificationIds(
  presented: readonly PresentedNotificationLike[],
  filter: { settledAttentionIds?: ReadonlySet<string>; hostId?: string; dismissAllForHost?: boolean },
): string[] {
  const ids: string[] = [];
  for (const item of presented) {
    const id = item.request?.identifier;
    if (!id) continue;
    const data = item.request?.content?.data;
    if (!data || typeof data !== 'object') continue;
    const notifHost = typeof data.hostId === 'string' ? data.hostId.trim() : undefined;
    if (filter.hostId && notifHost && notifHost !== filter.hostId) continue;

    if (filter.dismissAllForHost) {
      if (filter.hostId && notifHost === filter.hostId) {
        ids.push(id);
      }
      continue;
    }

    const attId = typeof data.attentionId === 'string' ? data.attentionId.trim() : undefined;
    if (attId && filter.settledAttentionIds?.has(attId)) {
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Dismisses delivered OS lock-screen / notification-center cards whose attention
 * requests have already been resolved on desktop or another paired device (P2-2).
 */
export async function dismissDeliveredAttentionNotifications(
  settledAttentionIds: Iterable<string>,
  hostId?: string,
): Promise<number> {
  const settled = new Set<string>();
  for (const id of settledAttentionIds) {
    if (id.trim()) settled.add(id.trim());
  }
  if (settled.size === 0) return 0;

  const mod = loadNotificationsRuntime();
  if (!mod?.getPresentedNotificationsAsync || !mod?.dismissNotificationAsync) return 0;
  try {
    const presented = await mod.getPresentedNotificationsAsync();
    const targets = selectDismissibleNotificationIds(presented, { settledAttentionIds: settled, hostId });
    await Promise.all(targets.map((id) => mod.dismissNotificationAsync!(id).catch(() => {})));
    return targets.length;
  } catch {
    return 0;
  }
}

/**
 * Dismisses all delivered OS notifications belonging to a removed or revoked host.
 */
export async function dismissDeliveredNotificationsForHost(hostId: string): Promise<number> {
  const trimmed = hostId.trim();
  if (!trimmed) return 0;
  const mod = loadNotificationsRuntime();
  if (!mod?.getPresentedNotificationsAsync || !mod?.dismissNotificationAsync) return 0;
  try {
    const presented = await mod.getPresentedNotificationsAsync();
    const targets = selectDismissibleNotificationIds(presented, { hostId: trimmed, dismissAllForHost: true });
    await Promise.all(targets.map((id) => mod.dismissNotificationAsync!(id).catch(() => {})));
    return targets.length;
  } catch {
    return 0;
  }
}
