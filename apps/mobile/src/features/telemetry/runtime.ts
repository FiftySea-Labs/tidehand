/**
 * Runtime singleton binding Mobile telemetry to `expo-secure-store`,
 * `expo-file-system`, `AppState`, and React Native's global `ErrorUtils`.
 */

import { useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import * as FileSystem from 'expo-file-system';
import * as SecureStore from 'expo-secure-store';
import type { AppActiveTrigger, CaptureCrashContext, DailyFeatureKey, OnboardingStepName } from '@tidehand/telemetry';
import { currentMobileLanguage } from '../../i18n';
import { resolveMobileBuildInfo } from '../diagnostics/buildInfo';
import { buildMobileRemoteConnectEvent, buildMobileStartupEvent } from './healthSignals';
import {
  createMobileTelemetryController,
  MOBILE_TELEMETRY_STORAGE_KEY,
  type MobileTelemetryPublicState,
} from './mobileTelemetry';

const QUEUE_FILE_PATH = `${FileSystem.documentDirectory ?? FileSystem.cacheDirectory ?? ''}tidehand-telemetry-queue-v1.json`;

let cachedAppearance: { mode?: string; preset?: string } = { mode: 'auto', preset: 'stone' };

export function syncMobileTelemetryAppearance(appearance: { mode?: string; preset?: string }): void {
  cachedAppearance = appearance;
}

function readExpoUpdatesRuntime(): { isEmbeddedLaunch: boolean; updateId: string | null } {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Updates = require('expo-updates') as { isEmbeddedLaunch?: boolean; updateId?: string | null };
    return {
      isEmbeddedLaunch: Updates?.isEmbeddedLaunch ?? true,
      updateId: typeof Updates?.updateId === 'string' && Updates.updateId.trim() ? Updates.updateId.trim() : null,
    };
  } catch {
    return { isEmbeddedLaunch: true, updateId: null };
  }
}

function resolveRuntimeMetadata() {
  const platform: 'ios' | 'android' = Platform.OS === 'android' ? 'android' : 'ios';
  const updates = readExpoUpdatesRuntime();
  const build = resolveMobileBuildInfo({
    appVersion: Constants.expoConfig?.version,
    platform,
    iosBuildNumber: Constants.expoConfig?.ios?.buildNumber,
    androidVersionCode: Constants.expoConfig?.android?.versionCode,
    envCommit: process.env.EXPO_PUBLIC_GIT_COMMIT,
    isEmbeddedLaunch: updates.isEmbeddedLaunch,
  });
  const otaUpdateId = updates.isEmbeddedLaunch ? 'embedded' : (updates.updateId ?? 'embedded');
  const osVersionRaw = String(Platform.Version ?? '0');
  const osVersionMajor = /^(\d{1,3})/.exec(osVersionRaw)?.[1] ?? '0';
  return { platform, build, otaUpdateId, osVersionMajor };
}

const meta = resolveRuntimeMetadata();

const singleton = createMobileTelemetryController({
  platform: meta.platform,
  appVersion: meta.build.appVersion,
  gitCommit: meta.build.gitCommit,
  buildNumber: meta.build.buildNumber,
  otaUpdateId: meta.otaUpdateId,
  osVersionMajor: meta.osVersionMajor,
  endpointRaw: process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENDPOINT ?? '',
  sentryDsnRaw: process.env.EXPO_PUBLIC_TIDEHAND_SENTRY_DSN ?? '',
  environmentRaw: process.env.EXPO_PUBLIC_TIDEHAND_TELEMETRY_ENV ?? 'production',
  getLanguage: () => currentMobileLanguage(),
  getAppearance: () => cachedAppearance,
  storage: {
    // Propagate Keychain / SecureStore read errors so the controller fails CLOSED
    // (`unknown` state) instead of treating an unreadable Keychain as fresh install.
    readPreferences: () => SecureStore.getItemAsync(MOBILE_TELEMETRY_STORAGE_KEY),
    writePreferences: async (raw) => {
      await SecureStore.setItemAsync(MOBILE_TELEMETRY_STORAGE_KEY, raw);
    },
    readQueue: async () => {
      try {
        const info = await FileSystem.getInfoAsync(QUEUE_FILE_PATH);
        if (!info.exists) return null;
        return await FileSystem.readAsStringAsync(QUEUE_FILE_PATH);
      } catch {
        return null;
      }
    },
    writeQueue: async (raw) => {
      await FileSystem.writeAsStringAsync(QUEUE_FILE_PATH, raw);
    },
    clearQueue: async () => {
      await FileSystem.deleteAsync(QUEUE_FILE_PATH, { idempotent: true });
    },
  },
});

