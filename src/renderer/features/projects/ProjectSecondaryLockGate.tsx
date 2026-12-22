import { createEffect, createSignal, Show } from 'solid-js';
import type { AppLockState } from '../../../shared/app-lock';
import { desktopBridge, invoke, refreshHostViews } from '../../app/host';
import { go } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { SwitchField } from '../../ui/live';
import { toast } from '../../ui/toast';

// Session-scoped memory store of unlocked secondary-locked project IDs.
// Automatically cleared whenever whole-app lock activates, the window hides/minimizes,
// manual re-lock is triggered, or the window closes.
const unlockedProjectIdSet = new Set<string>();
const [unlockVersion, setUnlockVersion] = createSignal(0);

const VISIBILITY_GUARD_KEY = '__tidehandProjectSecondaryLockVisibilityBound';
let subscribedBridge: ReturnType<typeof desktopBridge> | undefined;
let subscribedBridgeUnsub: (() => void) | undefined;

/**
 * Idempotently registers app-lifetime listeners (whole-app lock subscription + document
 * visibilitychange) so unlocked secondary-locked projects are always cleared even when
 * `ProjectPage` / `ProjectSecondaryLockGate` is unmounted.
 */
export function ensureProjectSecondaryLockLifecycle(): void {
  if (typeof document !== 'undefined') {
    const g = globalThis as Record<string, unknown>;
    if (!g[VISIBILITY_GUARD_KEY]) {
      g[VISIBILITY_GUARD_KEY] = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) clearAllUnlockedProjectsInSession();
      });
    }
  }
  if (typeof window !== 'undefined') {
    const bridge = desktopBridge();
    if (bridge && bridge !== subscribedBridge) {
      subscribedBridgeUnsub?.();
      subscribedBridge = bridge;
      subscribedBridgeUnsub = bridge.subscribe((payload) => {
        if (payload?.appLock?.locked) {
          clearAllUnlockedProjectsInSession();
          return;
        }
        const rt = payload?.runtime as { kind?: string; state?: AppLockState } | undefined;
        if (rt?.kind === 'app_lock_state' && rt.state?.locked) {
          clearAllUnlockedProjectsInSession();
        }
      });
    }
  }
}

ensureProjectSecondaryLockLifecycle();

export function isProjectUnlockedInSession(projectId: string): boolean {
  ensureProjectSecondaryLockLifecycle();
  unlockVersion();
  return unlockedProjectIdSet.has(projectId);
}

export function markProjectUnlockedInSession(projectId: string): void {
  ensureProjectSecondaryLockLifecycle();
  if (unlockedProjectIdSet.has(projectId)) return;
  unlockedProjectIdSet.add(projectId);
  setUnlockVersion((v) => v + 1);
}

export function lockProjectInSession(projectId: string): void {
  if (!unlockedProjectIdSet.has(projectId)) return;
  unlockedProjectIdSet.delete(projectId);
  setUnlockVersion((v) => v + 1);
}

export function clearAllUnlockedProjectsInSession(): void {
  if (unlockedProjectIdSet.size === 0) return;
  unlockedProjectIdSet.clear();
  setUnlockVersion((v) => v + 1);
}

/**
 * Calm inline Editorial unlock gate shown inside `ProjectPage` whenever a project has
 * `secondaryLock: true` and has not yet been unlocked in the current desktop session.
 */
