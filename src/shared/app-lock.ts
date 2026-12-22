/**
 * Shared contracts and IPC allowlist for Desktop Whole-App Lock.
 *
 * App Lock is strictly client-local (`appLock.*` in `LOCAL_ALWAYS_PREFIXES`) and
 * never pauses the background Host, schedules, Relay, mobile clients, or IM channels.
 */

export type AppLockTimeout = 'off' | 'immediate' | '1m' | '5m' | '15m';

export interface AppLockConfig {
  enabled: boolean;
  timeout: AppLockTimeout;
  lockOnScreenLock: boolean;
  lockOnSuspend: boolean;
}

export interface AppLockState extends AppLockConfig {
  locked: boolean;
  hasPasscode: boolean;
  touchIdAvailable: boolean;
  systemAuthAvailable: boolean;
  failedAttempts: number;
  lockoutUntilMs: number | null;
}

export const DEFAULT_APP_LOCK_CONFIG: AppLockConfig = {
  enabled: false,
  timeout: '5m',
  lockOnScreenLock: true,
  lockOnSuspend: true,
};

export const APP_LOCK_TIMEOUT_OPTIONS: readonly AppLockTimeout[] = ['off', 'immediate', '1m', '5m', '15m'] as const;

export const APP_LOCK_TIMEOUT_SECONDS: Readonly<Record<AppLockTimeout, number>> = {
  off: 0,
  immediate: 0,
  '1m': 60,
  '5m': 300,
  '15m': 900,
};

/**
 * Explicit allowlist of IPC actions permitted while Desktop App Lock is active.
 * Every other `tidehand:invoke` call fails closed in Main with `APP_LOCKED`.
 */
export const APP_LOCK_ALLOWED_IPC_ACTIONS: ReadonlySet<string> = new Set([
  'appLock.getState',
  'appLock.unlockBiometric',
  'appLock.unlockPasscode',
  'window.control',
  'appearance.getSnapshot',
  'desktop.platformCapabilities',
]);

export function isAppLockTimeout(value: unknown): value is AppLockTimeout {
  return value === 'off' || value === 'immediate' || value === '1m' || value === '5m' || value === '15m';
}

export function isAllowedWhileAppLocked(action: unknown): boolean {
  return typeof action === 'string' && APP_LOCK_ALLOWED_IPC_ACTIONS.has(action);
}
