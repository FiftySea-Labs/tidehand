import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { APP_LOCK_ALLOWED_IPC_ACTIONS, isAllowedWhileAppLocked, type AppLockState } from '../../shared/app-lock';
import { HostError } from '../../shared/host';
import {
  isClientLocalQueryAction,
  isLocalAlwaysHostAction,
  LOCAL_ALWAYS_PREFIXES,
} from '../../shared/local-host-actions';
import {
  computeAppLockBackoffMs,
  createDesktopAppLock,
  hashAppLockPasscode,
  verifyAppLockPasscode,
  type AppLockPowerMonitorLike,
} from './app-lock';
import { detectPlatformCapabilities } from './platform-capabilities';

class MockPowerMonitor implements AppLockPowerMonitorLike {
  private readonly listeners = new Map<'lock-screen' | 'suspend', Set<() => void>>();
  idleSeconds = 0;

  on(event: 'lock-screen' | 'suspend', listener: () => void): void {
    const set = this.listeners.get(event) ?? new Set();
    set.add(listener);
    this.listeners.set(event, set);
  }

  removeListener(event: 'lock-screen' | 'suspend', listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }

  emit(event: 'lock-screen' | 'suspend'): void {
    for (const fn of this.listeners.get(event) ?? []) {
      fn();
    }
  }

  getSystemIdleTime(): number {
    return this.idleSeconds;
  }
}

