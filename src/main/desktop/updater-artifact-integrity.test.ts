import { equal, ok, rejects } from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError } from '../../shared/host';
import { createElectronUpdaterBackend, sanitizeLinuxAppImageRestartEnv } from './electron-updater-adapter';

test('macOS quitAndInstall verifies cached update artifact integrity and triggers a single bounded re-download when truncated or missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-updater-zip-'));
  const cachedZip = join(dir, 'TideHand-0.2.0-arm64-mac.zip');
  const fullPayload = Buffer.alloc(1024, 0x50);
  writeFileSync(cachedZip, fullPayload);

  try {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let downloadCount = 0;
    let quitCalls = 0;

    const fakeAdapter = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: null as string | null,
      setFeedURL() {},
      async checkForUpdates() {
        return {
          isUpdateAvailable: true,
          updateInfo: { version: '0.2.0' },
          cancellationToken: { cancelled: false, cancel() {} },
        };
      },
      async downloadUpdate() {
        downloadCount += 1;
        // Restore full payload on re-download.
        writeFileSync(cachedZip, fullPayload);
        for (const fn of listeners.get('update-downloaded') ?? []) {
          fn({ version: '0.2.0', downloadedFile: cachedZip });
        }
        return [cachedZip];
      },
      quitAndInstall() {
        quitCalls += 1;
      },
      on(event: string, fn: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(fn);
      },
    };

    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      loadUpdater: async () => fakeAdapter,
    });
    ok(backend, 'Expected macOS updater backend');

    const cfg = {
      sourceMode: 'official' as const,
      channel: 'stable' as const,
      githubRepo: 'FiftySea-Labs/tidehand',
    };
    await backend.check(cfg, '0.1.0');
    await backend.download!(cfg);
    equal(downloadCount, 1);

    // Corrupt/truncate the cached macOS zip before calling quitAndInstall().
    writeFileSync(cachedZip, Buffer.alloc(64, 0x00));
    await backend.quitAndInstall();

    equal(downloadCount, 2, 'Truncated cached macOS zip must trigger a single bounded re-download before install');
    equal(quitCalls, 1, 'quitAndInstall must proceed after successful artifact repair');
    ok(existsSync(cachedZip));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS quitAndInstall refuses infinite re-download loops when repair artifact stays missing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-updater-missing-'));
  const cachedZip = join(dir, 'TideHand-0.2.0-arm64-mac.zip');
  writeFileSync(cachedZip, Buffer.alloc(512, 0x41));

  try {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let downloadCount = 0;
    let quitCalls = 0;

    const fakeAdapter = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: null as string | null,
      setFeedURL() {},
      async checkForUpdates() {
        return {
          isUpdateAvailable: true,
          updateInfo: { version: '0.2.0' },
          cancellationToken: { cancelled: false, cancel() {} },
        };
      },
      async downloadUpdate() {
        downloadCount += 1;
        // On second download (repair), leave cached file missing to verify bounded single retry.
        if (downloadCount === 1) {
          for (const fn of listeners.get('update-downloaded') ?? []) {
            fn({ version: '0.2.0', downloadedFile: cachedZip });
          }
        }
        return [cachedZip];
      },
      quitAndInstall() {
        quitCalls += 1;
      },
      on(event: string, fn: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(fn);
      },
    };

    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      loadUpdater: async () => fakeAdapter,
    });
    ok(backend);
    const cfg = {
      sourceMode: 'official' as const,
      channel: 'stable' as const,
      githubRepo: 'FiftySea-Labs/tidehand',
    };
    await backend.check(cfg, '0.1.0');
    await backend.download!(cfg);

    // Delete cached zip completely before install; repair runs once, fails to restore -> HostError (no infinite loop).
    rmSync(cachedZip, { force: true });
    await rejects(
      async () => {
        await backend.quitAndInstall();
      },
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DOWNLOAD_CORRUPTED',
    );
    equal(downloadCount, 2);
    equal(quitCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS repair re-download failure sanitizes error details and keeps cached artifact marked corrupted on subsequent install attempts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-updater-repair-fail-'));
  const cachedZip = join(dir, 'TideHand-0.2.0-arm64-mac.zip');
  writeFileSync(cachedZip, Buffer.alloc(512, 0x41));

  try {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let downloadCount = 0;
    let quitCalls = 0;

    const fakeAdapter = {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      allowPrerelease: false,
      allowDowngrade: false,
      channel: null as string | null,
      setFeedURL() {},
      async checkForUpdates() {
        return {
          isUpdateAvailable: true,
          updateInfo: { version: '0.2.0' },
          cancellationToken: { cancelled: false, cancel() {} },
        };
      },
      async downloadUpdate() {
        downloadCount += 1;
        if (downloadCount === 1) {
          for (const fn of listeners.get('update-downloaded') ?? []) {
            fn({ version: '0.2.0', downloadedFile: cachedZip });
          }
          return [cachedZip];
        }
        throw new Error(
          'net::ERR_NETWORK https://mirror.example.com/TideHand.zip?token=secret123 headers: {"set-cookie":"sid=xyz"}',
        );
      },
      quitAndInstall() {
        quitCalls += 1;
      },
      on(event: string, fn: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(fn);
        listeners.set(event, set);
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(fn);
      },
    };

    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      execPath: '/Applications/TideHand.app/Contents/MacOS/TideHand',
      loadUpdater: async () => fakeAdapter,
    });
    ok(backend);
    const cfg = {
      sourceMode: 'official' as const,
      channel: 'stable' as const,
      githubRepo: 'FiftySea-Labs/tidehand',
    };
    await backend.check(cfg, '0.1.0');
    await backend.download!(cfg);

    // Truncate cached zip before prepareInstall(); repair re-download throws raw network error.
    writeFileSync(cachedZip, Buffer.alloc(16, 0x00));
    await rejects(
      async () => {
        await backend.prepareInstall!();
      },
      (err: unknown) => {
        if (!(err instanceof HostError)) return false;
        const summary = typeof err.details?.summary === 'string' ? err.details.summary : '';
        return (
          err.code === 'UPDATE_NETWORK_UNREACHABLE' &&
          summary.length > 0 &&
          !summary.includes('token=secret123') &&
          !summary.includes('set-cookie')
        );
      },
      'Repair re-download error must be classified and sanitized without leaking URL query or headers',
    );

    // Subsequent prepareInstall() / quitAndInstall() must NOT treat cleared downloadedFilePath as intact.
    await rejects(
      async () => {
        await backend.quitAndInstall();
      },
      (err: unknown) => err instanceof HostError && err.code === 'UPDATE_DOWNLOAD_CORRUPTED',
      'Subsequent quitAndInstall must still reject corrupted cache after failed repair',
    );
    equal(downloadCount, 2);
    equal(quitCalls, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sanitizeLinuxAppImageRestartEnv strips stale mount vars while preserving valid APPIMAGE path', () => {
  const env: NodeJS.ProcessEnv = {
    APPIMAGE: '/home/user/TideHand.AppImage',
    APPDIR: '/tmp/.mount_TideHandXYZ',
    OWD: '/home/user',
    ARGV0: '/home/user/TideHand.AppImage',
    HOME: '/home/user',
  };
  sanitizeLinuxAppImageRestartEnv(env);
  equal(env.APPIMAGE, '/home/user/TideHand.AppImage');
  equal(env.APPDIR, undefined);
  equal(env.OWD, undefined);
  equal(env.ARGV0, undefined);
  equal(env.HOME, '/home/user');

  const blankEnv: NodeJS.ProcessEnv = { APPIMAGE: '   ', APPDIR: '/tmp/.mount_old' };
  sanitizeLinuxAppImageRestartEnv(blankEnv);
  equal(blankEnv.APPIMAGE, undefined);
  equal(blankEnv.APPDIR, undefined);
});

