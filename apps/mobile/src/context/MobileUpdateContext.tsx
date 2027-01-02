import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, AppState, Linking, Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Network from 'expo-network';
import { mobileToast } from '../components/toast/toastStore';
import { tMobile, translateMobile } from '../i18n';
import { useHostSessionStore } from '../stores/remoteStores';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import { resolveMobileBuildInfo } from '../features/diagnostics/buildInfo';
import {
  cancelNativeApkDownload,
  downloadAndInstallVerifiedApk,
  inspectCachedApkUpdate,
  isInAppApkInstallerSupported,
  isNativeResumableApkSupported,
  pauseNativeApkDownload,
} from '../features/updates/androidInstallerBridge';
import { getForcedUpdateTarget } from '../features/updates/forcedUpdateStore';
import {
  createMobileUpdateService,
  type ExpoUpdatesAdapter,
  type MobileApplyUpdateResult,
  type MobileUpdateService,
  type MobileUpdateSnapshot,
} from '../features/updates/mobileUpdateService';
import { formatMobileUpdateBytes } from '../features/updates/updateToastFeedback';

const CELLULAR_CONFIRM_THRESHOLD_BYTES = 50 * 1024 * 1024;

function createRuntimeExpoUpdatesAdapter(): ExpoUpdatesAdapter {
  try {
    // Load dynamically so Expo Go / unit-test runtimes without native expo-updates still boot cleanly.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Updates = require('expo-updates') as {
      isEnabled?: boolean;
      isEmbeddedLaunch?: boolean;
      isEmergencyLaunch?: boolean;
      updateId?: string | null;
      runtimeVersion?: string | null;
      channel?: string | null;
      manifest?: { metadata?: { commit?: string } } | null;
      checkForUpdateAsync?: () => Promise<{
        isAvailable: boolean;
        isRollBackToEmbedded?: boolean;
        manifest?: { id?: string };
      }>;
      fetchUpdateAsync?: () => Promise<{ isNew: boolean; manifest?: { id?: string } }>;
      reloadAsync?: () => Promise<void>;
    };
    return {
      get isEnabled() {
        return !__DEV__ && Boolean(Updates.isEnabled);
      },
      get isEmbeddedLaunch() {
        return Updates.isEmbeddedLaunch ?? true;
      },
      get isEmergencyLaunch() {
        return Boolean(Updates.isEmergencyLaunch);
      },
      get updateId() {
        return Updates.updateId ?? null;
      },
      get runtimeVersion() {
        return Updates.runtimeVersion ?? null;
      },
      get channel() {
        return Updates.channel ?? null;
      },
      get manifestCommit() {
        const commit = Updates.manifest?.metadata?.commit;
        return typeof commit === 'string' && commit.trim() ? commit.trim() : null;
      },
      async checkForUpdateAsync() {
        if (!Updates.checkForUpdateAsync) return { isAvailable: false };
        return Updates.checkForUpdateAsync();
      },
      async fetchUpdateAsync() {
        if (!Updates.fetchUpdateAsync) return { isNew: false };
        return Updates.fetchUpdateAsync();
      },
      async reloadAsync() {
        if (Updates.reloadAsync) {
          await Updates.reloadAsync();
        }
      },
    };
  } catch {
    return {
      isEnabled: false,
      isEmbeddedLaunch: true,
      isEmergencyLaunch: false,
      updateId: null,
      runtimeVersion: null,
      channel: null,
      manifestCommit: null,
      checkForUpdateAsync: async () => ({ isAvailable: false }),
      fetchUpdateAsync: async () => ({ isNew: false }),
      reloadAsync: async () => {},
    };
  }
}

interface MobileUpdateContextValue {
  snapshot: MobileUpdateSnapshot;
  checkNow: () => Promise<MobileUpdateSnapshot>;
  applyUpdate: () => Promise<MobileApplyUpdateResult>;
  applyForcedUpdate: () => Promise<MobileApplyUpdateResult>;
  pauseApkDownload: () => Promise<void>;
  resumeApkDownload: () => Promise<MobileApplyUpdateResult>;
  restartApkDownload: () => Promise<MobileApplyUpdateResult>;
  openExternalApkFallback: () => Promise<MobileApplyUpdateResult>;
  dismissUpdate: () => Promise<void>;
  setPreferences: (patch: { autoOtaEnabled?: boolean }) => Promise<void>;
}

const MobileUpdateContext = createContext<MobileUpdateContextValue | null>(null);

type CellularConfirmOutcome = 'not_needed' | 'approved' | 'rejected';

