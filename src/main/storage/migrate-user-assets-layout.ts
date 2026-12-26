import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Item, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { normalizePathForCompare, resolveRealOrParent } from '../policy/sensitive-paths';
import {
  resolveLegacyBotWorkspacesRoot,
  resolveLegacyManagedSkillsRoot,
  resolveUserAssetsRoot,
} from '../policy/storage-layout';

const MIGRATION_RECORD_ID = 'user_assets_layout_v1';

export interface UserAssetsMigrationReport {
  skipped: boolean;
  userAssetsRoot: string;
  migratedSkills: number;
  migratedBots: number;
  warnings: string[];
}

type SkillRow = Item & {
  origin?: string;
  root?: string;
  path?: string;
  status?: string;
};

type BotRow = Item & {
  workspacePath?: string;
};

function isInsideDir(candidate: string, parentDir: string): boolean {
  const cand = normalizePathForCompare(resolveRealOrParent(candidate));
  const parent = normalizePathForCompare(resolveRealOrParent(parentDir));
  const rel = relative(parent, cand);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function isSameDir(a: string, b: string): boolean {
  return normalizePathForCompare(resolveRealOrParent(a)) === normalizePathForCompare(resolveRealOrParent(b));
}

function isErrnoWithCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === code);
}

/**
 * Moves a directory safely from `sourceDir` to `targetDir`.
 * - If `targetDir` already exists (e.g. partial crash recovery), preserves `targetDir`
 *   without overwriting it.
 * - Uses atomic `renameSync` on the same volume, falling back to a verbatim-symlink
 *   recursive copy (`cpSync`) -> destination verification -> source removal on `EXDEV`.
 */
function moveDirectorySafely(sourceDir: string, targetDir: string): 'moved' | 'already_present' {
  if (existsSync(targetDir)) {
    return 'already_present';
  }
  const targetParent = dirname(targetDir);
  mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  try {
    renameSync(sourceDir, targetDir);
    return 'moved';
  } catch (err) {
    if (!isErrnoWithCode(err, 'EXDEV')) throw err;
    // Stage into a sibling temporary directory on the destination filesystem before
    // atomically renaming into `targetDir` so mid-copy crashes never leave a half-copied
    // destination that future restarts would mistake for `already_present`.
    const stagingDir = join(targetParent, `.migrating-${basename(targetDir)}-${randomUUID()}`);
    try {
      cpSync(sourceDir, stagingDir, {
        recursive: true,
        verbatimSymlinks: true,
        force: false,
        errorOnExist: true,
      });
      renameSync(stagingDir, targetDir);
    } catch (copyErr) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of failed staging directory.
      }
      throw copyErr;
    }
    if (!existsSync(targetDir)) {
      throw new Error(`Migration copy verification failed for ${targetDir}`);
    }
    rmSync(sourceDir, { recursive: true, force: true });
    return 'moved';
  }
}

function cleanupEmptyLegacyDir(dirPath: string): void {
  if (!existsSync(dirPath)) return;
  try {
    const entries = readdirSync(dirPath).filter((name) => name !== '.DS_Store');
    if (entries.length === 0) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of empty legacy container.
  }
}

function safeRealpathOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Idempotently migrates legacy `<dataRoot>/skills/*` and `<dataRoot>/bots/*` into the
 * physically separated `userAssetsRoot` (`~/.local/share/tidehand` on Desktop production,
 * `<dataDir>/assets` on Server/Dev/E2E) and updates SQLite skill/BOT path records.
 *
 * Safe to re-run on every startup (including after partial crash or restoring a pre-migration
 * SQLite backup): already-migrated entries are skipped in O(N) with zero disk writes.
 */
export function runStartupUserAssetsMigration(
  store: Store,
  dataRoot: string,
  log?: {
    info: (msg: string, data?: Record<string, unknown>) => void;
    warn: (msg: string, data?: Record<string, unknown>) => void;
  },
): UserAssetsMigrationReport {
  const report = migrateUserAssetsLayout(store, dataRoot);
  if (!report.skipped && (report.migratedSkills > 0 || report.migratedBots > 0)) {
    log?.info('Migrated legacy managed skills and BOT workspaces to physically separated assets root', {
      userAssetsRoot: report.userAssetsRoot,
      migratedSkills: report.migratedSkills,
      migratedBots: report.migratedBots,
    });
  }
  if (report.warnings.length > 0) {
    log?.warn('User assets layout migration completed with warnings', {
      userAssetsRoot: report.userAssetsRoot,
      warnings: report.warnings,
    });
  }
  return report;
}

