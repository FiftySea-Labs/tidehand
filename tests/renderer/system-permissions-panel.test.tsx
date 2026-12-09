import { afterEach, describe, expect, it } from 'vitest';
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

    const beforeFocusCount = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot').length;
    window.dispatchEvent(new Event('focus'));
    await flushUi();
    const afterFocusCount = view.bridge.calls.filter((c) => c.action === 'systemPermissions.getSnapshot').length;
    expect(afterFocusCount).toBeGreaterThan(beforeFocusCount);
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
