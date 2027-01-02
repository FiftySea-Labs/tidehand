import type React from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler, Platform, Pressable, StyleSheet, Text, View, type AppStateStatus } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import type { MobileAppState } from '@tidehand/remote-protocol';
import { setKeyCommandBlocker } from '../features/keyboard/keyCommands';
import { notifyAppLockPreferenceChanged } from '../features/projects/quick-capture/widgetSnapshotSync';
import {
  createAppLockController,
  type AppLockController,
  type AppLockState,
  type AppLockTimeoutPreset,
} from '../features/security/appLock';
import { translateMobile } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { getSharedMobilePrefsStorage } from '../transport/persistentStorage';
import { Reicon } from './Reicon';

const APP_LOCK_STORAGE_KEY = 'tidehand.mobile.applock.v1';
const storage = getSharedMobilePrefsStorage();

function mapAppState(state: AppStateStatus): MobileAppState {
  if (state === 'active') return 'active';
  if (state === 'inactive') return 'inactive';
  return 'background';
}

function isValidTimeout(raw: unknown): raw is AppLockTimeoutPreset {
  return raw === 'off' || raw === 'immediate' || raw === '1m' || raw === '5m';
}

interface AppLockContextValue {
  timeout: AppLockTimeoutPreset;
  locked: boolean;
  privacyShieldVisible: boolean;
  setTimeoutPreset: (preset: AppLockTimeoutPreset) => void;
  unlock: () => Promise<boolean>;
}

const AppLockContext = createContext<AppLockContextValue | null>(null);

/**
 * Root biometric app lock & background privacy veil provider (M16 §3.1).
 * Persists user-selected timeout preset, shields phones on `inactive`/`background`
 * while keeping iPad Split View / Stage Manager `inactive` windows unobstructed
 * (shielding iPad on `background` and lock), and blocks hardware keyboard shortcuts
 * whenever the lock veil is visible.
 */
