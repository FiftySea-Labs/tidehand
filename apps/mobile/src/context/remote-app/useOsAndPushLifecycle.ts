import { useEffect } from 'react';
import * as Network from 'expo-network';
import type { MobileNetworkKind, RelayEnvironment } from '@tidehand/remote-protocol';
import type { createDebouncedMetaPersister } from '../../features/cache/workspaceCacheBridge';
import type { bindSharedMobileDraftStore } from '../../features/composer/draftStore';
import type { createMultiHostPool } from '../../features/hosts/hostPool';
import {
  createHostPushRegistrationDeduplicator,
  createNativePushSealBridge,
  subscribeNativePushTokenChanges,
} from '../../features/notifications/nativePushToken';
import {
  presentLocalNotification,
  registerNotificationCategories,
  startNotificationResponseListener,
} from '../../features/notifications/notificationRuntime';
import { registerHostSealedPush, type PushRegistrationStatus } from '../../features/notifications/pushRegistration';
import { runBackgroundQuickApproval } from '../../features/notifications/quickApprovalRunner';
import type { createMobileHostManager } from '../../features/security/hostManager';
import { resolveMobileEffectiveRelayUrl } from '../../features/testing/testEnvironment';
import { clearFormatCaches, type MobileLanguage } from '../../i18n';
import { connectPairedHost, MOBILE_REMOTE_CAPABILITIES, type ConnectedHostSession } from '../../transport/connectHost';
import { resolveMobileDeviceIdentity } from '../../transport/deviceInfo';
import type { createMobileSecretStorage } from '../../transport/persistentStorage';
import type { PairedHostCredential } from '../../transport/secureStore';
import { subscribeEffectiveAppState } from './appForegroundState';
import { mapAppState, mapNetworkState } from './helpers';

