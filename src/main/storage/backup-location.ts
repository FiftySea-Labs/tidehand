import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import type { BackupLocationState } from '../../shared/diagnostics';
import { resolveUserAssetsRoot } from '../policy/storage-layout';
import { hashFileSha256 } from './backup-blobs';

const BACKUP_CONFIG_FILENAME = 'backup-location.json';
const BACKUP_DIR_MARKER = '.tidehand-backups.json';
const DEFAULT_SUBDIR_NAME = 'TideHand Backups';
const SNAPSHOT_DIR_RE = /^(?:schema|manual)-[A-Za-z0-9._-]+$/;

interface PersistedBackupLocation {
  version: 1;
  customDir: string | null;
  updatedAt: number;
}

export interface BackupLocationOptions {
  userDataDir?: string;
  fallbackToDefault?: boolean;
}

export interface BackupDirectoryValidationResult {
  valid: boolean;
  resolvedDir?: string;
  willUseSubdir?: boolean;
  errorCode?:
    | 'BACKUP_PATH_INVALID'
    | 'BACKUP_PATH_OVERLAPS_DATA'
    | 'BACKUP_PATH_SYSTEM_DIR'
    | 'BACKUP_PATH_NOT_WRITABLE';
}

function normalizeCompare(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' || platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

function resolveCanonicalOrParent(targetPath: string): string {
  const normalized = normalize(resolve(targetPath));
  let cursor = normalized;
  const tail: string[] = [];
  while (cursor) {
    try {
      const real = realpathSync(cursor);
      return tail.length > 0 ? normalize(resolve(real, ...tail)) : real;
    } catch {
      const parent = dirname(cursor);
      if (!parent || parent === cursor) break;
      tail.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ''));
      cursor = parent;
    }
  }
  return normalized;
}

