import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';

const BOT_WORKSPACES_SUBDIR = 'bots';
const MANAGED_SKILLS_SUBDIR = 'skills';

const registeredAssetsRoots = new Map<string, string>();

function normalizeCompare(filePath: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'darwin' || platform === 'win32' ? filePath.toLowerCase() : filePath;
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

function canonicalKey(dirPath: string): string {
  return normalizeCompare(resolveCanonicalOrParent(dirPath));
}

function isPathUnderDir(candidate: string, baseDir: string): boolean {
  const realCand = normalizeCompare(resolveCanonicalOrParent(candidate));
  const realBase = normalizeCompare(resolveCanonicalOrParent(baseDir));
  const rel = relative(realBase, realCand);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Registers an explicit user-owned agent assets root (`skills/`, `bots/`) for a
 * given host `dataRoot`, physically separating user-writable agent assets from
 * host private state (`workspace.sqlite*`, backups, tokens, runtimes, attachments).
 */
export function registerStorageLayout(dataRoot: string, layout: { userAssetsRoot: string }): void {
  const trimmedData = dataRoot.trim();
  const trimmedAssets = layout.userAssetsRoot.trim();
  if (!trimmedData || !trimmedAssets) return;
  registeredAssetsRoots.set(canonicalKey(trimmedData), resolve(trimmedAssets));
}

/**
 * Removes a previously registered storage layout mapping (primarily for test teardown).
 */
export function unregisterStorageLayout(dataRoot: string): void {
  const trimmedData = dataRoot.trim();
  if (!trimmedData) return;
  registeredAssetsRoots.delete(canonicalKey(trimmedData));
}

/**
 * Resolves the default user-owned agent assets root for Electron Desktop startup.
 *
 * - Production macOS & Linux Desktop: `~/.local/share/tidehand` (space-free path for
 *   POSIX shebangs, outside `~/Library/Application Support`, and physically outside `dataRoot`).
 * - Desktop Dev (`TideHandDev`), custom/temp `--user-data-dir` (E2E/tests), and Windows:
 *   `<userDataDir>/assets` (disjoint sibling outside `<userDataDir>/workspace` and isolated
 *   from the real user home directory).
 */
export function resolveDefaultDesktopUserAssetsRoot(
  userDataDir: string,
  options?: {
    isPackaged?: boolean;
    appName?: string;
    platform?: NodeJS.Platform;
    homeDir?: string;
    tmpDir?: string;
    envOverride?: string;
  },
): string {
  const platform = options?.platform ?? process.platform;
  const home = options?.homeDir ?? homedir();
  const tmp = options?.tmpDir ?? tmpdir();
  const isTempProfile = isPathUnderDir(userDataDir, tmp);
  const envOverride = (options?.envOverride ?? process.env.TIDEHAND_USER_ASSETS_DIR)?.trim();
  if (envOverride && isAbsolute(envOverride) && !isTempProfile) {
    return resolve(envOverride);
  }
  const appName = options?.appName ?? basename(userDataDir);
  const isDevProfile = appName.toLowerCase().includes('dev');
  const isPackaged = options?.isPackaged ?? true;
  if (isPackaged && !isDevProfile && !isTempProfile && (platform === 'darwin' || platform === 'linux')) {
    return join(home, '.local', 'share', 'tidehand');
  }
  return join(resolve(userDataDir), 'assets');
}

function isStandardDesktopWorkspaceDataRoot(dataRoot: string, platform = process.platform, home = homedir()): boolean {
  if (platform === 'darwin') {
    const standard = join(home, 'Library', 'Application Support', 'TideHand', 'workspace');
    return canonicalKey(dataRoot) === canonicalKey(standard);
  }
  if (platform === 'linux') {
    const standard = join(home, '.config', 'TideHand', 'workspace');
    return canonicalKey(dataRoot) === canonicalKey(standard);
  }
  return false;
}

/**
 * Resolves the physical user-owned agent assets directory (`skills/`, `bots/`)
 * corresponding to `dataRoot`.
 */
export function resolveUserAssetsRoot(dataRoot: string): string {
  const trimmed = dataRoot.trim();
  if (!trimmed) return trimmed;
  const registered = registeredAssetsRoots.get(canonicalKey(trimmed));
  if (registered) return registered;

  const resolvedDataRoot = resolve(trimmed);
  if (basename(resolvedDataRoot).toLowerCase() === 'workspace') {
    const isTemp = isPathUnderDir(resolvedDataRoot, tmpdir());
    const envOverride = process.env.TIDEHAND_USER_ASSETS_DIR?.trim();
    if (envOverride && isAbsolute(envOverride) && !isTemp) {
      return resolve(envOverride);
    }
    if (!isTemp && isStandardDesktopWorkspaceDataRoot(resolvedDataRoot)) {
      return join(homedir(), '.local', 'share', 'tidehand');
    }
    return join(dirname(resolvedDataRoot), 'assets');
  }

  // Standalone unit tests that construct a bare temporary root without a `/workspace`
  // child keep their assets contained inside that temporary root unless registered explicitly.
  return resolvedDataRoot;
}

/**
 * Returns true when `userAssetsRoot` is physically disjoint from `dataRoot`.
 */
export function isPhysicallySeparatedLayout(dataRoot: string): boolean {
  const assetsRoot = resolveUserAssetsRoot(dataRoot);
  return !isPathUnderDir(assetsRoot, dataRoot);
}

export function resolveManagedSkillsRoot(dataRoot: string): string {
  return join(resolveUserAssetsRoot(dataRoot), MANAGED_SKILLS_SUBDIR);
}

export function resolveLegacyManagedSkillsRoot(dataRoot: string): string {
  return join(resolve(dataRoot), MANAGED_SKILLS_SUBDIR);
}

export function resolveBotWorkspacesRoot(dataRoot: string): string {
  return join(resolveUserAssetsRoot(dataRoot), BOT_WORKSPACES_SUBDIR);
}

export function resolveLegacyBotWorkspacesRoot(dataRoot: string): string {
  return join(resolve(dataRoot), BOT_WORKSPACES_SUBDIR);
}

/**
 * Returns the canonical list of managed skill base directories to recognize
 * (primary external `userAssetsRoot/skills` plus legacy `<dataRoot>/skills` when distinct).
 */
export function listManagedSkillsBaseDirs(dataRoot: string): string[] {
  const primary = resolveManagedSkillsRoot(dataRoot);
  const legacy = resolveLegacyManagedSkillsRoot(dataRoot);
  if (canonicalKey(primary) === canonicalKey(legacy)) return [primary];
  return [primary, legacy];
}

/**
 * Returns the canonical list of default BOT workspace base directories to recognize
 * (primary external `userAssetsRoot/bots` plus legacy `<dataRoot>/bots` when distinct).
 */
export function listBotWorkspacesBaseDirs(dataRoot: string): string[] {
  const primary = resolveBotWorkspacesRoot(dataRoot);
  const legacy = resolveLegacyBotWorkspacesRoot(dataRoot);
  if (canonicalKey(primary) === canonicalKey(legacy)) return [primary];
  return [primary, legacy];
}

/**
 * Returns all isolated host-managed container roots associated with `dataRoot`:
 * `dataRoot` itself plus (when physically separated) `resolveBotWorkspacesRoot(dataRoot)`
 * and `resolveManagedSkillsRoot(dataRoot)`. Used uniformly by Seatbelt, zero-floor path
 * checks, directory admission guards, and host-state shell guards so sibling BOT sandboxes
 * and unauthorized/disabled skills remain strictly isolated after physical separation.
 */
export function listIsolatedHostContainerRoots(dataRoot: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const key = canonicalKey(dir);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(resolve(dir));
  };
  add(dataRoot);
  const assetsRoot = resolveUserAssetsRoot(dataRoot);
  if (!isPathUnderDir(assetsRoot, dataRoot)) {
    add(resolveBotWorkspacesRoot(dataRoot));
    add(resolveManagedSkillsRoot(dataRoot));
  }
  return roots;
}

/**
 * Given a physically separated host `dataRoot` and a list of authorized post-migration
 * directories belonging strictly to the current run (own workspace, own BOT sandbox,
 * and active managed skills), derives their exact pre-migration `<dataRoot>/bots/<id>`
 * and `<dataRoot>/skills/<slug>` legacy path aliases.
 *
 * Security invariants:
 * - Only maps strictly nested children of `resolveBotWorkspacesRoot(dataRoot)` or
 *   `resolveManagedSkillsRoot(dataRoot)` — never maps the container roots themselves,
 *   sibling BOT sandboxes, or disabled skills.
 * - Intended exclusively for read-only compatibility (`allowedReadDirs`) so pre-migration
 *   conversations probing `ls -la "<legacyOwnPath>/" 2>/dev/null || true` or `[ -d ... ]`
 *   degrade cleanly to ENOENT instead of aborting ACP turns with `data_root_protected`,
 *   while mutations (`mkdir`, `>`, `ln`) inside legacy `dataRoot` remain strictly denied.
 */
export function listMigratedLegacyAssetAliasDirs(
  dataRoot: string | undefined,
  authorizedDirs: readonly (string | undefined)[],
): string[] {
  if (!dataRoot?.trim() || !isPhysicallySeparatedLayout(dataRoot)) return [];
  const botsRoot = resolveCanonicalOrParent(resolveBotWorkspacesRoot(dataRoot));
  const legacyBotsRoot = resolveLegacyBotWorkspacesRoot(dataRoot);
  const skillsRoot = resolveCanonicalOrParent(resolveManagedSkillsRoot(dataRoot));
  const legacySkillsRoot = resolveLegacyManagedSkillsRoot(dataRoot);

  const cmpBotsRoot = normalizeCompare(botsRoot);
  const cmpSkillsRoot = normalizeCompare(skillsRoot);
  const aliases: string[] = [];
  const seen = new Set<string>();

  const addIfNested = (rawDir: string, baseRoot: string, cmpBaseRoot: string, legacyRoot: string): boolean => {
    const resolved = resolveCanonicalOrParent(rawDir);
    const cmpRel = relative(cmpBaseRoot, normalizeCompare(resolved));
    if (!cmpRel || cmpRel === '.' || cmpRel.startsWith('..') || isAbsolute(cmpRel)) return false;
    const exactRel = relative(baseRoot, resolved);
    const safeRel =
      exactRel && exactRel !== '.' && !exactRel.startsWith('..') && !isAbsolute(exactRel) ? exactRel : cmpRel;
    const legacyCandidate = resolve(legacyRoot, safeRel);
    const key = canonicalKey(legacyCandidate);
    if (!seen.has(key)) {
      seen.add(key);
      aliases.push(legacyCandidate);
    }
    return true;
  };

  for (const dir of authorizedDirs) {
    if (!dir?.trim()) continue;
    if (addIfNested(dir, botsRoot, cmpBotsRoot, legacyBotsRoot)) continue;
    addIfNested(dir, skillsRoot, cmpSkillsRoot, legacySkillsRoot);
  }
  return aliases;
}