let globalHandlersInstalled = false;

function installGlobalJsErrorHook(): void {
  if (globalHandlersInstalled) return;
  globalHandlersInstalled = true;

  const g = globalThis as {
    ErrorUtils?: {
      getGlobalHandler?: () => ((error: unknown, isFatal?: boolean) => void) | undefined;
      setGlobalHandler?: (handler: (error: unknown, isFatal?: boolean) => void) => void;
    };
  };
  const prev = g.ErrorUtils?.getGlobalHandler?.();
  if (typeof g.ErrorUtils?.setGlobalHandler === 'function') {
    g.ErrorUtils.setGlobalHandler((error: unknown, isFatal?: boolean) => {
      void singleton.captureException(error, {
        mechanism: 'mobile.error_utils',
        handled: false,
        level: isFatal ? 'fatal' : 'error',
        errRef: isFatal ? 'mobile/FATAL_JS_ERROR' : 'mobile/UNHANDLED_JS_ERROR',
      });
      prev?.(error, isFatal);
    });
  }

  AppState.addEventListener('change', (nextState) => {
    if (nextState === 'active') {
      singleton.recordActivity('interaction');
    } else if (nextState === 'background' || nextState === 'inactive') {
      singleton.flushDailyFeatures();
      void singleton.flushNow();
    }
  });
}

export async function hydrateMobileTelemetry(): Promise<MobileTelemetryPublicState> {
  installGlobalJsErrorHook();
  return singleton.hydrate();
}

export function captureMobileException(error: unknown, context?: CaptureCrashContext): Promise<boolean> {
  return singleton.captureException(error, context);
}

export function setMobileDiagnosticsEnabled(enabled: boolean): Promise<MobileTelemetryPublicState> {
  return singleton.setDiagnosticsEnabled(enabled);
}

export function setMobileCrashReportsEnabled(enabled: boolean): Promise<MobileTelemetryPublicState> {
  return singleton.setCrashReportsEnabled(enabled);
}

export function resetMobileAnonymousId(): Promise<MobileTelemetryPublicState> {
  return singleton.resetInstallId();
}

export function acknowledgeMobileTelemetryNotice(): Promise<MobileTelemetryPublicState> {
  return singleton.acknowledgeNotice();
}

export function recordMobileActivity(trigger: AppActiveTrigger): boolean {
  return singleton.recordActivity(trigger);
}

export function recordMobileFeatureUsed(feature: DailyFeatureKey): void {
  singleton.recordFeatureUsed(feature);
}

export function recordMobileOnboardingStep(step: OnboardingStepName): boolean {
  return singleton.recordOnboardingStep(step);
}

export function recordMobilePairingOutcome(input: {
  route: 'lan' | 'relay';
  method: 'qr' | 'manual';
  outcome: 'succeeded' | 'failed';
  failCode?: string;
}): boolean {
  return singleton.recordPairingOutcome(input);
}

export function recordMobileStartup(readyMs: number): boolean {
  return singleton.recordEvent(buildMobileStartupEvent(readyMs));
}

export function recordMobileRemoteConnect(input: {
  route: 'lan' | 'overlay' | 'relay' | 'none';
  outcome: 'connected' | 'failed';
  isReconnect: boolean;
  totalMs: number;
  networkKind?: string;
  error?: unknown;
}): boolean {
  return singleton.recordEvent(buildMobileRemoteConnectEvent(input));
}

export function useMobileTelemetryState(): MobileTelemetryPublicState {
  const [state, setState] = useState<MobileTelemetryPublicState>(() => singleton.getSnapshot());
  useEffect(() => {
    setState(singleton.getSnapshot());
    return singleton.subscribe(() => setState(singleton.getSnapshot()));
  }, []);
  return state;
}