export function migrateUserAssetsLayout(
  store: Store,
  dataRoot: string,
  options?: { userAssetsRoot?: string },
): UserAssetsMigrationReport {
  const assetsRoot = options?.userAssetsRoot ? resolve(options.userAssetsRoot) : resolveUserAssetsRoot(dataRoot);
  const report: UserAssetsMigrationReport = {
    skipped: false,
    userAssetsRoot: assetsRoot,
    migratedSkills: 0,
    migratedBots: 0,
    warnings: [],
  };

  if (isSameDir(assetsRoot, dataRoot)) {
    report.skipped = true;
    return report;
  }

  const legacySkillsRoot = resolveLegacyManagedSkillsRoot(dataRoot);
  const nextSkillsRoot = join(assetsRoot, 'skills');
  const legacyBotsRoot = resolveLegacyBotWorkspacesRoot(dataRoot);
  const nextBotsRoot = join(assetsRoot, 'bots');

  const skillUpdates: SkillRow[] = [];
  const botUpdates: BotRow[] = [];

  // 1. Migrate managed Skill directories & records.
  const skillRows = store.list<SkillRow>(STORE_TABLES.skills);
  for (const row of skillRows) {
    if (row.status === 'removed') continue;
    const rawRoot = typeof row.root === 'string' ? row.root.trim() : '';
    const rawPath = typeof row.path === 'string' ? row.path.trim() : '';
    if (!rawRoot || !isInsideDir(rawRoot, legacySkillsRoot)) continue;

    const relFromLegacy = relative(resolveRealOrParent(legacySkillsRoot), resolveRealOrParent(rawRoot));
    if (!relFromLegacy || relFromLegacy.startsWith('..') || isAbsolute(relFromLegacy)) continue;
    const targetRoot = resolve(nextSkillsRoot, relFromLegacy);
    const manifestRel =
      rawPath && isInsideDir(rawPath, rawRoot)
        ? relative(resolveRealOrParent(rawRoot), resolveRealOrParent(rawPath))
        : 'SKILL.md';

    try {
      if (existsSync(rawRoot)) {
        const st = lstatSync(rawRoot);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          moveDirectorySafely(rawRoot, targetRoot);
        }
      }
      if (existsSync(targetRoot)) {
        const realTargetRoot = safeRealpathOrResolved(targetRoot);
        const targetManifest = join(realTargetRoot, manifestRel || 'SKILL.md');
        const realTargetManifest = safeRealpathOrResolved(targetManifest);
        skillUpdates.push({
          ...row,
          root: realTargetRoot,
          path: realTargetManifest,
          origin: 'managed',
        });
        report.migratedSkills += 1;
      }
    } catch (err) {
      report.warnings.push(`Failed to migrate skill ${row.id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Move any remaining unindexed directories under legacy `<dataRoot>/skills/`.
  if (existsSync(legacySkillsRoot)) {
    try {
      for (const entry of readdirSync(legacySkillsRoot)) {
        if (entry.startsWith('.')) continue;
        const src = join(legacySkillsRoot, entry);
        const dest = join(nextSkillsRoot, entry);
        try {
          const st = lstatSync(src);
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          if (!existsSync(dest)) {
            moveDirectorySafely(src, dest);
          }
        } catch (err) {
          report.warnings.push(
            `Failed to move legacy skill dir ${entry}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch {
      // Ignore unreadable legacy skills folder.
    }
  }

  // 2. Migrate default BOT sandbox directories & records.
  const botRows = store.list<BotRow>(STORE_TABLES.bots);
  for (const bot of botRows) {
    const rawWs = typeof bot.workspacePath === 'string' ? bot.workspacePath.trim() : '';
    if (!rawWs || !isInsideDir(rawWs, legacyBotsRoot)) continue;

    const relFromLegacy = relative(resolveRealOrParent(legacyBotsRoot), resolveRealOrParent(rawWs));
    if (!relFromLegacy || relFromLegacy.startsWith('..') || isAbsolute(relFromLegacy)) continue;
    const targetWs = resolve(nextBotsRoot, relFromLegacy);

    try {
      if (existsSync(rawWs)) {
        const st = lstatSync(rawWs);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          moveDirectorySafely(rawWs, targetWs);
        }
      }
      if (existsSync(targetWs)) {
        const realTargetWs = safeRealpathOrResolved(targetWs);
        botUpdates.push({
          ...bot,
          workspacePath: realTargetWs,
        });
        report.migratedBots += 1;
      } else if (!existsSync(rawWs)) {
        // Legacy workspace was never materialized yet; update pointer to the new root
        // preserving full relative nesting so future lazy creation lands cleanly.
        mkdirSync(nextBotsRoot, { recursive: true, mode: 0o700 });
        const realNextBotsRoot = safeRealpathOrResolved(nextBotsRoot);
        botUpdates.push({
          ...bot,
          workspacePath: join(realNextBotsRoot, relFromLegacy),
        });
        report.migratedBots += 1;
      }
    } catch (err) {
      report.warnings.push(
        `Failed to migrate bot workspace ${bot.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // Move any remaining unindexed directories under legacy `<dataRoot>/bots/`.
  if (existsSync(legacyBotsRoot)) {
    try {
      for (const entry of readdirSync(legacyBotsRoot)) {
        if (entry.startsWith('.')) continue;
        const src = join(legacyBotsRoot, entry);
        const dest = join(nextBotsRoot, entry);
        try {
          const st = lstatSync(src);
          if (st.isSymbolicLink() || !st.isDirectory()) continue;
          if (!existsSync(dest)) {
            moveDirectorySafely(src, dest);
          }
        } catch (err) {
          report.warnings.push(
            `Failed to move legacy bot dir ${entry}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    } catch {
      // Ignore unreadable legacy bots folder.
    }
  }

  if (
    skillUpdates.length > 0 ||
    botUpdates.length > 0 ||
    !store.get(STORE_TABLES.host_migrations, MIGRATION_RECORD_ID)
  ) {
    store.transaction(() => {
      for (const row of skillUpdates) {
        store.put(STORE_TABLES.skills, row);
      }
      for (const bot of botUpdates) {
        store.put(STORE_TABLES.bots, bot);
      }
      store.put(STORE_TABLES.host_migrations, {
        id: MIGRATION_RECORD_ID,
        completedAt: Date.now(),
        userAssetsRoot: assetsRoot,
        managedSkillsRoot: nextSkillsRoot,
        botWorkspacesRoot: nextBotsRoot,
        migratedSkills: report.migratedSkills,
        migratedBots: report.migratedBots,
      });
    });
  }

  cleanupEmptyLegacyDir(legacySkillsRoot);
  cleanupEmptyLegacyDir(legacyBotsRoot);

  return report;
}
