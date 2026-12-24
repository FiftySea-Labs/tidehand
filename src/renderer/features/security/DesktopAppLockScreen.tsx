import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import type { AppLockState } from '../../../shared/app-lock';
import { ClaspTideMark } from '../../app/HostSwitcher';
import { desktopBridge, HostFailure, invoke, refreshHostViews } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { clearAllUnsentFormDrafts } from '../../shared/execution/unsent-form-draft-store';
import { Icon } from '../../ui/icons';
import './desktop-app-lock.css';

/**
 * Subscribes to Main-process authoritative Desktop App Lock state.
 * Unmounts the workspace DOM whenever `locked()` is true, flushes ephemeral unsent
 * form drafts on lock, and refreshes host views immediately upon unlock.
 */
export function useDesktopAppLock() {
  const desktop = desktopBridge();
  const [state, setState] = createSignal<AppLockState | undefined>(undefined);
  const [initialized, setInitialized] = createSignal(!desktop);

  if (desktop) {
    void invoke<AppLockState>('appLock.getState', {})
      .then((res) => {
        if (res?.locked === true) {
          clearAllUnsentFormDrafts();
        }
        setState(res);
        setInitialized(true);
      })
      .catch(() => {
        // Non-fatal in preview or unsupported environments.
        setInitialized(true);
      });

    const unlisten = desktop.subscribe((event) => {
      if ('appLock' in event && event.appLock) {
        const wasLocked = state()?.locked === true;
        if (event.appLock.locked) {
          clearAllUnsentFormDrafts();
        }
        setState(event.appLock);
        setInitialized(true);
        if (wasLocked && !event.appLock.locked) {
          refreshHostViews();
        }
      }
    });
    onCleanup(() => unlisten());
  }

  return {
    state,
    initialized,
    locked: () => Boolean(desktop && state()?.locked === true),
    applyState: (next: AppLockState) => {
      const wasLocked = state()?.locked === true;
      if (next.locked) {
        clearAllUnsentFormDrafts();
      }
      setState(next);
      if (wasLocked && !next.locked) {
        refreshHostViews();
      }
    },
  };
}