export function AppLockProvider(props: { children: React.ReactNode; language?: 'en' | 'zh-CN' }) {
  const { theme } = useMobileTheme();
  const initialSyncTimeout: AppLockTimeoutPreset = (() => {
    const raw = storage.getItemSync(APP_LOCK_STORAGE_KEY);
    return isValidTimeout(raw) ? raw : 'off';
  })();
  const [lockState, setLockState] = useState<AppLockState>({
    timeout: initialSyncTimeout,
    locked: false,
    privacyShieldVisible: false,
    unlocking: false,
  });

  const controllerRef = useRef<AppLockController | null>(null);
  if (!controllerRef.current) {
    const isIpad = Platform.OS === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);
    controllerRef.current = createAppLockController({
      initialTimeout: initialSyncTimeout,
      shieldOnInactive: !isIpad,
      authenticator: {
        async isAvailable() {
          const hasHardware = await LocalAuthentication.hasHardwareAsync().catch(() => false);
          if (!hasHardware) return false;
          return LocalAuthentication.isEnrolledAsync().catch(() => false);
        },
        async authenticate(promptMessage: string) {
          const res = await LocalAuthentication.authenticateAsync({
            promptMessage,
            disableDeviceFallback: false,
          }).catch(() => ({ success: false as const, error: 'BIOMETRIC_ERROR' }));
          return res.success ? { success: true } : { success: false, error: res.error };
        },
      },
      onChange: (next) => setLockState(next),
    });
  }

  useEffect(() => {
    let mounted = true;
    void Promise.resolve(storage.getItem(APP_LOCK_STORAGE_KEY))
      .then((raw) => {
        if (!mounted || !isValidTimeout(raw)) return;
        controllerRef.current?.setTimeoutPreset(raw);
        notifyAppLockPreferenceChanged();
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  const lang = props.language ?? 'en';

  const unlock = useCallback(async () => {
    const prompt = translateMobile(lang, 'appLockUnlockAction');
    return (await controllerRef.current?.unlock(prompt)) ?? true;
  }, [lang]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      const mapped = mapAppState(next);
      controllerRef.current?.onAppStateChange(mapped);
      if (mapped === 'active' && controllerRef.current?.state.locked) {
        void unlock();
      }
    });
    return () => sub.remove();
  }, [unlock]);

  const setTimeoutPreset = useCallback((preset: AppLockTimeoutPreset) => {
    controllerRef.current?.setTimeoutPreset(preset);
    void Promise.resolve(storage.setItem(APP_LOCK_STORAGE_KEY, preset))
      .catch(() => {})
      .finally(() => {
        notifyAppLockPreferenceChanged();
      });
  }, []);

  const value = useMemo<AppLockContextValue>(
    () => ({
      timeout: lockState.timeout,
      locked: lockState.locked,
      privacyShieldVisible: lockState.privacyShieldVisible,
      setTimeoutPreset,
      unlock,
    }),
    [lockState.locked, lockState.privacyShieldVisible, lockState.timeout, setTimeoutPreset, unlock],
  );

  const showVeil = lockState.privacyShieldVisible || lockState.locked;

  useEffect(() => {
    setKeyCommandBlocker('appLock', showVeil);
    return () => {
      setKeyCommandBlocker('appLock', false);
    };
  }, [showVeil]);

  // Consume Android hardware/gesture Back while locked so navigation beneath the veil cannot mutate.
  useEffect(() => {
    if (!showVeil || Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [showVeil]);

  return (
    <AppLockContext.Provider value={value}>
      {props.children}
      {showVeil ? (
        <View style={[styles.veil, { backgroundColor: theme.colors.background }]}>
          <View
            style={[styles.lockCircle, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
          >
            <Reicon name="lock" color={theme.colors.text} size={24} boxSize={28} />
          </View>
          <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '700', marginTop: 14 }}>
            {translateMobile(lang, 'appName')}
          </Text>
          {lockState.locked ? (
            <>
              <Text style={{ color: theme.colors.muted, fontSize: 13.5, marginTop: 6 }}>
                {translateMobile(lang, 'appLockLockedHint')}
              </Text>
              <Pressable
                onPress={() => void unlock()}
                style={[
                  styles.unlockBtn,
                  { backgroundColor: theme.colors.action, borderRadius: theme.radius.pill, marginTop: 22 },
                ]}
              >
                <Text style={{ color: theme.colors.onAction, fontSize: 14.5, fontWeight: '600' }}>
                  {translateMobile(lang, 'appLockUnlockAction')}
                </Text>
              </Pressable>
            </>
          ) : null}
        </View>
      ) : null}
    </AppLockContext.Provider>
  );
}

export function useAppLock(): AppLockContextValue {
  const ctx = useContext(AppLockContext);
  if (!ctx) throw new Error('useAppLock must be called inside AppLockProvider');
  return ctx;
}

/**
 * Safe reader for whether the biometric app lock is currently locked.
 * Returns `false` outside `AppLockProvider` so headless tests remain unaffected.
 * Deliberately excludes transient `privacyShieldVisible` (`inactive` / Face ID prompts)
 * so secondary project biometric unlocks are never invalidated mid-prompt.
 */
export function useAppLockLocked(): boolean {
  return useContext(AppLockContext)?.locked ?? false;
}

/**
 * Safe reader for whether either the biometric lock OR background privacy veil is active.
 * Used by background-to-foreground navigation bridges (such as `NativeShareIntentBridge`)
 * so routes wait until the privacy veil clears before presenting.
 */
export function useAppLockVeilVisible(): boolean {
  const ctx = useContext(AppLockContext);
  return Boolean(ctx && (ctx.locked || ctx.privacyShieldVisible));
}

const styles = StyleSheet.create({
  veil: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 999,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  lockCircle: {
    width: 60,
    height: 60,
    borderRadius: 30,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  unlockBtn: {
    paddingHorizontal: 24,
    paddingVertical: 13,
  },
});
