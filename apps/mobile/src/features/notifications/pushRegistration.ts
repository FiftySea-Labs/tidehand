import {
  decodeBase64Url,
  encodeBase64Url,
  type ApnsEnvironment,
  type RemoteCryptoProvider,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { mobileCryptoProvider } from '../../transport/mobileCrypto';
import type { SecretStorageAdapter } from '../../transport/secureStore';

import type { MobileLanguage } from '../../i18n';
import {
  clearNotificationAvatarSyncDigest,
  type NativeNotificationAvatarEntry,
  type NativeNotificationPreferences,
} from './notificationAvatarSync';

const pushSealSecretKey = (hostId: string) => `tidehand.push.seal.${hostId}`;

export interface PushRegistrationStatus {
  registered: boolean;
  reason?: 'native_module_unavailable' | 'permission_denied' | 'token_unavailable' | 'host_unsupported';
}

export type NativePushTokenResolver = () => Promise<
  | { ok: true; token: string; apnsEnvironment?: ApnsEnvironment }
  | { ok: false; reason: 'native_module_unavailable' | 'permission_denied' | 'token_unavailable' }
>;

export interface NativePushSealSyncAdapter {
  setHostSecret(hostId: string, secretB64u: string): Promise<void>;
  deleteHostSecret(hostId: string): Promise<void>;
  syncNotificationPreferences?(prefs: NativeNotificationPreferences): Promise<void>;
  syncNotificationAvatars?(hostId: string, entries: NativeNotificationAvatarEntry[]): Promise<void>;
}

/**
 * Retrieves or generates a per-host 32-byte random `pushSealSecret` persisted
 * in SecureStore (and optionally mirrored to App Group Keychain / Android
 * Keystore via `nativeSealSync`) for E2EE sealed push decryption (M14 §3 & §7).
 */
export async function ensureHostPushSealSecret(
  secrets: SecretStorageAdapter,
  hostId: string,
  nativeSealSync?: NativePushSealSyncAdapter,
  crypto: RemoteCryptoProvider = mobileCryptoProvider,
): Promise<{ secretBytes: Uint8Array; secretB64u: string }> {
  const existing = await secrets.getItemAsync(pushSealSecretKey(hostId));
  if (existing) {
    const decoded = decodeBase64Url(existing);
    if (decoded && decoded.byteLength === 32) {
      await nativeSealSync?.setHostSecret(hostId, existing).catch(() => {});
      return { secretBytes: decoded, secretB64u: existing };
    }
  }
  const secretBytes = crypto.randomBytes(32);
  const secretB64u = encodeBase64Url(secretBytes);
  await secrets.setItemAsync(pushSealSecretKey(hostId), secretB64u);
  await nativeSealSync?.setHostSecret(hostId, secretB64u).catch(() => {});
  return { secretBytes, secretB64u };
}

export async function getStoredPushSealSecret(
  secrets: SecretStorageAdapter,
  hostId: string,
): Promise<Uint8Array | null> {
  const existing = await secrets.getItemAsync(pushSealSecretKey(hostId));
  if (!existing) return null;
  const decoded = decodeBase64Url(existing);
  return decoded && decoded.byteLength === 32 ? decoded : null;
}

export async function clearHostPushSealSecret(
  secrets: SecretStorageAdapter,
  hostId: string,
  nativeSealSync?: NativePushSealSyncAdapter,
): Promise<void> {
  clearNotificationAvatarSyncDigest(hostId);
  await Promise.all([
    secrets.deleteItemAsync(pushSealSecretKey(hostId)).catch(() => {}),
    nativeSealSync?.deleteHostSecret(hostId).catch(() => {}) ?? Promise.resolve(),
  ]);
}

/**
 * Pure protocol registration helper for E2EE sealed push over the established
 * encrypted RPC session (M14 §3 & §7).
 */
export async function registerHostSealedPush(params: {
  hostId: string;
  platform: 'ios' | 'android';
  rpc: RemoteRpcClient;
  secrets: SecretStorageAdapter;
  locale?: MobileLanguage;
  pushTokenOverride?: string;
  apnsEnvironmentOverride?: ApnsEnvironment;
  resolveNativeToken?: NativePushTokenResolver;
  nativeSealSync?: NativePushSealSyncAdapter;
}): Promise<PushRegistrationStatus> {
  let pushToken = params.pushTokenOverride?.trim() ?? '';
  let apnsEnvironment = params.apnsEnvironmentOverride;

  if (!pushToken) {
    if (!params.resolveNativeToken) {
      return { registered: false, reason: 'native_module_unavailable' };
    }
    const resolved = await params.resolveNativeToken();
    if (!resolved.ok) {
      return { registered: false, reason: resolved.reason };
    }
    pushToken = resolved.token;
    apnsEnvironment ??= resolved.apnsEnvironment;
  }

  const { secretB64u } = await ensureHostPushSealSecret(params.secrets, params.hostId, params.nativeSealSync);
  try {
    await params.rpc.invoke('remote.pushRegister', {
      platform: params.platform,
      pushToken,
      pushSealSecret: secretB64u,
      ...(params.platform === 'ios' && apnsEnvironment ? { apnsEnvironment } : {}),
      ...(params.locale ? { locale: params.locale } : {}),
      categories: ['attention', 'run'],
    });
    return { registered: true };
  } catch {
    return { registered: false, reason: 'host_unsupported' };
  }
}

export async function unregisterHostSealedPush(params: {
  hostId: string;
  rpc?: RemoteRpcClient | null;
  secrets: SecretStorageAdapter;
  nativeSealSync?: NativePushSealSyncAdapter;
}): Promise<void> {
  if (params.rpc) {
    await params.rpc.invoke('remote.pushUnregister', {}).catch(() => {});
  }
  await clearHostPushSealSecret(params.secrets, params.hostId, params.nativeSealSync);
}
