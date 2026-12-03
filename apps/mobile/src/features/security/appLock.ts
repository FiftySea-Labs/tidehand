import type { MobileAppState } from '@tidehand/remote-protocol';

export type AppLockTimeoutPreset = 'off' | 'immediate' | '1m' | '5m';

export const APP_LOCK_TIMEOUT_MS: Record<Exclude<AppLockTimeoutPreset, 'off'>, number> = {
  immediate: 0,
  '1m': 60_000,
  '5m': 300_000,
};

export interface BiometricAuthenticator {
  isAvailable(): Promise<boolean>;
  authenticate(promptMessage: string): Promise<{ success: boolean; error?: string }>;
}

export interface AppLockState {
  timeout: AppLockTimeoutPreset;
  locked: boolean;
  privacyShieldVisible: boolean;
  unlocking: boolean;
  lastError?: string;
}

/**
 * Mobile biometric app lock & background privacy veil controller (M16 §3.1).
 *
 * Security invariants:
 * - When App Lock is enabled (`timeout !== 'off'`), raises `privacyShieldVisible`
 *   on `background`, and also on `inactive` whenever `shieldOnInactive` is enabled
 *   (default `true` for phones so iOS App Switcher snapshots are shielded immediately;
 *   disabled on iPad so Split View / Stage Manager focus transitions never blank live windows);
 * - When App Lock is disabled (`timeout === 'off'`), never displays a false lock veil;
 * - Uses monotonic clock (`monotonicNow`) for `0s` / `1m` / `5m` relock elapsed
 *   checks so rolling back the system wall clock cannot bypass the lock;
 * - Stays strictly locked if biometric authentication fails or is cancelled.
 */
export function createAppLockController(options: {
  authenticator: BiometricAuthenticator;
  initialTimeout?: AppLockTimeoutPreset;
  /** Whether transient `inactive` transitions raise the privacy shield when App Lock is enabled (default `true`). */
  shieldOnInactive?: boolean;
  monotonicNow?: () => number;
  onChange?: (state: AppLockState) => void;
}) {
  const mono = options.monotonicNow ?? (() => performance.now());
  const shieldOnInactive = options.shieldOnInactive ?? true;
  let timeout: AppLockTimeoutPreset = options.initialTimeout ?? 'off';
  let locked = false;
  let privacyShieldVisible = false;
  let unlocking = false;
  let lastError: string | undefined;
  let backgroundedAtMono: number | null = null;

  function snapshot(): AppLockState {
    return {
      timeout,
      locked,
      privacyShieldVisible,
      unlocking,
      ...(lastError ? { lastError } : {}),
    };
  }

  function emit() {
    options.onChange?.(snapshot());
  }

  function setTimeoutPreset(next: AppLockTimeoutPreset): void {
    timeout = next;
    if (next === 'off') {
      locked = false;
      lastError = undefined;
    }
    emit();
  }

  function onAppStateChange(next: MobileAppState): void {
    if (next === 'inactive') {
      if (timeout !== 'off' && shieldOnInactive) {
        privacyShieldVisible = true;
        emit();
      }
      return;
    }

    if (next === 'background') {
      if (timeout !== 'off') {
        privacyShieldVisible = true;
        if (backgroundedAtMono === null) {
          backgroundedAtMono = mono();
        }
        if (timeout === 'immediate') {
          locked = true;
        }
        emit();
      }
      return;
    }

    if (next === 'active') {
      if (timeout !== 'off' && backgroundedAtMono !== null) {
        const elapsedMs = Math.max(0, mono() - backgroundedAtMono);
        if (elapsedMs >= APP_LOCK_TIMEOUT_MS[timeout]) {
          locked = true;
        }
      }
      backgroundedAtMono = null;
      privacyShieldVisible = locked;
      emit();
    }
  }

  async function unlock(promptMessage = 'Unlock TideHand'): Promise<boolean> {
    if (!locked) {
      privacyShieldVisible = false;
      emit();
      return true;
    }
    if (unlocking) return false;
    unlocking = true;
    lastError = undefined;
    emit();

    try {
      const available = await options.authenticator.isAvailable();
      if (!available) {
        lastError = 'BIOMETRIC_UNAVAILABLE';
        return false;
      }
      const res = await options.authenticator.authenticate(promptMessage);
      if (res.success) {
        locked = false;
        privacyShieldVisible = false;
        lastError = undefined;
        return true;
      }
      lastError = res.error ?? 'BIOMETRIC_CANCELLED';
      return false;
    } finally {
      unlocking = false;
      emit();
    }
  }

  function lockNow(): void {
    if (timeout === 'off') return;
    locked = true;
    privacyShieldVisible = true;
    emit();
  }

  return {
    get state(): AppLockState {
      return snapshot();
    },
    setTimeoutPreset,
    onAppStateChange,
    unlock,
    lockNow,
  };
}

export type AppLockController = ReturnType<typeof createAppLockController>;
