import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ReclaimDatabaseResult, StorageSegment, WorkspaceStorageOverview } from '../../shared/diagnostics';
import { resolveBotWorkspacesRoot } from '../policy/storage-layout';
import { getVolumeFreeBytes, resolveActiveBackupDir, resolveDefaultBackupDir } from './backup-location';

function fileSizeSafe(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  try {
    const st = lstatSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

function measureDirBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    for (const entry of readdirSync(dirPath)) {
      total += measureDirBytes(join(dirPath, entry));
    }
  } catch {
    // Ignore unreadable entries.
  }
  return total;
}

function readFreelistBytes(db?: DatabaseSync): number {
  if (!db) return 0;
  try {
    const pageSize = Number(
      (db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 0,
    );
    const freelistCount = Number(
      (db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0,
    );
    return pageSize > 0 && freelistCount > 0 ? pageSize * freelistCount : 0;
  } catch {
    return 0;
  }
}

export function collectWorkspaceStorageOverview(options: {
  dataRoot: string;
  userDataDir?: string;
  db?: DatabaseSync;
}): WorkspaceStorageOverview {
  const root = resolve(options.dataRoot);
  const sqliteBytes = fileSizeSafe(join(root, 'workspace.sqlite'));
  const walBytes = fileSizeSafe(join(root, 'workspace.sqlite-wal'));
  const shmBytes = fileSizeSafe(join(root, 'workspace.sqlite-shm'));
  const databaseBytes = sqliteBytes + walBytes + shmBytes;
  const freelistBytes = readFreelistBytes(options.db);

  const attachmentsBytes =
    measureDirBytes(join(root, 'attachments')) +
    measureDirBytes(join(root, 'artifacts')) +
    measureDirBytes(join(root, 'turn-changes')) +
    measureDirBytes(join(root, 'browser-screenshots'));

  const backupLocation = resolveActiveBackupDir(root, { userDataDir: options.userDataDir });
  const defaultBackupDir = resolveDefaultBackupDir(root);
  let backupsBytes = 0;
  if (backupLocation.available) {
    backupsBytes += measureDirBytes(backupLocation.activeDir);
  }
  if (resolve(backupLocation.activeDir) !== resolve(defaultBackupDir)) {
    backupsBytes += measureDirBytes(defaultBackupDir);
  }

  const runtimesBytes =
    measureDirBytes(join(root, 'model-runtimes')) +
    measureDirBytes(join(root, 'tts-runtimes')) +
    measureDirBytes(join(root, 'runtimes')) +
    measureDirBytes(join(root, 'cache')) +
    measureDirBytes(join(root, 'projects'));

  const botWorkspacesBytes = measureDirBytes(resolveBotWorkspacesRoot(root));

  const segments: StorageSegment[] = [
    { key: 'database', bytes: databaseBytes },
    { key: 'attachments', bytes: attachmentsBytes },
    { key: 'backups', bytes: backupsBytes },
    { key: 'runtimes', bytes: runtimesBytes },
    { key: 'botWorkspaces', bytes: botWorkspacesBytes },
  ];

  const totalBytes = databaseBytes + attachmentsBytes + backupsBytes + runtimesBytes + botWorkspacesBytes;

  return {
    scannedAt: Date.now(),
    totalBytes,
    databaseBytes,
    walBytes,
    freelistBytes,
    attachmentsBytes,
    backupsBytes,
    runtimesBytes,
    botWorkspacesBytes,
    freeBytes: getVolumeFreeBytes(root),
    backupFreeBytes: backupLocation.available ? backupLocation.freeBytes : null,
    segments,
  };
}

/**
 * Reclaims SQLite freelist & WAL bloat via `PRAGMA wal_checkpoint(TRUNCATE)` + `VACUUM`.
 * Pre-checks available volume space (`>= 1.25 * sqliteBytes`) so VACUUM never exhausts disk.
 */
export function reclaimWorkspaceDatabaseSpace(options: { dataRoot: string; db: DatabaseSync }): ReclaimDatabaseResult {
  const root = resolve(options.dataRoot);
  const sqlitePath = join(root, 'workspace.sqlite');
  const walPath = join(root, 'workspace.sqlite-wal');

  const sqliteBytes = existsSync(sqlitePath) ? statSync(sqlitePath).size : 0;
  const beforeBytes = sqliteBytes + fileSizeSafe(walPath);

  const freeBytes = getVolumeFreeBytes(root);
  if (freeBytes !== null && sqliteBytes > 0 && freeBytes < Math.ceil(sqliteBytes * 1.25)) {
    throw new Error('RECLAIM_INSUFFICIENT_SPACE');
  }

  let checkpointTruncated = false;
  try {
    const row = options.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    checkpointTruncated = Number(row?.busy ?? 1) === 0;
  } catch {
    checkpointTruncated = false;
  }

  options.db.exec('VACUUM;');

  try {
    const row = options.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy?: number } | undefined;
    checkpointTruncated = Number(row?.busy ?? 1) === 0 || checkpointTruncated;
  } catch {
    // Best-effort post-VACUUM checkpoint.
  }

  const afterBytes = fileSizeSafe(sqlitePath) + fileSizeSafe(walPath);
  return {
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    checkpointTruncated,
  };
}