export function ProjectSecondaryLockGate(props: { projectId: string; projectName: string; onUnlocked?: () => void }) {
  const { t } = usePreferences();
  const [lockState, setLockState] = createSignal<AppLockState>();
  const [passcode, setPasscode] = createSignal('');
  const [verifying, setVerifying] = createSignal(false);
  const [errorText, setErrorText] = createSignal<string>();

  async function refreshLockState() {
    try {
      const state = await invoke<AppLockState>('appLock.getState', {});
      setLockState(state);
    } catch {
      setLockState(undefined);
    }
  }

  createEffect(
    () => props.projectId,
    () => {
      ensureProjectSecondaryLockLifecycle();
      void refreshLockState();
      const unsub = desktopBridge()?.subscribe((payload) => {
        if (payload?.appLock) {
          setLockState(payload.appLock);
          if (payload.appLock.locked) clearAllUnlockedProjectsInSession();
          return;
        }
        const rt = payload?.runtime as { kind?: string; state?: AppLockState } | undefined;
        if (rt?.kind === 'app_lock_state' && rt.state) {
          setLockState(rt.state);
          if (rt.state.locked) clearAllUnlockedProjectsInSession();
        }
      });
      return () => unsub?.();
    },
  );

  const canBiometric = () => Boolean(lockState()?.systemAuthAvailable || lockState()?.touchIdAvailable);
  const canPasscode = () => Boolean(lockState()?.hasPasscode);

  async function unlockWithBiometric() {
    if (verifying()) return;
    setVerifying(true);
    setErrorText(undefined);
    try {
      const res = await invoke<{ verified: boolean; cancelled?: boolean; error?: string; state: AppLockState }>(
        'appLock.verifyLocalAuth',
        { reason: t('desktop.projects.secondaryLockPrompt', { name: props.projectName }) },
      );
      if (res?.state) setLockState(res.state);
      if (res?.verified) {
        markProjectUnlockedInSession(props.projectId);
        props.onUnlocked?.();
      } else if (!res?.cancelled) {
        setErrorText(res?.error || t('desktop.projects.secondaryLockFailed'));
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setVerifying(false);
    }
  }

  async function unlockWithPasscode(e: Event) {
    e.preventDefault();
    const candidate = passcode().trim();
    if (!candidate || verifying()) return;
    setVerifying(true);
    setErrorText(undefined);
    try {
      const res = await invoke<{ verified: boolean; state: AppLockState }>('appLock.verifyLocalAuth', {
        passcode: candidate,
      });
      if (res?.state) setLockState(res.state);
      if (res?.verified) {
        setPasscode('');
        markProjectUnlockedInSession(props.projectId);
        props.onUnlocked?.();
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : t('desktop.projects.secondaryLockFailed'));
    } finally {
      setVerifying(false);
    }
  }

  return (
    <main id="main-content" class="project-lock-gate" tabindex={-1}>
      <div class="project-lock-gate-inner">
        <div class="project-lock-gate-icon" aria-hidden="true">
          <Icon name="shield" size="lg" />
        </div>
        <h2 class="project-lock-gate-title">{props.projectName}</h2>
        <p class="project-lock-gate-desc">{t('desktop.projects.secondaryLockGateDesc')}</p>

        <Show when={canBiometric()}>
          <button
            type="button"
            class="project-neutral-cta project-lock-gate-cta"
            disabled={verifying()}
            onClick={() => void unlockWithBiometric()}
          >
            <Icon name="shield" size="sm" />
            <span>{t('desktop.projects.secondaryLockUnlockBiometric')}</span>
          </button>
        </Show>

        <Show when={canPasscode()}>
          <form class="project-lock-gate-form" onSubmit={(e) => void unlockWithPasscode(e)}>
            <input
              type="password"
              class="project-settings-input"
              placeholder={t('desktop.projects.secondaryLockPasscodePlaceholder')}
              value={passcode()}
              onInput={(e) => setPasscode(e.currentTarget.value)}
            />
            <button
              type="submit"
              class={canBiometric() ? 'project-ghost-btn' : 'project-neutral-cta'}
              disabled={verifying() || !passcode().trim()}
            >
              {t('desktop.projects.secondaryLockUnlockBtn')}
            </button>
          </form>
        </Show>

        <Show when={lockState() && !canBiometric() && !canPasscode()}>
          <div class="project-lock-gate-hint">
            <span>{t('desktop.projects.secondaryLockNeedsAppLock')}</span>
            <button type="button" class="project-ghost-btn" onClick={() => go('settings/general')}>
              {t('desktop.projects.secondaryLockOpenSettings')}
            </button>
          </div>
        </Show>

        <Show when={errorText()}>{(msg) => <p class="project-lock-gate-error">{msg()}</p>}</Show>
      </div>
    </main>
  );
}

/**
 * Owner-only Settings Drawer toggle for `secondaryLock`.
 * Disables turning `secondaryLock` ON unless local system auth or passcode is configured.
 */
export function ProjectSecondaryLockSetting(props: { projectId: string; projectVersion: number; enabled: boolean }) {
  const { t } = usePreferences();
  const [lockState, setLockState] = createSignal<AppLockState>();
  const [saving, setSaving] = createSignal(false);

  createEffect(
    () => props.projectId,
    () => {
      void invoke<AppLockState>('appLock.getState', {})
        .then((s) => setLockState(s))
        .catch(() => setLockState(undefined));
    },
  );

  const hasLocalAuth = () =>
    Boolean(lockState()?.hasPasscode || lockState()?.systemAuthAvailable || lockState()?.touchIdAvailable);

  async function handleToggle(next: boolean) {
    if (saving()) return;
    if (next && !hasLocalAuth()) return;
    setSaving(true);
    try {
      await invoke('projects.update', {
        projectId: props.projectId,
        expectedVersion: props.projectVersion,
        secondaryLock: next,
      });
      if (next) {
        // Keep current session unlocked right after enabling so the user isn't abruptly kicked out of Settings.
        markProjectUnlockedInSession(props.projectId);
      } else {
        lockProjectInSession(props.projectId);
      }
      refreshHostViews();
      toast.success(t('desktop.projects.saved'));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div style={{ 'padding-top': '6px' }}>
      <SwitchField
        label={t('desktop.projects.secondaryLockLabel')}
        description={t('desktop.projects.secondaryLockDesc')}
        checked={props.enabled}
        disabled={saving() || (!props.enabled && !hasLocalAuth())}
        onChange={(checked) => void handleToggle(checked)}
      />
      <Show when={lockState() && !hasLocalAuth() && !props.enabled}>
        <div class="project-lock-setting-hint">
          <span>{t('desktop.projects.secondaryLockNeedsAppLock')}</span>
          <button type="button" class="project-inline-link-btn" onClick={() => go('settings/general')}>
            {t('desktop.projects.secondaryLockOpenSettings')}
          </button>
        </div>
      </Show>
    </div>
  );
}