export function useOsAndPushLifecycle(params: {
  language: MobileLanguage;
  testEntryEnabled: boolean;
  secretStorage: ReturnType<typeof createMobileSecretStorage>;
  nativePushSealBridge: ReturnType<typeof createNativePushSealBridge>;
  metaPersister: ReturnType<typeof createDebouncedMetaPersister>;
  draftStore: ReturnType<typeof bindSharedMobileDraftStore>;
  hostManager: ReturnType<typeof createMobileHostManager>;
  poolRef: { current: ReturnType<typeof createMultiHostPool> | null };
  connectionsByHostRef: { current: Map<string, ConnectedHostSession> };
  credsByHostRef: { current: Map<string, PairedHostCredential> };
  activeHostRef: { current: PairedHostCredential | null };
  relayEnvRef: { current: RelayEnvironment };
  networkKindRef: { current: MobileNetworkKind };
  lanHintsByHostRef: { current: Map<string, string[]> };
  tryUpgradeLanRef: { current: ((hostId: string) => void) | null };
  languageRef: { current: MobileLanguage };
  setPushStatus: (status: PushRegistrationStatus | null) => void;
  onForegroundActive: () => void;
  onOpenDeepLink: (deepLink: string) => void;
}): void {
  const {
    language,
    testEntryEnabled,
    secretStorage,
    nativePushSealBridge,
    metaPersister,
    draftStore,
    hostManager,
    poolRef,
    connectionsByHostRef,
    credsByHostRef,
    activeHostRef,
    relayEnvRef,
    networkKindRef,
    lanHintsByHostRef,
    tryUpgradeLanRef,
    languageRef,
    setPushStatus,
    onForegroundActive,
    onOpenDeepLink,
  } = params;

  // Observe OS network transitions and AppState lifecycle (M08 + M15).
  useEffect(() => {
    let mounted = true;
    void Network.getNetworkStateAsync()
      .then((state) => {
        if (!mounted) return;
        const kind = mapNetworkState(state);
        networkKindRef.current = kind;
        void poolRef.current?.onNetworkChange(kind);
      })
      .catch(() => {});

    const netSub = Network.addNetworkStateListener((state) => {
      const kind = mapNetworkState(state);
      networkKindRef.current = kind;
      void poolRef.current?.onNetworkChange(kind);
      if (kind === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    const offAppState = subscribeEffectiveAppState((next) => {
      const mapped = mapAppState(next);
      if (mapped === 'active') {
        clearFormatCaches();
        onForegroundActive();
      } else {
        void metaPersister.flushAll().catch(() => {});
        void draftStore.flushAll().catch(() => {});
      }
      void poolRef.current?.onAppStateChange(mapped);
      if (mapped === 'active' && networkKindRef.current === 'wifi' && activeHostRef.current) {
        setTimeout(() => {
          if (activeHostRef.current) tryUpgradeLanRef.current?.(activeHostRef.current.hostId);
        }, 300);
      }
    });

    return () => {
      mounted = false;
      netSub.remove();
      offAppState();
    };
  }, []);

  // Register interactive L2 approval categories, push token rotation, and OS notification tap/actions (M14).
  useEffect(() => {
    void registerNotificationCategories(language);
  }, [language]);

  useEffect(() => {
    const { platform } = resolveMobileDeviceIdentity();
    const pushDedupe = createHostPushRegistrationDeduplicator();
    const offToken = subscribeNativePushTokenChanges((token, apnsEnvironment) => {
      // Prune entries for hosts that are no longer connected so reconnecting hosts re-register cleanly.
      const connectedIds = new Set(connectionsByHostRef.current.keys());
      for (const hostId of credsByHostRef.current.keys()) {
        if (!connectedIds.has(hostId)) {
          pushDedupe.clearHost(hostId);
        }
      }
      for (const [hostId, conn] of connectionsByHostRef.current.entries()) {
        if (!pushDedupe.shouldRegister(hostId, token, apnsEnvironment)) continue;
        pushDedupe.markRegistered(hostId, token, apnsEnvironment);
        void registerHostSealedPush({
          hostId,
          platform,
          rpc: conn.rpc,
          secrets: secretStorage,
          pushTokenOverride: token,
          apnsEnvironmentOverride: apnsEnvironment,
          nativeSealSync: nativePushSealBridge,
        })
          .then((res) => {
            if (!res.registered) {
              pushDedupe.clearHost(hostId);
            }
            if (activeHostRef.current?.hostId === hostId) setPushStatus(res);
          })
          .catch(() => {
            pushDedupe.clearHost(hostId);
          });
      }
    });

    const offResponse = startNotificationResponseListener((action) => {
      if (action.kind === 'open_deeplink') {
        onOpenDeepLink(action.deepLink);
        return;
      }

      void runBackgroundQuickApproval({
        hostId: action.hostId,
        attentionId: action.attentionId,
        decision: action.decision,
        requiresUnlock: action.requiresUnlock,
        requestId: action.requestId,
        language: languageRef.current,
        budgetMs: 12_000,
        getExistingRpc: (targetHostId) => connectionsByHostRef.current.get(targetHostId)?.rpc ?? null,
        connectEphemeralHost: async (targetHostId, timeoutMs) => {
          const cred =
            credsByHostRef.current.get(targetHostId) ??
            (await hostManager.listHosts().catch(() => [])).find((h) => h.hostId === targetHostId);
          if (!cred) return null;
          const effectiveCred: PairedHostCredential = {
            ...cred,
            relayUrl: resolveMobileEffectiveRelayUrl(cred.relayUrl, testEntryEnabled, relayEnvRef.current),
          };
          const session = await connectPairedHost({
            cred: effectiveCred,
            dynamicLanHints: lanHintsByHostRef.current.get(targetHostId),
            networkKind: networkKindRef.current,
            lanTimeoutMs: Math.min(timeoutMs, 1_400),
            handshakeTimeoutMs: timeoutMs,
            appVersion: '0.1.0',
            capabilities: MOBILE_REMOTE_CAPABILITIES,
          });
          return {
            rpc: session.rpc,
            close: (code, reason) => session.close(code, reason),
          };
        },
        notifyOutcome: (title, body) => presentLocalNotification(title, body),
      }).catch(() => {});
    });

    return () => {
      offToken();
      offResponse();
    };
  }, []);
}
