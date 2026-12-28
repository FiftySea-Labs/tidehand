import { render } from '@solidjs/web';
import { createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupLocationState, WorkspaceBackupInfo, WorkspaceStorageOverview } from '../../src/shared/diagnostics';

const invokeMock = vi.hoisted(() => vi.fn());
const mockIsRemote = vi.hoisted(() => ({ value: false }));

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
  useRemoteContext: () => ({ isRemote: () => mockIsRemote.value }),
  RemoteLockBox: (props: { children: unknown }) => <div data-testid="remote-lock-box">{props.children as never}</div>,
}));

vi.mock('../../src/renderer/i18n/preferences', () => ({
  usePreferences: () => ({
    language: () => 'en' as const,
    t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${JSON.stringify(params)}` : key),
    formatError: (error: unknown) => ({
      code: String(error),
      message: `formatted:${String(error)}`,
    }),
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
    mockIsRemote.value = false;
    host = document.createElement('div');
    document.body.appendChild(host);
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

  it('opens backup location move-vs-new-only modal when existing snapshots exist, and shows single confirm when zero snapshots exist', async () => {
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
      })
      .mockResolvedValueOnce({
        canceled: false,
        selectedPath: '/Volumes/SSD/Other',
        resolvedPath: '/Volumes/SSD/Other/TideHand Backups',
        willUseSubdir: true,
        existingBackupCount: 0,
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

    // CR P1-7: when existingBackupCount === 0 && willUseSubdir, show subfolder confirm without 0-snapshot move prompt.
    changeBtn!.click();
    await flushUi();
    expect(host.textContent).toContain('desktop.usage.snapshotLocationConfirmSwitch');
    expect(host.textContent).not.toContain('desktop.usage.snapshotLocationMovePrompt');
  });

  it('passes includeBotWorkspaces checkbox value to diagnostics.createBackup, validates export passphrase, and handles import modal', async () => {
    invokeMock
      .mockResolvedValueOnce({ backup: mockQueries.backups[0], backups: mockQueries.backups })
      .mockResolvedValueOnce({
        canceled: false,
        path: '/tmp/sample.thbackup',
        valid: true,
        schemaVersion: 25,
        createdAt: 1700000000000,
        encrypted: true,
        includesSecrets: true,
        includesBotWorkspaces: false,
        archiveBytes: 1024 * 1024,
        counts: { bots: 2, sessions: 5, messages: 42, memories: 8, attachments: 3, skills: 1 },
      })
      .mockResolvedValueOnce({
        imported: true,
        requiresRestart: true,
        restoredSecrets: 2,
        skippedSecrets: 0,
        restoredAttachments: 3,
        restoredSkills: 1,
        restoredBotWorkspaces: false,
        strippedDeviceBindings: ['remote_identity'],
      });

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

    // Open Export modal and verify passphrase validation + ErrorNotice inside modal.
    const exportBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.exportWorkspaceBtn'),
    );
    exportBtn!.click();
    await flushUi();
    expect(host.querySelector('dialog [data-testid="error-notice"]')).toBeTruthy();

    const startExportBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.exportStartBtn'),
    );
    startExportBtn!.click();
    await flushUi();
    expect(host.textContent).toContain('desktop.usage.exportPassphraseTooShort');

    const cancelBtn = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) =>
      b.textContent?.includes('common.action.cancel'),
    );
    cancelBtn!.click();
    await flushUi();

    // Open Import modal via pickAndInspectMigrationArchive and submit passphrase.
    const importBtn = [...host.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('desktop.usage.importWorkspaceBtn'),
    );
    importBtn!.click();
    await flushUi();

    expect(host.textContent).toContain('desktop.usage.importEncryptedNote');
    const passInput = host.querySelector('dialog input[type="password"]') as HTMLInputElement;
    passInput.value = 'my-secret-pass';
    passInput.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const confirmImportBtn = [...host.querySelectorAll<HTMLButtonElement>('dialog button')].find((b) =>
      b.textContent?.includes('desktop.usage.importConfirmBtn'),
    );
    confirmImportBtn!.click();
    await flushUi();

    expect(invokeMock).toHaveBeenCalledWith('diagnostics.importMigrationArchive', {
      archivePath: '/tmp/sample.thbackup',
      passphrase: 'my-secret-pass',
    });
    expect(host.textContent).toContain('desktop.usage.importSuccessNotice');
  });

  it('locks Data & Backup controls when viewing a remote host', async () => {
    mockIsRemote.value = true;
    dispose = render(() => <DataBackupSettings desktop />, host);
    await flushUi();
    expect(host.textContent).toContain('desktop.base.settingsRemoteDataLocked');
    expect(host.querySelector('[data-setting-target="data.storageOverview"]')).toBeNull();
  });

  it('disables manual backup creation and shows truthful unavailable hint when custom backup drive is disconnected', async () => {
    const prevLoc = mockQueries.backupLocation;
    const prevBackups = mockQueries.backups;
    mockQueries.backupLocation = {
      ...prevLoc,
      isCustom: true,
      available: false,
      unavailableReason: 'BACKUP_DIR_UNAVAILABLE',
      existingBackupCount: 0,
    };
    mockQueries.backups = [];
    try {
      dispose = render(() => <DataBackupSettings desktop />, host);
      await flushUi();
      const createBtn = host.querySelector<HTMLButtonElement>('[data-setting-target="data.workspaceBackups"] button');
      expect(createBtn?.disabled).toBe(true);
      expect(host.textContent).toContain('desktop.usage.snapshotLocationUnavailableListHint');
      expect(host.textContent).not.toContain('desktop.usage.noLocalSnapshotsYetSnapshots');
    } finally {
      mockQueries.backupLocation = prevLoc;
      mockQueries.backups = prevBackups;
    }
  });
});
