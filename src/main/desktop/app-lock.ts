import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  APP_LOCK_TIMEOUT_SECONDS,
  DEFAULT_APP_LOCK_CONFIG,
  isAppLockTimeout,
  type AppLockConfig,
  type AppLockState,
  type AppLockTimeout,
} from '../../shared/app-lock';
import { HostError, type HostResponse } from '../../shared/host';
import type { MacosSystemAuthOutcome } from '../platform/system-permissions/macos-native-bridge';

const CONFIG_FILE_NAME = 'app-lock.config.json';
const SECRET_FILE_NAME = 'app-lock.secret.json';
const LOCKOUT_FILE_NAME = 'app-lock.lockout.json';

const SCRYPT_N = 16_384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

const MIN_PASSCODE_LENGTH = 6;
const MAX_PASSCODE_LENGTH = 128;
const BACKOFF_THRESHOLD = 5;
const BACKOFF_SCHEDULE_MS = [5_000, 15_000, 60_000, 300_000] as const;
const MAX_BACKOFF_MS = BACKOFF_SCHEDULE_MS[BACKOFF_SCHEDULE_MS.length - 1]!;
const DEFAULT_IDLE_POLL_INTERVAL_MS = 5_000;
const DEFAULT_IMMEDIATE_BLUR_DEBOUNCE_MS = 150;

interface PersistedPasscodeSecret {
  version: 1;
  kdf: 'scrypt';
  N: number;
  r: number;
  p: number;
  salt: string;
  hash: string;
  updatedAt: number;
}

interface PersistedLockoutState {
  version: 1;
  failedAttempts: number;
  lockoutUntilMs: number | null;
  updatedAt: number;
}

export interface AppLockPowerMonitorLike {
  on(event: 'lock-screen' | 'suspend', listener: () => void): unknown;
  removeListener?(event: 'lock-screen' | 'suspend', listener: () => void): unknown;
  off?(event: 'lock-screen' | 'suspend', listener: () => void): unknown;
  getSystemIdleTime(): number;
}

export interface DesktopAppLockDeps {
  userDataDir: string;
  powerMonitor?: AppLockPowerMonitorLike;
  canPromptTouchID?: () => boolean;
  promptTouchID?: (reason: string) => Promise<void>;
  canEvaluateSystemAuth?: () => boolean;
  evaluateSystemAuth?: (reason: string) => Promise<MacosSystemAuthOutcome>;
  getUnlockReason?: () => string;
  onLockStateChange?: (state: AppLockState, reason: string) => void;
  now?: () => number;
  idlePollIntervalMs?: number;
  immediateBlurDebounceMs?: number;
}

export interface DesktopAppLockService {
  start(): void;
  dispose(): void;
  isLocked(): boolean;
  getState(): AppLockState;
  lockNow(reason?: string): AppLockState;
  pollIdleNow(): boolean;
  onWindowBlur(hasFocusedWindow: () => boolean): void;
  onWindowFocus(): void;
  onAppHiddenOrMinimized(): void;
  configure(patch: Partial<AppLockConfig>): AppLockState;
  setPasscode(input: { passcode: string; currentPasscode?: string }): AppLockState;
  clearPasscode(input: { currentPasscode: string }): AppLockState;
  unlockBiometric(): Promise<{ unlocked: boolean; cancelled?: boolean; error?: string; state: AppLockState }>;
  unlockPasscode(passcode: string): { unlocked: boolean; state: AppLockState };
  verifyLocalAuth(input?: {
    passcode?: string;
    reason?: string;
  }): Promise<{ verified: boolean; cancelled?: boolean; error?: string; state: AppLockState }>;
  handleIpcAction(action: string, input: unknown): Promise<HostResponse | undefined>;
}

