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
 * - Raises `privacyShieldVisible` immediately on `inactive` / `background` so
 *   OS app-switcher screenshots never expose sensitive chats or approvals;
 * - Uses monotonic clock (`monotonicNow`) for `0s` / `1m` / `5m` relock elapsed
 *   checks so rolling back the system wall clock cannot bypass the lock;
 * - Stays strictly locked if biometric authentication fails or is cancelled.
 */
export function createAppLockController(options: {
  authenticator: BiometricAuthenticator;
  initialTimeout?: AppLockTimeoutPreset;
  monotonicNow?: () => number;
  onChange?: (state: AppLockState) => void;
}) {
  const mono = options.monotonicNow ?? (() => performance.now());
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
      // Immediately cover app switcher preview without discarding active state.
      privacyShieldVisible = true;
      emit();
      return;
    }

    if (next === 'background') {
      privacyShieldVisible = true;
      if (backgroundedAtMono === null) {
        backgroundedAtMono = mono();
      }
      if (timeout === 'immediate') {
        locked = true;
      }
      emit();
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
