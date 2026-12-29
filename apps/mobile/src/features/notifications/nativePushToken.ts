import type { ApnsEnvironment } from '@tidehand/remote-protocol';
import { requireOptionalNativeModule } from 'expo-modules-core';
import type { MobileLanguage } from '../../i18n';
import type { NativeNotificationAvatarEntry, NativeNotificationPreferences } from './notificationAvatarSync';
import type { NativePushSealSyncAdapter } from './pushRegistration';

interface OptionalNotificationsModule {
  getPermissionsAsync?: () => Promise<{ status?: string; granted?: boolean; ios?: { status?: number } }>;
  requestPermissionsAsync?: (
    opts?: unknown,
  ) => Promise<{ status?: string; granted?: boolean; ios?: { status?: number } }>;
  getDevicePushTokenAsync?: () => Promise<{ type?: string; data?: string }>;
  addPushTokenListener?: (listener: (event: { type?: string; data?: string }) => void) => { remove: () => void };
}

interface OptionalPushSealNativeModule {
  setHostSecret?: (hostId: string, secretB64u: string) => Promise<void>;
  deleteHostSecret?: (hostId: string) => Promise<void>;
  getPushEnvironment?: () => Promise<string>;
  syncNotificationPreferences?: (prefs: NativeNotificationPreferences) => Promise<void>;
  syncNotificationAvatars?: (hostId: string, entries: NativeNotificationAvatarEntry[]) => Promise<void>;
}

function loadExpoNotificationsJs(): OptionalNotificationsModule | null {
  try {
    // Dynamic require keeps pure Node test runners working without native RN bridges.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('expo-notifications') as OptionalNotificationsModule | undefined;
    if (mod && typeof mod.getDevicePushTokenAsync === 'function') return mod;
  } catch {
    // Fallback to optional native module lookup below.
  }
  return requireOptionalNativeModule<OptionalNotificationsModule>('ExpoNotifications');
}

/**
 * Detects whether the active iOS binary is signed for APNs `development` (sandbox)
 * or `production` (TestFlight / App Store / Ad-Hoc) using the embedded provisioning
 * profile via `TideHandPushSeal.getPushEnvironment()`.
 */
export async function resolveIosApnsEnvironment(): Promise<ApnsEnvironment> {
  try {
    const mod = requireOptionalNativeModule<OptionalPushSealNativeModule>('TideHandPushSeal');
    const detected = await mod?.getPushEnvironment?.();
    if (detected === 'development' || detected === 'production') {
      return detected;
    }
  } catch {
    // Ignore probe errors and fall back to build mode.
  }
  return typeof __DEV__ === 'boolean' && __DEV__ ? 'development' : 'production';
}

/**
 * Runtime-safe Expo native push token probe (M14 §3).
 * Returns status without crashing when `expo-notifications` is absent from the
 * binary (e.g. simulator or unsigned dev builds).
 */
export async function resolveNativePushToken(): Promise<
  | { ok: true; token: string; apnsEnvironment?: ApnsEnvironment }
  | { ok: false; reason: 'native_module_unavailable' | 'permission_denied' | 'token_unavailable' }
> {
  const notifications = loadExpoNotificationsJs();
  if (!notifications || typeof notifications.getDevicePushTokenAsync !== 'function') {
    return { ok: false, reason: 'native_module_unavailable' };
  }
  const perm = (await notifications.getPermissionsAsync?.()) ?? {};
  const granted = perm.granted === true || perm.status === 'granted';
  if (!granted) {
    const requested =
      (await notifications.requestPermissionsAsync?.({
        ios: { allowAlert: true, allowBadge: true, allowSound: true },
      })) ?? {};
    if (requested.granted !== true && requested.status !== 'granted') {
      return { ok: false, reason: 'permission_denied' };
    }
  }
  const tokenRes = await notifications.getDevicePushTokenAsync().catch(() => null);
  const token = typeof tokenRes?.data === 'string' ? tokenRes.data.trim() : '';
  if (!token) {
    return { ok: false, reason: 'token_unavailable' };
  }
  const apnsEnvironment = tokenRes?.type === 'ios' ? await resolveIosApnsEnvironment() : undefined;
  return { ok: true, token, ...(apnsEnvironment ? { apnsEnvironment } : {}) };
}

export interface HostPushRegistrationDeduplicator {
  shouldRegister(hostId: string, token: string, apnsEnvironment?: ApnsEnvironment, locale?: MobileLanguage): boolean;
  markRegistered(hostId: string, token: string, apnsEnvironment?: ApnsEnvironment, locale?: MobileLanguage): void;
  clearHost(hostId: string): void;
  retainHosts(connectedHostIds: ReadonlySet<string>): void;
  clearAll(): void;
}

