import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import { createSignal } from 'solid-js';
import type { UpdateStateData } from '../../src/renderer/features/updates/types';

const invokeMock = vi.hoisted(() => vi.fn());
const toastSuccessMock = vi.hoisted(() => vi.fn());
const [mockUpdateState, setMockUpdateState] = vi.hoisted(() => {
  let current: UpdateStateData | undefined;
  const listeners = new Set<() => void>();
  return [
    () => current,
    (next: UpdateStateData | undefined) => {
      current = next;
      for (const fn of listeners) fn();
    },
  ];
});

vi.mock('../../src/renderer/app/host', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  createHostQuery: () => {
    const [tick, setTick] = createSignal(0);
    return {
      data: () => {
        tick();
        return mockUpdateState();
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
      execute: async (fn: () => Promise<unknown>, after?: () => void) => {
        setErr(undefined);
        try {
          const res = await fn();
          after?.();
          return res;
        } catch (e) {
          setErr(e);
          return undefined;
        }
      },
    };
  },
}));

vi.mock('../../src/renderer/i18n/preferences', () => ({
  usePreferences: () => ({
    language: () => 'en' as const,
    remoteChatContentEnabled: () => false,
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

vi.mock('../../src/renderer/ui/live', () => ({
  ErrorNotice: (props: { error?: unknown }) => (
    <div data-testid="update-action-error">
      {props.error instanceof Error ? props.error.message : String(props.error ?? '')}
    </div>
  ),
}));

vi.mock('../../src/renderer/ui/toast/toast-store', () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
  },
}));

vi.mock('../../src/renderer/shared/execution/MarkdownContent', () => ({
  MarkdownContent: (props: { text: string }) => <div data-testid="mock-md">{props.text}</div>,
}));

import { SidebarUpdateBadge } from '../../src/renderer/features/updates/SidebarUpdateBadge';
import { UpdateDialog } from '../../src/renderer/features/updates/UpdateDialog';
import { DesktopUpdateHost } from '../../src/renderer/features/updates/DesktopUpdateHost';
import { closeUpdateDialog, useUpdateDialogState } from '../../src/renderer/features/updates/update-dialog-store';

function makeState(overrides: Partial<UpdateStateData> = {}): UpdateStateData {
  return {
    currentVersion: '0.1.38',
    status: 'up_to_date',
    nativeSupported: true,
    preferences: {
      sourceMode: 'official',
      autoCheck: true,
      autoDownload: true,
      autoInstallOnIdle: false,
      installOnQuit: true,
      channel: 'stable',
    },
    activeRunCount: 0,
    activeFileTransferCount: 0,
    activeRuntimeDownloadCount: 0,
    blockerReasons: [],
    ...overrides,
  };
}

describe('Desktop in-app update UI', () => {
  let container: HTMLDivElement;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    invokeMock.mockReset();
    toastSuccessMock.mockReset();
    closeUpdateDialog();
    // jsdom lacks HTMLDialogElement.showModal / close.
    if (typeof HTMLDialogElement !== 'undefined') {
      HTMLDialogElement.prototype.showModal ??= function () {
        this.setAttribute('open', '');
      };
      HTMLDialogElement.prototype.close ??= function () {
        this.removeAttribute('open');
      };
    }
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    container.remove();
  });

  it('SidebarUpdateBadge stays hidden at rest, surfaces when downloaded, respects skippedVersion, and opens UpdateDialog', async () => {
    setMockUpdateState(makeState({ status: 'up_to_date' }));
    dispose = render(() => <SidebarUpdateBadge desktop={true} />, container);
    expect(container.querySelector('[data-testid="sidebar-update-badge"]')).toBeNull();
    dispose();

    // Skipped version hides the badge.
    setMockUpdateState(
      makeState({
        status: 'downloaded',
        downloadedRelease: { version: '0.1.39' },
        skippedVersion: '0.1.39',
      }),
    );
    dispose = render(() => <SidebarUpdateBadge desktop={true} />, container);
    expect(container.querySelector('[data-testid="sidebar-update-badge"]')).toBeNull();
    dispose();

    // Newer unskipped version surfaces the pill and clicking opens dialog.
    setMockUpdateState(
      makeState({
        status: 'downloaded',
        downloadedRelease: { version: '0.1.40' },
        skippedVersion: '0.1.39',
      }),
    );
    dispose = render(() => <SidebarUpdateBadge desktop={true} />, container);
    const btn = container.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-badge"]');
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('desktop.settingsGeneral.updateBadgeRestart');
    btn?.click();
    await Promise.resolve();
    expect(useUpdateDialogState().open()).toBe(true);
  });

  it('UpdateDialog renders incremental progress bar, release notes, busy when-idle drain, and move-to-applications', async () => {
    const onRefresh = vi.fn();
    const onClose = vi.fn();

    // Downloading incremental state
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'downloading',
            availableRelease: { version: '0.1.40', notes: '### Highlights\n- Faster updates' },
            downloadProgress: {
              percent: 45,
              transferredBytes: 9 * 1024 * 1024,
              totalBytes: 20 * 1024 * 1024,
              bytesPerSecond: 2 * 1024 * 1024,
              incremental: true,
            },
          })}
          mode="update"
          onRefresh={onRefresh}
          onClose={onClose}
        />
      ),
      container,
    );
    expect(container.querySelector('[data-testid="update-release-notes"]')?.textContent).toContain('Faster updates');
    expect(container.querySelector('[data-testid="update-incremental-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="update-progress-block"]')?.textContent).toContain('9.0 MB / 20.0 MB');
    dispose();

    // Downloaded + busy host triggers blocked rail with Update when idle action
    invokeMock.mockResolvedValueOnce({ started: false, blocked: true, activeRunCount: 1, reasons: ['active_runs'] });
    invokeMock.mockResolvedValueOnce(makeState());
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'downloaded',
            downloadedRelease: { version: '0.1.40', notes: 'Ready notes' },
            activeRunCount: 1,
            blockerReasons: ['active_runs'],
          })}
          mode="update"
          onRefresh={onRefresh}
          onClose={onClose}
        />
      ),
      container,
    );
    const restartBtn = container.querySelector<HTMLButtonElement>('[data-testid="update-restart-btn"]');
    expect(restartBtn).not.toBeNull();
    restartBtn?.click();
    await Promise.resolve();
    await Promise.resolve();
    const blockedRail = container.querySelector('[data-testid="update-blocked-rail"]');
    expect(blockedRail).not.toBeNull();
    const whenIdleBtn = blockedRail?.querySelector('button');
    whenIdleBtn?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.scheduleInstallWhenIdle', { expectedVersion: '0.1.40' });
    dispose();

    // macOS Move to Applications rail
    invokeMock.mockResolvedValueOnce({ moved: true });
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'downloaded',
            downloadedRelease: { version: '0.1.40' },
            blockerReasons: ['move_to_applications_required'],
          })}
          mode="update"
          onRefresh={onRefresh}
          onClose={onClose}
        />
      ),
      container,
    );
    const moveRail = container.querySelector('[data-testid="update-move-apps-rail"]');
    expect(moveRail).not.toBeNull();
    moveRail?.querySelector('button')?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.moveToApplications', {});
  });

  it('DesktopUpdateHost preserves version transition and notes when opening What is new and dismisses idempotently', async () => {
    invokeMock.mockResolvedValue({});
    setMockUpdateState(
      makeState({
        status: 'up_to_date',
        succeededUpgrade: {
          fromVersion: '0.1.37',
          targetVersion: '0.1.38',
          completedAt: 1_700_000_000_000,
          notes: '### New in 0.1.38\n- Mirror failover',
        },
      }),
    );
    dispose = render(() => <DesktopUpdateHost desktop={true} />, container);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
    expect(String(toastSuccessMock.mock.calls[0]?.[0])).toContain('0.1.38');

    const toastOpts = toastSuccessMock.mock.calls[0]?.[1] as {
      action?: { onClick?: () => void };
      onDismiss?: () => void;
    };
    // Simulate clicking "What's new" followed by ToastHost's automatic onDismiss callback.
    toastOpts.action?.onClick?.();
    toastOpts.onDismiss?.();
    // Simulate host clearing succeededUpgrade after dismiss persistence.
    setMockUpdateState(makeState({ status: 'up_to_date', succeededUpgrade: undefined }));
    await Promise.resolve();
    await Promise.resolve();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith('updates.dismissSucceededUpgrade', { version: '0.1.38' });

    const dialog = container.querySelector('[data-testid="desktop-update-dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('v0.1.37');
    expect(dialog?.textContent).toContain('v0.1.38');
    expect(container.querySelector('[data-testid="update-release-notes"]')?.textContent).toContain('Mirror failover');
  });

  it('UpdateDialog error Retry calls updates.check when no availableRelease exists and updates.download otherwise', async () => {
    invokeMock.mockResolvedValue(makeState());
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({ status: 'error', errorCode: 'UPDATE_NETWORK_UNREACHABLE' })}
          mode="update"
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      ),
      container,
    );
    container.querySelector<HTMLButtonElement>('[data-testid="update-retry-btn"]')?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.check', {});
    dispose();

    invokeMock.mockClear();
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'error',
            errorCode: 'UPDATE_DOWNLOAD_FAILED',
            availableRelease: { version: '0.1.40' },
          })}
          mode="update"
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      ),
      container,
    );
    container.querySelector<HTMLButtonElement>('[data-testid="update-retry-btn"]')?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.download', {});
  });

  it('UpdateDialog renders Pause and Download in background buttons while downloading, plus paused resume controls', async () => {
    invokeMock.mockResolvedValue(makeState());
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'downloading',
            availableRelease: { version: '0.1.40' },
            downloadProgress: {
              percent: 45,
              transferredBytes: 4_500_000,
              totalBytes: 10_000_000,
              bytesPerSecond: 100_000,
              resumedFromBytes: 2_000_000,
              source: 'github',
            },
          })}
          mode="update"
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      ),
      container,
    );
    const footerButtons = Array.from(container.querySelectorAll('.update-dialog-footer-actions button'));
    expect(footerButtons.map((b) => b.textContent?.trim())).toContain('desktop.settingsGeneral.pauseDownload');
    expect(footerButtons.map((b) => b.textContent?.trim())).toContain('desktop.settingsGeneral.downloadInBackground');
    expect(footerButtons.map((b) => b.textContent?.trim())).not.toContain('desktop.base.cancel');
    expect(container.querySelector('[data-testid="update-resumed-chip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="update-failover-rail"]')).not.toBeNull();
    container.querySelector<HTMLButtonElement>('[data-testid="update-pause-btn"]')?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.pauseDownload', {});
    dispose();

    invokeMock.mockClear();
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'paused',
            availableRelease: { version: '0.1.40' },
            downloadProgress: {
              percent: 58,
              transferredBytes: 58_000_000,
              totalBytes: 100_000_000,
              bytesPerSecond: 0,
              pausedReason: 'network',
            },
          })}
          mode="update"
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      ),
      container,
    );
    expect(container.querySelector('[data-testid="update-paused-block"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="update-paused-rail"]')?.textContent).toContain(
      'desktop.settingsGeneral.updatePausedNetworkNotice',
    );
    container.querySelector<HTMLButtonElement>('[data-testid="update-resume-btn"]')?.click();
    await Promise.resolve();
    expect(invokeMock).toHaveBeenCalledWith('updates.resumeDownload', {});
    dispose();

    // Paused SidebarUpdateBadge surfaces paused percent cleanly.
    setMockUpdateState(
      makeState({
        status: 'paused',
        availableRelease: { version: '0.1.40' },
        downloadProgress: {
          percent: 58,
          transferredBytes: 58_000_000,
          totalBytes: 100_000_000,
          bytesPerSecond: 0,
          pausedReason: 'user',
        },
      }),
    );
    dispose = render(() => <SidebarUpdateBadge desktop={true} />, container);
    expect(container.querySelector('[data-testid="sidebar-update-badge"]')?.textContent).toContain(
      'desktop.settingsGeneral.updateBadgePausedPct',
    );
    dispose();

    invokeMock.mockRejectedValueOnce(new Error('MOVE_FAILED'));
    dispose = render(
      () => (
        <UpdateDialog
          state={makeState({
            status: 'downloaded',
            availableRelease: { version: '0.1.40' },
            downloadedRelease: { version: '0.1.40' },
            blockerReasons: ['move_to_applications_required'],
          })}
          mode="update"
          onRefresh={vi.fn()}
          onClose={vi.fn()}
        />
      ),
      container,
    );
    container.querySelector<HTMLButtonElement>('[data-testid="update-move-apps-rail"] button')?.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(container.textContent).toContain('MOVE_FAILED');
  });
});