function writePrivateJsonAtomic(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    writeFileSync(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on platforms without POSIX file modes.
    }
    renameSync(tmpPath, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // Ignore chmod errors on platforms without POSIX file modes.
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

function readConfigFile(filePath: string): AppLockConfig {
  if (!existsSync(filePath)) return { ...DEFAULT_APP_LOCK_CONFIG };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AppLockConfig>;
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_APP_LOCK_CONFIG };
    return {
      enabled: raw.enabled === true,
      timeout: isAppLockTimeout(raw.timeout) ? raw.timeout : DEFAULT_APP_LOCK_CONFIG.timeout,
      lockOnScreenLock:
        typeof raw.lockOnScreenLock === 'boolean' ? raw.lockOnScreenLock : DEFAULT_APP_LOCK_CONFIG.lockOnScreenLock,
      lockOnSuspend: typeof raw.lockOnSuspend === 'boolean' ? raw.lockOnSuspend : DEFAULT_APP_LOCK_CONFIG.lockOnSuspend,
    };
  } catch {
    return { ...DEFAULT_APP_LOCK_CONFIG };
  }
}

function readSecretFile(filePath: string): PersistedPasscodeSecret | null {
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedPasscodeSecret>;
    if (
      !raw ||
      raw.version !== 1 ||
      raw.kdf !== 'scrypt' ||
      typeof raw.salt !== 'string' ||
      typeof raw.hash !== 'string' ||
      typeof raw.N !== 'number' ||
      typeof raw.r !== 'number' ||
      typeof raw.p !== 'number'
    ) {
      return null;
    }
    if (!/^[0-9a-f]+$/i.test(raw.salt) || !/^[0-9a-f]+$/i.test(raw.hash)) {
      return null;
    }
    return raw as PersistedPasscodeSecret;
  } catch {
    return null;
  }
}

function readLockoutFile(
  filePath: string,
  currentNow: number,
): { failedAttempts: number; lockoutUntilMs: number | null } {
  if (!existsSync(filePath)) return { failedAttempts: 0, lockoutUntilMs: null };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PersistedLockoutState>;
    if (!raw || typeof raw !== 'object') return { failedAttempts: 0, lockoutUntilMs: null };
    const failedAttempts =
      typeof raw.failedAttempts === 'number' && Number.isFinite(raw.failedAttempts) && raw.failedAttempts > 0
        ? Math.trunc(raw.failedAttempts)
        : 0;
    let lockoutUntilMs: number | null = null;
    if (typeof raw.lockoutUntilMs === 'number' && Number.isFinite(raw.lockoutUntilMs)) {
      const clamped = Math.min(raw.lockoutUntilMs, currentNow + MAX_BACKOFF_MS);
      if (clamped > currentNow) {
        lockoutUntilMs = clamped;
      }
    }
    return { failedAttempts, lockoutUntilMs };
  } catch {
    return { failedAttempts: 0, lockoutUntilMs: null };
  }
}