/**
 * Deduplicates `registerHostSealedPush` calls per `(hostId, token, apnsEnvironment, locale)`
 * so repeated Android FCM token emissions never trigger redundant host RPC traffic,
 * while still allowing re-registration after host disconnect/unpair, locale switch, or token rotation.
 */
export function createHostPushRegistrationDeduplicator(): HostPushRegistrationDeduplicator {
  const registeredKeyByHost = new Map<string, string>();
  const makeKey = (token: string, apnsEnvironment?: ApnsEnvironment, locale?: MobileLanguage) =>
    `${token.trim()}|${apnsEnvironment ?? ''}|${locale ?? ''}`;

  return {
    shouldRegister(hostId: string, token: string, apnsEnvironment?: ApnsEnvironment, locale?: MobileLanguage): boolean {
      const normalized = token.trim();
      if (!hostId || !normalized) return false;
      return registeredKeyByHost.get(hostId) !== makeKey(normalized, apnsEnvironment, locale);
    },

    markRegistered(hostId: string, token: string, apnsEnvironment?: ApnsEnvironment, locale?: MobileLanguage): void {
      const normalized = token.trim();
      if (!hostId || !normalized) return;
      registeredKeyByHost.set(hostId, makeKey(normalized, apnsEnvironment, locale));
    },

    clearHost(hostId: string): void {
      registeredKeyByHost.delete(hostId);
    },

    retainHosts(connectedHostIds: ReadonlySet<string>): void {
      for (const hostId of [...registeredKeyByHost.keys()]) {
        if (!connectedHostIds.has(hostId)) {
          registeredKeyByHost.delete(hostId);
        }
      }
    },

    clearAll(): void {
      registeredKeyByHost.clear();
    },
  };
}

/**
 * Subscribes to OS push token emissions (APNs / FCM) so the mobile client can
 * automatically register refreshed tokens with connected Mac hosts.
 * Per-host deduplication is intentionally delegated to
 * `createHostPushRegistrationDeduplicator()` so a registration failure on one
 * host (`clearHost`) is never permanently blocked by a global token latch.
 */
export function subscribeNativePushTokenChanges(
  onToken: (token: string, apnsEnvironment?: ApnsEnvironment) => void,
): () => void {
  const notifications = loadExpoNotificationsJs();
  if (!notifications?.addPushTokenListener) return () => {};
  try {
    const sub = notifications.addPushTokenListener((device) => {
      const token = typeof device?.data === 'string' ? device.data.trim() : '';
      if (!token) return;
      if (device?.type === 'ios') {
        void resolveIosApnsEnvironment().then((env) => onToken(token, env));
      } else {
        onToken(token);
      }
    });
    return () => sub?.remove?.();
  } catch {
    return () => {};
  }
}

/**
 * Runtime-safe bridge to `TideHandPushSeal` native module (iOS shared Keychain
 * Access Group & Android Keystore EncryptedSharedPreferences) so background
 * notification extensions can decrypt sealed pushes without waking JS (M14 §7).
 */
export function createNativePushSealBridge(): NativePushSealSyncAdapter {
  return {
    async setHostSecret(hostId: string, secretB64u: string) {
      const mod = requireOptionalNativeModule<OptionalPushSealNativeModule>('TideHandPushSeal');
      if (mod?.setHostSecret) {
        await mod.setHostSecret(hostId, secretB64u).catch(() => {});
      }
    },
    async deleteHostSecret(hostId: string) {
      const mod = requireOptionalNativeModule<OptionalPushSealNativeModule>('TideHandPushSeal');
      if (mod?.deleteHostSecret) {
        await mod.deleteHostSecret(hostId).catch(() => {});
      }
    },
    async syncNotificationPreferences(prefs: NativeNotificationPreferences) {
      const mod = requireOptionalNativeModule<OptionalPushSealNativeModule>('TideHandPushSeal');
      if (mod?.syncNotificationPreferences) {
        await mod.syncNotificationPreferences(prefs).catch(() => {});
      }
    },
    async syncNotificationAvatars(hostId: string, entries: NativeNotificationAvatarEntry[]) {
      const mod = requireOptionalNativeModule<OptionalPushSealNativeModule>('TideHandPushSeal');
      if (mod?.syncNotificationAvatars) {
        await mod.syncNotificationAvatars(hostId, entries).catch(() => {});
      }
    },
  };
}
