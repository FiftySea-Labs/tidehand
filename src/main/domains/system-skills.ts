import { createHash, randomUUID } from 'node:crypto';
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
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Data, Item, ObjectRef, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { CapabilityId, CapabilityReadinessCode, CapabilitySnapshot } from '../capabilities/registry';
import { createLogger } from '../diagnostics/logger';
import { parseSkillFrontmatter as parseCanonicalSkillFrontmatter } from '../skills/frontmatter';
import { MAX_SKILL_CATALOG_DESCRIPTION_CHARS, MAX_SKILL_DESCRIPTION_CODEPOINTS } from '../skills/limits';
import { truncateSkillDescription } from '../skills/prompt-budget';
import { readSystemSkillReference, resolveSystemSkillsSourceDir } from '../skills/system-skill-references';

export { readSystemSkillReference, resolveSystemSkillsSourceDir };

const COMPUTER_USE_OPTOUTS_TABLE = 'computer_use_optouts';

const systemSkillsLog = createLogger('domains:system-skills');

export const SYSTEM_SKILL_PREFIX = 'system:';
export const SYSTEM_SKILLS_VERSION_RECORDS_DIR = '_versions';
export const SYSTEM_SKILLS_BUNDLE_VERSION_BASE = 1;
export const SYSTEM_SKILLS_MANIFEST_FILENAME = '.manifest.json';

const ORPHAN_TEMP_TTL_MS = 10 * 60_000;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function lstatExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function isSystemSkillId(skillId: string): boolean {
  return typeof skillId === 'string' && skillId.startsWith(SYSTEM_SKILL_PREFIX);
}

export interface SystemSkillDeclaration {
  slug: string;
  capabilityId: CapabilityId;
  /** Optional OS platform restriction (omitted means all desktop platforms). */
  platforms?: readonly NodeJS.Platform[];
  /** Whether this skill is primarily relevant to interactive owner BOT conversations. */
  interactiveOnly?: boolean;
}

/**
 * Authoritative manifest aligning all built-in System Skills under
 * `resources/system-skills/` with `CAPABILITY_SPECS` in `src/main/capabilities/registry.ts`.
 */
export const SYSTEM_SKILL_MANIFEST: readonly SystemSkillDeclaration[] = [
  { slug: 'tidehand-skill-manager', capabilityId: 'skill_runtime', interactiveOnly: true },
  { slug: 'tidehand-computer-use', capabilityId: 'computer_use', platforms: ['darwin'] },
  { slug: 'tidehand-browser-automation', capabilityId: 'browser' },
  { slug: 'tidehand-flow-author', capabilityId: 'schedule', interactiveOnly: true },
  { slug: 'tidehand-bot-orchestrator', capabilityId: 'bot_collab', interactiveOnly: true },
  { slug: 'tidehand-automation-triggers', capabilityId: 'schedule', interactiveOnly: true },
  { slug: 'tidehand-office-and-deliverables', capabilityId: 'docs' },
  { slug: 'tidehand-secrets-and-integrations', capabilityId: 'web', interactiveOnly: true },
  { slug: 'tidehand-theme-author', capabilityId: 'app_control', interactiveOnly: true },
  { slug: 'tidehand-study-research', capabilityId: 'workspace', interactiveOnly: true },
  { slug: 'tidehand-personal-journaling', capabilityId: 'workspace', interactiveOnly: true },
  { slug: 'tidehand-longform-fiction', capabilityId: 'workspace', interactiveOnly: true },
] as const;

const MANIFEST_BY_SLUG = new Map(SYSTEM_SKILL_MANIFEST.map((item) => [item.slug, item]));

export const SYSTEM_SKILL_CAPABILITY_MAP: Readonly<Record<string, CapabilityId>> = Object.freeze(
  Object.fromEntries(SYSTEM_SKILL_MANIFEST.map((item) => [item.slug, item.capabilityId])) as Record<
    string,
    CapabilityId
  >,
);

/**
 * Capability readiness states where the user has explicitly enabled the capability
 * but OS permissions or local driver setup are still pending; retaining the matching
 * System Skill lets the assistant guide troubleshooting and deep-link to Settings.
 */
const SETUP_GUIDANCE_READINESS_STATUSES: ReadonlySet<CapabilityReadinessCode> = new Set([
  'missing_os_permission',
  'driver_not_installed',
  'driver_not_running',
]);

