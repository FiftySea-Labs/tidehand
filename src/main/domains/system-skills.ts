import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { CapabilityId } from '../capabilities/registry';

export const SYSTEM_SKILL_PREFIX = 'system:';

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

export interface SystemSkillsMaterializationResult {
  versionDigest: string;
  activeDir: string;
  skills: MaterializedSystemSkill[];
}

function parseSkillFrontmatter(content: string, fallbackName: string): { name: string; description?: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match?.[1]) return { name: fallbackName };
  let name = fallbackName;
  let description: string | undefined;
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const rawVal = line.slice(colon + 1).trim();
    const unquoted =
      (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
        ? rawVal.slice(1, -1).trim()
        : rawVal;
    if (!unquoted) continue;
    if (key === 'name') name = unquoted;
    else if (key === 'description') description = unquoted;
  }
  return { name, ...(description ? { description } : {}) };
}

function collectFilesRecursive(rootDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === '_versions') continue;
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

/**
 * Resolves the packaged or workspace `resources/system-skills` source directory.
 */
export function resolveSystemSkillsSourceDir(explicitDir?: string): string | undefined {
  if (explicitDir && existsSync(explicitDir)) return realpathSync(explicitDir);

  const candidates: string[] = [];
  const resPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resPath === 'string' && resPath.trim()) {
    candidates.push(join(resPath, 'system-skills'));
  }
  if (typeof __dirname === 'string' && __dirname) {
    candidates.push(resolve(__dirname, '../../../resources/system-skills'));
    candidates.push(resolve(__dirname, '../../resources/system-skills'));
  }
  candidates.push(resolve(process.cwd(), 'resources/system-skills'));

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isDirectory()) {
        return realpathSync(candidate);
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

/**
 * Computes a deterministic 16-hex content digest across all built-in System Skill files.
 */
export function computeSystemSkillsDigest(sourceDir: string): { digest: string; relFiles: string[] } {
  const relFiles = collectFilesRecursive(sourceDir);
  const hash = createHash('sha256');
  for (const rel of relFiles) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(sourceDir, rel)));
    hash.update('\0');
  }
  return { digest: hash.digest('hex').slice(0, 16), relFiles };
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

/**
 * Materializes built-in System Skills into an immutable version-hashed directory
 * under `<dataRoot>/system-skills/.versions/<digest>/` with an atomic `.active` pointer.
 * Warm restarts with an unchanged digest skip copying in O(1).
 */
export function materializeSystemSkills(options?: {
  dataRoot?: string;
  sourceDir?: string;
}): SystemSkillsMaterializationResult | undefined {
  const sourceDir = resolveSystemSkillsSourceDir(options?.sourceDir);
  if (!sourceDir) return undefined;

  const { digest: versionDigest, relFiles } = computeSystemSkillsDigest(sourceDir);
  if (relFiles.length === 0) return undefined;

  // When no dataRoot is provided (e.g. lightweight in-memory tests), read directly from sourceDir.
  if (!options?.dataRoot) {
    return {
      versionDigest,
      activeDir: sourceDir,
      skills: loadSkillsFromDir(sourceDir, versionDigest),
    };
  }

  const baseRoot = join(options.dataRoot, 'system-skills');
  const versionsDir = join(baseRoot, '.versions');
  const targetDir = join(versionsDir, versionDigest);
  const activePointerPath = join(baseRoot, '.active');

  mkdirSync(versionsDir, { recursive: true, mode: 0o700 });

  const pointerMatches =
    existsSync(activePointerPath) &&
    readFileSync(activePointerPath, 'utf8').trim() === versionDigest &&
    existsSync(targetDir);

  if (!pointerMatches) {
    if (!existsSync(targetDir)) {
      const stagingDir = join(versionsDir, `.staging-${versionDigest}-${process.pid}-${Date.now()}`);
      try {
        mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
        for (const rel of relFiles) {
          const dest = join(stagingDir, rel);
          mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
          copyFileSync(join(sourceDir, rel), dest);
        }
        renameSync(stagingDir, targetDir);
      } catch (err) {
        rmSync(stagingDir, { recursive: true, force: true });
        if (!existsSync(targetDir)) throw err;
      }
    }
    const tmpPointer = `${activePointerPath}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmpPointer, `${versionDigest}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPointer, activePointerPath);
    pruneOldVersions(versionsDir, versionDigest, 2);
  }

  return {
    versionDigest,
    activeDir: targetDir,
    skills: loadSkillsFromDir(targetDir, versionDigest),
  };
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

/**
 * Reads a shared Markdown reference file directly from `resources/system-skills/`
 * so `app_capabilities(scope="help")` and built-in System Skills share a single source.
 */
export function readSystemSkillReference(slug: string, relPath: string, sourceDir?: string): string | undefined {
  const resolvedSource = resolveSystemSkillsSourceDir(sourceDir);
  if (!resolvedSource) return undefined;
  const cleanRel = relPath.replace(/^\/+/, '');
  if (cleanRel.includes('..')) return undefined;
  const baseDir = resolve(resolvedSource, slug);
  const full = resolve(baseDir, cleanRel);
  if (!full.startsWith(baseDir + sep)) return undefined;
  if (!existsSync(full)) return undefined;
  try {
    return readFileSync(full, 'utf8');
  } catch {
    return undefined;
  }
}