async function confirmCellularDownloadIfNeeded(remainingBytes: number | null): Promise<CellularConfirmOutcome> {
  if (Platform.OS !== 'android') return 'not_needed';
  if (remainingBytes !== null && remainingBytes <= CELLULAR_CONFIRM_THRESHOLD_BYTES) return 'not_needed';
  try {
    const net = await Network.getNetworkStateAsync();
    if (net.type !== Network.NetworkStateType.CELLULAR) return 'not_needed';
  } catch {
    return 'not_needed';
  }
  const language = useHostSessionStore.getState().language;
  const sizeLabel = formatMobileUpdateBytes(remainingBytes ?? 120 * 1024 * 1024);
  return await new Promise<CellularConfirmOutcome>((resolve) => {
    Alert.alert(
      translateMobile(language, 'updateApkCellularTitle'),
      translateMobile(language, 'updateApkCellularBody', { size: sizeLabel }),
      [
        { text: tMobile(language, 'common.action.cancel'), style: 'cancel', onPress: () => resolve('rejected') },
        { text: translateMobile(language, 'updateApkCellularContinue'), onPress: () => resolve('approved') },
      ],
    );
  });
}

export function MobileUpdateProvider(props: { children: React.ReactNode }) {
  const serviceRef = useRef<MobileUpdateService | null>(null);
  const cellularApprovedVersionRef = useRef<string | null>(null);
  if (!serviceRef.current) {
    const extra = (Constants.expoConfig?.extra ?? {}) as { otaPolicyBaseUrl?: string };
    const platform: 'ios' | 'android' = Platform.OS === 'android' ? 'android' : 'ios';
    const buildInfo = resolveMobileBuildInfo({
      appVersion: Constants.expoConfig?.version ?? '0.1.0',
      platform,
      iosBuildNumber: Constants.expoConfig?.ios?.buildNumber,
      androidVersionCode: Constants.expoConfig?.android?.versionCode,
      envCommit: process.env.EXPO_PUBLIC_GIT_COMMIT,
    });
    const inAppApkInstallerSupported = platform === 'android' && isInAppApkInstallerSupported();
    const nativeResumable = inAppApkInstallerSupported && isNativeResumableApkSupported();
    serviceRef.current = createMobileUpdateService({
      appVersion: buildInfo.appVersion,
      buildNumber: buildInfo.buildNumber,
      gitCommit: buildInfo.gitCommit,
      platform,
      storage: getSharedMobilePrefsStorage(),
      updates: createRuntimeExpoUpdatesAdapter(),
      officialPolicyBaseUrl: extra.otaPolicyBaseUrl || undefined,
      inAppApkInstallerSupported,
      ...(nativeResumable
        ? {
            inspectCachedApk: inspectCachedApkUpdate,
            pauseApkDownload: pauseNativeApkDownload,
            cancelApkDownload: cancelNativeApkDownload,
          }
        : {}),
      installApk: inAppApkInstallerSupported
        ? async ({ version, apkUrl, fallbackApkUrl, sha256, expectedSize, onProgress, onStage }) => {
            const lang = useHostSessionStore.getState().language;
            return downloadAndInstallVerifiedApk(
              {
                version,
                apkUrl,
                fallbackApkUrl,
                sha256,
                expectedSize,
                notificationTitle: translateMobile(lang, 'updateApkNotificationTitle', { version }),
                pauseLabel: translateMobile(lang, 'updateApkPauseAction'),
                cancelLabel: tMobile(lang, 'common.action.cancel'),
              },
              { onProgress, onStage },
            );
          }
        : undefined,
      openUrl: async (url) => {
        await Linking.openURL(url);
      },
      onChange: (next) => setSnapshot(next),
    });
  }

  const [snapshot, setSnapshot] = useState<MobileUpdateSnapshot>(() => serviceRef.current!.getSnapshot());

  useEffect(() => {
    const service = serviceRef.current!;
    void service.initialize().then(() => {
      // Background non-blocking check after startup hydration.
      void service.checkForUpdates({ manual: false });
    });

    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void service.checkForUpdates({ manual: false });
      }
    });

    let resumeTimer: ReturnType<typeof setTimeout> | null = null;
    const netSub =
      Platform.OS === 'android'
        ? Network.addNetworkStateListener((netState) => {
            const current = service.getSnapshot();
            const isOnline = netState.isConnected === true && netState.isInternetReachable !== false;
            const isWifi = netState.type === Network.NetworkStateType.WIFI;
            const isCellular = netState.type === Network.NetworkStateType.CELLULAR;
            const forcedTarget = getForcedUpdateTarget();
            const targetVersion =
              forcedTarget?.latestVersion ??
              (current.pendingUpdate?.kind === 'store_available' ? current.pendingUpdate.version : null);

            // Pause active large Wi-Fi download when transitioning onto cellular unless approved.
            if (
              current.installingApk &&
              current.apkInstallStage === 'downloading' &&
              isCellular &&
              cellularApprovedVersionRef.current !== targetVersion
            ) {
              const remaining =
                current.apkTotalBytes !== null
                  ? Math.max(0, current.apkTotalBytes - current.apkDownloadedBytes)
                  : CELLULAR_CONFIRM_THRESHOLD_BYTES + 1;
              if (remaining > CELLULAR_CONFIRM_THRESHOLD_BYTES) {
                void service.pauseApkDownload('cellular');
                const lang = useHostSessionStore.getState().language;
                mobileToast.info(translateMobile(lang, 'updateApkPausedCellular'), { id: 'mobile-update-cellular' });
              }
              return;
            }

            // Auto-resume network- or cellular-paused downloads once eligible connectivity returns.
            if (
              isOnline &&
              current.apkInstallStage === 'paused' &&
              (current.apkPauseReason === 'network' || (current.apkPauseReason === 'cellular' && isWifi))
            ) {
              const remaining =
                current.apkTotalBytes !== null ? Math.max(0, current.apkTotalBytes - current.apkDownloadedBytes) : null;
              const allowAutoResume =
                isWifi ||
                cellularApprovedVersionRef.current === targetVersion ||
                (remaining !== null && remaining <= CELLULAR_CONFIRM_THRESHOLD_BYTES);
              if (allowAutoResume) {
                if (resumeTimer) clearTimeout(resumeTimer);
                resumeTimer = setTimeout(() => {
                  resumeTimer = null;
                  void service.onNetworkBecameOnline({ isWifi });
                }, 2_000);
              }
            }
          })
        : null;

    return () => {
      appStateSub.remove();
      netSub?.remove();
      if (resumeTimer) clearTimeout(resumeTimer);
    };
  }, []);

  const maybeConfirmCellular = useCallback(async (forceFullSize = false): Promise<boolean> => {
    const snap = serviceRef.current!.getSnapshot();
    const forced = getForcedUpdateTarget();
    const target = forced
      ? { version: forced.latestVersion, apkSize: forced.apkSize, canInstallInApp: forced.canInstallInApp }
      : snap.pendingUpdate?.kind === 'store_available'
        ? {
            version: snap.pendingUpdate.version,
            apkSize: snap.pendingUpdate.apkSize,
            canInstallInApp: snap.pendingUpdate.canInstallInApp,
          }
        : null;
    if (!target?.canInstallInApp) return true;
    if (snap.apkInstallStage === 'ready_to_install') return true;
    if (cellularApprovedVersionRef.current === target.version) return true;
    const total = snap.apkTotalBytes ?? target.apkSize ?? null;
    const remaining = total !== null ? Math.max(0, total - (forceFullSize ? 0 : snap.apkDownloadedBytes)) : null;
    const outcome = await confirmCellularDownloadIfNeeded(remaining);
    if (outcome === 'rejected') return false;
    // Only record explicit cellular approval so Wi-Fi starts still pause if switched to cellular later.
    if (outcome === 'approved') {
      cellularApprovedVersionRef.current = target.version;
    }
    return true;
  }, []);

  const checkNow = useCallback(async () => {
    return serviceRef.current!.checkForUpdates({ manual: true });
  }, []);

  const applyUpdate = useCallback(async (): Promise<MobileApplyUpdateResult> => {
    if (!(await maybeConfirmCellular(false))) return { applied: false, paused: true };
    return serviceRef.current!.applyPendingUpdate();
  }, [maybeConfirmCellular]);

  const applyForcedUpdate = useCallback(async (): Promise<MobileApplyUpdateResult> => {
    if (!(await maybeConfirmCellular(false))) return { applied: false, paused: true };
    return serviceRef.current!.applyForcedUpdate();
  }, [maybeConfirmCellular]);

  const pauseApkDownload = useCallback(async () => {
    await serviceRef.current!.pauseApkDownload();
  }, []);

  const resumeApkDownload = useCallback(async (): Promise<MobileApplyUpdateResult> => {
    if (!(await maybeConfirmCellular(false))) return { applied: false, paused: true };
    return serviceRef.current!.resumeApkDownload();
  }, [maybeConfirmCellular]);

  const restartApkDownload = useCallback(async (): Promise<MobileApplyUpdateResult> => {
    if (!(await maybeConfirmCellular(true))) return { applied: false, paused: true };
    return serviceRef.current!.restartApkDownload();
  }, [maybeConfirmCellular]);

  const openExternalApkFallback = useCallback(async (): Promise<MobileApplyUpdateResult> => {
    return serviceRef.current!.openExternalApkFallback();
  }, []);

  const dismissUpdate = useCallback(async () => {
    await serviceRef.current!.dismissPendingUpdate();
  }, []);

  const setPreferences = useCallback(async (patch: { autoOtaEnabled?: boolean }) => {
    await serviceRef.current!.updatePreferences(patch);
  }, []);

  const value = useMemo(
    () => ({
      snapshot,
      checkNow,
      applyUpdate,
      applyForcedUpdate,
      pauseApkDownload,
      resumeApkDownload,
      restartApkDownload,
      openExternalApkFallback,
      dismissUpdate,
      setPreferences,
    }),
    [
      snapshot,
      checkNow,
      applyUpdate,
      applyForcedUpdate,
      pauseApkDownload,
      resumeApkDownload,
      restartApkDownload,
      openExternalApkFallback,
      dismissUpdate,
      setPreferences,
    ],
  );

  return <MobileUpdateContext.Provider value={value}>{props.children}</MobileUpdateContext.Provider>;
}

export function useMobileUpdates(): MobileUpdateContextValue {
  const ctx = useContext(MobileUpdateContext);
  if (!ctx) throw new Error('useMobileUpdates must be used within MobileUpdateProvider');
  return ctx;
}