export interface MaterializedSystemSkill {
  id: string;
  slug: string;
  name: string;
  description?: string;
  capabilityId: CapabilityId;
  platforms?: readonly NodeJS.Platform[];
  interactiveOnly?: boolean;
  path: string;
  root: string;
  origin: 'system';
  readonly: true;
  enabled: true;
  status: 'ready';
  contentDigest: string;
  versionDigest: string;
  files: string[];
  fileCount: number;
}

export interface SystemSkillsFileRecord {
  size: number;
  sha256: string;
}

export interface SystemSkillsMaterializationManifest {
  schemaVersion: 1;
  bundleVersion: number;
  versionDigest: string;
  files: Record<string, SystemSkillsFileRecord>;
}

export interface SystemSkillsMaterializationResult {
  versionDigest: string;
  bundleVersion: number;
  activeDir: string;
  skills: MaterializedSystemSkill[];
  /** True when a damaged or legacy materialized directory was rebuilt on startup. */
  selfHealed?: boolean;
  /** True when production monotonic version protection retained a newer verified bundle on disk. */
  keptNewerVersion?: boolean;
  /** True when disk materialization failed (e.g. read-only filesystem) and sourceDir was read directly. */
  fallbackToSource?: boolean;
}

function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description?: string } {
  const parsed = parseCanonicalSkillFrontmatter(content, { fallbackName });
  return {
    name: parsed.name ?? fallbackName,
    ...(parsed.description ? { description: parsed.description } : {}),
  };
}

function collectFilesRecursive(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === SYSTEM_SKILLS_VERSION_RECORDS_DIR) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        results.push(relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return results.sort(compareCodeUnits);
}

/**
 * Strictly walks a materialized directory and fails closed if any symlink,
 * unexpected hidden entry, or non-regular file is present.
 */
function collectStrictMaterializedFiles(
  rootDir: string,
): { ok: true; relFiles: string[] } | { ok: false; reason: string } {
  const results: string[] = [];
  const walk = (dir: string, isRoot: boolean): string | undefined => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (entry.isSymbolicLink()) {
        return `unexpected_symlink:${rel}`;
      }
      if (isRoot && entry.name === SYSTEM_SKILLS_MANIFEST_FILENAME) {
        if (!entry.isFile()) return `invalid_manifest_entry:${rel}`;
        continue;
      }
      if (entry.name.startsWith('.')) {
        return `unexpected_hidden_entry:${rel}`;
      }
      if (entry.isDirectory()) {
        const err = walk(full, false);
        if (err) return err;
      } else if (entry.isFile()) {
        results.push(rel);
      } else {
        return `non_regular_entry:${rel}`;
      }
    }
    return undefined;
  };
  const failure = walk(rootDir, true);
  if (failure) return { ok: false, reason: failure };
  return { ok: true, relFiles: results.sort(compareCodeUnits) };
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Computes the monotonic bundle version from append-only `_versions/*.md` record files.
 * Each content change adds one new record file so parallel branches never conflict.
 */
export function readSystemSkillsBundleVersion(sourceDir: string): number {
  const recordsDir = join(sourceDir, SYSTEM_SKILLS_VERSION_RECORDS_DIR);
  if (!existsSync(recordsDir)) return SYSTEM_SKILLS_BUNDLE_VERSION_BASE;
  try {
    const recordCount = readdirSync(recordsDir, { withFileTypes: true }).filter(
      (entry) => entry.isFile() && entry.name.endsWith('.md'),
    ).length;
    return SYSTEM_SKILLS_BUNDLE_VERSION_BASE + recordCount;
  } catch {
    return SYSTEM_SKILLS_BUNDLE_VERSION_BASE;
  }
}

/**
 * Detects whether the current process is a packaged desktop production runtime
 * (as opposed to local source development, headless CLI, or unit tests).
 */
export function isPackagedSystemSkillsRuntime(
  proc: NodeJS.Process & { resourcesPath?: string; defaultApp?: boolean } = process,
): boolean {
  if (proc.env.TIDEHAND_ALLOW_SYSTEM_SKILL_DOWNGRADE === '1') return false;
  if (proc.env.NODE_ENV === 'test' || proc.env.NODE_TEST_CONTEXT) return false;
  return typeof proc.resourcesPath === 'string' && proc.resourcesPath.trim().length > 0 && !proc.defaultApp;
}

/**
 * Computes a deterministic 16-hex content digest and per-file checksum map across all
 * built-in System Skill files (excluding dot-files and `_versions/`).
 */
