import { render } from '@solidjs/web';
import { createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupLocationState, WorkspaceBackupInfo, WorkspaceStorageOverview } from '../../src/shared/diagnostics';

const invokeMock = vi.hoisted(() => vi.fn());

const mockQueries = vi.hoisted(() => ({
  settings: {
    dataPath: '/Users/demo/Library/Application Support/TideHand/workspace',
    botWorkspacesRoot: '/Users/demo/.local/share/tidehand/bots',
    scheduleRunning: true,
    recoveryPending: false,
  },
  backups: [
    {
      id: 'manual-25-1700000000000-abc',
      version: 25,
      createdAt: 1700000000000,
      artifactCount: 1,
      sqliteBytes: 20 * 1024 * 1024,
      totalBytes: 28 * 1024 * 1024,
      kind: 'manual',
      formatVersion: 2,
      attachmentCount: 4,
      includesBotWorkspaces: true,
      verified: true,
    },
  ] as WorkspaceBackupInfo[],
  backupLocation: {
    activeDir: '/Users/demo/Library/Application Support/TideHand/workspace/backups',
    defaultDir: '/Users/demo/Library/Application Support/TideHand/workspace/backups',
    isCustom: false,
    available: true,
    freeBytes: 50 * 1024 * 1024 * 1024,
    existingBackupCount: 1,
  } as BackupLocationState,
  storageOverview: {
    scannedAt: 1700000000000,
    totalBytes: 250 * 1024 * 1024,
    databaseBytes: 100 * 1024 * 1024,
    walBytes: 10 * 1024 * 1024,
    freelistBytes: 12 * 1024 * 1024,
    attachmentsBytes: 50 * 1024 * 1024,
    backupsBytes: 40 * 1024 * 1024,
    runtimesBytes: 30 * 1024 * 1024,
    botWorkspacesBytes: 30 * 1024 * 1024,
    freeBytes: 50 * 1024 * 1024 * 1024,
    backupFreeBytes: 50 * 1024 * 1024 * 1024,
    segments: [
      { key: 'database', bytes: 100 * 1024 * 1024 },
      { key: 'attachments', bytes: 50 * 1024 * 1024 },
      { key: 'backups', bytes: 40 * 1024 * 1024 },
      { key: 'runtimes', bytes: 30 * 1024 * 1024 },
      { key: 'botWorkspaces', bytes: 30 * 1024 * 1024 },
    ],
  } as WorkspaceStorageOverview,
}));

vi.mock('../../src/renderer/app/host', () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  refreshHostViews: vi.fn(),
  createHostQuery: (method: string) => {
    const [tick, setTick] = createSignal(0);
    return {
      data: () => {
        tick();
        if (method === 'settings.get') return mockQueries.settings;
        if (method === 'diagnostics.listBackups') return mockQueries.backups;
        if (method === 'diagnostics.getBackupLocation') return mockQueries.backupLocation;
        if (method === 'diagnostics.getStorageOverview') return mockQueries.storageOverview;
        return [];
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
  useRemoteContext: () => ({ isRemote: () => false }),
  RemoteLockBox: (props: { children: unknown }) => <div>{props.children as never}</div>,
}));

vi.mock('../../src/renderer/i18n/preferences', () => ({
  usePreferences: () => ({
    language: () => 'en' as const,
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key),
  }),
}));

vi.mock('../../src/renderer/ui/live', () => ({
  ErrorNotice: (props: { error?: unknown }) => (
    <div data-testid="error-notice">{props.error ? String(props.error) : ''}</div>
  ),
  Loading: () => null,
  CommandButton: (props: { label: string }) => <button type="button">{props.label}</button>,
}));

vi.mock('../../src/renderer/ui/SelectMenu', () => ({
  SelectMenu: () => <div data-testid="select-menu" />,
}));

import { DataBackupSettings } from '../../src/renderer/features/settings/DataBackupSettings';