function isSameOrInside(candidate: string, baseDir: string): boolean {
  const realCand = normalizeCompare(resolveCanonicalOrParent(candidate));
  const realBase = normalizeCompare(resolveCanonicalOrParent(baseDir));
  const rel = relative(realBase, realCand);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isSamePath(a: string, b: string): boolean {
  return normalizeCompare(resolveCanonicalOrParent(a)) === normalizeCompare(resolveCanonicalOrParent(b));
}

export function resolveBackupUserDataDir(dataRoot: string, userDataDir?: string): string {
  if (userDataDir?.trim()) return resolve(userDataDir.trim());
  const resolvedRoot = resolve(dataRoot);
  if (basename(resolvedRoot).toLowerCase() === 'workspace') {
    return dirname(resolvedRoot);
  }
  return resolvedRoot;
}

export function resolveBackupConfigPath(dataRoot: string, userDataDir?: string): string {
  const base = resolveBackupUserDataDir(dataRoot, userDataDir);
  const resolvedRoot = resolve(dataRoot);
  const filename = isSamePath(base, resolvedRoot) ? `.${BACKUP_CONFIG_FILENAME}` : BACKUP_CONFIG_FILENAME;
  return join(base, filename);
}

export function resolveDefaultBackupDir(dataRoot: string): string {
  return join(resolve(dataRoot), 'backups');
}

export function getVolumeFreeBytes(dirPath: string): number | null {
  let cursor = resolve(dirPath);
  while (cursor && !existsSync(cursor)) {
    const parent = dirname(cursor);
    if (!parent || parent === cursor) break;
    cursor = parent;
  }
  if (!existsSync(cursor)) return null;
  try {
    const stats = statfsSync(cursor);
    const bsize = Number(stats.bsize);
    const bavail = Number(stats.bavail);
    if (Number.isFinite(bsize) && Number.isFinite(bavail) && bsize > 0 && bavail >= 0) {
      return bsize * bavail;
    }
  } catch {
    // Ignore platforms where statfsSync is unavailable.
  }
  return null;
}

export function readPersistedBackupLocation(dataRoot: string, userDataDir?: string): PersistedBackupLocation | null {
  const configPath = resolveBackupConfigPath(dataRoot, userDataDir);
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<PersistedBackupLocation>;
    if (parsed.version !== 1) return null;
    if (parsed.customDir !== null && typeof parsed.customDir !== 'string') return null;
    const customDir =
      typeof parsed.customDir === 'string' && parsed.customDir.trim() ? resolve(parsed.customDir) : null;
    return {
      version: 1,
      customDir,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function writePersistedBackupLocation(dataRoot: string, customDir: string | null, userDataDir?: string): void {
  const configPath = resolveBackupConfigPath(dataRoot, userDataDir);
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const payload: PersistedBackupLocation = {
    version: 1,
    customDir: customDir ? resolve(customDir) : null,
    updatedAt: Date.now(),
  };
  const tmp = `${configPath}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, configPath);
}

function isProtectedSystemDir(candidate: string): boolean {
  const resolved = resolveCanonicalOrParent(candidate);
  const home = resolveCanonicalOrParent(homedir());
  if (isSamePath(resolved, home)) return true;

  const parent = dirname(resolved);
  if (parent === resolved) return true;

  const blockedExactOrSubtree =
    process.platform === 'win32'
      ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData']
      : [
          '/System',
          '/Library',
          '/usr',
          '/bin',
          '/sbin',
          '/etc',
          '/private/etc',
          '/var',
          '/Applications',
          '/dev',
          '/proc',
        ];

  for (const blocked of blockedExactOrSubtree) {
    if (isSameOrInside(resolved, blocked)) {
      if (
        process.platform === 'darwin' &&
        (isSameOrInside(resolved, '/var/folders') || isSameOrInside(resolved, '/private/var/folders'))
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function looksLikeExistingBackupRoot(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  if (existsSync(join(dirPath, BACKUP_DIR_MARKER))) return true;
  try {
    for (const entry of readdirSync(dirPath)) {
      if (SNAPSHOT_DIR_RE.test(entry) && existsSync(join(dirPath, entry, 'workspace.sqlite'))) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function hasNonHiddenEntries(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    return readdirSync(dirPath).some((name) => name !== '.DS_Store' && name !== 'Thumbs.db');
  } catch {
    return false;
  }
}

export function isDirectoryWritable(dirPath: string): boolean {
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const probe = join(dirPath, `.tidehand-write-probe-${randomUUID().slice(0, 8)}`);
    writeFileSync(probe, 'ok', { mode: 0o600 });
    unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

export function writeBackupDirMarker(dirPath: string): void {
  try {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const markerPath = join(dirPath, BACKUP_DIR_MARKER);
    if (!existsSync(markerPath)) {
      writeFileSync(
        markerPath,
        `${JSON.stringify({ app: 'tidehand', version: 1, createdAt: Date.now() }, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      );
    }
  } catch {
    // Non-fatal marker write.
  }
}

function validatePathBoundary(
  dataRoot: string,
  targetPath: string,
): 'BACKUP_PATH_INVALID' | 'BACKUP_PATH_OVERLAPS_DATA' | 'BACKUP_PATH_SYSTEM_DIR' | null {
  const defaultDir = resolveDefaultBackupDir(dataRoot);
  const resolvedDataRoot = resolve(dataRoot);
  const userAssetsRoot = resolveUserAssetsRoot(dataRoot);

  // Reject symlinks or non-directory targets at this exact path (use lstatSync before existsSync).
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return 'BACKUP_PATH_INVALID';
    }
  } catch (err) {
    const code = (err as { code?: string })?.code;
    if (code !== 'ENOENT') {
      return 'BACKUP_PATH_INVALID';
    }
  }

  if (isProtectedSystemDir(targetPath)) {
    return 'BACKUP_PATH_SYSTEM_DIR';
  }

  if (!isSamePath(targetPath, defaultDir)) {
    if (isSameOrInside(targetPath, resolvedDataRoot) || isSameOrInside(resolvedDataRoot, targetPath)) {
      return 'BACKUP_PATH_OVERLAPS_DATA';
    }
    if (
      !isSamePath(userAssetsRoot, resolvedDataRoot) &&
      (isSameOrInside(targetPath, userAssetsRoot) || isSameOrInside(userAssetsRoot, targetPath))
    ) {
      return 'BACKUP_PATH_OVERLAPS_DATA';
    }
  }

  return null;
}

