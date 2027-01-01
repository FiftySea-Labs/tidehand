import { render } from '@solidjs/web';
import { createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopSettingsData } from '../../src/renderer/features/settings/DesktopPreferences';
import type { SleepPreventionMode } from '../../src/shared/settings-places';

const invokeMock = vi.hoisted(() => vi.fn());

const mockState = vi.hoisted(() => ({
  settings: {
    version: 7,
    dataPath: '/tmp/tidehand-test',
    notifications: { approval: true, completion: false, failure: true },
    behavior: {
      keepRunningInBackground: true,
      preventSleepDuringRuns: true,
      sleepPreventionMode: 'during_runs' as SleepPreventionMode,
      remoteChatContentEnabled: false,
      sshEnabled: true,
      statusIslandEnabled: true,
      statusIslandQuietOnFocusedRoute: true,
      backgroundPreCompaction: false,
      idleSessionAutoArchive: true,
    },
    loginItem: { supported: true, enabled: false },
    scheduleRunning: true,
  } as DesktopSettingsData,
}));

vi.mock('../../src/renderer/app/host', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  createHostQuery: (method: string) => {
    const [tick, setTick] = createSignal(0);
    return {
      data: () => {
        tick();
        if (method === 'settings.get') return mockState.settings;
        if (method === 'settings.sessionTitle.get') return { enabled: true };
        if (method === 'profile.get') {
          return { id: 'owner', version: 1, displayName: 'Alex', text: '', updatedAt: 0, bytes: 0, maxBytes: 2048 };
        }
        return undefined;
      },
      loading: () => false,
      error: () => undefined,
      refresh: () => setTick((n) => n + 1),
    };
  },
  createHostAction: () => {
    const [err, setErr] = createSignal<unknown>(undefined);
    return {
      pending: () => false,
      error: err,
      clearError: () => setErr(undefined),
      execute: async (fn: () => Promise<unknown>, after?: (value: unknown) => void) => {
        setErr(undefined);
        try {
          const res = await fn();
          after?.(res);
          return res;
        } catch (e) {
          setErr(e);
          return undefined;
        }
      },
    };
  },
}));

vi.mock('../../src/renderer/app/remote-context', () => ({
  useRemoteContext: () => ({
    isRemote: () => false,
    canManage: () => true,
    activeHost: () => undefined,
  }),
}));

vi.mock('../../src/renderer/i18n/preferences', () => ({
  usePreferences: () => ({
    language: () => 'en' as const,
    setLanguage: vi.fn(),
    setRemoteChatContentEnabled: vi.fn(),
    t: (key: string) => key,
  }),
}));

vi.mock('../../src/renderer/features/security/AppLockSettingsSection', () => ({
  AppLockSettingsSection: () => null,
}));

vi.mock('../../src/renderer/ui/live', () => ({
  ErrorNotice: () => null,
  Loading: () => null,
  SwitchField: (props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) => (
    <button
      type="button"
      role="switch"
      aria-checked={props.checked ? 'true' : 'false'}
      onClick={() => props.onChange(!props.checked)}
    >
      {props.label}
    </button>
  ),
}));

import { GeneralSettings } from '../../src/renderer/features/settings/GeneralSettings';

describe('GeneralSettings sleep prevention segmented control', () => {
  let host: HTMLDivElement;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    invokeMock.mockReset();
    invokeMock.mockImplementation(async (action: string, payload: Record<string, unknown>) => {
      if (action === 'settings.updateBehavior') {
        const patch = payload.behavior as Record<string, unknown>;
        mockState.settings = {
          ...mockState.settings,
          version: mockState.settings.version + 1,
          behavior: {
            ...mockState.settings.behavior!,
            ...(typeof patch.sleepPreventionMode === 'string'
              ? {
                  sleepPreventionMode: patch.sleepPreventionMode as SleepPreventionMode,
                  preventSleepDuringRuns: patch.sleepPreventionMode !== 'off',
                }
              : {}),
          },
        };
      }
      return mockState.settings;
    });
    mockState.settings = {
      ...mockState.settings,
      version: 7,
      behavior: {
        keepRunningInBackground: true,
        preventSleepDuringRuns: true,
        sleepPreventionMode: 'during_runs',
        remoteChatContentEnabled: false,
        sshEnabled: true,
        statusIslandEnabled: true,
        statusIslandQuietOnFocusedRoute: true,
        backgroundPreCompaction: false,
        idleSessionAutoArchive: true,
      },
    };
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    host.remove();
  });

  it('renders three segmented options, updates dynamic description, and persists mode changes', async () => {
    dispose = render(() => <GeneralSettings desktop />, host);
    const row = host.querySelector('[data-setting-target="general.preventSleepDuringRuns"]') as HTMLElement;
    expect(row).toBeTruthy();

    const buttons = [...row.querySelectorAll<HTMLButtonElement>('.choices button')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      'desktop.settingsGeneral.sleepPreventionOff',
      'desktop.settingsGeneral.sleepPreventionDuringRuns',
      'desktop.settingsGeneral.sleepPreventionAlways',
    ]);
    expect(buttons[1]?.getAttribute('aria-pressed')).toBe('true');
    expect(row.textContent).toContain('desktop.settingsGeneral.allowsTheDisplayToDim');

    // Clicking the already-active tab does not fire a redundant IPC write.
    buttons[1]!.click();
    expect(invokeMock).not.toHaveBeenCalled();

    // Switch to 'always'.
    buttons[2]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('settings.updateBehavior', {
      expectedVersion: 7,
      behavior: { sleepPreventionMode: 'always', preventSleepDuringRuns: true },
    });
    expect(buttons[2]?.getAttribute('aria-pressed')).toBe('true');
    expect(row.textContent).toContain('desktop.settingsGeneral.sleepPreventionAlwaysDesc');

    // Switch to 'off'.
    buttons[0]!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('settings.updateBehavior', {
      expectedVersion: 8,
      behavior: { sleepPreventionMode: 'off', preventSleepDuringRuns: false },
    });
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(row.textContent).toContain('desktop.settingsGeneral.sleepPreventionOffDesc');
  });

  it('falls back cleanly when legacy host settings omit sleepPreventionMode', () => {
    mockState.settings = {
      ...mockState.settings,
      behavior: {
        keepRunningInBackground: true,
        preventSleepDuringRuns: false,
      },
    };
    dispose = render(() => <GeneralSettings desktop />, host);
    const row = host.querySelector('[data-setting-target="general.preventSleepDuringRuns"]') as HTMLElement;
    const buttons = [...row.querySelectorAll<HTMLButtonElement>('.choices button')];
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true');
    expect(row.textContent).toContain('desktop.settingsGeneral.sleepPreventionOffDesc');
  });
});