export function DesktopAppLockScreen(props: {
  state: AppLockState;
  showWindowControls?: boolean;
  onUnlocked: (next: AppLockState) => void;
}) {
  const { t, formatError } = usePreferences();
  const [passcode, setPasscode] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | undefined>(undefined);
  const [nowMs, setNowMs] = createSignal(Date.now());
  let inputRef: HTMLInputElement | undefined;

  const lockoutRemainingSec = () => {
    const until = props.state.lockoutUntilMs;
    if (!until) return 0;
    return Math.max(0, Math.ceil((until - nowMs()) / 1000));
  };

  createEffect(
    () => props.state.lockoutUntilMs,
    (until) => {
      if (!until || until <= Date.now()) return;
      setNowMs(Date.now());
      const timer = setInterval(() => {
        const current = Date.now();
        setNowMs(current);
        if (current >= until) {
          clearInterval(timer);
        }
      }, 500);
      return () => clearInterval(timer);
    },
  );

  const canBiometric = () => props.state.systemAuthAvailable || props.state.touchIdAvailable;

  async function triggerBiometric() {
    if (busy()) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await invoke<{
        unlocked: boolean;
        cancelled?: boolean;
        error?: string;
        errorCode?: string;
        state: AppLockState;
      }>('appLock.unlockBiometric', {});
      if (res.state) props.onUnlocked(res.state);
      if (!res.unlocked && !res.cancelled && (res.errorCode || res.error)) {
        setError(
          res.errorCode === 'APP_LOCK_SYSTEM_AUTH_UNAVAILABLE'
            ? t('errors.host.APP_LOCK_SYSTEM_AUTH_UNAVAILABLE')
            : res.error,
        );
      }
    } catch (err) {
      setError(formatError(err).message);
    } finally {
      setBusy(false);
    }
  }

  async function submitPasscode(event: Event) {
    event.preventDefault();
    if (busy() || lockoutRemainingSec() > 0) return;
    const candidate = passcode().trim();
    if (!candidate) return;
    setBusy(true);
    setError(undefined);
    try {
      const res = await invoke<{ unlocked: boolean; state: AppLockState }>('appLock.unlockPasscode', {
        passcode: candidate,
      });
      setPasscode('');
      if (res.state) props.onUnlocked(res.state);
    } catch (err) {
      setPasscode('');
      if (err instanceof HostFailure && err.details && typeof err.details.lockoutUntilMs === 'number') {
        props.onUnlocked({
          ...props.state,
          failedAttempts:
            typeof err.details.failedAttempts === 'number'
              ? err.details.failedAttempts
              : props.state.failedAttempts + 1,
          lockoutUntilMs: err.details.lockoutUntilMs,
        });
      }
      setError(formatError(err).message);
      inputRef?.focus();
    } finally {
      setBusy(false);
    }
  }

  createEffect(
    () => !canBiometric() && props.state.hasPasscode,
    (shouldFocus) => {
      if (shouldFocus) {
        queueMicrotask(() => inputRef?.focus());
      }
    },
  );

  return (
    <div class="app-lock-screen" data-testid="desktop-app-lock-screen">
      <div class="window-drag-strip" aria-hidden="true" />
      <Show when={props.showWindowControls}>
        <div class="desktop-window-controls" role="group" aria-label={t('desktop.nav.windowControls')}>
          <button
            type="button"
            class="desktop-win-btn"
            aria-label={t('desktop.nav.minimize')}
            onClick={() => void invoke('window.control', { op: 'minimize' })}
          >
            <span aria-hidden="true">&#x2212;</span>
          </button>
          <button
            type="button"
            class="desktop-win-btn"
            aria-label={t('desktop.nav.maximize')}
            onClick={() => void invoke('window.control', { op: 'toggleMaximize' })}
          >
            <span aria-hidden="true">&#x25A1;</span>
          </button>
          <button
            type="button"
            class="desktop-win-btn is-close"
            aria-label={t('common.action.close')}
            onClick={() => void invoke('window.control', { op: 'close' })}
          >
            <Icon name="close" />
          </button>
        </div>
      </Show>

      <div class="app-lock-panel" role="dialog" aria-modal="true" aria-labelledby="app-lock-title">
        <div class="app-lock-mark" aria-hidden="true">
          <ClaspTideMark />
        </div>
        <h1 id="app-lock-title" class="app-lock-title">
          {t('desktop.settingsGeneral.appLockLockedTitle')}
        </h1>

        <Show when={canBiometric()}>
          <button
            type="button"
            class="app-lock-cta"
            disabled={busy()}
            onClick={() => void triggerBiometric()}
            data-testid="app-lock-biometric-btn"
          >
            <Icon name="key" size="sm" />
            <span>
              {props.state.systemAuthAvailable
                ? t('desktop.settingsGeneral.appLockUnlockBiometric')
                : t('desktop.settingsGeneral.appLockUnlockTouchId')}
            </span>
          </button>
        </Show>

        <Show when={props.state.hasPasscode}>
          <form class="app-lock-passcode-form" onSubmit={(e) => void submitPasscode(e)}>
            <input
              ref={inputRef}
              type="password"
              class="app-lock-passcode-input"
              autocomplete="current-password"
              aria-label={t('desktop.settingsGeneral.appLockPasscodePlaceholder')}
              placeholder={t('desktop.settingsGeneral.appLockPasscodePlaceholder')}
              value={passcode()}
              disabled={busy() || lockoutRemainingSec() > 0}
              onInput={(e) => {
                setError(undefined);
                setPasscode(e.currentTarget.value);
              }}
            />
            <button
              type="submit"
              class="app-lock-cta"
              disabled={busy() || lockoutRemainingSec() > 0 || passcode().trim().length === 0}
              data-testid="app-lock-passcode-submit"
            >
              {t('desktop.settingsGeneral.appLockUnlockPasscodeBtn')}
            </button>
          </form>
        </Show>

        <Show when={lockoutRemainingSec() > 0}>
          <p class="app-lock-error" role="alert">
            {t('desktop.settingsGeneral.appLockLockoutHint', { seconds: lockoutRemainingSec() })}
          </p>
        </Show>
        <Show when={lockoutRemainingSec() === 0 && error()}>
          {(msg) => (
            <p class="app-lock-error" role="alert">
              {msg()}
            </p>
          )}
        </Show>

        <p class="app-lock-note">{t('desktop.settingsGeneral.appLockBackgroundRunningNote')}</p>
      </div>
    </div>
  );
}