async function flushUi() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('DataBackupSettings', () => {
  let host: HTMLDivElement;
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    invokeMock.mockReset();
    host = document.createElement('div');
    document.body.appendChild(host);
    // jsdom does not implement HTMLDialogElement.showModal natively.
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute('open', '');
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function () {
        this.removeAttribute('open');
      };
    }
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    host.remove();
  });

  it('renders storage overview, snapshot location, enriched snapshot row, and reclaims database space', async () => {
    invokeMock.mockResolvedValueOnce({
      beforeBytes: 100 * 1024 * 1024,
      afterBytes: 85 * 1024 * 1024,
      reclaimedBytes: 15 * 1024 * 1024,
      checkpointTruncated: true,
    });

    dispose = render(() => <DataBackupSettings desktop />, host);
    await flushUi();

    expect(host.querySelector('[data-setting-target="data.storageOverview"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-target="data.backupLocation"]')).toBeTruthy();
    expect(host.querySelector('[data-setting-target="data.workspaceMigration"]')).toBeTruthy();
    expect(host.textContent).toContain('desktop.usage.backupIncludesBotWorkspaces');
    expect(host.textContent).toContain('desktop.usage.backupVerifiedTag');

    const reclaimBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.reclaimSpace'),
    );
    expect(reclaimBtn).toBeTruthy();
    reclaimBtn!.click();
    await flushUi();

    expect(invokeMock).toHaveBeenCalledWith('diagnostics.reclaimDatabaseSpace', {});
    expect(host.textContent).toContain('desktop.usage.reclaimSpaceDone');
  });

  it('opens backup location move-vs-new-only modal when existing snapshots exist and submits selected mode', async () => {
    invokeMock
      .mockResolvedValueOnce({
        canceled: false,
        selectedPath: '/Volumes/SSD/MyFiles',
        resolvedPath: '/Volumes/SSD/MyFiles/TideHand Backups',
        willUseSubdir: true,
        existingBackupCount: 2,
      })
      .mockResolvedValueOnce({
        location: { ...mockQueries.backupLocation, isCustom: true, activeDir: '/Volumes/SSD/MyFiles/TideHand Backups' },
        movedCount: 2,
      });

    dispose = render(() => <DataBackupSettings desktop />, host);
    await flushUi();

    const changeBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.snapshotLocationChange'),
    );
    changeBtn!.click();
    await flushUi();

    expect(host.textContent).toContain('desktop.usage.snapshotLocationSubdirHint');
    expect(host.textContent).toContain('/Volumes/SSD/MyFiles/TideHand Backups');

    const moveBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.snapshotLocationMoveExisting'),
    );
    expect(moveBtn).toBeTruthy();
    moveBtn!.click();
    await flushUi();

    expect(invokeMock).toHaveBeenCalledWith('diagnostics.setBackupLocation', {
      dirPath: '/Volumes/SSD/MyFiles/TideHand Backups',
      mode: 'move',
    });
    expect(host.textContent).toContain('desktop.usage.snapshotLocationMovedNotice');
  });

  it('passes includeBotWorkspaces checkbox value to diagnostics.createBackup and validates export passphrase', async () => {
    invokeMock.mockResolvedValueOnce({ backup: mockQueries.backups[0], backups: mockQueries.backups });

    dispose = render(() => <DataBackupSettings desktop />, host);
    await flushUi();

    const botWsCheckbox = host.querySelector('.backup-inline-optin input[type="checkbox"]') as HTMLInputElement;
    expect(botWsCheckbox).toBeTruthy();
    botWsCheckbox.click();
    await flushUi();

    const createBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.createBackupNow'),
    );
    createBtn!.click();
    await flushUi();

    expect(invokeMock).toHaveBeenCalledWith('diagnostics.createBackup', {
      reason: 'manual',
      includeBotWorkspaces: true,
    });

    // Open Cross-Machine Export modal and verify passphrase validation blocks short passphrase.
    const exportBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.exportWorkspaceBtn'),
    );
    exportBtn!.click();
    await flushUi();

    const startExportBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.exportStartBtn'),
    );
    startExportBtn!.click();
    await flushUi();

    expect(host.textContent).toContain('desktop.usage.exportPassphraseTooShort');
  });
});
