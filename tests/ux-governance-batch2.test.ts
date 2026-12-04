import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { openWorkspace } from '../src/main/storage/sqlite';
import {
  createManualBackup,
  DEFAULT_MAX_AUTO_BACKUPS,
  deleteBackup,
  listMigrationBackups,
  pruneOldBackups,
  snapshotBeforeMigration,
} from '../src/main/storage/backup';
import { createRuntimeUpdateService } from '../src/main/models/runtimes/update-service';
import type { RuntimeManager } from '../src/main/models/runtimes/manager';
import { createDictation } from '../src/main/domains/dictation';
import { createScheduler } from '../src/main/schedules';
import { createRuntime } from '../src/main/runtime/runs';
import { DEFAULT_DICTATION_CONFIG } from '../src/shared/dictation';
import type { Models } from '../src/shared/host';
import type { Secrets } from '../src/main/models/types';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeFakeSecrets(): Secrets {
  const map = new Map<string, string>();
  return {
    get: async (key: string) => map.get(key),
    set: async (key: string, value: string) => {
      map.set(key, value);
    },
    remove: async (key: string) => {
      map.delete(key);
    },
  };
}

const dummyModels = {} as unknown as Models;

describe('UX governance batch 2 — backend & domain guarantees', () => {
  it('#28 CUA Driver update check handles monorepo prerelease-flagged stable tags and page 2 pagination', async () => {
    const dir = makeTempDir('tidehand-cua-update-');
    const store = openWorkspace(dir);
    try {
      const requestedUrls: string[] = [];
      const fetchMock = async (input: string | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('&page=1')) {
          // 100 unrelated monorepo releases + a nightly cua-driver release (must be skipped).
          const unrelated = Array.from({ length: 99 }, (_, i) => ({
            tag_name: `cua-spaces-v0.41.${99 - i}`,
            html_url: `https://github.com/trycua/cua/releases/tag/cua-spaces-v0.41.${99 - i}`,
            draft: false,
            prerelease: false,
          }));
          unrelated.unshift({
            tag_name: 'cua-driver-rs-v0.73.1-nightly.20261204',
            html_url: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.1-nightly.20261204',
            draft: false,
            prerelease: true,
          });
          return Response.json(unrelated);
        }
        if (url.includes('&page=2')) {
          // Put an older patch release first (simulating backport released later) to verify highest-semver selection.
          return Response.json([
            {
              tag_name: 'cua-driver-rs-v0.71.2',
              html_url: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.71.2',
              draft: false,
              prerelease: false,
            },
            {
              tag_name: 'cua-driver-rs-v0.73.0',
              html_url: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.0',
              draft: false,
              prerelease: true,
            },
            {
              tag_name: 'cua-driver-rs-v0.72.0',
              html_url: 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.72.0',
              draft: false,
              prerelease: true,
            },
          ]);
        }
        return Response.json([]);
      };

      const managedStub = {
        installed: () => undefined,
        invalidate: () => {},
      } as unknown as RuntimeManager;

      const service = createRuntimeUpdateService({
        store,
        dataRoot: dir,
        managed: managedStub,
        fetchImpl: fetchMock as unknown as typeof fetch,
        ghTokenProvider: async () => undefined,
        startScheduler: false,
        platform: 'darwin',
        arch: 'arm64',
        probeLocalTool: async () => ({ path: '/tmp/cua-driver', version: '0.52.9', source: 'managed' }),
      });

      const inv = await service.inventory({ ids: ['cua-driver'], checkUpdates: true, force: true });
      const cua = inv.tools.find((item) => item.id === 'cua-driver');
      assert.ok(cua);
      assert.equal(cua.checkStatus, 'checked');
      assert.equal(cua.latestVersion, '0.73.0');
      assert.equal(cua.releaseUrl, 'https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.73.0');
      assert.ok(requestedUrls.some((u) => u.includes('per_page=100&page=1')));
      assert.ok(requestedUrls.some((u) => u.includes('per_page=100&page=2')));
      service.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#29 Dictation master switch defaults to enabled and persists toggled state cleanly', async () => {
    const dir = makeTempDir('tidehand-dictation-switch-');
    const store = openWorkspace(dir);
    try {
      assert.equal(DEFAULT_DICTATION_CONFIG.enabled, true);
      const dictation = createDictation(store, makeFakeSecrets(), dummyModels, {
        root: dir,
        probeMicPermission: () => 'granted',
      });

      const initial = await dictation.getState();
      assert.equal(initial.config.enabled, true);

      const disabled = await dictation.saveConfig({ enabled: false });
      assert.equal(disabled.config.enabled, false);
      assert.equal((await dictation.getState()).config.enabled, false);

      const reenabled = await dictation.saveConfig({ enabled: true });
      assert.equal(reenabled.config.enabled, true);
      dictation.close();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#32 Automatic backup retention caps migration snapshots at 10 while never auto-deleting manual backups', () => {
    const dir = makeTempDir('tidehand-backup-retention-');
    const store = openWorkspace(dir);
    try {
      assert.equal(DEFAULT_MAX_AUTO_BACKUPS, 10);

      // Create 4 manual backups first.
      const manualIds: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const created = createManualBackup(store.db!, dir, 3);
        assert.equal(created.kind, 'manual');
        manualIds.push(created.id);
      }

      // Create 12 automatic migration snapshots — must auto-prune to 10 without touching any manual backup.
      for (let i = 0; i < 12; i += 1) {
        const auto = snapshotBeforeMigration(store.db!, dir, 3);
        assert.equal(auto.kind, 'migration');
      }

      const listed = listMigrationBackups(dir);
      const remainingManual = listed.filter((item) => item.kind === 'manual');
      const remainingAuto = listed.filter((item) => item.kind === 'migration');
      assert.equal(remainingAuto.length, DEFAULT_MAX_AUTO_BACKUPS);
      assert.equal(remainingManual.length, 4);
      for (const id of manualIds) {
        assert.ok(
          remainingManual.some((item) => item.id === id),
          `manual backup ${id} must never be auto-pruned`,
        );
      }

      // Explicit pruning with smaller cap still preserves all manual backups.
      const pruned = pruneOldBackups(dir, { maxAutoBackups: 3 });
      assert.equal(pruned.removedBackups, 7);
      const afterPrune = listMigrationBackups(dir);
      assert.equal(afterPrune.filter((item) => item.kind === 'migration').length, 3);
      assert.equal(afterPrune.filter((item) => item.kind === 'manual').length, 4);

      // Explicit user delete works for manual backups, and rejects pre-restore-* & non-snapshot directories.
      deleteBackup(dir, manualIds[0]!);
      assert.equal(listMigrationBackups(dir).filter((item) => item.kind === 'manual').length, 3);
      mkdirSync(join(dir, 'backups', 'pre-restore-12345'), { recursive: true });
      mkdirSync(join(dir, 'backups', 'not-a-snapshot'), { recursive: true });
      assert.throws(() => deleteBackup(dir, 'pre-restore-12345'), /INVALID_BACKUP_ID/);
      assert.throws(() => deleteBackup(dir, 'not-a-snapshot'), /BACKUP_NOT_FOUND/);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('#26 schedules.list populates runStatus on occurrences so failed schedule runs surface in list view', () => {
    const dir = makeTempDir('tidehand-sched-status-');
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const scheduler = createScheduler(store, runtime, () => {});
    try {
      store.put('runs', {
        id: 'run-failed-1',
        version: 1,
        request: {
          requestId: 'req-1',
          trigger: 'schedule',
          executor: { kind: 'bot', id: 'bot-1' },
          target: {},
          input: {},
        },
        status: 'failed',
        lastSeq: 1,
        text: '',
        startedAt: 1_700_000_100_000,
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_200_000,
      });
      store.put('schedule_occurrences', {
        id: 'occ-1',
        version: 1,
        scheduleId: 'sched-1',
        nominalLocal: '2026-12-04T09:30',
        scheduledForUtc: 1_700_000_000_000,
        status: 'claimed',
        runId: 'run-failed-1',
      });
      const listed = scheduler.handlers['schedules.list']!({}) as {
        occurrences: Array<{ id: string; runStatus?: string; actualStartedAt?: number }>;
      };
      const occ = listed.occurrences.find((item) => item.id === 'occ-1');
      assert.ok(occ);
      assert.equal(occ.runStatus, 'failed');
      assert.equal(occ.actualStartedAt, 1_700_000_100_000);
    } finally {
      scheduler.pause();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
