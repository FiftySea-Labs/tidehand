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
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { WorkspaceBackupCounts, WorkspaceBackupInfo } from '../../shared/diagnostics';
import { resolveBotWorkspacesRoot, resolveManagedSkillsRoot } from '../policy/storage-layout';
import { blobFilePath, ensureBlobStored, gcUnusedBlobs, hashFileSha256, verifyBlob } from './backup-blobs';
import {
  getVolumeFreeBytes,
  resolveActiveBackupDir,
  resolveBackupUserDataDir,
  resolveDefaultBackupDir,
  writeBackupDirMarker,
} from './backup-location';

const SAFE_BACKUP_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ARTIFACT_ID_RE = /^[0-9a-f-]{36}$/;
const SNAPSHOT_FORMAT_VERSION = 2;

export const DEFAULT_MAX_AUTO_BACKUPS = 10;
export const DEFAULT_MAX_PRE_RESTORE_BACKUPS = 5;
export const MIN_AUTO_BACKUP_BUDGET_BYTES = 3 * 1024 ** 3; // 3 GiB

const DATA_ROOT_CONFIG_FILES = ['appearance.json', 'telemetry-preferences.json'] as const;
const USER_DATA_CONFIG_FILES = [
  'app-lock.config.json',
  'app-lock.secret.json',
  'remote-client-state.json',
  'remote-client-secrets.json',
] as const;

export type MigrationBackupInfo = WorkspaceBackupInfo;

export interface RestoreBackupResult {
  restoredId: string;
  previousArchiveDir?: string;
  restoredArtifacts: number;
  restoredAttachments?: number;
  restoredSkills?: boolean;
  restoredBotWorkspaces?: boolean;
}

export interface PruneBackupsResult {
  removedBackups: number;
  removedPreRestores: number;
  removedBlobs?: number;
}

export interface BackupOperationOptions {
  userDataDir?: string;
  includeBotWorkspaces?: boolean;
  appVersion?: string;
  /** Internal override for explicit backup storage directory. */
  backupDirOverride?: string;
}

interface SnapshotAttachmentEntry {
  id: string;
  sha256: string;
  bytes: number;
}

interface SnapshotManifestV2 {
  formatVersion?: number;
  version: number;
  kind: 'migration' | 'manual';
  createdAt: number;
  appVersion?: string;
  includesBotWorkspaces?: boolean;
  artifactIds: string[];
  attachments?: SnapshotAttachmentEntry[];
  includedSections?: string[];
  counts?: WorkspaceBackupCounts;
  totalBytes?: number;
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

function copyTreeSafe(srcDir: string, destDir: string): number {
  if (!existsSync(srcDir)) return 0;
  let copiedFiles = 0;
  try {
    const rootStat = lstatSync(srcDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return 0;
  } catch {
    return 0;
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir)) {
    if (entry === '.DS_Store' || entry === 'Thumbs.db') continue;
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    try {
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        copiedFiles += copyTreeSafe(srcPath, destPath);
      } else if (st.isFile()) {
        copyFileSync(srcPath, destPath);
        copiedFiles += 1;
      }
    } catch {
      // Skip transient or unreadable files.
    }
  }
  return copiedFiles;
}

function replaceDirectoryCleanly(
  srcDir: string,
  destDir: string,
  archiveBaseDir?: string,
  archiveLabel?: string,
): void {
  if (!existsSync(srcDir)) return;
  if (existsSync(destDir)) {
    if (archiveBaseDir && archiveLabel) {
      const archived = join(archiveBaseDir, `replaced-${archiveLabel}`);
      try {
        mkdirSync(archiveBaseDir, { recursive: true, mode: 0o700 });
        renameSync(destDir, archived);
      } catch {
        // Cross-volume fallback when `destDir` (e.g. ~/.local/share/tidehand/skills) is on another volume.
        copyTreeSafe(destDir, archived);
        rmSync(destDir, { recursive: true, force: true });
      }
    } else {
      rmSync(destDir, { recursive: true, force: true });
    }
  }
  copyTreeSafe(srcDir, destDir);
}

function collectFilesRecursive(dirPath: string, rootDir = dirPath, out: string[] = []): string[] {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath)) {
    if (entry === '.DS_Store' || entry === 'Thumbs.db') continue;
    const full = join(dirPath, entry);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectFilesRecursive(full, rootDir, out);
    } else if (st.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      if (rel !== 'SHA256SUMS') out.push(rel);
    }
  }
  return out.sort();
}

