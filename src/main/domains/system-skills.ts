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
import type { CapabilityId } from '../capabilities/registry';
import { createLogger } from '../diagnostics/logger';
import { parseSkillFrontmatter as parseCanonicalSkillFrontmatter } from '../skills/frontmatter';
import { readSystemSkillReference, resolveSystemSkillsSourceDir } from '../skills/system-skill-references';

export { readSystemSkillReference, resolveSystemSkillsSourceDir };

const systemSkillsLog = createLogger('domains:system-skills');

export const SYSTEM_SKILL_PREFIX = 'system:';
export const SYSTEM_SKILLS_VERSION_RECORDS_DIR = '_versions';
export const SYSTEM_SKILLS_BUNDLE_VERSION_BASE = 1;
export const SYSTEM_SKILLS_MANIFEST_FILENAME = '.manifest.json';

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
 * Authoritative 1:1 manifest aligning all 9 built-in System Skills under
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
] as const;

const MANIFEST_BY_SLUG = new Map(SYSTEM_SKILL_MANIFEST.map((item) => [item.slug, item]));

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
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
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
  return results.sort((a, b) => a.localeCompare(b));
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
 * and overall content digest with zero missing, modified, symlinked, or stray files.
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
    if (!existsSync(manifestPath)) {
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

    const actualRelFiles = collectFilesRecursive(targetDir);
    const declaredRelFiles = Object.keys(manifest.files).sort((a, b) => a.localeCompare(b));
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
  return entries.sort((a, b) => a.slug.localeCompare(b.slug));
}

function pruneOldVersions(versionsDir: string, keepDigest: string, maxKeep = 2): void {
  try {
    const entries = readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => {
        const full = join(versionsDir, entry.name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // Ignore stat errors.
        }
        return { name: entry.name, full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const kept = new Set<string>([keepDigest]);
    for (const item of entries) {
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

    if (replaceCorrupt && existsSync(targetDir)) {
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
    if (movedAside && !existsSync(targetDir) && existsSync(quarantineDir)) {
      try {
        renameSync(quarantineDir, targetDir);
      } catch {
        // Preserve original error if rollback also fails.
      }
    }
    throw err;
  }
}

function writeActivePointerAtomically(activePointerPath: string, versionDigest: string): void {
  const tmpPointer = `${activePointerPath}.tmp-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  writeFileSync(tmpPointer, `${versionDigest}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPointer, activePointerPath);
}

/**
 * Materializes built-in System Skills into an immutable version-hashed directory
 * under `<dataRoot>/system-skills/.versions/<digest>/` with a `.manifest.json` integrity
 * record and an atomic `.active` pointer.
 *
 * - Warm restarts with an intact manifest & checksums skip copying.
 * - Damaged, legacy, or single-file-modified materialized directories self-heal atomically.
 * - Packaged production runtimes retain a verified newer `bundleVersion` already on disk
 *   to prevent cross-version downgrade, while local development runtimes always apply
 *   the current workspace bundle immediately.
 * - Unwritable/read-only data roots degrade gracefully to reading directly from `sourceDir`.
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

    const currentActiveDigest = existsSync(activePointerPath)
      ? readFileSync(activePointerPath, 'utf8').trim()
      : undefined;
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
      emitWarning(
        `Kept newer materialized System Skills bundle v${currentActiveCheck.manifest.bundleVersion} (${currentActiveDigest}); current build carries v${bundleVersion} (${versionDigest}).`,
      );
      return {
        versionDigest: currentActiveDigest,
        bundleVersion: currentActiveCheck.manifest.bundleVersion,
        activeDir: currentActiveDir,
        skills: loadSkillsFromDir(currentActiveDir, currentActiveDigest),
        keptNewerVersion: true,
      };
    }

    // Fast path: active pointer matches current digest, bundleVersion matches, and all files verify intact.
    if (
      currentActiveDigest === versionDigest &&
      currentActiveCheck?.valid &&
      currentActiveCheck.manifest.bundleVersion === bundleVersion
    ) {
      return {
        versionDigest,
        bundleVersion,
        activeDir: targetDir,
        skills: loadSkillsFromDir(targetDir, versionDigest),
        selfHealed: false,
      };
    }

    const targetCheck = existsSync(targetDir) ? verifyMaterializedSystemSkillsDir(targetDir, versionDigest) : undefined;
    const targetIntact = Boolean(targetCheck?.valid && targetCheck.manifest.bundleVersion === bundleVersion);
    const selfHealed = Boolean(
      (currentActiveDigest === versionDigest && currentActiveCheck && !currentActiveCheck.valid) ||
        (existsSync(targetDir) && targetCheck && !targetCheck.valid),
    );

    if (selfHealed) {
      const reason =
        currentActiveDigest === versionDigest && currentActiveCheck && !currentActiveCheck.valid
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
        replaceCorrupt: existsSync(targetDir),
      });
    }

    if (currentActiveDigest !== versionDigest) {
      writeActivePointerAtomically(activePointerPath, versionDigest);
    }
    pruneOldVersions(versionsDir, versionDigest, 2);

    return {
      versionDigest,
      bundleVersion,
      activeDir: targetDir,
      skills: loadSkillsFromDir(targetDir, versionDigest),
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
 * Checks whether a materialized System Skill should be visible on the current OS
 * and for the given executor kind.
 */
export function isSystemSkillEligible(
  skill: Pick<MaterializedSystemSkill, 'slug' | 'platforms' | 'interactiveOnly'>,
  options?: { platform?: NodeJS.Platform; executorKind?: 'bot' | 'flow' },
): boolean {
  const platform = options?.platform ?? process.platform;
  const decl = MANIFEST_BY_SLUG.get(skill.slug);
  const platforms = skill.platforms ?? decl?.platforms;
  if (platforms?.length && !platforms.includes(platform)) return false;
  if (options?.executorKind === 'flow' && (skill.interactiveOnly ?? decl?.interactiveOnly)) {
    return false;
  }
  return true;
}