export function computeSystemSkillsDigest(sourceDir: string): {
  digest: string;
  relFiles: string[];
  fileRecords: Record<string, SystemSkillsFileRecord>;
} {
  const relFiles = collectFilesRecursive(sourceDir);
  const hash = createHash('sha256');
  const fileRecords: Record<string, SystemSkillsFileRecord> = {};
  for (const rel of relFiles) {
    const content = readFileSync(join(sourceDir, rel));
    hash.update(rel);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
    fileRecords[rel] = {
      size: content.length,
      sha256: sha256Hex(content),
    };
  }
  return { digest: hash.digest('hex').slice(0, 16), relFiles, fileRecords };
}

function isValidVersionDigest(value: string): boolean {
  return /^[a-f0-9]{16}$/.test(value);
}

function parseMaterializationManifest(raw: string): SystemSkillsMaterializationManifest | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<SystemSkillsMaterializationManifest>;
    if (
      parsed.schemaVersion !== 1 ||
      typeof parsed.bundleVersion !== 'number' ||
      !Number.isSafeInteger(parsed.bundleVersion) ||
      parsed.bundleVersion < SYSTEM_SKILLS_BUNDLE_VERSION_BASE ||
      typeof parsed.versionDigest !== 'string' ||
      !isValidVersionDigest(parsed.versionDigest) ||
      !parsed.files ||
      typeof parsed.files !== 'object' ||
      Array.isArray(parsed.files)
    ) {
      return undefined;
    }
    const entries = Object.entries(parsed.files);
    if (entries.length === 0) return undefined;
    for (const [rel, rec] of entries) {
      if (
        !rel ||
        rel.includes('..') ||
        !rec ||
        typeof rec !== 'object' ||
        typeof rec.size !== 'number' ||
        !Number.isSafeInteger(rec.size) ||
        rec.size < 0 ||
        typeof rec.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(rec.sha256)
      ) {
        return undefined;
      }
    }
    return parsed as SystemSkillsMaterializationManifest;
  } catch {
    return undefined;
  }
}

/**
 * Verifies that a materialized version directory matches its `.manifest.json`
 * and overall content digest with zero missing, modified, symlinked, hidden, or stray files.
 */
export function verifyMaterializedSystemSkillsDir(
  targetDir: string,
  expectedDigest: string,
): { valid: true; manifest: SystemSkillsMaterializationManifest } | { valid: false; reason: string } {
  if (!isValidVersionDigest(expectedDigest)) {
    return { valid: false, reason: 'invalid_digest' };
  }
  try {
    const dirStat = lstatSync(targetDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { valid: false, reason: 'invalid_target_dir' };
    }
    const manifestPath = join(targetDir, SYSTEM_SKILLS_MANIFEST_FILENAME);
    if (!lstatExists(manifestPath)) {
      return { valid: false, reason: 'missing_manifest' };
    }
    const manifestStat = lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      return { valid: false, reason: 'invalid_manifest_entry' };
    }
    const manifest = parseMaterializationManifest(readFileSync(manifestPath, 'utf8'));
    if (!manifest || manifest.versionDigest !== expectedDigest) {
      return { valid: false, reason: 'manifest_digest_mismatch' };
    }

    const strictScan = collectStrictMaterializedFiles(targetDir);
    if (!strictScan.ok) {
      return { valid: false, reason: strictScan.reason };
    }

    const actualRelFiles = strictScan.relFiles;
    const declaredRelFiles = Object.keys(manifest.files).sort(compareCodeUnits);
    if (actualRelFiles.length !== declaredRelFiles.length) {
      return { valid: false, reason: 'file_count_mismatch' };
    }

    const overallHash = createHash('sha256');
    for (let i = 0; i < declaredRelFiles.length; i++) {
      const rel = declaredRelFiles[i]!;
      if (actualRelFiles[i] !== rel) {
        return { valid: false, reason: `file_list_mismatch:${rel}` };
      }
      const fullPath = join(targetDir, rel);
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        return { valid: false, reason: `non_regular_file:${rel}` };
      }
      const expected = manifest.files[rel]!;
      if (stat.size !== expected.size) {
        return { valid: false, reason: `size_mismatch:${rel}` };
      }
      const content = readFileSync(fullPath);
      if (sha256Hex(content) !== expected.sha256) {
        return { valid: false, reason: `checksum_mismatch:${rel}` };
      }
      overallHash.update(rel);
      overallHash.update('\0');
      overallHash.update(content);
      overallHash.update('\0');
    }

    if (overallHash.digest('hex').slice(0, 16) !== expectedDigest) {
      return { valid: false, reason: 'overall_digest_mismatch' };
    }
    return { valid: true, manifest };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'verification_error' };
  }
}

