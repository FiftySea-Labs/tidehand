import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { PermissionSettings } from '../../src/renderer/features/settings/PermissionSettings';
import { clearActiveSettingsTarget, navigateToSetting } from '../../src/renderer/features/settings/search/anchor';
import { SystemPermissionsPanel } from '../../src/renderer/features/settings/SystemPermissionsPanel';
import { ChatTurnErrorCard } from '../../src/renderer/shared/execution/ChatTurnErrorCard';
import type { Run } from '../../src/shared/host';
import type { SystemPermissionsSnapshot } from '../../src/shared/system-permissions';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

function makeSnapshot(): SystemPermissionsSnapshot {
  return {
    platform: 'darwin',
    nativeBridgeAvailable: true,
    checkedAt: Date.now(),
    attentionCount: 1,
    items: [
      {
        id: 'notifications',
        group: 'essentials',
        status: 'denied',
        actionMode: 'settings_only',
        settingsArea: 'notifications',
        attentionNeeded: true,
      },
      {
        id: 'calendar',
        group: 'apple_apps',
        status: 'not-determined',
        actionMode: 'prompt',
        settingsArea: 'calendar',
        targetBundleId: 'com.apple.iCal',
      },
      {
        id: 'fullDiskAccess',
        group: 'files_disk',
        status: 'denied',
        actionMode: 'settings_only',
        settingsArea: 'fullDiskAccess',
        supportsRevealApp: true,
      },
      {
        id: 'screenRecording',
        group: 'desktop_voice',
        status: 'granted',
        actionMode: 'settings_only',
        settingsArea: 'screen',
        supportsRevealApp: true,
        restartRequired: true,
      },
    ],
  };
}

describe('SystemPermissionsPanel and OS permission error recovery', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    clearActiveSettingsTarget();
    view?.unmount();
    view = undefined;
  });

  it('renders grouped system permissions and triggers authorize, openSettings, revealApp, and focus refresh', async () => {
    view = renderWithProviders(() => <SystemPermissionsPanel />, {
      handlers: {
        'systemPermissions.getSnapshot': () => makeSnapshot(),
        'systemPermissions.request': (input) => ({ id: input?.id, status: 'granted' }),
        'systemPermissions.openSettings': (input) => ({ opened: true, area: input?.area }),
        'systemPermissions.revealApp': () => ({ revealed: true }),
      },
    });
    await flushUi();
    await flushUi();

    expect(view.container.textContent).toContain('Calendar');
    expect(view.container.textContent).toContain('Full Disk Access');
    expect(view.container.textContent).toContain('Restart to apply');

    const calendarRow = view.container.querySelector('[data-permission-id="calendar"]') as HTMLElement;
    const authBtn = calendarRow.querySelector('button.sysperm-btn') as HTMLButtonElement;
    authBtn.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'systemPermissions.request' && c.input?.id === 'calendar')).toBe(
      true,
    );

    const fdaRow = view.container.querySelector('[data-permission-id="fullDiskAccess"]') as HTMLElement;
    const revealBtn = fdaRow.querySelector('button.sysperm-subtle-btn') as HTMLButtonElement;
    revealBtn.click();
    await flushUi();
    expect(view.bridge.calls.some((c) => c.action === 'systemPermissions.revealApp')).toBe(true);

    const openBtn = fdaRow.querySelector('button.sysperm-btn') as HTMLButtonElement;
    openBtn.click();
    await flushUi();
    expect(
      view.bridge.calls.some(
        (c) => c.action === 'systemPermissions.openSettings' && c.input?.area === 'fullDiskAccess',
      ),
    ).toBe(true);

    const beforeFocusCalls = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot');
    window.dispatchEvent(new Event('focus'));
    await flushUi();
    const afterFocusCalls = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot');
    expect(afterFocusCalls.length).toBe(beforeFocusCalls.length + 1);
    expect(afterFocusCalls.at(-1)?.input).toEqual({ fresh: true });
  });

  it('fires exactly one fresh IPC call on refreshTrigger increment and routes anchor targets to grants tab', async () => {
    const [tick, setTick] = createSignal(0);
    view = renderWithProviders(() => <SystemPermissionsPanel refreshTrigger={tick()} />, {
      handlers: {
        'systemPermissions.getSnapshot': () => makeSnapshot(),
      },
    });
    await flushUi();
    const initialCalls = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot');
    expect(initialCalls.length).toBe(1);
    expect(initialCalls[0]?.input).toEqual({ fresh: false });

    setTick(1);
    await flushUi();
    const refreshedCalls = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot');
    expect(refreshedCalls.length).toBe(2);
    expect(refreshedCalls[1]?.input).toEqual({ fresh: true });

    view.unmount();
    view = renderWithProviders(() => <PermissionSettings />, {
      handlers: {
        'systemPermissions.getSnapshot': () => makeSnapshot(),
        'settings.get': () => ({ version: 1, behavior: {} }),
        'grants.list': () => [],
        'tools.list': () => [],
        'approvalRules.list': () => [],
        'vault.list': () => [],
        'ssh.listHosts': () => ({ enabled: true, managedCount: 0, sshConfigCount: 0, hosts: [] }),
        'bots.list': () => [],
        'flows.list': () => [],
        'schedules.list': () => ({ items: [] }),
      },
    });
    await flushUi();
    navigateToSetting({
      placeId: 'permissions',
      subTab: 'grants',
      anchorId: 'permissions.encryptedVault',
    });
    await flushUi();
    const grantsTab = view.container.querySelector('a[href="#/settings/permissions/grants"]');
    expect(grantsTab?.getAttribute('aria-current')).toBe('page');
  });

  it('renders Open System Settings primary recovery action in ChatTurnErrorCard for OS_PERMISSION_REQUIRED', async () => {
    const run: Run = {
      id: 'run-os-perm-1',
      version: 1,
      status: 'failed',
      lastSeq: 1,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      request: {
        requestId: 'req-os-1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { sessionId: 'sess-1' },
      },
      error: 'OS_PERMISSION_REQUIRED',
      errorDetail: {
        errRef: 'ERR-TCC-1743',
        reason: 'Not authorized to send Apple events to Calendar. (-1743)',
        osPermission: {
          permissionId: 'calendar',
          settingsArea: 'automation',
          status: 'denied',
          targetApp: 'Calendar',
          targetBundleId: 'com.apple.iCal',
        },
      },
    };

    view = renderWithProviders(() => <ChatTurnErrorCard run={run} onRetry={() => {}} />, {
      handlers: {
        'systemPermissions.openSettings': (input) => ({ opened: true, area: input?.area }),
      },
    });
    await flushUi();

    const openBtn = Array.from(view.container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Open System Settings'),
    );
    expect(openBtn).toBeTruthy();
    openBtn!.click();
    await flushUi();
    expect(
      view.bridge.calls.some((c) => c.action === 'systemPermissions.openSettings' && c.input?.area === 'automation'),
    ).toBe(true);
  });
});