describe('Desktop Whole-App Lock', () => {
  it('routes appLock.* strictly as client-local actions and enforces the IPC allowlist', () => {
    assert.ok(LOCAL_ALWAYS_PREFIXES.includes('appLock.'));
    assert.equal(isLocalAlwaysHostAction('appLock.getState'), true);
    assert.equal(isLocalAlwaysHostAction('appLock.unlockPasscode'), true);
    assert.equal(isClientLocalQueryAction('appLock.getState'), true);

    const expectedAllowed = [
      'appLock.getState',
      'appLock.unlockBiometric',
      'appLock.unlockPasscode',
      'window.control',
      'appearance.getSnapshot',
      'desktop.platformCapabilities',
    ];
    for (const action of expectedAllowed) {
      assert.equal(isAllowedWhileAppLocked(action), true, `expected allowlisted action: ${action}`);
    }
    assert.equal(APP_LOCK_ALLOWED_IPC_ACTIONS.size, expectedAllowed.length);

    for (const blocked of [
      'bots.list',
      'projects.list',
      'runs.start',
      'settings.get',
      'appLock.configure',
      'appLock.setPasscode',
      'appLock.clearPasscode',
      'appLock.lockNow',
      'pty.spawn',
      'overlay.getState',
    ]) {
      assert.equal(isAllowedWhileAppLocked(blocked), false, `expected blocked action while locked: ${blocked}`);
    }
  });

  it('hashes passcodes with unique 16-byte random salts, timing-safe verify, and 0o600 secret file without safeStorage', () => {
    const first = hashAppLockPasscode('correct-horse-battery');
    const second = hashAppLockPasscode('correct-horse-battery');
    assert.equal(first.salt.length, 32); // 16 random bytes hex
    assert.notEqual(first.salt, second.salt);
    assert.notEqual(first.hash, second.hash);
    assert.equal(verifyAppLockPasscode('correct-horse-battery', first), true);
    assert.equal(verifyAppLockPasscode('wrong-passcode', first), false);

    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-'));
    try {
      // Disabled cold start runs cleanly in pure Node (zero Electron/safeStorage dependency),
      // writes zero secret files, and starts unlocked.
      const lock = createDesktopAppLock({ userDataDir: dir });
      assert.equal(lock.isLocked(), false);
      assert.equal(existsSync(join(dir, 'app-lock.secret.json')), false);
      assert.equal(existsSync(join(dir, 'app-lock.config.json')), false);

      // Enforces minimum length >= 6.
      assert.throws(
        () => lock.setPasscode({ passcode: '12345' }),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_PASSCODE_POLICY';
        },
      );

      const updated = lock.setPasscode({ passcode: 'my-secret-pass' });
      assert.equal(updated.hasPasscode, true);
      const secretPath = join(dir, 'app-lock.secret.json');
      assert.equal(existsSync(secretPath), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(secretPath).mode & 0o777, 0o600);
      }
      lock.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces exponential lockout backoff (5s -> 15s -> 60s -> 300s) after 5 failed attempts and resets on unlock', () => {
    assert.equal(computeAppLockBackoffMs(4), 0);
    assert.equal(computeAppLockBackoffMs(5), 5_000);
    assert.equal(computeAppLockBackoffMs(6), 15_000);
    assert.equal(computeAppLockBackoffMs(7), 60_000);
    assert.equal(computeAppLockBackoffMs(8), 300_000);
    assert.equal(computeAppLockBackoffMs(12), 300_000);

    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-backoff-'));
    let nowMs = 1_000_000;
    try {
      const lock = createDesktopAppLock({ userDataDir: dir, now: () => nowMs });
      lock.setPasscode({ passcode: 'alpha-9999' });
      lock.configure({ enabled: true, timeout: '5m' });
      lock.lockNow();
      assert.equal(lock.isLocked(), true);

      // Attempts 1..4 fail without lockout.
      for (let i = 1; i <= 4; i++) {
        assert.throws(
          () => lock.unlockPasscode('wrong-pass'),
          (err: unknown) => {
            return err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE';
          },
        );
        assert.equal(lock.getState().failedAttempts, i);
        assert.equal(lock.getState().lockoutUntilMs, null);
      }

      // Attempt 5 triggers 5s lockout.
      assert.throws(
        () => lock.unlockPasscode('wrong-pass'),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE';
        },
      );
      assert.equal(lock.getState().lockoutUntilMs, nowMs + 5_000);

      // Even the correct passcode is rejected during active lockout.
      assert.throws(
        () => lock.unlockPasscode('alpha-9999'),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_RATE_LIMITED';
        },
      );

      // Attempt 6 after lockout expires triggers 15s lockout.
      nowMs += 5_001;
      assert.throws(
        () => lock.unlockPasscode('wrong-pass'),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE';
        },
      );
      assert.equal(lock.getState().lockoutUntilMs, nowMs + 15_000);

      // Attempt 7 triggers 60s lockout.
      nowMs += 15_001;
      assert.throws(
        () => lock.unlockPasscode('wrong-pass'),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE';
        },
      );
      assert.equal(lock.getState().lockoutUntilMs, nowMs + 60_000);

      // Attempt 8 triggers 300s lockout.
      nowMs += 60_001;
      assert.throws(
        () => lock.unlockPasscode('wrong-pass'),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE';
        },
      );
      assert.equal(lock.getState().lockoutUntilMs, nowMs + 300_000);

      // After 300s expires, valid passcode unlocks and clears failure counters.
      nowMs += 300_001;
      const res = lock.unlockPasscode('alpha-9999');
      assert.equal(res.unlocked, true);
      assert.equal(res.state.locked, false);
      assert.equal(res.state.failedAttempts, 0);
      assert.equal(res.state.lockoutUntilMs, null);
      lock.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports native LAContext system auth, Touch ID fallback, and auto-lock via screen-lock, suspend, and idle timer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-bio-'));
    const pm = new MockPowerMonitor();
    const transitions: Array<{ locked: boolean; reason: string }> = [];
    let nativeMode: 'ok' | 'cancelled' | 'fallback' = 'fallback';
    let touchIdCalls = 0;

    try {
      const lock = createDesktopAppLock({
        userDataDir: dir,
        powerMonitor: pm,
        canEvaluateSystemAuth: () => true,
        evaluateSystemAuth: async () => {
          if (nativeMode === 'ok') return { ok: true };
          if (nativeMode === 'cancelled') return { ok: false, cancelled: true };
          return { ok: false, fallback: true };
        },
        canPromptTouchID: () => true,
        promptTouchID: async () => {
          touchIdCalls += 1;
        },
        idlePollIntervalMs: 15,
        onLockStateChange: (state: AppLockState, reason: string) => {
          transitions.push({ locked: state.locked, reason });
        },
      });

      lock.start();
      lock.configure({ enabled: true, timeout: '1m', lockOnScreenLock: true, lockOnSuspend: true });

      // Screen-lock event triggers automatic lock.
      pm.emit('lock-screen');
      assert.equal(lock.isLocked(), true);

      // Cancelled LAContext keeps app locked.
      nativeMode = 'cancelled';
      const cancelled = await lock.unlockBiometric();
      assert.equal(cancelled.unlocked, false);
      assert.equal(cancelled.cancelled, true);
      assert.equal(lock.isLocked(), true);

      // Fallback from LAContext calls promptTouchID and unlocks.
      nativeMode = 'fallback';
      const fallbackRes = await lock.unlockBiometric();
      assert.equal(fallbackRes.unlocked, true);
      assert.equal(touchIdCalls, 1);
      assert.equal(lock.isLocked(), false);

      // Suspend event locks again; native LAContext unlocks directly.
      pm.emit('suspend');
      assert.equal(lock.isLocked(), true);
      nativeMode = 'ok';
      const nativeRes = await lock.unlockBiometric();
      assert.equal(nativeRes.unlocked, true);
      assert.equal(touchIdCalls, 1);
      assert.equal(lock.isLocked(), false);

      // Idle poll triggers lock when system idle time exceeds configured timeout (1m = 60s).
      pm.idleSeconds = 65;
      assert.equal(lock.pollIdleNow(), true);
      assert.equal(lock.isLocked(), true);
      assert.ok(transitions.some((entry) => entry.reason === 'idle_timeout' && entry.locked));

      lock.dispose();

      // Re-instantiating with enabled=true starts locked on cold boot.
      const rebooted = createDesktopAppLock({
        userDataDir: dir,
        canEvaluateSystemAuth: () => true,
      });
      assert.equal(rebooted.isLocked(), true);
      rebooted.dispose();
    } finally {
      try {
        chmodSync(dir, 0o700);
      } catch {
        // Ignore cleanup chmod failures.
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents stranding the user with zero credentials and exposes auth capabilities', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-cred-'));
    try {
      const lock = createDesktopAppLock({
        userDataDir: dir,
        canPromptTouchID: () => false,
        canEvaluateSystemAuth: () => false,
      });

      assert.throws(
        () => lock.configure({ enabled: true }),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_CREDENTIAL_REQUIRED';
        },
      );
      assert.throws(
        () => lock.lockNow(),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_CREDENTIAL_REQUIRED';
        },
      );

      lock.setPasscode({ passcode: 'secret-1234' });
      lock.configure({ enabled: true });

      // Clearing passcode while enabled with no system auth is blocked.
      assert.throws(
        () => lock.clearPasscode({ currentPasscode: 'secret-1234' }),
        (err: unknown) => {
          return err instanceof HostError && err.code === 'APP_LOCK_CREDENTIAL_REQUIRED';
        },
      );

      // Disabling App Lock allows removing passcode.
      lock.configure({ enabled: false });
      const cleared = lock.clearPasscode({ currentPasscode: 'secret-1234' });
      assert.equal(cleared.hasPasscode, false);
      lock.dispose();

      const caps = detectPlatformCapabilities({
        platform: 'darwin',
        arch: 'arm64',
        safeStorageAvailable: true,
        touchIdAvailable: true,
        systemAuthAvailable: true,
      });
      assert.equal(caps.touchIdAvailable, true);
      assert.equal(caps.systemAuthAvailable, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists brute-force lockout across restarts, clamps clock skew, and rejects mutating calls while locked', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-persist-'));
    let nowMs = 2_000_000;
    try {
      const first = createDesktopAppLock({ userDataDir: dir, now: () => nowMs });
      first.setPasscode({ passcode: 'vault-pass-1' });
      first.configure({ enabled: true, timeout: '5m' });
      first.lockNow();

      // Mutating calls must fail closed with APP_LOCKED while locked (defense-in-depth).
      assert.throws(
        () => first.configure({ enabled: false }),
        (err: unknown) => err instanceof HostError && err.code === 'APP_LOCKED',
      );
      assert.throws(
        () => first.setPasscode({ passcode: 'new-pass-2', currentPasscode: 'vault-pass-1' }),
        (err: unknown) => err instanceof HostError && err.code === 'APP_LOCKED',
      );
      assert.throws(
        () => first.clearPasscode({ currentPasscode: 'vault-pass-1' }),
        (err: unknown) => err instanceof HostError && err.code === 'APP_LOCKED',
      );

      // Fail 5 times to trigger persisted 5s lockout.
      for (let i = 0; i < 5; i++) {
        assert.throws(
          () => first.unlockPasscode('wrong-pass'),
          (err: unknown) => err instanceof HostError && err.code === 'APP_LOCK_INVALID_PASSCODE',
        );
      }
      const lockoutPath = join(dir, 'app-lock.lockout.json');
      assert.equal(existsSync(lockoutPath), true);
      if (process.platform !== 'win32') {
        assert.equal(statSync(lockoutPath).mode & 0o777, 0o600);
      }
      first.dispose();

      // Restart immediately: lockout state survives and still blocks valid passcode.
      const restarted = createDesktopAppLock({ userDataDir: dir, now: () => nowMs });
      assert.equal(restarted.isLocked(), true);
      assert.equal(restarted.getState().failedAttempts, 5);
      assert.equal(restarted.getState().lockoutUntilMs, nowMs + 5_000);
      assert.throws(
        () => restarted.unlockPasscode('vault-pass-1'),
        (err: unknown) => err instanceof HostError && err.code === 'APP_LOCK_RATE_LIMITED',
      );
      restarted.dispose();

      // Tampered far-future clock skew in lockout file is clamped to max backoff (300s).
      const parsed = JSON.parse(readFileSync(lockoutPath, 'utf8')) as {
        version: number;
        failedAttempts: number;
        lockoutUntilMs: number | null;
        updatedAt: number;
      };
      writeFileSync(lockoutPath, JSON.stringify({ ...parsed, lockoutUntilMs: nowMs + 999_999_999 }), 'utf8');
      const clamped = createDesktopAppLock({ userDataDir: dir, now: () => nowMs });
      assert.equal(clamped.getState().lockoutUntilMs, nowMs + 300_000);

      // Once clamped lockout expires, unlocking succeeds and removes lockout file.
      nowMs += 300_001;
      const unlocked = clamped.unlockPasscode('vault-pass-1');
      assert.equal(unlocked.unlocked, true);
      assert.equal(unlocked.state.failedAttempts, 0);
      assert.equal(unlocked.state.lockoutUntilMs, null);
      assert.equal(existsSync(lockoutPath), false);
      clamped.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('triggers immediate lock on hide or debounced blur across windows and suppresses it during biometric prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-applock-immediate-'));
    try {
      let releaseBio!: () => void;
      const bioPromise = new Promise<void>((resolve) => {
        releaseBio = resolve;
      });
      const lock = createDesktopAppLock({
        userDataDir: dir,
        immediateBlurDebounceMs: 25,
        canEvaluateSystemAuth: () => true,
        evaluateSystemAuth: async () => {
          await bioPromise;
          return { ok: true };
        },
      });
      lock.setPasscode({ passcode: 'secret-immediate' });
      lock.configure({ enabled: true, timeout: 'immediate' });

      // Multi-window focus switch cancels debounced blur without locking.
      let focused = false;
      lock.onWindowBlur(() => focused);
      lock.onWindowFocus();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(lock.isLocked(), false);

      // True blur with no focused window locks after debounce.
      lock.onWindowBlur(() => false);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(lock.isLocked(), true);

      // Unlock via biometric; while biometric prompt is in progress, blur/hide cannot re-lock or interfere.
      const unlocking = lock.unlockBiometric();
      lock.onAppHiddenOrMinimized();
      lock.onWindowBlur(() => false);
      releaseBio();
      const bioRes = await unlocking;
      assert.equal(bioRes.unlocked, true);
      assert.equal(lock.isLocked(), false);

      // App hide / minimize locks immediately without waiting for debounce.
      lock.onAppHiddenOrMinimized();
      assert.equal(lock.isLocked(), true);
      lock.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