function writeSha256Sums(snapshotDir: string): void {
  const relFiles = collectFilesRecursive(snapshotDir);
  const lines = relFiles.map((rel) => `${hashFileSha256(join(snapshotDir, rel))}  ${rel}`);
  writeFileSync(join(snapshotDir, 'SHA256SUMS'), `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
}

function verifySqliteQuickCheck(sqlitePath: string): boolean {
  let probe: DatabaseSync | undefined;
  try {
    probe = new DatabaseSync(sqlitePath, { readOnly: true });
    const row = probe.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    const firstVal = row ? Object.values(row)[0] : undefined;
    return firstVal === 'ok';
  } catch {
    return false;
  } finally {
    try {
      probe?.close();
    } catch {
      // Ignore close error.
    }
  }
}

export function collectDatabaseEntityCounts(db: DatabaseSync): WorkspaceBackupCounts {
  const countScope = (scope: string): number => {
    try {
      const row = db.prepare('SELECT count(*) AS cnt FROM records WHERE scope = ?').get(scope) as
        | { cnt?: number }
        | undefined;
      return typeof row?.cnt === 'number' ? row.cnt : 0;
    } catch {
      return 0;
    }
  };
  return {
    bots: countScope('bots'),
    sessions: countScope('bot_sessions') + countScope('group_sessions'),
    messages: countScope('messages') + countScope('group_messages'),
    memories: countScope('memories'),
    attachments: countScope('attachments'),
    skills: countScope('skills'),
  };
}

function estimateRequiredSnapshotBytes(root: string, targetBackupDir: string, includeBotWorkspaces: boolean): number {
  let bytes = 0;
  for (const suffix of ['', '-wal']) {
    const candidate = join(root, `workspace.sqlite${suffix}`);
    if (existsSync(candidate)) {
      try {
        bytes += statSync(candidate).size;
      } catch {
        // Ignore.
      }
    }
  }
  bytes += measureDirBytes(join(root, 'artifacts'));
  // Only count full attachments bytes if target backup dir does not already have a populated `_blobs` pool.
  if (!existsSync(join(targetBackupDir, '_blobs'))) {
    bytes += measureDirBytes(join(root, 'attachments'));
  }
  bytes += measureDirBytes(join(root, 'turn-changes'));
  bytes += measureDirBytes(join(root, 'browser-screenshots'));
  bytes += measureDirBytes(join(root, 'plugins'));
  bytes += measureDirBytes(join(root, 'themes'));
  bytes += measureDirBytes(resolveManagedSkillsRoot(root));
  if (includeBotWorkspaces) {
    bytes += measureDirBytes(resolveBotWorkspacesRoot(root));
  }
  return Math.max(bytes, 1024 * 1024);
}

function resolveTargetBackupDir(root: string, prefix: 'schema' | 'manual', options?: BackupOperationOptions): string {
  if (options?.backupDirOverride) return options.backupDirOverride;
  const resolved = resolveActiveBackupDir(root, {
    userDataDir: options?.userDataDir,
    fallbackToDefault: prefix === 'schema',
  });
  if (!resolved.available) {
    throw new Error(resolved.unavailableReason ?? 'BACKUP_DIR_UNAVAILABLE');
  }
  return resolved.activeDir;
}

function writeSnapshot(
  db: DatabaseSync,
  root: string,
  version: number,
  prefix: 'schema' | 'manual',
  options?: BackupOperationOptions,
): MigrationBackupInfo {
  const history = resolveTargetBackupDir(root, prefix, options);
  const includeBotWorkspaces = prefix === 'manual' && options?.includeBotWorkspaces === true;

  const freeBytes = getVolumeFreeBytes(history);
  const estimatedBytes = estimateRequiredSnapshotBytes(root, history, includeBotWorkspaces);
  if (freeBytes !== null && freeBytes < Math.ceil(estimatedBytes * 1.5)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }

  mkdirSync(history, { recursive: true, mode: 0o700 });
  if (history !== resolveDefaultBackupDir(root)) {
    writeBackupDirMarker(history);
  }

  const now = Date.now();
  const key = `${String(now)}-${randomUUID()}`;
  const temporary = join(history, `.${key}`);
  const id = prefix === 'schema' ? `schema-${version}-${key}` : `manual-${version}-${key}`;
  const destination = join(history, id);
  mkdirSync(temporary, { mode: 0o700 });

  try {
    // 1. Consistent SQLite snapshot + immediate quick_check verification.
    const sqlitePath = join(temporary, 'workspace.sqlite');
    db.prepare('VACUUM INTO ?').run(sqlitePath);
    if (!verifySqliteQuickCheck(sqlitePath)) {
      throw new Error('BACKUP_SQLITE_VERIFY_FAILED');
    }

    const includedSections: string[] = ['database'];
    const counts = collectDatabaseEntityCounts(db);

    // 2. Indexed runtime artifacts.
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
      if (copies.length > 0) includedSections.push('artifacts');
    }

    // 3. Deduplicated chat attachments stored in content-addressed `_blobs/`.
    const workspaceAttachments = join(root, 'attachments');
    const attachmentEntries: SnapshotAttachmentEntry[] = [];
    if (existsSync(workspaceAttachments)) {
      const attRows = db.prepare("SELECT id, body FROM records WHERE scope='attachments'").all() as Array<{
        id?: unknown;
        body?: unknown;
      }>;
      for (const row of attRows) {
        const attId = typeof row.id === 'string' ? row.id : '';
        if (!SAFE_ARTIFACT_ID_RE.test(attId)) continue;
        const source = join(workspaceAttachments, attId);
        if (!existsSync(source) || !lstatSync(source).isFile()) continue;
        let expectedSha: string | undefined;
        try {
          const parsed = JSON.parse(String(row.body ?? '{}')) as { sha256?: unknown };
          if (typeof parsed.sha256 === 'string') expectedSha = parsed.sha256;
        } catch {
          // Ignore malformed JSON body.
        }
        const stored = ensureBlobStored(history, source, expectedSha);
        attachmentEntries.push({ id: attId, sha256: stored.sha256, bytes: stored.bytes });
      }
      if (attachmentEntries.length > 0) includedSections.push('attachments');
    }

    // 4. Managed skills (physically separated `userAssetsRoot/skills`).
    const skillsSrc = resolveManagedSkillsRoot(root);
    if (existsSync(skillsSrc)) {
      const skillFiles = copyTreeSafe(skillsSrc, join(temporary, 'skills'));
      if (skillFiles > 0) includedSections.push('skills');
    }

    // 5. Turn changes, browser screenshots, plugins, custom themes.
    for (const subdir of ['turn-changes', 'browser-screenshots', 'plugins', 'themes'] as const) {
      const src = join(root, subdir);
      if (existsSync(src)) {
        const copied = copyTreeSafe(src, join(temporary, subdir));
        if (copied > 0) includedSections.push(subdir);
      }
    }

    // 6. Out-of-DB config files (`dataRoot` + `userDataDir`).
    const userDataDir = resolveBackupUserDataDir(root, options?.userDataDir);
    let copiedConfigs = 0;
    for (const file of DATA_ROOT_CONFIG_FILES) {
      const src = join(root, file);
      if (existsSync(src) && lstatSync(src).isFile()) {
        const destDir = join(temporary, 'configs', 'data');
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        copyFileSync(src, join(destDir, file));
        copiedConfigs += 1;
      }
    }
    for (const file of USER_DATA_CONFIG_FILES) {
      const src = join(userDataDir, file);
      if (existsSync(src) && lstatSync(src).isFile()) {
        const destDir = join(temporary, 'configs', 'user-data');
        mkdirSync(destDir, { recursive: true, mode: 0o700 });
        copyFileSync(src, join(destDir, file));
        copiedConfigs += 1;
      }
    }
    if (copiedConfigs > 0) includedSections.push('configs');

    // 7. Optional default BOT workspaces (`userAssetsRoot/bots`, opt-in on manual backup).
    if (includeBotWorkspaces) {
      const botsSrc = resolveBotWorkspacesRoot(root);
      if (existsSync(botsSrc)) {
        copyTreeSafe(botsSrc, join(temporary, 'bots'));
        includedSections.push('bots');
      }
    }

    const kind = prefix === 'manual' ? 'manual' : 'migration';
    const sqliteBytes = statSync(sqlitePath).size;
    const localSnapshotBytes = measureDirBytes(temporary);
    const attachmentBytes = attachmentEntries.reduce((sum, entry) => sum + entry.bytes, 0);
    const totalBytes = localSnapshotBytes + attachmentBytes;

    const manifest: SnapshotManifestV2 = {
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      version,
      kind,
      createdAt: now,
      ...(options?.appVersion ? { appVersion: options.appVersion } : {}),
      includesBotWorkspaces: includeBotWorkspaces,
      artifactIds: copies,
      attachments: attachmentEntries,
      includedSections,
      counts,
      totalBytes,
    };
    writeFileSync(join(temporary, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    writeSha256Sums(temporary);

    renameSync(temporary, destination);

    if (kind === 'migration') {
      pruneOldBackups(root, { userDataDir: options?.userDataDir, backupDirOverride: history });
    }

    return {
      id,
      version,
      createdAt: now,
      artifactCount: copies.length,
      sqliteBytes,
      totalBytes,
      kind,
      formatVersion: SNAPSHOT_FORMAT_VERSION,
      includesBotWorkspaces: includeBotWorkspaces,
      attachmentCount: attachmentEntries.length,
      skillCount: counts.skills,
      counts,
      verified: true,
    };
  } catch (error) {
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function snapshotBeforeMigration(
  db: DatabaseSync,
  root: string,
  version: number,
  options?: BackupOperationOptions,
) {
  return writeSnapshot(db, root, version, 'schema', options);
}

/** Creates an on-demand local workspace backup (`VACUUM INTO` + deduplicated attachments + assets). */
export function createManualBackup(
  db: DatabaseSync,
  root: string,
  version: number,
  options?: BackupOperationOptions,
): MigrationBackupInfo {
  return writeSnapshot(db, root, version, 'manual', options);
}

/**
 * Verifies a snapshot's integrity.
 * - For v2 snapshots (`manifest.formatVersion >= 2`), REQUIRES `SHA256SUMS` to exist,
 *   be non-empty, and match the exact set of files in the snapshot directory (preventing
 *   tampering via deleted/truncated `SHA256SUMS` or injected files).
 * - Verifies all referenced `_blobs/` attachment digests and SQLite `PRAGMA quick_check`.
 */
export function verifyBackupSnapshot(backupDir: string, backupId: string): { ok: boolean; reason?: string } {
  const snapshotDir = resolve(join(backupDir, backupId));
  const sqlitePath = join(snapshotDir, 'workspace.sqlite');
  if (!existsSync(snapshotDir) || !lstatSync(snapshotDir).isDirectory() || !existsSync(sqlitePath)) {
    return { ok: false, reason: 'BACKUP_NOT_FOUND' };
  }

  let manifest: Partial<SnapshotManifestV2> = {};
  const manifestPath = join(snapshotDir, 'manifest.json');
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<SnapshotManifestV2>;
    } catch {
      return { ok: false, reason: 'MANIFEST_PARSE_FAILED' };
    }
  }

  const isV2 = typeof manifest.formatVersion === 'number' && manifest.formatVersion >= 2;
  const sumsPath = join(snapshotDir, 'SHA256SUMS');

  if (isV2 && !existsSync(sumsPath)) {
    return { ok: false, reason: 'CHECKSUM_MISSING' };
  }

  if (existsSync(sumsPath)) {
    try {
      const lines = readFileSync(sumsPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      if (lines.length === 0) {
        return { ok: false, reason: 'CHECKSUM_EMPTY' };
      }
      const listedFiles = new Set<string>();
      for (const line of lines) {
        const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
        if (!match) return { ok: false, reason: 'INVALID_CHECKSUM_FORMAT' };
        const [, expectedSha, relPath] = match;
        if (
          !relPath ||
          relPath.includes('..') ||
          relPath.includes('\\') ||
          relPath.startsWith('/') ||
          isAbsolute(relPath)
        ) {
          return { ok: false, reason: 'INVALID_CHECKSUM_PATH' };
        }
        const target = resolve(snapshotDir, relPath);
        const relCheck = relative(snapshotDir, target);
        if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
          return { ok: false, reason: 'INVALID_CHECKSUM_PATH' };
        }
        if (!existsSync(target) || !lstatSync(target).isFile()) {
          return { ok: false, reason: `MISSING_FILE:${relPath}` };
        }
        if (hashFileSha256(target) !== expectedSha) {
          return { ok: false, reason: `CHECKSUM_MISMATCH:${relPath}` };
        }
        listedFiles.add(relPath);
      }

      // Enforce exact coverage: every file inside snapshotDir (except SHA256SUMS) must be verified.
      const actualFiles = collectFilesRecursive(snapshotDir);
      if (listedFiles.size !== actualFiles.length || actualFiles.some((f) => !listedFiles.has(f))) {
        return { ok: false, reason: 'CHECKSUM_COVERAGE_MISMATCH' };
      }
    } catch {
      return { ok: false, reason: 'CHECKSUM_READ_FAILED' };
    }
  }

  // Verify deduplicated attachment blobs referenced by v2 manifest.
  if (Array.isArray(manifest.attachments)) {
    for (const att of manifest.attachments) {
      if (typeof att?.sha256 === 'string' && !verifyBlob(backupDir, att.sha256)) {
        return { ok: false, reason: `MISSING_OR_CORRUPT_BLOB:${att.id}` };
      }
    }
  }

  // Verify SQLite physical & logical integrity.
  if (!verifySqliteQuickCheck(sqlitePath)) {
    return { ok: false, reason: 'SQLITE_CORRUPT' };
  }

  return { ok: true };
}

function estimateLiveDbBytes(root: string): number {
  let bytes = 0;
  for (const suffix of ['', '-wal']) {
    const p = join(root, `workspace.sqlite${suffix}`);
    if (existsSync(p)) {
      try {
        bytes += statSync(p).size;
      } catch {
        // Ignore.
      }
    }
  }
  return bytes;
}

function readSnapshotManifestAttachments(snapshotDir: string): SnapshotAttachmentEntry[] {
  const manifestPath = join(snapshotDir, 'manifest.json');
  if (!existsSync(manifestPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<SnapshotManifestV2>;
    return Array.isArray(parsed.attachments) ? parsed.attachments : [];
  } catch {
    return [];
  }
}

/**
 * Rotates automatic historical snapshots using dual count + deduplicated byte-budget bounds.
 * Keeps newest `maxAutoBackups` (default 10) within `maxTotalBytes` (default `max(1.5*DB, 3 GiB)`),
 * counting shared `_blobs/` once across the kept set, and always keeping at least the newest
 * automatic snapshot. User-created `manual` backups are never automatically deleted.
 * `pre-restore-*` archives are pruned under `<dataRoot>/backups`.
 */
export function pruneOldBackups(
  root: string,
  options: {
    maxAutoBackups?: number;
    maxBackups?: number;
    maxPreRestore?: number;
    maxAutoBudgetBytes?: number;
    userDataDir?: string;
    backupDirOverride?: string;
  } = {},
): PruneBackupsResult {
  const defaultHistory = resolveDefaultBackupDir(root);
  const resolved = options.backupDirOverride
    ? { activeDir: options.backupDirOverride, available: true }
    : resolveActiveBackupDir(root, { userDataDir: options.userDataDir });

  const maxAutoBackups = Math.max(1, options.maxAutoBackups ?? options.maxBackups ?? DEFAULT_MAX_AUTO_BACKUPS);
  const maxPreRestore = Math.max(1, options.maxPreRestore ?? DEFAULT_MAX_PRE_RESTORE_BACKUPS);
  const budgetBytes =
    options.maxAutoBudgetBytes ?? Math.max(Math.floor(estimateLiveDbBytes(root) * 1.5), MIN_AUTO_BACKUP_BUDGET_BYTES);

  let removedBackups = 0;
  let removedBlobs = 0;

  if (resolved.available && existsSync(resolved.activeDir)) {
    const automatic = listBackupsInDir(resolved.activeDir).filter((item) => item.kind !== 'manual');
    let keptCount = 0;
    let keptExclusiveBytes = 0;
    const keptBlobSizes = new Map<string, number>();
    let keptUniqueBlobBytes = 0;

    for (let i = 0; i < automatic.length; i += 1) {
      const snap = automatic[i]!;
      const snapDir = join(resolved.activeDir, snap.id);
      const exclusiveBytes = measureDirBytes(snapDir);
      const attachments = readSnapshotManifestAttachments(snapDir);
      let marginalBlobBytes = 0;
      const newBlobs: Array<[string, number]> = [];
      for (const att of attachments) {
        if (typeof att?.sha256 === 'string' && !keptBlobSizes.has(att.sha256)) {
          const b = typeof att.bytes === 'number' && Number.isFinite(att.bytes) ? att.bytes : 0;
          marginalBlobBytes += b;
          newBlobs.push([att.sha256, b]);
        }
      }

      const projectedTotal = keptExclusiveBytes + exclusiveBytes + keptUniqueBlobBytes + marginalBlobBytes;
      const withinLimits = keptCount < maxAutoBackups && projectedTotal <= budgetBytes;
      if (i === 0 || withinLimits) {
        keptCount += 1;
        keptExclusiveBytes += exclusiveBytes;
        for (const [sha, b] of newBlobs) {
          keptBlobSizes.set(sha, b);
          keptUniqueBlobBytes += b;
        }
        continue;
      }
      try {
        rmSync(snapDir, { recursive: true, force: true });
        removedBackups += 1;
      } catch {
        // Skip locked or unreadable archive directories.
      }
    }
    const gc = gcUnusedBlobs(resolved.activeDir);
    removedBlobs += gc.removedBlobs;
  }

  let removedPreRestores = 0;
  if (existsSync(defaultHistory)) {
    const preRestores: Array<{ name: string; mtimeMs: number }> = [];
    for (const name of readdirSync(defaultHistory)) {
      if (!name.startsWith('pre-restore-') || !SAFE_BACKUP_ID_RE.test(name)) continue;
      try {
        const full = join(defaultHistory, name);
        if (lstatSync(full).isDirectory()) {
          preRestores.push({ name, mtimeMs: statSync(full).mtimeMs });
        }
      } catch {
        // Skip unreadable entries.
      }
    }
    preRestores.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const stale of preRestores.slice(maxPreRestore)) {
      try {
        rmSync(join(defaultHistory, stale.name), { recursive: true, force: true });
        removedPreRestores += 1;
      } catch {
        // Skip locked or unreadable archive directories.
      }
    }
  }

  return { removedBackups, removedPreRestores, removedBlobs };
}

/** Deletes a specific backup snapshot by ID on explicit user request and runs blob GC. */
export function deleteBackup(root: string, backupId: string, options?: BackupOperationOptions): { deletedId: string } {
  if (
    !backupId ||
    !SAFE_BACKUP_ID_RE.test(backupId) ||
    backupId.includes('..') ||
    backupId.startsWith('.') ||
    backupId.startsWith('pre-restore-')
  ) {
    throw new Error('INVALID_BACKUP_ID');
  }
  const location = resolveSnapshotLocation(root, backupId, options);
  if (!location) {
    throw new Error('BACKUP_NOT_FOUND');
  }
  rmSync(join(location.dir, backupId), { recursive: true, force: true });
  gcUnusedBlobs(location.dir);
  return { deletedId: backupId };
}

function listBackupsInDir(history: string): MigrationBackupInfo[] {
  if (!existsSync(history)) return [];
  const results: MigrationBackupInfo[] = [];
  for (const name of readdirSync(history)) {
    if (
      name.startsWith('.') ||
      name.startsWith('_') ||
      name.startsWith('pre-restore-') ||
      !SAFE_BACKUP_ID_RE.test(name)
    ) {
      continue;
    }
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
      let formatVersion = 1;
      let includesBotWorkspaces = false;
      let attachmentCount = 0;
      let skillCount: number | undefined;
      let counts: WorkspaceBackupCounts | undefined;
      let totalBytes: number | undefined;

      if (existsSync(manifestPath)) {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<SnapshotManifestV2>;
        if (typeof manifest.version === 'number') version = manifest.version;
        if (typeof manifest.createdAt === 'number' && Number.isFinite(manifest.createdAt)) {
          createdAt = manifest.createdAt;
        }
        if (Array.isArray(manifest.artifactIds)) artifactCount = manifest.artifactIds.length;
        if (manifest.kind === 'manual' || manifest.kind === 'migration') kind = manifest.kind;
        if (typeof manifest.formatVersion === 'number') formatVersion = manifest.formatVersion;
        if (typeof manifest.includesBotWorkspaces === 'boolean') {
          includesBotWorkspaces = manifest.includesBotWorkspaces;
        }
        if (Array.isArray(manifest.attachments)) attachmentCount = manifest.attachments.length;
        if (manifest.counts && typeof manifest.counts === 'object') {
          counts = manifest.counts;
          skillCount = manifest.counts.skills;
        }
        if (typeof manifest.totalBytes === 'number' && Number.isFinite(manifest.totalBytes)) {
          totalBytes = manifest.totalBytes;
        }
      }
      results.push({
        id: name,
        version,
        createdAt,
        artifactCount,
        sqliteBytes: sqliteStat.size,
        totalBytes: totalBytes ?? sqliteStat.size,
        kind,
        formatVersion,
        includesBotWorkspaces,
        attachmentCount,
        ...(skillCount !== undefined ? { skillCount } : {}),
        ...(counts ? { counts } : {}),
        verified: existsSync(join(dir, 'SHA256SUMS')),
      });
    } catch {
      // Skip unreadable or incomplete backup directories.
    }
  }
  return results.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Lists valid snapshots from the active backup directory (and optionally fallback default directory
 * for startup recovery so snapshots remain discoverable even if the user switched locations without moving).
 */
export function listMigrationBackups(
  root: string,
  options?: BackupOperationOptions & { includeFallbackDefault?: boolean },
): MigrationBackupInfo[] {
  if (options?.backupDirOverride) {
    return listBackupsInDir(options.backupDirOverride);
  }
  const active = resolveActiveBackupDir(root, { userDataDir: options?.userDataDir });
  const defaultDir = resolveDefaultBackupDir(root);
  const byId = new Map<string, MigrationBackupInfo>();

  if (active.available) {
    for (const item of listBackupsInDir(active.activeDir)) {
      byId.set(item.id, item);
    }
  }

  if (options?.includeFallbackDefault && (!active.available || active.activeDir !== defaultDir)) {
    for (const item of listBackupsInDir(defaultDir)) {
      if (!byId.has(item.id)) byId.set(item.id, item);
    }
  }

  return [...byId.values()].sort((a, b) => b.createdAt - a.createdAt);
}

function resolveSnapshotLocation(
  root: string,
  backupId: string,
  options?: BackupOperationOptions,
): { dir: string } | null {
  const candidates: string[] = [];
  if (options?.backupDirOverride) {
    candidates.push(options.backupDirOverride);
  } else {
    const active = resolveActiveBackupDir(root, { userDataDir: options?.userDataDir });
    if (active.available) candidates.push(active.activeDir);
    const defaultDir = resolveDefaultBackupDir(root);
    if (!candidates.includes(defaultDir)) candidates.push(defaultDir);
  }

  for (const dir of candidates) {
    const targetDir = join(dir, backupId);
    const targetSqlite = join(targetDir, 'workspace.sqlite');
    if (
      existsSync(targetDir) &&
      lstatSync(targetDir).isDirectory() &&
      existsSync(targetSqlite) &&
      lstatSync(targetSqlite).isFile()
    ) {
      return { dir };
    }
  }
  return null;
}

/**
 * Restores a workspace from a verified snapshot while preserving the current
 * SQLite files and replaced asset directories inside `<dataRoot>/backups/pre-restore-<timestamp>`
 * (same volume, zero cross-volume `EXDEV` risk) and rolling back if SQLite promotion fails.
 */
export function restoreFromBackup(
  root: string,
  backupId: string,
  options?: BackupOperationOptions,
): RestoreBackupResult {
  if (!backupId || !SAFE_BACKUP_ID_RE.test(backupId) || backupId.includes('..') || backupId.startsWith('.')) {
    throw new Error('INVALID_BACKUP_ID');
  }
  const located = resolveSnapshotLocation(root, backupId, options);
  if (!located) {
    throw new Error('BACKUP_NOT_FOUND');
  }

  const verified = verifyBackupSnapshot(located.dir, backupId);
  if (!verified.ok) {
    throw new Error(verified.reason === 'BACKUP_NOT_FOUND' ? 'BACKUP_NOT_FOUND' : 'BACKUP_CORRUPT');
  }

  const sourceDir = join(located.dir, backupId);
  const sourceSqlite = join(sourceDir, 'workspace.sqlite');
  const manifestPath = join(sourceDir, 'manifest.json');
  let manifest: Partial<SnapshotManifestV2> = {};
  if (existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<SnapshotManifestV2>;
    } catch {
      manifest = {};
    }
  }

  // Pre-check disk headroom on `<dataRoot>` volume before touching live files.
  const requiredRestoreBytes =
    statSync(sourceSqlite).size +
    measureDirBytes(sourceDir) +
    (Array.isArray(manifest.attachments)
      ? manifest.attachments.reduce((sum, a) => sum + (typeof a?.bytes === 'number' ? a.bytes : 0), 0)
      : 0);
  const rootFree = getVolumeFreeBytes(root);
  if (rootFree !== null && requiredRestoreBytes > 0 && rootFree < Math.ceil(requiredRestoreBytes * 1.2)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }

  mkdirSync(root, { recursive: true, mode: 0o700 });
  const currentSqlite = join(root, 'workspace.sqlite');
  let previousArchiveDir: string | undefined;

  // Stage SQLite copy FIRST before moving live DB so copy failures leave live DB untouched.
  const stagingSqlite = join(root, `.workspace.restore.${randomUUID().slice(0, 8)}.sqlite`);
  try {
    copyFileSync(sourceSqlite, stagingSqlite);
  } catch (error) {
    rmSync(stagingSqlite, { force: true });
    throw error;
  }

  // Archive live SQLite files on `<dataRoot>`'s own volume to avoid cross-volume EXDEV.
  const localBackupsDir = resolveDefaultBackupDir(root);
  const archivedSqliteSuffixes: string[] = [];
  if (existsSync(currentSqlite)) {
    previousArchiveDir = join(localBackupsDir, `pre-restore-${Date.now()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(previousArchiveDir, { recursive: true, mode: 0o700 });
    for (const suffix of ['', '-wal', '-shm']) {
      const candidate = `${currentSqlite}${suffix}`;
      if (existsSync(candidate) && lstatSync(candidate).isFile()) {
        renameSync(candidate, join(previousArchiveDir, `workspace.sqlite${suffix}`));
        archivedSqliteSuffixes.push(suffix);
      }
    }
  } else {
    for (const suffix of ['-wal', '-shm']) {
      rmSync(`${currentSqlite}${suffix}`, { force: true });
    }
  }

  try {
    renameSync(stagingSqlite, currentSqlite);
  } catch (error) {
    rmSync(stagingSqlite, { force: true });
    // Roll back archived live SQLite files if final rename fails.
    if (previousArchiveDir) {
      for (const suffix of archivedSqliteSuffixes) {
        const archived = join(previousArchiveDir, `workspace.sqlite${suffix}`);
        if (existsSync(archived)) {
          try {
            renameSync(archived, `${currentSqlite}${suffix}`);
          } catch {
            // Best-effort rollback.
          }
        }
      }
    }
    throw error;
  }

  // Restore artifacts.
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
      restoredArtifacts += 1;
    }
  }

  // Restore deduplicated chat attachments from `_blobs/` and clear stale hardlink views.
  let restoredAttachments = 0;
  if (Array.isArray(manifest.attachments) && manifest.attachments.length > 0) {
    const destAttachmentsDir = join(root, 'attachments');
    const destViewsDir = join(root, 'attachment-views');
    mkdirSync(destAttachmentsDir, { recursive: true, mode: 0o700 });
    for (const att of manifest.attachments) {
      if (!att || typeof att.id !== 'string' || !SAFE_ARTIFACT_ID_RE.test(att.id) || typeof att.sha256 !== 'string') {
        continue;
      }
      const srcBlob = blobFilePath(located.dir, att.sha256);
      if (!existsSync(srcBlob)) continue;
      const destFile = join(destAttachmentsDir, att.id);
      const tmp = join(destAttachmentsDir, `.${att.id}.${randomUUID().slice(0, 8)}.tmp`);
      try {
        copyFileSync(srcBlob, tmp);
        renameSync(tmp, destFile);
        restoredAttachments += 1;
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      rmSync(join(destViewsDir, att.id), { recursive: true, force: true });
    }
  }

  // Cleanly replace managed skills & asset directories (archiving previous versions into pre-restore).
  let restoredSkills = false;
  const backupSkillsDir = join(sourceDir, 'skills');
  if (existsSync(backupSkillsDir) && lstatSync(backupSkillsDir).isDirectory()) {
    replaceDirectoryCleanly(backupSkillsDir, resolveManagedSkillsRoot(root), previousArchiveDir, 'skills');
    restoredSkills = true;
  }

  for (const subdir of ['turn-changes', 'browser-screenshots', 'plugins', 'themes'] as const) {
    const src = join(sourceDir, subdir);
    if (existsSync(src) && lstatSync(src).isDirectory()) {
      replaceDirectoryCleanly(src, join(root, subdir), previousArchiveDir, subdir);
    }
  }

  // Restore out-of-DB config files.
  const userDataDir = resolveBackupUserDataDir(root, options?.userDataDir);
  const dataConfigsDir = join(sourceDir, 'configs', 'data');
  if (existsSync(dataConfigsDir)) {
    for (const file of DATA_ROOT_CONFIG_FILES) {
      const src = join(dataConfigsDir, file);
      if (existsSync(src) && lstatSync(src).isFile()) {
        mkdirSync(dirname(join(root, file)), { recursive: true, mode: 0o700 });
        copyFileSync(src, join(root, file));
      }
    }
  }
  const userConfigsDir = join(sourceDir, 'configs', 'user-data');
  if (existsSync(userConfigsDir)) {
    for (const file of USER_DATA_CONFIG_FILES) {
      const src = join(userConfigsDir, file);
      if (existsSync(src) && lstatSync(src).isFile()) {
        mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
        copyFileSync(src, join(userDataDir, file));
      }
    }
  }

  // Restore default BOT workspaces only when explicitly included in the snapshot.
  let restoredBotWorkspaces = false;
  const backupBotsDir = join(sourceDir, 'bots');
  if (manifest.includesBotWorkspaces && existsSync(backupBotsDir) && lstatSync(backupBotsDir).isDirectory()) {
    replaceDirectoryCleanly(backupBotsDir, resolveBotWorkspacesRoot(root), previousArchiveDir, 'bots');
    restoredBotWorkspaces = true;
  }

  return {
    restoredId: backupId,
    previousArchiveDir,
    restoredArtifacts,
    restoredAttachments,
    restoredSkills,
    restoredBotWorkspaces,
  };
}
