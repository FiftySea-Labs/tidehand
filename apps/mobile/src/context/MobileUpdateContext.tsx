import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Linking, Platform } from 'react-native';
import Constants from 'expo-constants';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import { resolveMobileBuildInfo } from '../features/diagnostics/buildInfo';
import {
  downloadAndInstallVerifiedApk,
  isInAppApkInstallerSupported,
} from '../features/updates/androidInstallerBridge';
import {
  createMobileUpdateService,
  type ExpoUpdatesAdapter,
  type MobileApplyUpdateResult,
  type MobileUpdateService,
  type MobileUpdateSnapshot,
} from '../features/updates/mobileUpdateService';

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
  dismissUpdate: () => Promise<void>;
  setPreferences: (patch: { autoOtaEnabled?: boolean }) => Promise<void>;
}

const MobileUpdateContext = createContext<MobileUpdateContextValue | null>(null);

export function MobileUpdateProvider(props: { children: React.ReactNode }) {
  const serviceRef = useRef<MobileUpdateService | null>(null);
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
    serviceRef.current = createMobileUpdateService({
      appVersion: buildInfo.appVersion,
      buildNumber: buildInfo.buildNumber,
      gitCommit: buildInfo.gitCommit,
      platform,
      storage: getSharedMobilePrefsStorage(),
      updates: createRuntimeExpoUpdatesAdapter(),
      officialPolicyBaseUrl: extra.otaPolicyBaseUrl || undefined,
      inAppApkInstallerSupported,
      installApk: inAppApkInstallerSupported
        ? async ({ version, apkUrl, sha256, onProgress, onStage }) =>
            downloadAndInstallVerifiedApk({ version, apkUrl, sha256 }, { onProgress, onStage })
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

    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        void service.checkForUpdates({ manual: false });
      }
    });
    return () => sub.remove();
  }, []);

  const checkNow = useCallback(async () => {
    return serviceRef.current!.checkForUpdates({ manual: true });
  }, []);

  const applyUpdate = useCallback(async () => {
    return serviceRef.current!.applyPendingUpdate();
  }, []);

  const applyForcedUpdate = useCallback(async () => {
    return serviceRef.current!.applyForcedUpdate();
  }, []);

  const dismissUpdate = useCallback(async () => {
    await serviceRef.current!.dismissPendingUpdate();
  }, []);

  const setPreferences = useCallback(async (patch: { autoOtaEnabled?: boolean }) => {
    await serviceRef.current!.updatePreferences(patch);
  }, []);

  const value = useMemo(
    () => ({ snapshot, checkNow, applyUpdate, applyForcedUpdate, dismissUpdate, setPreferences }),
    [snapshot, checkNow, applyUpdate, applyForcedUpdate, dismissUpdate, setPreferences],
  );

  return <MobileUpdateContext.Provider value={value}>{props.children}</MobileUpdateContext.Provider>;
}

export function useMobileUpdates(): MobileUpdateContextValue {
  const ctx = useContext(MobileUpdateContext);
  if (!ctx) throw new Error('useMobileUpdates must be used within MobileUpdateProvider');
  return ctx;
}