function countAvailableManifestSkills(baseDir: string): number {
  let count = 0;
  for (const decl of SYSTEM_SKILL_MANIFEST) {
    if (existsSync(join(baseDir, decl.slug, 'SKILL.md'))) count++;
  }
  return count;
}

function loadSkillsFromDir(baseDir: string, versionDigest: string): MaterializedSystemSkill[] {
  const entries: MaterializedSystemSkill[] = [];
  for (const decl of SYSTEM_SKILL_MANIFEST) {
    const skillRoot = join(baseDir, decl.slug);
    const skillMdPath = join(skillRoot, 'SKILL.md');
    if (!existsSync(skillMdPath)) continue;
    try {
      const realRoot = realpathSync(skillRoot);
      const realPath = realpathSync(skillMdPath);
      const raw = readFileSync(realPath, 'utf8');
      const meta = parseSkillFrontmatter(raw, decl.slug);
      const contentDigest = createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
      const companionFiles = collectFilesRecursive(realRoot).filter((rel) => rel !== 'SKILL.md');
      entries.push({
        id: `${SYSTEM_SKILL_PREFIX}${decl.slug}`,
        slug: decl.slug,
        name: meta.name,
        ...(meta.description ? { description: meta.description } : {}),
        capabilityId: decl.capabilityId,
        ...(decl.platforms ? { platforms: decl.platforms } : {}),
        ...(decl.interactiveOnly ? { interactiveOnly: true } : {}),
        path: realPath,
        root: realRoot,
        origin: 'system',
        readonly: true,
        enabled: true,
        status: 'ready',
        contentDigest,
        versionDigest,
        files: companionFiles,
        fileCount: 1 + companionFiles.length,
      });
    } catch {
      // Skip malformed entry defensively without crashing host startup.
    }
  }
  return entries.sort((a, b) => compareCodeUnits(a.slug, b.slug));
}

function loadVerifiedSkillsFromDir(
  baseDir: string,
  versionDigest: string,
  expectedSkillCount: number,
): MaterializedSystemSkill[] {
  const loaded = loadSkillsFromDir(baseDir, versionDigest);
  if (loaded.length < expectedSkillCount) {
    throw new Error(
      `Incomplete System Skills load from "${baseDir}" (${loaded.length}/${expectedSkillCount} skills loaded).`,
    );
  }
  return loaded;
}

function pruneOldVersions(versionsDir: string, keepDigest: string, maxKeep = 2, nowMs = Date.now()): void {
  try {
    const allEntries = readdirSync(versionsDir, { withFileTypes: true });
    const versionEntries: Array<{ name: string; full: string; mtimeMs: number }> = [];

    for (const entry of allEntries) {
      const full = join(versionsDir, entry.name);
      let mtimeMs = 0;
      try {
        mtimeMs = lstatSync(full).mtimeMs;
      } catch {
        // Ignore stat errors.
      }

      // Reap stale orphan `.staging-*` / `.corrupt-*` remnants left by crashed startups.
      if (entry.name.startsWith('.staging-') || entry.name.startsWith('.corrupt-')) {
        if (mtimeMs > 0 && nowMs - mtimeMs >= ORPHAN_TEMP_TTL_MS) {
          try {
            rmSync(full, { recursive: true, force: true });
          } catch {
            // Non-fatal cleanup error.
          }
        }
        continue;
      }

      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // Keep lstat mtime fallback.
        }
        versionEntries.push({ name: entry.name, full, mtimeMs });
      }
    }

    versionEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const kept = new Set<string>([keepDigest]);
    for (const item of versionEntries) {
      if (kept.has(item.name)) continue;
      if (kept.size < maxKeep) {
        kept.add(item.name);
        continue;
      }
      rmSync(item.full, { recursive: true, force: true });
    }
  } catch {
    // Non-fatal cleanup error.
  }
}