export function hashAppLockPasscode(passcode: string, nowMs = Date.now()): PersistedPasscodeSecret {
  const salt = randomBytes(SALT_BYTES);
  const derived = scryptSync(passcode, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return {
    version: 1,
    kdf: 'scrypt',
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    salt: salt.toString('hex'),
    hash: derived.toString('hex'),
    updatedAt: nowMs,
  };
}

export function verifyAppLockPasscode(passcode: string, secret: PersistedPasscodeSecret): boolean {
  try {
    const salt = Buffer.from(secret.salt, 'hex');
    const expected = Buffer.from(secret.hash, 'hex');
    if (salt.length === 0 || expected.length === 0) return false;
    const derived = scryptSync(passcode, salt, expected.length, {
      N: secret.N,
      r: secret.r,
      p: secret.p,
    });
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function computeAppLockBackoffMs(failedAttempts: number): number {
  if (failedAttempts < BACKOFF_THRESHOLD) return 0;
  const idx = Math.min(failedAttempts - BACKOFF_THRESHOLD, BACKOFF_SCHEDULE_MS.length - 1);
  return BACKOFF_SCHEDULE_MS[idx]!;
}

/**
 * Main-process authoritative Desktop Whole-App Lock controller.
 *
 * Strictly avoids Electron `safeStorage` so cold start and disabled lock states
 * never trigger OS Keychain prompts. Uses salted `scryptSync` persisted in
 * `<userData>/app-lock.secret.json` (`0o600`) plus macOS `LAContext` / Touch ID.
 */
export function createDesktopAppLock(deps: DesktopAppLockDeps): DesktopAppLockService {
  const configPath = join(deps.userDataDir, CONFIG_FILE_NAME);
  const secretPath = join(deps.userDataDir, SECRET_FILE_NAME);
  const lockoutPath = join(deps.userDataDir, LOCKOUT_FILE_NAME);
  const now = deps.now ?? (() => Date.now());
  const idlePollIntervalMs = Math.max(10, deps.idlePollIntervalMs ?? DEFAULT_IDLE_POLL_INTERVAL_MS);
  const immediateBlurDebounceMs = Math.max(0, deps.immediateBlurDebounceMs ?? DEFAULT_IMMEDIATE_BLUR_DEBOUNCE_MS);

  let config: AppLockConfig = readConfigFile(configPath);
  let secret: PersistedPasscodeSecret | null = readSecretFile(secretPath);
  const initialLockout = readLockoutFile(lockoutPath, now());
  let failedAttempts = initialLockout.failedAttempts;
  let lockoutUntilMs: number | null = initialLockout.lockoutUntilMs;
  let biometricInProgress = false;
  let idleTimer: ReturnType<typeof setInterval> | null = null;
  let immediateBlurTimer: ReturnType<typeof setTimeout> | null = null;
  let powerMonitorBound = false;
  let disposed = false;

  const probeTouchId = (): boolean => {
    try {
      return Boolean(deps.canPromptTouchID?.());
    } catch {
      return false;
    }
  };

  const probeSystemAuth = (): boolean => {
    try {
      return Boolean(deps.canEvaluateSystemAuth?.()) || probeTouchId();
    } catch {
      return probeTouchId();
    }
  };

  const hasAnyCredential = (): boolean => Boolean(secret) || probeSystemAuth();

  // Start locked immediately on cold launch whenever App Lock is enabled and unlockable.
  let locked = config.enabled && hasAnyCredential();

  const buildState = (): AppLockState => {
    const touchIdAvailable = probeTouchId();
    const systemAuthAvailable = probeSystemAuth();
    const currentNow = now();
    const effectiveLockout = lockoutUntilMs !== null && lockoutUntilMs > currentNow ? lockoutUntilMs : null;
    if (effectiveLockout === null && lockoutUntilMs !== null) {
      lockoutUntilMs = null;
    }
    return {
      enabled: config.enabled,
      locked,
      timeout: config.timeout,
      lockOnScreenLock: config.lockOnScreenLock,
      lockOnSuspend: config.lockOnSuspend,
      hasPasscode: Boolean(secret),
      touchIdAvailable,
      systemAuthAvailable,
      failedAttempts,
      lockoutUntilMs: effectiveLockout,
    };
  };

  const emitChange = (reason: string) => {
    deps.onLockStateChange?.(buildState(), reason);
  };

  const persistConfig = () => {
    writePrivateJsonAtomic(configPath, config);
  };

  const persistLockout = () => {
    if (failedAttempts === 0 && lockoutUntilMs === null) {
      try {
        unlinkSync(lockoutPath);
      } catch {
        // Ignore missing lockout file.
      }
      return;
    }
    const payload: PersistedLockoutState = {
      version: 1,
      failedAttempts,
      lockoutUntilMs,
      updatedAt: now(),
    };
    writePrivateJsonAtomic(lockoutPath, payload);
  };

  const resetLockout = () => {
    if (failedAttempts === 0 && lockoutUntilMs === null && !existsSync(lockoutPath)) return;
    failedAttempts = 0;
    lockoutUntilMs = null;
    persistLockout();
  };

  const clearImmediateBlurTimer = () => {
    if (immediateBlurTimer !== null) {
      clearTimeout(immediateBlurTimer);
      immediateBlurTimer = null;
    }
  };

  const onWindowFocus = () => {
    clearImmediateBlurTimer();
  };

  const onWindowBlur = (hasFocusedWindow: () => boolean) => {
    if (disposed || locked || biometricInProgress || !config.enabled || config.timeout !== 'immediate') return;
    clearImmediateBlurTimer();
    immediateBlurTimer = setTimeout(() => {
      immediateBlurTimer = null;
      if (disposed || locked || biometricInProgress || !config.enabled || config.timeout !== 'immediate') return;
      if (hasFocusedWindow()) return;
      try {
        lockNow('immediate_blur');
      } catch {
        // Ignore when credentials are unavailable.
      }
    }, immediateBlurDebounceMs);
    immediateBlurTimer.unref?.();
  };

  const onAppHiddenOrMinimized = () => {
    clearImmediateBlurTimer();
    if (disposed || locked || biometricInProgress || !config.enabled || config.timeout !== 'immediate') return;
    try {
      lockNow('immediate_hide');
    } catch {
      // Ignore when credentials are unavailable.
    }
  };

  const pollIdleNow = (): boolean => {
    if (disposed || locked || biometricInProgress || !config.enabled || !deps.powerMonitor) return false;
    const limitSec = APP_LOCK_TIMEOUT_SECONDS[config.timeout];
    if (limitSec <= 0) return false;
    try {
      const idleSec = deps.powerMonitor.getSystemIdleTime();
      if (typeof idleSec === 'number' && Number.isFinite(idleSec) && idleSec >= limitSec) {
        lockNow('idle_timeout');
        return true;
      }
    } catch {
      // Ignore idle polling failures on unsupported platforms.
    }
    return false;
  };

  const reconcileIdleTimer = () => {
    if (idleTimer !== null) {
      clearInterval(idleTimer);
      idleTimer = null;
    }
    if (disposed || !config.enabled || !deps.powerMonitor) return;
    const thresholdSec = APP_LOCK_TIMEOUT_SECONDS[config.timeout];
    if (thresholdSec <= 0) return;

    idleTimer = setInterval(() => {
      pollIdleNow();
    }, idlePollIntervalMs);
    idleTimer.unref?.();
  };

  const onScreenLock = () => {
    if (disposed || !config.enabled || !config.lockOnScreenLock) return;
    lockNow('screen_lock');
  };

  const onSuspend = () => {
    if (disposed || !config.enabled || !config.lockOnSuspend) return;
    lockNow('suspend');
  };

  function validatePasscodeFormat(raw: unknown): string {
    if (typeof raw !== 'string') {
      throw new HostError('INVALID_FIELD', { field: 'passcode', reason: 'Passcode must be a string.' });
    }
    const trimmed = raw.trim();
    if (trimmed.length < MIN_PASSCODE_LENGTH || trimmed.length > MAX_PASSCODE_LENGTH) {
      throw new HostError('APP_LOCK_PASSCODE_POLICY', {
        minLength: MIN_PASSCODE_LENGTH,
        maxLength: MAX_PASSCODE_LENGTH,
      });
    }
    return trimmed;
  }

  function assertNotRateLimited(): void {
    const currentNow = now();
    if (lockoutUntilMs !== null && lockoutUntilMs > currentNow) {
      throw new HostError('APP_LOCK_RATE_LIMITED', {
        retryAfterMs: lockoutUntilMs - currentNow,
        lockoutUntilMs,
        failedAttempts,
      });
    }
    if (lockoutUntilMs !== null && lockoutUntilMs <= currentNow) {
      lockoutUntilMs = null;
    }
  }

  function recordFailedPasscodeAttempt(): never {
    failedAttempts += 1;
    const backoffMs = computeAppLockBackoffMs(failedAttempts);
    if (backoffMs > 0) {
      lockoutUntilMs = now() + backoffMs;
    }
    persistLockout();
    emitChange('passcode_failed');
    throw new HostError('APP_LOCK_INVALID_PASSCODE', {
      failedAttempts,
      lockoutUntilMs,
      remainingBeforeLockout: Math.max(0, BACKOFF_THRESHOLD - failedAttempts),
    });
  }

  function verifyCurrentPasscodeOrThrow(candidate: unknown): void {
    if (!secret) return;
    assertNotRateLimited();
    const raw = typeof candidate === 'string' ? candidate.trim() : '';
    if (!raw || !verifyAppLockPasscode(raw, secret)) {
      recordFailedPasscodeAttempt();
    }
    resetLockout();
  }

  function assertUnlockedForMutation(): void {
    if (locked) {
      throw new HostError('APP_LOCKED', {
        reason: 'Unlock TideHand before changing App Lock settings or passcode.',
      });
    }
  }

  function lockNow(reason = 'manual'): AppLockState {
    if (!hasAnyCredential()) {
      throw new HostError('APP_LOCK_CREDENTIAL_REQUIRED', {
        reason: 'Configure a local passcode or system authentication before locking TideHand.',
      });
    }
    clearImmediateBlurTimer();
    if (!locked) {
      locked = true;
      emitChange(reason);
    }
    return buildState();
  }

  function configure(patch: Partial<AppLockConfig>): AppLockState {
    assertUnlockedForMutation();
    const nextEnabled = typeof patch.enabled === 'boolean' ? patch.enabled : config.enabled;
    const nextTimeout: AppLockTimeout =
      patch.timeout !== undefined
        ? isAppLockTimeout(patch.timeout)
          ? patch.timeout
          : (() => {
              throw new HostError('INVALID_FIELD', { field: 'timeout' });
            })()
        : config.timeout;
    const nextLockOnScreenLock =
      typeof patch.lockOnScreenLock === 'boolean' ? patch.lockOnScreenLock : config.lockOnScreenLock;
    const nextLockOnSuspend = typeof patch.lockOnSuspend === 'boolean' ? patch.lockOnSuspend : config.lockOnSuspend;

    if (nextEnabled && !hasAnyCredential()) {
      throw new HostError('APP_LOCK_CREDENTIAL_REQUIRED', {
        reason: 'Set a local passcode or ensure Touch ID / macOS authentication is available first.',
      });
    }

    config = {
      enabled: nextEnabled,
      timeout: nextTimeout,
      lockOnScreenLock: nextLockOnScreenLock,
      lockOnSuspend: nextLockOnSuspend,
    };
    if (!config.enabled || config.timeout !== 'immediate') {
      clearImmediateBlurTimer();
    }
    persistConfig();
    reconcileIdleTimer();
    emitChange('configured');
    return buildState();
  }

  function setPasscode(input: { passcode: string; currentPasscode?: string }): AppLockState {
    assertUnlockedForMutation();
    const nextPasscode = validatePasscodeFormat(input.passcode);
    if (secret) {
      verifyCurrentPasscodeOrThrow(input.currentPasscode);
    }
    const nextSecret = hashAppLockPasscode(nextPasscode, now());
    writePrivateJsonAtomic(secretPath, nextSecret);
    secret = nextSecret;
    resetLockout();
    emitChange('passcode_updated');
    return buildState();
  }

  function clearPasscode(input: { currentPasscode: string }): AppLockState {
    assertUnlockedForMutation();
    if (!secret) return buildState();
    verifyCurrentPasscodeOrThrow(input.currentPasscode);
    if (config.enabled && !probeSystemAuth()) {
      throw new HostError('APP_LOCK_CREDENTIAL_REQUIRED', {
        reason: 'Cannot remove the local passcode while App Lock is enabled without system authentication.',
      });
    }
    try {
      unlinkSync(secretPath);
    } catch {
      // Ignore already-removed file.
    }
    secret = null;
    resetLockout();
    emitChange('passcode_cleared');
    return buildState();
  }

  async function unlockBiometric(): Promise<{
    unlocked: boolean;
    cancelled?: boolean;
    error?: string;
    errorCode?: string;
    state: AppLockState;
  }> {
    if (!locked) {
      return { unlocked: true, state: buildState() };
    }
    if (biometricInProgress) {
      return { unlocked: false, state: buildState() };
    }
    const reason = deps.getUnlockReason?.() || 'Unlock TideHand';
    biometricInProgress = true;
    try {
      if (deps.evaluateSystemAuth) {
        const nativeOutcome = await deps.evaluateSystemAuth(reason);
        if (nativeOutcome.ok) {
          locked = false;
          resetLockout();
          emitChange('unlocked_system_auth');
          return { unlocked: true, state: buildState() };
        }
        if (!nativeOutcome.fallback) {
          return {
            unlocked: false,
            ...(nativeOutcome.cancelled ? { cancelled: true } : {}),
            ...(nativeOutcome.error ? { error: nativeOutcome.error } : {}),
            state: buildState(),
          };
        }
      }

      if (probeTouchId() && deps.promptTouchID) {
        try {
          await deps.promptTouchID(reason);
          locked = false;
          resetLockout();
          emitChange('unlocked_touch_id');
          return { unlocked: true, state: buildState() };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const cancelled = /cancel/i.test(message);
          return {
            unlocked: false,
            ...(cancelled ? { cancelled: true } : { error: message }),
            state: buildState(),
          };
        }
      }

      return {
        unlocked: false,
        error: 'System authentication is unavailable.',
        errorCode: 'APP_LOCK_SYSTEM_AUTH_UNAVAILABLE',
        state: buildState(),
      };
    } finally {
      biometricInProgress = false;
    }
  }

  function unlockPasscode(passcode: string): { unlocked: boolean; state: AppLockState } {
    if (!locked) {
      return { unlocked: true, state: buildState() };
    }
    if (!secret) {
      throw new HostError('APP_LOCK_NO_PASSCODE', { reason: 'No local passcode is configured.' });
    }
    assertNotRateLimited();
    const candidate = typeof passcode === 'string' ? passcode.trim() : '';
    if (!candidate || !verifyAppLockPasscode(candidate, secret)) {
      recordFailedPasscodeAttempt();
    }
    locked = false;
    resetLockout();
    emitChange('unlocked_passcode');
    return { unlocked: true, state: buildState() };
  }

  /**
   * Verifies local user identity (biometric/system auth or local passcode) for secondary
   * gates such as per-project locks without altering whole-app lock state.
   */
  async function verifyLocalAuth(input?: {
    passcode?: string;
    reason?: string;
  }): Promise<{ verified: boolean; cancelled?: boolean; error?: string; errorCode?: string; state: AppLockState }> {
    if (input?.passcode !== undefined) {
      if (!secret) {
        throw new HostError('APP_LOCK_NO_PASSCODE', { reason: 'No local passcode is configured.' });
      }
      assertNotRateLimited();
      const candidate = typeof input.passcode === 'string' ? input.passcode.trim() : '';
      if (!candidate || !verifyAppLockPasscode(candidate, secret)) {
        recordFailedPasscodeAttempt();
      }
      resetLockout();
      return { verified: true, state: buildState() };
    }

    if (biometricInProgress) {
      return { verified: false, state: buildState() };
    }
    const reason =
      (typeof input?.reason === 'string' && input.reason.trim()) || deps.getUnlockReason?.() || 'Verify your identity';
    biometricInProgress = true;
    try {
      if (deps.evaluateSystemAuth) {
        const nativeOutcome = await deps.evaluateSystemAuth(reason);
        if (nativeOutcome.ok) {
          resetLockout();
          return { verified: true, state: buildState() };
        }
        if (!nativeOutcome.fallback) {
          return {
            verified: false,
            ...(nativeOutcome.cancelled ? { cancelled: true } : {}),
            ...(nativeOutcome.error ? { error: nativeOutcome.error } : {}),
            state: buildState(),
          };
        }
      }

      if (probeTouchId() && deps.promptTouchID) {
        try {
          await deps.promptTouchID(reason);
          resetLockout();
          return { verified: true, state: buildState() };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const cancelled = /cancel/i.test(message);
          return {
            verified: false,
            ...(cancelled ? { cancelled: true } : { error: message }),
            state: buildState(),
          };
        }
      }

      return {
        verified: false,
        error: 'System authentication is unavailable.',
        errorCode: 'APP_LOCK_SYSTEM_AUTH_UNAVAILABLE',
        state: buildState(),
      };
    } finally {
      biometricInProgress = false;
    }
  }

  async function handleIpcAction(action: string, input: unknown): Promise<HostResponse | undefined> {
    if (!action.startsWith('appLock.')) return undefined;
    const data = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    try {
      if (action === 'appLock.getState') {
        return { ok: true, value: buildState() };
      }
      if (action === 'appLock.configure') {
        const state = configure({
          ...(typeof data.enabled === 'boolean' ? { enabled: data.enabled } : {}),
          ...(data.timeout !== undefined ? { timeout: data.timeout as AppLockTimeout } : {}),
          ...(typeof data.lockOnScreenLock === 'boolean' ? { lockOnScreenLock: data.lockOnScreenLock } : {}),
          ...(typeof data.lockOnSuspend === 'boolean' ? { lockOnSuspend: data.lockOnSuspend } : {}),
        });
        return { ok: true, value: state };
      }
      if (action === 'appLock.setPasscode') {
        const state = setPasscode({
          passcode: typeof data.passcode === 'string' ? data.passcode : '',
          ...(typeof data.currentPasscode === 'string' ? { currentPasscode: data.currentPasscode } : {}),
        });
        return { ok: true, value: state };
      }
      if (action === 'appLock.clearPasscode') {
        const state = clearPasscode({
          currentPasscode: typeof data.currentPasscode === 'string' ? data.currentPasscode : '',
        });
        return { ok: true, value: state };
      }
      if (action === 'appLock.lockNow') {
        const state = lockNow('manual');
        return { ok: true, value: state };
      }
      if (action === 'appLock.unlockBiometric') {
        const res = await unlockBiometric();
        return { ok: true, value: res };
      }
      if (action === 'appLock.unlockPasscode') {
        const res = unlockPasscode(typeof data.passcode === 'string' ? data.passcode : '');
        return { ok: true, value: res };
      }
      if (action === 'appLock.verifyLocalAuth') {
        const res = await verifyLocalAuth({
          ...(typeof data.passcode === 'string' ? { passcode: data.passcode } : {}),
          ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
        });
        return { ok: true, value: res };
      }
      return { ok: false, error: { code: 'UNKNOWN_ACTION', details: { action } } };
    } catch (err) {
      if (err instanceof HostError) {
        return { ok: false, error: { code: err.code, ...(err.details ? { details: err.details } : {}) } };
      }
      return {
        ok: false,
        error: { code: 'APP_LOCK_ERROR', details: { message: err instanceof Error ? err.message : String(err) } },
      };
    }
  }

  return {
    start() {
      if (disposed) return;
      if (deps.powerMonitor && !powerMonitorBound) {
        powerMonitorBound = true;
        try {
          deps.powerMonitor.on('lock-screen', onScreenLock);
          deps.powerMonitor.on('suspend', onSuspend);
        } catch {
          // Ignore when powerMonitor is unavailable in non-GUI environments.
        }
      }
      reconcileIdleTimer();
    },
    dispose() {
      disposed = true;
      clearImmediateBlurTimer();
      if (idleTimer !== null) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      if (deps.powerMonitor && powerMonitorBound) {
        powerMonitorBound = false;
        try {
          const remove = deps.powerMonitor.removeListener ?? deps.powerMonitor.off;
          remove?.call(deps.powerMonitor, 'lock-screen', onScreenLock);
          remove?.call(deps.powerMonitor, 'suspend', onSuspend);
        } catch {
          // Ignore cleanup errors.
        }
      }
    },
    isLocked: () => locked,
    getState: buildState,
    lockNow,
    pollIdleNow,
    onWindowBlur,
    onWindowFocus,
    onAppHiddenOrMinimized,
    configure,
    setPasscode,
    clearPasscode,
    unlockBiometric,
    unlockPasscode,
    verifyLocalAuth,
    handleIpcAction,
  };
}