/**
 * Validates a user-selected directory for storing TideHand backups and applies
 * conflict-safe subfolder isolation (`TideHand Backups/`) when the chosen folder
 * already contains unrelated files — re-validating the derived subfolder against
 * symlinks, system paths, and data/assets overlap.
 */
export function validateBackupDirectory(
  dataRoot: string,
  candidatePath: string,
  options?: { allowCreate?: boolean },
): BackupDirectoryValidationResult {
  const trimmed = candidatePath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    return { valid: false, errorCode: 'BACKUP_PATH_INVALID' };
  }

  const resolvedCandidate = resolve(trimmed);
  const candidateErr = validatePathBoundary(dataRoot, resolvedCandidate);
  if (candidateErr) {
    return { valid: false, errorCode: candidateErr };
  }

  const defaultDir = resolveDefaultBackupDir(dataRoot);
  let effectiveDir = resolvedCandidate;
  let willUseSubdir = false;
  if (
    !isSamePath(resolvedCandidate, defaultDir) &&
    basename(resolvedCandidate).toLowerCase() !== DEFAULT_SUBDIR_NAME.toLowerCase() &&
    existsSync(resolvedCandidate) &&
    hasNonHiddenEntries(resolvedCandidate) &&
    !looksLikeExistingBackupRoot(resolvedCandidate)
  ) {
    effectiveDir = join(resolvedCandidate, DEFAULT_SUBDIR_NAME);
    willUseSubdir = true;

    // Re-validate the derived subfolder so a pre-planted symlink cannot escape into dataRoot/system dirs.
    const derivedErr = validatePathBoundary(dataRoot, effectiveDir);
    if (derivedErr) {
      return { valid: false, errorCode: derivedErr };
    }
  }

  const checkTarget = options?.allowCreate ? effectiveDir : existsSync(effectiveDir) ? effectiveDir : resolvedCandidate;
  if (!isDirectoryWritable(checkTarget)) {
    return { valid: false, errorCode: 'BACKUP_PATH_NOT_WRITABLE' };
  }

  return { valid: true, resolvedDir: effectiveDir, willUseSubdir };
}

export function countSnapshotsInDir(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let count = 0;
  try {
    for (const name of readdirSync(dirPath)) {
      if (!SNAPSHOT_DIR_RE.test(name)) continue;
      if (existsSync(join(dirPath, name, 'workspace.sqlite'))) count += 1;
    }
  } catch {
    return 0;
  }
  return count;
}

/**
 * Resolves the active backup storage directory without relying on SQLite.
 * When `fallbackToDefault` is true (automatic pre-migration snapshots), falls back
 * cleanly to `<dataRoot>/backups` if a custom external volume is disconnected.
 */
export function resolveActiveBackupDir(dataRoot: string, options?: BackupLocationOptions): BackupLocationState {
  const defaultDir = resolveDefaultBackupDir(dataRoot);
  const persisted = readPersistedBackupLocation(dataRoot, options?.userDataDir);
  const customDir = persisted?.customDir ?? null;

  if (!customDir || isSamePath(customDir, defaultDir)) {
    return {
      activeDir: defaultDir,
      defaultDir,
      isCustom: false,
      available: true,
      freeBytes: getVolumeFreeBytes(defaultDir),
      existingBackupCount: countSnapshotsInDir(defaultDir),
    };
  }

  let available = false;
  let unavailableReason: string | undefined;
  if (existsSync(customDir)) {
    available = isDirectoryWritable(customDir);
    if (!available) unavailableReason = 'BACKUP_PATH_NOT_WRITABLE';
  } else {
    const parent = dirname(customDir);
    if (existsSync(parent) && isDirectoryWritable(customDir)) {
      available = true;
    } else {
      unavailableReason = 'BACKUP_DIR_UNAVAILABLE';
    }
  }

  if (available) {
    return {
      activeDir: customDir,
      defaultDir,
      isCustom: true,
      available: true,
      freeBytes: getVolumeFreeBytes(customDir),
      existingBackupCount: countSnapshotsInDir(customDir),
    };
  }

  if (options?.fallbackToDefault) {
    return {
      activeDir: defaultDir,
      defaultDir,
      isCustom: true,
      available: true,
      unavailableReason,
      fallbackActive: true,
      freeBytes: getVolumeFreeBytes(defaultDir),
      existingBackupCount: countSnapshotsInDir(defaultDir),
    };
  }

  return {
    activeDir: customDir,
    defaultDir,
    isCustom: true,
    available: false,
    unavailableReason,
    freeBytes: null,
    existingBackupCount: 0,
  };
}