function stageAndCommitVersionDir(params: {
  sourceDir: string;
  versionsDir: string;
  targetDir: string;
  relFiles: readonly string[];
  manifest: SystemSkillsMaterializationManifest;
  replaceCorrupt: boolean;
}): void {
  const { sourceDir, versionsDir, targetDir, relFiles, manifest, replaceCorrupt } = params;
  const suffix = `${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const stagingDir = join(versionsDir, `.staging-${manifest.versionDigest}-${suffix}`);
  const quarantineDir = join(versionsDir, `.corrupt-${manifest.versionDigest}-${suffix}`);
  let movedAside = false;

  try {
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    for (const rel of relFiles) {
      const dest = join(stagingDir, rel);
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(join(sourceDir, rel), dest);
    }
    writeFileSync(join(stagingDir, SYSTEM_SKILLS_MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });

    if (replaceCorrupt && lstatExists(targetDir)) {
      // Re-verify immediately before quarantining so a racing process that already
      // finished healing `targetDir` never has its valid directory moved aside.
      const rechecked = verifyMaterializedSystemSkillsDir(targetDir, manifest.versionDigest);
      if (rechecked.valid && rechecked.manifest.bundleVersion === manifest.bundleVersion) {
        rmSync(stagingDir, { recursive: true, force: true });
        return;
      }
      renameSync(targetDir, quarantineDir);
      movedAside = true;
    }

    try {
      renameSync(stagingDir, targetDir);
    } catch (renameErr) {
      // Another concurrent process may have committed the same immutable version directory.
      const concurrent = verifyMaterializedSystemSkillsDir(targetDir, manifest.versionDigest);
      if (concurrent.valid && concurrent.manifest.bundleVersion === manifest.bundleVersion) {
        rmSync(stagingDir, { recursive: true, force: true });
      } else {
        throw renameErr;
      }
    }

    if (movedAside) {
      rmSync(quarantineDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    if (movedAside && !lstatExists(targetDir) && lstatExists(quarantineDir)) {
      try {
        renameSync(quarantineDir, targetDir);
      } catch {
        // Preserve original error if rollback also fails.
      }
    }
    throw err;
  }
}

type ActivePointerState = { kind: 'missing' } | { kind: 'corrupt'; reason: string } | { kind: 'file'; value: string };

function inspectActivePointer(activePointerPath: string): ActivePointerState {
  if (!lstatExists(activePointerPath)) return { kind: 'missing' };
  try {
    const stat = lstatSync(activePointerPath);
    if (stat.isSymbolicLink()) return { kind: 'corrupt', reason: 'active_pointer_is_symlink' };
    if (!stat.isFile()) return { kind: 'corrupt', reason: 'active_pointer_not_regular_file' };
    return { kind: 'file', value: readFileSync(activePointerPath, 'utf8').trim() };
  } catch (err) {
    return { kind: 'corrupt', reason: err instanceof Error ? err.message : 'active_pointer_unreadable' };
  }
}

function writeActivePointerAtomically(activePointerPath: string, versionDigest: string): void {
  const existing = inspectActivePointer(activePointerPath);
  if (existing.kind === 'corrupt') {
    rmSync(activePointerPath, { recursive: true, force: true });
  }
  const tmpPointer = `${activePointerPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  try {
    writeFileSync(tmpPointer, `${versionDigest}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPointer, activePointerPath);
  } catch (err) {
    rmSync(tmpPointer, { force: true });
    throw err;
  }
}

/**
 * Materializes built-in System Skills into an immutable version-hashed directory
 * under `<dataRoot>/system-skills/.versions/<digest>/` with a `.manifest.json` integrity
 * record and an atomic `.active` pointer.
 *
 * - Warm restarts with an intact manifest & checksums skip copying.
 * - Damaged, legacy, symlinked, or single-file-modified materialized directories and
 *   corrupt `.active` pointers self-heal atomically without disturbing concurrent peers.
 * - Packaged production runtimes retain a verified newer `bundleVersion` already on disk
 *   to prevent cross-version downgrade, while local development runtimes always apply
 *   the current workspace bundle immediately.
 * - Unwritable/read-only data roots or incomplete loads degrade gracefully to `sourceDir`.
 */
export function materializeSystemSkills(options?: {
  dataRoot?: string;
  sourceDir?: string;
  bundleVersion?: number;
  enforceMonotonicVersion?: boolean;
  onWarning?: (message: string) => void;
}): SystemSkillsMaterializationResult | undefined {
  const sourceDir = resolveSystemSkillsSourceDir(options?.sourceDir);
  if (!sourceDir) return undefined;

  const { digest: versionDigest, relFiles, fileRecords } = computeSystemSkillsDigest(sourceDir);
  if (relFiles.length === 0) return undefined;
  const bundleVersion = options?.bundleVersion ?? readSystemSkillsBundleVersion(sourceDir);
  const expectedSkillCount = countAvailableManifestSkills(sourceDir);

  // When no dataRoot is provided (e.g. lightweight in-memory tests), read directly from sourceDir.
  if (!options?.dataRoot) {
    return {
      versionDigest,
      bundleVersion,
      activeDir: sourceDir,
      skills: loadSkillsFromDir(sourceDir, versionDigest),
    };
  }

  const baseRoot = join(options.dataRoot, 'system-skills');
  const versionsDir = join(baseRoot, '.versions');
  const targetDir = join(versionsDir, versionDigest);
  const activePointerPath = join(baseRoot, '.active');
  const enforceMonotonic = options.enforceMonotonicVersion ?? isPackagedSystemSkillsRuntime();
  const emitWarning = (message: string) => {
    if (options.onWarning) {
      options.onWarning(message);
    } else {
      systemSkillsLog.warn(message);
    }
  };

  try {
    mkdirSync(versionsDir, { recursive: true, mode: 0o700 });

    const activePointerState = inspectActivePointer(activePointerPath);
    const currentActiveDigest = activePointerState.kind === 'file' ? activePointerState.value : undefined;
    const currentActiveDir =
      currentActiveDigest && isValidVersionDigest(currentActiveDigest)
        ? join(versionsDir, currentActiveDigest)
        : undefined;
    const currentActiveCheck =
      currentActiveDir && currentActiveDigest
        ? verifyMaterializedSystemSkillsDir(currentActiveDir, currentActiveDigest)
        : undefined;

    // Production downgrade protection: keep a verified newer bundle already materialized on disk.
    if (
      enforceMonotonic &&
      currentActiveCheck?.valid &&
      currentActiveDir &&
      currentActiveDigest &&
      currentActiveCheck.manifest.bundleVersion > bundleVersion
    ) {
      const newerSkills = loadVerifiedSkillsFromDir(currentActiveDir, currentActiveDigest, expectedSkillCount);
      emitWarning(
        `Kept newer materialized System Skills bundle v${currentActiveCheck.manifest.bundleVersion} (${currentActiveDigest}); current build carries v${bundleVersion} (${versionDigest}).`,
      );
      return {
        versionDigest: currentActiveDigest,
        bundleVersion: currentActiveCheck.manifest.bundleVersion,
        activeDir: currentActiveDir,
        skills: newerSkills,
        keptNewerVersion: true,
      };
    }

    // Fast path: active pointer matches current digest, bundleVersion matches, and all files verify intact.
    if (
      currentActiveDigest === versionDigest &&
      currentActiveCheck?.valid &&
      currentActiveCheck.manifest.bundleVersion === bundleVersion
    ) {
      const skills = loadVerifiedSkillsFromDir(targetDir, versionDigest, expectedSkillCount);
      return {
        versionDigest,
        bundleVersion,
        activeDir: targetDir,
        skills,
        selfHealed: false,
      };
    }

    const targetExists = lstatExists(targetDir);
    const targetCheck = targetExists ? verifyMaterializedSystemSkillsDir(targetDir, versionDigest) : undefined;
    const targetIntact = Boolean(targetCheck?.valid && targetCheck.manifest.bundleVersion === bundleVersion);
    const selfHealed = Boolean(
      activePointerState.kind === 'corrupt' ||
        (currentActiveDigest === versionDigest && currentActiveCheck && !currentActiveCheck.valid) ||
        (targetExists && targetCheck && !targetCheck.valid),
    );

    if (selfHealed) {
      const reason =
        activePointerState.kind === 'corrupt'
          ? activePointerState.reason
          : currentActiveDigest === versionDigest && currentActiveCheck && !currentActiveCheck.valid
            ? currentActiveCheck.reason
            : targetCheck && !targetCheck.valid
              ? targetCheck.reason
              : 'integrity_check_failed';
      emitWarning(`Self-healing materialized System Skills directory (${versionDigest}) due to ${reason}.`);
    }

    if (!targetIntact) {
      const manifest: SystemSkillsMaterializationManifest = {
        schemaVersion: 1,
        bundleVersion,
        versionDigest,
        files: fileRecords,
      };
      stageAndCommitVersionDir({
        sourceDir,
        versionsDir,
        targetDir,
        relFiles,
        manifest,
        replaceCorrupt: targetExists,
      });
    }

    if (activePointerState.kind !== 'file' || currentActiveDigest !== versionDigest) {
      writeActivePointerAtomically(activePointerPath, versionDigest);
    }
    pruneOldVersions(versionsDir, versionDigest, 2);

    const skills = loadVerifiedSkillsFromDir(targetDir, versionDigest, expectedSkillCount);
    return {
      versionDigest,
      bundleVersion,
      activeDir: targetDir,
      skills,
      ...(selfHealed ? { selfHealed: true } : {}),
    };
  } catch (err) {
    emitWarning(
      `Failed to materialize System Skills to "${baseRoot}" (${err instanceof Error ? err.message : String(err)}); falling back to bundled source directory.`,
    );
    return {
      versionDigest,
      bundleVersion,
      activeDir: sourceDir,
      skills: loadSkillsFromDir(sourceDir, versionDigest),
      fallbackToSource: true,
    };
  }
}

/**
 * Checks whether a materialized System Skill is allowed by the current run's
 * `CapabilitySnapshot`. Filters out skills whose mapped capability is explicitly
 * not ready (`disabled_globally`, `opted_out_for_executor`, `unsupported_platform`,
 * `blocked_by_origin`, `blocked_by_plan_mode`, `missing_workspace`), while keeping
 * skills whose capability is user-enabled and awaiting OS permissions or driver setup.
 */
export function isSystemSkillAllowedByCapabilities(
  skill: Pick<MaterializedSystemSkill, 'slug'> & { capabilityId?: CapabilityId },
  capabilitySnapshot?: CapabilitySnapshot,
): boolean {
  if (!capabilitySnapshot?.byId) return true;
  const capabilityId = skill.capabilityId ?? SYSTEM_SKILL_CAPABILITY_MAP[skill.slug];
  if (!capabilityId) return true;
  const evaluation = capabilitySnapshot.byId[capabilityId];
  if (!evaluation || evaluation.ready) return true;
  return SETUP_GUIDANCE_READINESS_STATUSES.has(evaluation.status);
}

/**
 * Extracts a validated `CapabilitySnapshot` from `prepared.metadata` when present.
 */
export function resolvePreparedCapabilitySnapshot(metadata?: Data): CapabilitySnapshot | undefined {
  const raw = metadata?.capabilitySnapshot;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const byId = (raw as { byId?: unknown }).byId;
  if (!byId || typeof byId !== 'object' || Array.isArray(byId)) return undefined;
  return raw as CapabilitySnapshot;
}

/**
 * Filters system skill candidates for `skills.decorate`, honoring an explicit
 * `CapabilitySnapshot` when attached on `prepared.metadata`, or falling back to
 * `computerUseEnabled === false` + store settings when callers omit the snapshot.
 */
export function filterSystemSkillsForPrepared(
  store: Store,
  executor: ObjectRef,
  candidates: readonly MaterializedSystemSkill[],
  metadata?: Data,
): MaterializedSystemSkill[] {
  const snapshot = resolvePreparedCapabilitySnapshot(metadata);
  if (snapshot) {
    return candidates.filter((entry) => isSystemSkillAllowedByCapabilities(entry, snapshot));
  }
  if (metadata?.computerUseEnabled !== false) return [...candidates];
  const stored = store.get<Item & { enabled?: boolean }>(STORE_TABLES.computer_use_settings, 'computer-use');
  const computerUseUnavailable =
    stored?.enabled !== true || Boolean(store.get(COMPUTER_USE_OPTOUTS_TABLE, `${executor.kind}:${executor.id}`));
  return computerUseUnavailable ? candidates.filter((entry) => entry.capabilityId !== 'computer_use') : [...candidates];
}

export type SkillCatalogSource = 'system' | 'managed' | 'linked' | 'shared_home' | 'workspace';

export type SkillFingerprintEntry =
  | { id: string; mode: 'inline'; name: string; digest: string }
  | {
      id: string;
      mode: 'catalog';
      source: SkillCatalogSource;
      name: string;
      description: string;
      capabilityRefs: string[];
    };

export interface SkillCatalogCandidate {
  id: string;
  version: number;
  digest: string;
  source: SkillCatalogSource;
  name: string;
  description: string;
  capabilityRefs?: string[];
}

function escapeCatalogXmlText(raw: string): string {
  return raw
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

/**
 * Formats and budgets catalog-only skills, recording prompt-scoped metadata
 * fingerprints (omitting full body digests so body-only edits preserve KV cache).
 */
export function collectSkillCatalogEntries(
  candidates: readonly SkillCatalogCandidate[],
  maxCatalogChars: number,
  maxTotalDescriptionChars = MAX_SKILL_CATALOG_DESCRIPTION_CHARS,
): {
  trustedCatalogLines: string[];
  workspaceCatalogLines: string[];
  active: Array<{ id: string; version: number; digest: string; mode: 'catalog' }>;
  fingerprintSkills: SkillFingerprintEntry[];
  diagnostics: Data[];
} {
  const trustedCatalogLines: string[] = [];
  const workspaceCatalogLines: string[] = [];
  const active: Array<{ id: string; version: number; digest: string; mode: 'catalog' }> = [];
  const fingerprintSkills: SkillFingerprintEntry[] = [];
  const diagnostics: Data[] = [];
  let remaining = maxCatalogChars;
  let remainingDescriptionChars = Math.max(0, maxTotalDescriptionChars);

  for (const item of candidates) {
    const tag = item.source === 'system' ? ' [system]' : item.source === 'workspace' ? ' [workspace]' : '';
    const boundedRawDescription = item.description
      ? truncateSkillDescription(item.description, MAX_SKILL_DESCRIPTION_CODEPOINTS)
      : '';
    let effectiveRawDescription = boundedRawDescription;
    if (effectiveRawDescription) {
      if (remainingDescriptionChars <= 0) {
        effectiveRawDescription = '';
      } else if (effectiveRawDescription.length > remainingDescriptionChars) {
        effectiveRawDescription =
          remainingDescriptionChars >= 24
            ? truncateSkillDescription(effectiveRawDescription, remainingDescriptionChars)
            : '';
      }
    }
    const formattedName = item.source === 'workspace' ? escapeCatalogXmlText(item.name) : item.name;
    const formattedDescription =
      effectiveRawDescription && item.source === 'workspace'
        ? escapeCatalogXmlText(effectiveRawDescription)
        : effectiveRawDescription;
    const line = formattedDescription
      ? `- [${item.id}] ${formattedName}${tag}: ${formattedDescription}`
      : `- [${item.id}] ${formattedName}${tag}`;
    if (line.length + 1 > remaining) {
      diagnostics.push({ id: item.id, reason: 'SKILL_CATALOG_LIMIT' });
      continue;
    }
    remaining -= line.length + 1;
    if (effectiveRawDescription) {
      remainingDescriptionChars = Math.max(0, remainingDescriptionChars - effectiveRawDescription.length);
    }
    if (item.source === 'workspace') workspaceCatalogLines.push(line);
    else trustedCatalogLines.push(line);
    active.push({ id: item.id, version: item.version, digest: item.digest, mode: 'catalog' });
    fingerprintSkills.push({
      id: item.id,
      mode: 'catalog',
      source: item.source,
      name: formattedName,
      description: formattedDescription,
      capabilityRefs: item.capabilityRefs ?? [],
    });
  }

  return { trustedCatalogLines, workspaceCatalogLines, active, fingerprintSkills, diagnostics };
}

/**
 * Checks whether a materialized System Skill should be visible on the current OS,
 * for the given executor kind, and (when provided) under the active `CapabilitySnapshot`.
 */
export function isSystemSkillEligible(
  skill: Pick<MaterializedSystemSkill, 'slug' | 'platforms' | 'interactiveOnly'> & { capabilityId?: CapabilityId },
  options?: { platform?: NodeJS.Platform; executorKind?: 'bot' | 'flow'; capabilitySnapshot?: CapabilitySnapshot },
): boolean {
  const platform = options?.platform ?? process.platform;
  const decl = MANIFEST_BY_SLUG.get(skill.slug);
  const platforms = skill.platforms ?? decl?.platforms;
  if (platforms?.length && !platforms.includes(platform)) return false;
  if (options?.executorKind === 'flow' && (skill.interactiveOnly ?? decl?.interactiveOnly)) {
    return false;
  }
  if (options?.capabilitySnapshot) {
    return isSystemSkillAllowedByCapabilities(
      { slug: skill.slug, capabilityId: skill.capabilityId ?? decl?.capabilityId },
      options.capabilitySnapshot,
    );
  }
  return true;
}
