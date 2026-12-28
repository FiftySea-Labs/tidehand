import { existsSync, lstatSync, statSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ReclaimDatabaseResult, StorageSegment, WorkspaceStorageOverview } from '../../shared/diagnostics';
import { resolveBotWorkspacesRoot } from '../policy/storage-layout';
import { getVolumeFreeBytes, resolveActiveBackupDir, resolveDefaultBackupDir } from './backup-location';

function fileSizeSafeSync(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  try {
    const st = lstatSync(filePath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

async function measureDirBytesAsync(dirPath: string): Promise<number> {
  let total = 0;
  const stack = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(current);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      total += st.size;
      continue;
    }
    if (!st.isDirectory()) continue;
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      continue;
    }
    for (const entry of entries) {
      stack.push(join(current, entry));
    }
  }
  return total;
}

/**
 * Measures only rebuildable cache subdirectories (`thumbs/`, `sidecars/`) inside
 * `<dataRoot>/projects/<projectId>/`, preserving user PDF annotations & file-history
 * outside the rebuildable cache metric.
 */
async function measureProjectCachesBytesAsync(projectsRoot: string): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(projectsRoot);
  } catch {
    return 0;
  }
  let total = 0;
  for (const projectId of entries) {
    const base = join(projectsRoot, projectId);
    total += await measureDirBytesAsync(join(base, 'thumbs'));
    total += await measureDirBytesAsync(join(base, 'sidecars'));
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

export async function collectWorkspaceStorageOverview(options: {
  dataRoot: string;
  userDataDir?: string;
  db?: DatabaseSync;
}): Promise<WorkspaceStorageOverview> {
  const root = resolve(options.dataRoot);
  const sqliteBytes = fileSizeSafeSync(join(root, 'workspace.sqlite'));
  const walBytes = fileSizeSafeSync(join(root, 'workspace.sqlite-wal'));
  const shmBytes = fileSizeSafeSync(join(root, 'workspace.sqlite-shm'));
  const databaseBytes = sqliteBytes + walBytes + shmBytes;
  const freelistBytes = readFreelistBytes(options.db);

  const backupLocation = resolveActiveBackupDir(root, { userDataDir: options.userDataDir });
  const defaultBackupDir = resolveDefaultBackupDir(root);

  const [
    attRaw,
    artifactsRaw,
    turnChangesRaw,
    screenshotsRaw,
    activeBackupsRaw,
    defaultBackupsRaw,
    modelRuntimesRaw,
    ttsRuntimesRaw,
    runtimesRaw,
    cacheRaw,
    projectCachesRaw,
    botWorkspacesBytes,
  ] = await Promise.all([
    measureDirBytesAsync(join(root, 'attachments')),
    measureDirBytesAsync(join(root, 'artifacts')),
    measureDirBytesAsync(join(root, 'turn-changes')),
    measureDirBytesAsync(join(root, 'browser-screenshots')),
    backupLocation.available ? measureDirBytesAsync(backupLocation.activeDir) : Promise.resolve(0),
    resolve(backupLocation.activeDir) !== resolve(defaultBackupDir)
      ? measureDirBytesAsync(defaultBackupDir)
      : Promise.resolve(0),
    measureDirBytesAsync(join(root, 'model-runtimes')),
    measureDirBytesAsync(join(root, 'tts-runtimes')),
    measureDirBytesAsync(join(root, 'runtimes')),
    measureDirBytesAsync(join(root, 'cache')),
    measureProjectCachesBytesAsync(join(root, 'projects')),
    measureDirBytesAsync(resolveBotWorkspacesRoot(root)),
  ]);

  const attachmentsBytes = attRaw + artifactsRaw + turnChangesRaw + screenshotsRaw;
  const backupsBytes = activeBackupsRaw + defaultBackupsRaw;
  const runtimesBytes = modelRuntimesRaw + ttsRuntimesRaw + runtimesRaw + cacheRaw + projectCachesRaw;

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
  const beforeBytes = sqliteBytes + fileSizeSafeSync(walPath);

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

  const afterBytes = fileSizeSafeSync(sqlitePath) + fileSizeSafeSync(walPath);
  return {
    beforeBytes,
    afterBytes,
    reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
    checkpointTruncated,
  };
}