function measureMoveableBytes(sourceDir: string): number {
  if (!existsSync(sourceDir)) return 0;
  let total = 0;
  const walk = (p: string) => {
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return;
      if (st.isFile()) {
        total += st.size;
        return;
      }
      if (!st.isDirectory()) return;
      for (const e of readdirSync(p)) walk(join(p, e));
    } catch {
      // Skip unreadable entries.
    }
  };
  for (const name of readdirSync(sourceDir)) {
    if (name === '_blobs' || SNAPSHOT_DIR_RE.test(name)) {
      walk(join(sourceDir, name));
    }
  }
  return total;
}

function copyTreeSafe(srcDir: string, destDir: string): void {
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(srcDir)) {
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyTreeSafe(srcPath, destPath);
    } else if (st.isFile()) {
      copyFileSync(srcPath, destPath);
    }
  }
}

function isTargetSnapshotIntact(snapDir: string): boolean {
  const sqlitePath = join(snapDir, 'workspace.sqlite');
  if (!existsSync(sqlitePath)) return false;
  try {
    return lstatSync(sqlitePath).isFile() && statSync(sqlitePath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Phase 1 of crash-safe snapshot migration: verifies free space on `targetDir`
 * and copies `_blobs/` + all valid snapshots into `targetDir` WITHOUT deleting
 * anything from `sourceDir`. Incomplete/empty collisions at `targetDir` are
 * replaced rather than silently skipped.
 */
function copySnapshotsToTarget(sourceDir: string, targetDir: string): string[] {
  if (!existsSync(sourceDir) || isSamePath(sourceDir, targetDir)) return [];
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const neededBytes = measureMoveableBytes(sourceDir);
  const freeBytes = getVolumeFreeBytes(targetDir);
  if (freeBytes !== null && neededBytes > 0 && freeBytes < Math.ceil(neededBytes * 1.2)) {
    throw new Error('BACKUP_INSUFFICIENT_SPACE');
  }

  // 1. Copy deduplicated blob pool first (self-healing if existing blob hash mismatches).
  const srcBlobs = join(sourceDir, '_blobs');
  const destBlobs = join(targetDir, '_blobs');
  if (existsSync(srcBlobs) && lstatSync(srcBlobs).isDirectory()) {
    for (const prefix of readdirSync(srcBlobs)) {
      const srcPrefix = join(srcBlobs, prefix);
      if (!lstatSync(srcPrefix).isDirectory()) continue;
      const destPrefix = join(destBlobs, prefix);
      mkdirSync(destPrefix, { recursive: true, mode: 0o700 });
      for (const blob of readdirSync(srcPrefix)) {
        const srcBlob = join(srcPrefix, blob);
        const destBlob = join(destPrefix, blob);
        if (!lstatSync(srcBlob).isFile()) continue;
        const alreadyValid = existsSync(destBlob) && lstatSync(destBlob).isFile() && hashFileSha256(destBlob) === blob;
        if (!alreadyValid) {
          const staging = `${destBlob}.${randomUUID().slice(0, 8)}.tmp`;
          try {
            copyFileSync(srcBlob, staging);
            renameSync(staging, destBlob);
          } catch (err) {
            rmSync(staging, { force: true });
            throw err;
          }
        }
      }
    }
  }

  // 2. Copy each snapshot directory safely via sibling staging directory.
  const copiedIds: string[] = [];
  for (const name of readdirSync(sourceDir)) {
    if (!SNAPSHOT_DIR_RE.test(name)) continue;
    const srcSnap = join(sourceDir, name);
    if (!isTargetSnapshotIntact(srcSnap)) continue;

    const destSnap = join(targetDir, name);
    if (existsSync(destSnap)) {
      if (isTargetSnapshotIntact(destSnap)) {
        copiedIds.push(name);
        continue;
      }
      // Remove incomplete/empty stale directory at destination before replacing.
      rmSync(destSnap, { recursive: true, force: true });
    }

    const staging = join(targetDir, `.moving-${name}-${randomUUID().slice(0, 8)}`);
    try {
      copyTreeSafe(srcSnap, staging);
      if (!isTargetSnapshotIntact(staging)) {
        throw new Error(`Moved snapshot verification failed for ${name}`);
      }
      renameSync(staging, destSnap);
      copiedIds.push(name);
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
  }

  return copiedIds;
}

/**
 * Phase 2 of crash-safe snapshot migration: called ONLY AFTER `backup-location.json`
 * has been atomically updated. Re-verifies each destination snapshot before removing
 * its source copy (never touching `pre-restore-*`).
 */
function cleanupMigratedSourceSnapshots(sourceDir: string, targetDir: string, copiedIds: readonly string[]): void {
  if (copiedIds.length === 0 || isSamePath(sourceDir, targetDir)) return;
  for (const id of copiedIds) {
    if (!isTargetSnapshotIntact(join(targetDir, id))) continue;
    try {
      rmSync(join(sourceDir, id), { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of migrated source snapshot.
    }
  }
  const srcBlobs = join(sourceDir, '_blobs');
  if (existsSync(srcBlobs) && countSnapshotsInDir(sourceDir) === 0) {
    try {
      rmSync(srcBlobs, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Persists a validated custom backup directory and optionally migrates existing snapshots
 * using strict two-phase crash safety (copy -> persist config -> clean source).
 */
export function setBackupLocation(
  dataRoot: string,
  candidateDir: string,
  options: { mode: 'move' | 'new_only'; userDataDir?: string },
): { location: BackupLocationState; movedCount: number } {
  const validation = validateBackupDirectory(dataRoot, candidateDir, { allowCreate: true });
  if (!validation.valid || !validation.resolvedDir) {
    throw new Error(validation.errorCode ?? 'BACKUP_PATH_INVALID');
  }

  const prev = resolveActiveBackupDir(dataRoot, { userDataDir: options.userDataDir });
  const defaultDir = resolveDefaultBackupDir(dataRoot);
  const nextDir = validation.resolvedDir;
  const isResetToDefault = isSamePath(nextDir, defaultDir);

  mkdirSync(nextDir, { recursive: true, mode: 0o700 });
  if (!isResetToDefault) {
    writeBackupDirMarker(nextDir);
  }

  let copiedIds: string[] = [];
  if (options.mode === 'move' && prev.available && !isSamePath(prev.activeDir, nextDir)) {
    copiedIds = copySnapshotsToTarget(prev.activeDir, nextDir);
  }

  // Persist config FIRST before deleting anything in sourceDir.
  writePersistedBackupLocation(dataRoot, isResetToDefault ? null : nextDir, options.userDataDir);

  if (copiedIds.length > 0) {
    cleanupMigratedSourceSnapshots(prev.activeDir, nextDir, copiedIds);
  }

  return {
    location: resolveActiveBackupDir(dataRoot, { userDataDir: options.userDataDir }),
    movedCount: copiedIds.length,
  };
}

/**
 * Resets snapshot storage back to `<dataRoot>/backups` and optionally moves snapshots back
 * using strict two-phase crash safety (copy -> persist config -> clean source).
 */
export function resetBackupLocation(
  dataRoot: string,
  options: { mode: 'move' | 'new_only'; userDataDir?: string },
): { location: BackupLocationState; movedCount: number } {
  const defaultDir = resolveDefaultBackupDir(dataRoot);
  const prev = resolveActiveBackupDir(dataRoot, { userDataDir: options.userDataDir });
  mkdirSync(defaultDir, { recursive: true, mode: 0o700 });

  let copiedIds: string[] = [];
  if (options.mode === 'move' && prev.available && !isSamePath(prev.activeDir, defaultDir)) {
    copiedIds = copySnapshotsToTarget(prev.activeDir, defaultDir);
  }

  writePersistedBackupLocation(dataRoot, null, options.userDataDir);

  if (copiedIds.length > 0) {
    cleanupMigratedSourceSnapshots(prev.activeDir, defaultDir, copiedIds);
  }

  return {
    location: resolveActiveBackupDir(dataRoot, { userDataDir: options.userDataDir }),
    movedCount: copiedIds.length,
  };
}
