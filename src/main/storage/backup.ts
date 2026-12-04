import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const SAFE_BACKUP_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ARTIFACT_ID_RE = /^[0-9a-f-]{36}$/;

export const DEFAULT_MAX_AUTO_BACKUPS = 10;
export const DEFAULT_MAX_PRE_RESTORE_BACKUPS = 5;

export interface MigrationBackupInfo {
  id: string;
  version: number;
  createdAt: number;
  artifactCount: number;
  sqliteBytes: number;
  kind: 'migration' | 'manual';
}

export interface RestoreBackupResult {
  restoredId: string;
  previousArchiveDir?: string;
  restoredArtifacts: number;
}

export interface PruneBackupsResult {
  removedBackups: number;
  removedPreRestores: number;
}

function writeSnapshot(
  db: DatabaseSync,
  root: string,
  version: number,
  prefix: 'schema' | 'manual',
): MigrationBackupInfo {
  const history = join(root, 'backups');
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const now = Date.now();
  const key = String(now) + '-' + randomUUID();
  const temporary = join(history, '.' + key);
  const id = prefix === 'schema' ? `schema-${version}-${key}` : `manual-${version}-${key}`;
  const destination = join(history, id);
  mkdirSync(temporary, { mode: 0o700 });
  try {
    const sqlitePath = join(temporary, 'workspace.sqlite');
    db.prepare('VACUUM INTO ?').run(sqlitePath);
    const workspaceArtifacts = join(root, 'artifacts');
    const copies: string[] = [];
    if (existsSync(workspaceArtifacts)) {
      const copyDirectory = join(temporary, 'artifacts');
      mkdirSync(copyDirectory, { mode: 0o700 });
      const indexes = db.prepare("SELECT id FROM records WHERE scope='artifacts'").all();
      for (const { id: artifactId } of indexes) {
        if (typeof artifactId !== 'string' || !SAFE_ARTIFACT_ID_RE.test(artifactId)) continue;
        const source = join(workspaceArtifacts, artifactId);
        if (!existsSync(source) || !lstatSync(source).isFile()) continue;
        copyFileSync(source, join(copyDirectory, artifactId));
        copies.push(artifactId);
      }
    }
    const kind = prefix === 'manual' ? 'manual' : 'migration';
    writeFileSync(
      join(temporary, 'manifest.json'),
      JSON.stringify({ version, kind, createdAt: now, artifactIds: copies }),
      { mode: 0o600 },
    );
    renameSync(temporary, destination);
    const sqliteBytes = statSync(join(destination, 'workspace.sqlite')).size;
    if (kind === 'migration') {
      pruneOldBackups(root);
    }
    return { id, version, createdAt: now, artifactCount: copies.length, sqliteBytes, kind };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function snapshotBeforeMigration(db: DatabaseSync, root: string, version: number) {
  return writeSnapshot(db, root, version, 'schema');
}

/** Creates an on-demand local workspace backup (`VACUUM INTO` + artifacts) without pruning existing backups. */
export function createManualBackup(db: DatabaseSync, root: string, version: number): MigrationBackupInfo {
  return writeSnapshot(db, root, version, 'manual');
}

/**
 * Rotates automatic historical snapshots under `<root>/backups` so disk usage stays bounded.
 * Keeps the newest `maxAutoBackups` automatic (`migration`) snapshots and newest `maxPreRestore`
 * pre-restore archives. User-created `manual` backups are never automatically deleted.
 */
export function pruneOldBackups(
  root: string,
  options: { maxAutoBackups?: number; maxBackups?: number; maxPreRestore?: number } = {},
): PruneBackupsResult {
  const history = join(root, 'backups');
  if (!existsSync(history)) return { removedBackups: 0, removedPreRestores: 0 };
  const maxAutoBackups = Math.max(1, options.maxAutoBackups ?? options.maxBackups ?? DEFAULT_MAX_AUTO_BACKUPS);
  const maxPreRestore = Math.max(1, options.maxPreRestore ?? DEFAULT_MAX_PRE_RESTORE_BACKUPS);

  // Only prune automatic (`migration`) snapshots; preserve every user-created `manual` backup.
  const automatic = listMigrationBackups(root).filter((item) => item.kind !== 'manual');
  let removedBackups = 0;
  for (const stale of automatic.slice(maxAutoBackups)) {
    try {
      rmSync(join(history, stale.id), { recursive: true, force: true });
      removedBackups += 1;
    } catch {
      // Skip locked or unreadable archive directories.
    }
  }

  const preRestores: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of readdirSync(history)) {
    if (!name.startsWith('pre-restore-') || !SAFE_BACKUP_ID_RE.test(name)) continue;
    try {
      const full = join(history, name);
      if (lstatSync(full).isDirectory()) {
        preRestores.push({ name, mtimeMs: statSync(full).mtimeMs });
      }
    } catch {
      // Skip unreadable entries.
    }
  }
  preRestores.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removedPreRestores = 0;
  for (const stale of preRestores.slice(maxPreRestore)) {
    try {
      rmSync(join(history, stale.name), { recursive: true, force: true });
      removedPreRestores += 1;
    } catch {
      // Skip locked or unreadable archive directories.
    }
  }

  return { removedBackups, removedPreRestores };
}

/** Deletes a specific backup snapshot by ID on explicit user request. */
export function deleteBackup(root: string, backupId: string): { deletedId: string } {
  if (
    !backupId ||
    !SAFE_BACKUP_ID_RE.test(backupId) ||
    backupId.includes('..') ||
    backupId.startsWith('.') ||
    backupId.startsWith('pre-restore-')
  ) {
    throw new Error('INVALID_BACKUP_ID');
  }
  const history = join(root, 'backups');
  const targetDir = join(history, backupId);
  const targetSqlite = join(targetDir, 'workspace.sqlite');
  if (
    !existsSync(targetDir) ||
    !lstatSync(targetDir).isDirectory() ||
    !existsSync(targetSqlite) ||
    !lstatSync(targetSqlite).isFile()
  ) {
    throw new Error('BACKUP_NOT_FOUND');
  }
  rmSync(targetDir, { recursive: true, force: true });
  return { deletedId: backupId };
}

/** Lists valid schema migration snapshots under `<root>/backups`, newest first. */
export function listMigrationBackups(root: string): MigrationBackupInfo[] {
  const history = join(root, 'backups');
  if (!existsSync(history)) return [];
  const results: MigrationBackupInfo[] = [];
  for (const name of readdirSync(history)) {
    if (name.startsWith('.') || name.startsWith('pre-restore-') || !SAFE_BACKUP_ID_RE.test(name)) continue;
    const dir = join(history, name);
    const sqlitePath = join(dir, 'workspace.sqlite');
    const manifestPath = join(dir, 'manifest.json');
    try {
      if (!lstatSync(dir).isDirectory() || !existsSync(sqlitePath) || !lstatSync(sqlitePath).isFile()) continue;
      const sqliteStat = statSync(sqlitePath);
      let version = 0;
      let createdAt = sqliteStat.mtimeMs;
      let artifactCount = 0;
      let kind: 'migration' | 'manual' = name.startsWith('manual-') ? 'manual' : 'migration';
      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          version?: unknown;
          createdAt?: unknown;
          artifactIds?: unknown;
          kind?: unknown;
        };
        if (typeof manifest.version === 'number') version = manifest.version;
        if (typeof manifest.createdAt === 'number' && Number.isFinite(manifest.createdAt))
          createdAt = manifest.createdAt;
        if (Array.isArray(manifest.artifactIds)) artifactCount = manifest.artifactIds.length;
        if (manifest.kind === 'manual' || manifest.kind === 'migration') kind = manifest.kind;
      }
      results.push({
        id: name,
        version,
        createdAt,
        artifactCount,
        sqliteBytes: sqliteStat.size,
        kind,
      });
    } catch {
      // Skip unreadable or incomplete backup directories.
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Restores a workspace from a verified migration backup while preserving the current
 * broken/newer SQLite files inside `backups/pre-restore-<timestamp>` so no state is lost.
 */
export function restoreFromBackup(root: string, backupId: string): RestoreBackupResult {
  if (!backupId || !SAFE_BACKUP_ID_RE.test(backupId) || backupId.includes('..') || backupId.startsWith('.')) {
    throw new Error('INVALID_BACKUP_ID');
  }
  const history = join(root, 'backups');
  const sourceDir = join(history, backupId);
  const sourceSqlite = join(sourceDir, 'workspace.sqlite');
  if (
    !existsSync(sourceDir) ||
    !lstatSync(sourceDir).isDirectory() ||
    !existsSync(sourceSqlite) ||
    !lstatSync(sourceSqlite).isFile()
  ) {
    throw new Error('BACKUP_NOT_FOUND');
  }

  mkdirSync(root, { recursive: true, mode: 0o700 });
  const currentSqlite = join(root, 'workspace.sqlite');
  let previousArchiveDir: string | undefined;

  if (existsSync(currentSqlite)) {
    previousArchiveDir = join(history, `pre-restore-${Date.now()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(previousArchiveDir, { recursive: true, mode: 0o700 });
    for (const suffix of ['', '-wal', '-shm']) {
      const candidate = `${currentSqlite}${suffix}`;
      if (existsSync(candidate) && lstatSync(candidate).isFile()) {
        renameSync(candidate, join(previousArchiveDir, `workspace.sqlite${suffix}`));
      }
    }
  } else {
    for (const suffix of ['-wal', '-shm']) {
      rmSync(`${currentSqlite}${suffix}`, { force: true });
    }
  }

  const stagingSqlite = join(root, `.workspace.restore.${randomUUID().slice(0, 8)}.sqlite`);
  try {
    copyFileSync(sourceSqlite, stagingSqlite);
    renameSync(stagingSqlite, currentSqlite);
  } catch (error) {
    rmSync(stagingSqlite, { force: true });
    throw error;
  }

  let restoredArtifacts = 0;
  const backupArtifactsDir = join(sourceDir, 'artifacts');
  if (existsSync(backupArtifactsDir) && lstatSync(backupArtifactsDir).isDirectory()) {
    const destArtifactsDir = join(root, 'artifacts');
    mkdirSync(destArtifactsDir, { recursive: true, mode: 0o700 });
    for (const file of readdirSync(backupArtifactsDir)) {
      if (!SAFE_ARTIFACT_ID_RE.test(file)) continue;
      const srcFile = join(backupArtifactsDir, file);
      if (!lstatSync(srcFile).isFile()) continue;
      copyFileSync(srcFile, join(destArtifactsDir, file));
      restoredArtifacts++;
    }
  }

  return { restoredId: backupId, previousArchiveDir, restoredArtifacts };
}