test('cancelled native download cannot publish a late cache marker or reuse the old channel', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'tidehand-late-marker-'));
  let finish!: (files: string[]) => void;
  let eligible = true;
  const pending = new Promise<string[]>((resolve) => {
    finish = resolve;
  });
  try {
    const backend = await createElectronUpdaterBackend({
      platform: 'darwin',
      cacheDir,
      loadUpdater: async () => ({
        autoDownload: false,
        autoInstallOnAppQuit: false,
        allowPrerelease: true,
        allowDowngrade: false,
        channel: null,
        setFeedURL() {},
        checkForUpdates: async () => ({
          isUpdateAvailable: eligible,
          updateInfo: { version: eligible ? '0.1.47-beta.1' : '0.1.46' },
        }),
        downloadUpdate: () => pending,
        quitAndInstall() {},
        on() {},
        off() {},
      }),
    });
    ok(backend);
    const config = { sourceMode: 'official', channel: 'beta', githubRepo: 'FiftySea-Labs/tidehand' } as const;
    await backend.check(config, '0.1.45');
    const work = backend.download!(config);
    backend.cancelDownload!(true);
    finish([]);
    await rejects(work);
    await rejects(backend.download!(config));
    eligible = false;
    const stable = { ...config, channel: 'stable' } as const;
    equal((await backend.check(stable, '0.1.45')).available, false);
    await rejects(backend.download!(stable));
    equal(existsSync(join(cacheDir, 'base-version.json')), false);
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
