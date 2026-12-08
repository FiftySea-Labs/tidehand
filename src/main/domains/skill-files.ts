/**
 * Bounded companion-file inspection, workspace-scoped skill discovery,
 * write-protection helpers, and safe one-way export for local Skills.
 *
 * Security invariants:
 * - Never follow symlinks escaping a skill root or bound workspace.
 * - Never expose hidden segments, `.git`, `node_modules`, or sensitive credential files.
 * - Workspace skill discovery is strictly read-only and bounded in file count and byte size.
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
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
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError } from '../../shared/host';
import { readBoundedFile, readBoundedUtf8File, within } from '../platform/safe-fs';
import { isSensitiveWorkspacePath } from '../policy/sensitive-paths';
import { ALLOWED_SKILL_COMPANION_EXTENSIONS, extractSkillMetadata, parseSkillFrontmatter } from '../skills/frontmatter';
import {
  MAX_SKILL_COMPANION_DEPTH,
  MAX_SKILL_COMPANION_LIST_FILES,
  MAX_SKILL_COMPANION_READ_BYTES,
  MAX_SKILL_MANIFEST_BYTES,
  MAX_WORKSPACE_SKILLS,
} from '../skills/limits';
import { isUnsafeSkillArchivePath, slugifySkillName } from './skill-package';

export {
  extractSkillMetadata,
  MAX_SKILL_COMPANION_DEPTH,
  MAX_SKILL_COMPANION_LIST_FILES,
  MAX_SKILL_COMPANION_READ_BYTES,
  MAX_SKILL_MANIFEST_BYTES,
  MAX_WORKSPACE_SKILLS,
};
export const WORKSPACE_SKILL_ID_PREFIX = 'ws:';
export const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_SKILL_COMPANION_WRITE_FILES = 24;
export const MAX_SKILL_COMPANION_WRITE_FILE_BYTES = 64 * 1024;
export const MAX_SKILL_COMPANION_WRITE_TOTAL_BYTES = 256 * 1024;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/u;

export interface SkillCompanionEntry {
  relPath: string;
  content: string;
}

export interface AtomicSkillFileEntry {
  relPath: string;
  content: Buffer | string;
}

/**
 * Validates untrusted companion file arrays (such as `verifiedPreview.companions`)
 * before writing them to a managed skill directory: enforces count, per-file, and
 * total byte caps, rejects path traversal / control chars / hidden / sensitive paths,
 * enforces the non-executable extension allowlist, and strictly forbids overwriting
 * `SKILL.md` (case-insensitive).
 */
export function validateCompanionEntries(companions: readonly unknown[]): SkillCompanionEntry[] {
  if (!Array.isArray(companions)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { reason: 'Companions must be an array.' });
  }
  if (companions.length > MAX_SKILL_COMPANION_WRITE_FILES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      maxFiles: MAX_SKILL_COMPANION_WRITE_FILES,
      actualFiles: companions.length,
      reason: `At most ${MAX_SKILL_COMPANION_WRITE_FILES} companion files are permitted.`,
    });
  }
  const validated: SkillCompanionEntry[] = [];
  const seenLower = new Set<string>();
  let totalBytes = 0;
  for (const rawItem of companions) {
    if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { reason: 'Invalid companion file entry.' });
    }
    const { relPath: rawRelPath, content } = rawItem as { relPath?: unknown; content?: unknown };
    if (typeof rawRelPath !== 'string' || typeof content !== 'string') {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        reason: 'Companion entry must contain string relPath and content.',
      });
    }
    if (CONTROL_CHARS_RE.test(rawRelPath) || rawRelPath.includes('\\')) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: rawRelPath,
        reason: 'Companion path contains forbidden characters.',
      });
    }
    const normalized = rawRelPath.trim().replace(/^\.\//u, '');
    if (!normalized || isAbsolute(normalized) || normalized.startsWith('/')) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: rawRelPath,
        reason: 'Companion path must be relative to the skill directory.',
      });
    }
    if (normalized.toLowerCase() === 'skill.md') {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Companion files cannot overwrite SKILL.md.',
      });
    }
    const segments = normalized.split('/');
    if (segments.length > MAX_SKILL_COMPANION_DEPTH + 1) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Companion path exceeds maximum directory depth.',
      });
    }
    for (const seg of segments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || IGNORED_DIRS.has(seg)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', {
          path: rawRelPath,
          reason: 'Path traversal and hidden segments are forbidden in companion files.',
        });
      }
    }
    if (isSensitiveWorkspacePath(normalized) || isUnsafeSkillArchivePath(normalized)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Companion file path is not allowed.',
      });
    }
    const fileName = segments[segments.length - 1]!;
    const dot = fileName.lastIndexOf('.');
    const ext = dot >= 0 ? fileName.slice(dot).toLowerCase() : '';
    if (!ALLOWED_SKILL_COMPANION_EXTENSIONS.has(ext)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: `Unsupported companion file extension "${ext || '(none)'}".`,
      });
    }
    const lowerKey = normalized.toLowerCase();
    if (seenLower.has(lowerKey)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Duplicate companion file path.',
      });
    }
    seenLower.add(lowerKey);
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_SKILL_COMPANION_WRITE_FILE_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        path: normalized,
        maxBytes: MAX_SKILL_COMPANION_WRITE_FILE_BYTES,
        actualBytes: bytes,
      });
    }
    totalBytes += bytes;
    if (totalBytes > MAX_SKILL_COMPANION_WRITE_TOTAL_BYTES) {
      throw new HostError('RESOURCE_TOO_LARGE', {
        maxBytes: MAX_SKILL_COMPANION_WRITE_TOTAL_BYTES,
        actualBytes: totalBytes,
      });
    }
    validated.push({ relPath: normalized, content });
  }
  return validated;
}

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__MACOSX',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

const WORKSPACE_SKILL_SOURCES: readonly Array<{
  sourceLabel: '.agents/skills' | '.claude/skills';
  segments: [string, string];
}>[number][] = [
  { sourceLabel: '.agents/skills', segments: ['.agents', 'skills'] },
  { sourceLabel: '.claude/skills', segments: ['.claude', 'skills'] },
];

export type SkillOrigin = 'managed' | 'linked' | 'shared_home' | 'workspace' | 'system';

export interface WorkspaceSkillEntry {
  id: string;
  slug: string;
  name: string;
  description?: string;
  path: string;
  root: string;
  origin: 'workspace';
  sourceLabel: '.agents/skills' | '.claude/skills';
  contentDigest: string;
  fileCount: number;
  updatedAt: number;
}

export interface ReadSkillCompanionResult {
  path: string;
  text: string;
  bytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

export function isWorkspaceSkillId(skillId: string): boolean {
  return typeof skillId === 'string' && skillId.startsWith(WORKSPACE_SKILL_ID_PREFIX) && skillId.length > 3;
}

export { isWorkspaceSkillConfigPath } from '../policy/skill-paths';

/**
 * Lists safe companion files inside a skill directory (excluding `SKILL.md` itself,
 * dotfiles, symlinks, `.git`, `node_modules`, and sensitive files).
 */
export function listSkillCompanionFiles(skillRoot: string): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(skillRoot);
    if (!statSync(realRoot).isDirectory()) return [];
  } catch {
    return [];
  }

  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SKILL_COMPANION_DEPTH || files.length >= MAX_SKILL_COMPANION_LIST_FILES) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= MAX_SKILL_COMPANION_LIST_FILES) break;
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dir, entry.name);
      const rel = relative(realRoot, fullPath).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) continue;
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (rel.toLowerCase() === 'skill.md') continue;
        files.push(rel);
      }
    }
  };

  walk(realRoot, 0);
  files.sort((a, b) => a.localeCompare(b));
  return files;
}

/**
 * Reads a bounded UTF-8 companion file strictly inside an approved `skillRoot`,
 * rejecting path traversal, symlinks, hidden segments, and sensitive file names.
 */
export function readBoundedSkillCompanionFile(
  skillRoot: string,
  rawRelPath: string,
  options?: { startLine?: number; endLine?: number; maxBytes?: number },
): ReadSkillCompanionResult {
  const normalized = rawRelPath.replace(/\\/g, '/').trim().replace(/^\.\//u, '');
  if (!normalized || isAbsolute(normalized) || normalized.startsWith('/') || normalized.includes('\0')) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { path: rawRelPath, reason: 'Path must be relative to skill root.' });
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || IGNORED_DIRS.has(seg)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: rawRelPath,
        reason: 'Path traversal and hidden segments are forbidden.',
      });
    }
  }
  if (isSensitiveWorkspacePath(normalized)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { path: normalized });
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(skillRoot);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }

  // Reject any symbolic link component along the path inside `skillRoot`.
  let cursor = realRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    let info;
    try {
      info = lstatSync(cursor);
    } catch {
      throw new HostError('RESOURCE_UNREADABLE', { path: normalized });
    }
    if (info.isSymbolicLink()) {
      throw new HostError('SKILL_FILE_FORBIDDEN', {
        path: normalized,
        reason: 'Symbolic links are not permitted in skill companion files.',
      });
    }
  }

  const target = resolve(realRoot, normalized);
  if (!within(realRoot, target)) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE', { path: normalized });
  }

  const maxBytes = options?.maxBytes ?? MAX_SKILL_COMPANION_READ_BYTES;
  const { text, bytes } = readBoundedUtf8File(target, realRoot, maxBytes, { includeLimitDetails: true });
  const lines = text.split(/\r?\n/u);
  const totalLines = lines.length;
  const hasSlice = options?.startLine !== undefined || options?.endLine !== undefined;
  if (!hasSlice) {
    return {
      path: normalized,
      text,
      bytes,
      totalLines,
      startLine: 1,
      endLine: totalLines,
      truncated: false,
    };
  }
  const start = Math.max(1, Math.min(totalLines, Math.floor(options?.startLine ?? 1)));
  const end = Math.max(start, Math.min(totalLines, Math.floor(options?.endLine ?? totalLines)));
  return {
    path: normalized,
    text: lines.slice(start - 1, end).join('\n'),
    bytes,
    totalLines,
    startLine: start,
    endLine: end,
    truncated: start > 1 || end < totalLines,
  };
}

interface WorkspaceCacheEntry {
  signature: string;
  skills: WorkspaceSkillEntry[];
}

const workspaceSkillCache = new Map<string, WorkspaceCacheEntry>();

export function clearWorkspaceSkillCache(): void {
  workspaceSkillCache.clear();
}

/**
 * Invalidates cached workspace skill discovery for a specific workspace path
 * (resolving symlinks when possible) or clears the entire cache when omitted.
 */
export function invalidateWorkspaceSkillCache(workspacePath?: string): void {
  if (!workspacePath) {
    workspaceSkillCache.clear();
    return;
  }
  workspaceSkillCache.delete(workspacePath);
  try {
    workspaceSkillCache.delete(realpathSync(workspacePath));
  } catch {
    // Path may no longer exist; raw key already evicted.
  }
}

const SKILL_MANIFEST_FILENAMES = ['SKILL.md', 'skill.md'] as const;

export function isSkillManifestFilename(filename: string): boolean {
  return (SKILL_MANIFEST_FILENAMES as readonly string[]).includes(filename);
}

export function findSkillManifestPath(folder: string): string | undefined {
  try {
    const entries = readdirSync(folder);
    const exact = SKILL_MANIFEST_FILENAMES.find((name) => entries.includes(name));
    if (!exact) return undefined;
    const candidate = join(folder, exact);
    return statSync(candidate).isFile() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Scans a shared home skills directory (top-level and 1-level namespaced folders)
 * for readable `SKILL.md` / `skill.md` manifests, returning resolved manifest paths
 * and folder roots bounded to `maxEntries`.
 */
export function scanSharedHomeSkillManifests(
  sharedHomeDir: string,
  maxEntries = 120,
): Array<{ manifestPath: string; root: string }> {
  const results: Array<{ manifestPath: string; root: string }> = [];
  const seen = new Set<string>();
  const recordFolder = (realFolder: string): boolean => {
    const manifestPath = findSkillManifestPath(realFolder);
    if (!manifestPath) return false;
    try {
      const realManifest = realpathSync(manifestPath);
      if (!seen.has(realManifest)) {
        seen.add(realManifest);
        results.push({ manifestPath: realManifest, root: realFolder });
      }
      return true;
    } catch {
      return false;
    }
  };
  try {
    const realBase = realpathSync(sharedHomeDir);
    if (!statSync(realBase).isDirectory()) return results;
    const children = readdirSync(realBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const child of children) {
      if (results.length >= maxEntries) break;
      if (child.name.startsWith('.') || (!child.isDirectory() && !child.isSymbolicLink())) continue;
      try {
        const realFolder = realpathSync(join(realBase, child.name));
        if (!statSync(realFolder).isDirectory()) continue;
        if (recordFolder(realFolder)) continue;
        const nested = readdirSync(realFolder, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        for (const sub of nested) {
          if (results.length >= maxEntries) break;
          if (sub.name.startsWith('.') || (!sub.isDirectory() && !sub.isSymbolicLink())) continue;
          try {
            const realSub = realpathSync(join(realFolder, sub.name));
            if (!statSync(realSub).isDirectory()) continue;
            recordFolder(realSub);
          } catch {
            // Ignore unreadable nested directories.
          }
        }
      } catch {
        // Ignore unreadable top-level directories.
      }
    }
  } catch {
    // Ignore missing or inaccessible shared home directory.
  }
  return results;
}

function directoryMtimeSignature(workspaceRoot: string): string {
  const parts: string[] = [];
  for (const src of WORKSPACE_SKILL_SOURCES) {
    const dir = join(workspaceRoot, ...src.segments);
    try {
      const st = statSync(dir);
      if (st.isDirectory()) {
        const children = readdirSync(dir).sort();
        let childSig = `${st.mtimeMs}:${children.length}`;
        for (const child of children.slice(0, 60)) {
          if (child.startsWith('.')) continue;
          const childDir = join(dir, child);
          try {
            const manifestPath = findSkillManifestPath(childDir);
            if (manifestPath) {
              const manifestStat = statSync(manifestPath);
              childSig += `|${child}:${basename(manifestPath)}:${manifestStat.mtimeMs}:${manifestStat.size}`;
            } else {
              const childStat = statSync(childDir);
              if (childStat.isDirectory()) {
                const nested = readdirSync(childDir).sort();
                childSig += `|${child}@${childStat.mtimeMs}:${nested.length}`;
                for (const sub of nested.slice(0, 60)) {
                  if (sub.startsWith('.')) continue;
                  const subManifest = findSkillManifestPath(join(childDir, sub));
                  if (!subManifest) continue;
                  const subStat = statSync(subManifest);
                  childSig += `|${child}/${sub}:${basename(subManifest)}:${subStat.mtimeMs}:${subStat.size}`;
                }
              }
            }
          } catch {
            // Skip unreadable folders.
          }
        }
        parts.push(`${src.sourceLabel}=${childSig}`);
      } else {
        parts.push(`${src.sourceLabel}=none`);
      }
    } catch {
      parts.push(`${src.sourceLabel}=none`);
    }
  }
  return parts.join(';');
}

/**
 * Read-only discovery of project-scoped skills inside `<workspace>/.agents/skills/`
 * and `<workspace>/.claude/skills/`. Enforces workspace containment (no symlink escape),
 * deduplicates by realpath and slug (preferring `.agents/skills`), and caches by mtime.
 */
export function discoverWorkspaceSkills(workspacePath: string | undefined): WorkspaceSkillEntry[] {
  if (!workspacePath || !isAbsolute(workspacePath)) return [];
  let realWorkspace: string;
  try {
    realWorkspace = realpathSync(workspacePath);
    if (!statSync(realWorkspace).isDirectory()) return [];
  } catch {
    return [];
  }

  const signature = directoryMtimeSignature(realWorkspace);
  const cached = workspaceSkillCache.get(realWorkspace);
  if (cached && cached.signature === signature) {
    return cached.skills;
  }

  const discovered: WorkspaceSkillEntry[] = [];
  const seenManifestPaths = new Set<string>();
  const seenSlugs = new Set<string>();

  for (const src of WORKSPACE_SKILL_SOURCES) {
    if (discovered.length >= MAX_WORKSPACE_SKILLS) break;
    const baseDir = join(realWorkspace, ...src.segments);
    let realBase: string;
    try {
      realBase = realpathSync(baseDir);
      if (!statSync(realBase).isDirectory()) continue;
      if (!within(realWorkspace, realBase)) continue;
    } catch {
      continue;
    }

    let children;
    try {
      children = readdirSync(realBase, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }

    const collectWorkspaceSkillFolder = (
      realFolder: string,
      manifestPath: string,
      rawSlugHint: string,
      sourceLabel: WorkspaceSkillEntry['sourceLabel'],
    ): void => {
      const realManifest = realpathSync(manifestPath);
      if (!within(realFolder, realManifest)) return;
      if (seenManifestPaths.has(realManifest)) return;

      const { text: content } = readBoundedUtf8File(realManifest, realFolder, MAX_SKILL_MANIFEST_BYTES, {
        includeLimitDetails: true,
      });
      if (!content.trim()) return;
      const meta = extractSkillMetadata(content, realFolder);
      const slug = slugifySkillName(rawSlugHint || meta.name);
      if (seenSlugs.has(slug)) return;

      seenManifestPaths.add(realManifest);
      seenSlugs.add(slug);

      const idHash = createHash('sha256').update(realManifest).digest('hex').slice(0, 12);
      const contentDigest = createHash('sha256').update(content).digest('hex');
      const manifestStat = statSync(realManifest);
      const companionFiles = listSkillCompanionFiles(realFolder);

      discovered.push({
        id: `${WORKSPACE_SKILL_ID_PREFIX}${idHash}`,
        slug,
        name: meta.name,
        ...(meta.description ? { description: meta.description } : {}),
        path: realManifest,
        root: realFolder,
        origin: 'workspace',
        sourceLabel,
        contentDigest,
        fileCount: companionFiles.length + 1,
        updatedAt: Math.round(manifestStat.mtimeMs),
      });
    };

    for (const child of children) {
      if (discovered.length >= MAX_WORKSPACE_SKILLS) break;
      if (child.name.startsWith('.')) continue;
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      const folder = join(realBase, child.name);
      try {
        const realFolder = realpathSync(folder);
        if (!statSync(realFolder).isDirectory()) continue;
        // Never allow workspace skill symlinks to escape the bound workspace.
        if (!within(realWorkspace, realFolder)) continue;
        const manifestPath = findSkillManifestPath(realFolder);
        if (manifestPath) {
          collectWorkspaceSkillFolder(realFolder, manifestPath, child.name, src.sourceLabel);
          continue;
        }
        // Support 1-level namespaced subdirectories (<skills>/<namespace>/<skill>/SKILL.md or skill.md)
        // when the top-level directory itself does not contain a skill manifest.
        const nestedChildren = readdirSync(realFolder, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const nested of nestedChildren) {
          if (discovered.length >= MAX_WORKSPACE_SKILLS) break;
          if (nested.name.startsWith('.')) continue;
          if (!nested.isDirectory() && !nested.isSymbolicLink()) continue;
          try {
            const realNested = realpathSync(join(realFolder, nested.name));
            if (!statSync(realNested).isDirectory()) continue;
            if (!within(realWorkspace, realNested)) continue;
            const nestedManifest = findSkillManifestPath(realNested);
            if (!nestedManifest) continue;
            collectWorkspaceSkillFolder(realNested, nestedManifest, `${child.name}-${nested.name}`, src.sourceLabel);
          } catch {
            // Ignore unreadable or non-conforming nested folders.
          }
        }
      } catch {
        // Ignore unreadable or non-conforming folders.
      }
    }
  }

  discovered.sort((a, b) => a.name.localeCompare(b.name));
  workspaceSkillCache.set(realWorkspace, { signature, skills: discovered });
  if (workspaceSkillCache.size > 64) {
    const oldestKey = workspaceSkillCache.keys().next().value;
    if (oldestKey) workspaceSkillCache.delete(oldestKey);
  }
  return discovered;
}

export function defaultSharedHomeSkillsDir(homeDir = homedir()): string {
  return join(homeDir, '.agents', 'skills');
}

/**
 * Safely copies a skill folder one-way into `<sharedHomeDir>/<slug>/`
 * (default `~/.agents/skills/<slug>/`) so external CLIs can reuse it on demand.
 * Never follows symlinks and rejects unsafe or sensitive files.
 */
export function exportSkillDirectoryToSharedHome(params: {
  sourceRoot: string;
  slug: string;
  sharedHomeDir?: string;
  overwrite?: boolean;
}): { targetDir: string; manifestPath: string; fileCount: number; slug: string } {
  const safeSlug = slugifySkillName(params.slug);
  const sharedBase = params.sharedHomeDir ?? defaultSharedHomeSkillsDir();
  mkdirSync(sharedBase, { recursive: true, mode: 0o700 });
  const realSharedBase = realpathSync(sharedBase);
  const targetDir = resolve(realSharedBase, safeSlug);
  if (!within(realSharedBase, targetDir) || targetDir === realSharedBase) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: safeSlug });
  }

  let realSourceRoot: string;
  try {
    realSourceRoot = realpathSync(params.sourceRoot);
    if (!statSync(realSourceRoot).isDirectory()) throw new HostError('RESOURCE_UNREADABLE');
  } catch (err) {
    if (err instanceof HostError) throw err;
    throw new HostError('RESOURCE_UNREADABLE');
  }

  // Detect existing directory, file, or dangling symlink via lstatSync so broken symlinks never slip through.
  let targetEntryExists = false;
  try {
    lstatSync(targetDir);
    targetEntryExists = true;
  } catch {
    targetEntryExists = false;
  }

  // Prevent exporting a directory onto itself.
  if (targetEntryExists) {
    try {
      if (realpathSync(targetDir) === realSourceRoot) {
        return {
          targetDir,
          manifestPath: join(targetDir, 'SKILL.md'),
          fileCount: listSkillCompanionFiles(realSourceRoot).length + 1,
          slug: safeSlug,
        };
      }
    } catch {
      // Dangling symlink or unreadable target: fall through to overwrite guard.
    }
    if (!params.overwrite) {
      throw new HostError('SKILL_EXPORT_EXISTS', { slug: safeSlug, targetPath: targetDir });
    }
  }

  const manifestSource = findSkillManifestPath(realSourceRoot) ?? join(realSourceRoot, 'SKILL.md');
  const { text: manifestText } = readBoundedUtf8File(manifestSource, realSourceRoot, MAX_SKILL_MANIFEST_BYTES, {
    includeLimitDetails: true,
  });
  if (!manifestText.trim()) throw new HostError('SKILL_MANIFEST_REQUIRED');

  const companionRelPaths = listSkillCompanionFiles(realSourceRoot);
  const filesToCopy: Array<{ relPath: string; bytes: Buffer; executable: boolean }> = [
    { relPath: 'SKILL.md', bytes: Buffer.from(manifestText, 'utf8'), executable: false },
  ];

  let totalBytes = Buffer.byteLength(manifestText, 'utf8');
  for (const relPath of companionRelPaths) {
    if (isUnsafeSkillArchivePath(relPath)) continue;
    const srcPath = resolve(realSourceRoot, relPath);
    if (!within(realSourceRoot, srcPath)) continue;
    const info = lstatSync(srcPath);
    if (info.isSymbolicLink() || !info.isFile()) continue;
    totalBytes += info.size;
    if (totalBytes > 10 * 1024 * 1024) {
      throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: 10 * 1024 * 1024 });
    }
    filesToCopy.push({
      relPath,
      bytes: readFileSync(srcPath),
      executable: Boolean(info.mode & 0o111),
    });
  }

  if (targetEntryExists) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const realTargetDir = realpathSync(targetDir);
  if (!within(realSharedBase, realTargetDir)) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: safeSlug });
  }

  for (const item of filesToCopy) {
    const dest = resolve(realTargetDir, item.relPath);
    if (!within(realTargetDir, dest)) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { path: item.relPath });
    }
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, item.bytes);
    if (item.executable) {
      try {
        chmodSync(dest, 0o755);
      } catch {
        // Best-effort on non-POSIX filesystems.
      }
    }
  }

  return {
    targetDir: realTargetDir,
    manifestPath: join(realTargetDir, 'SKILL.md'),
    fileCount: filesToCopy.length,
    slug: safeSlug,
  };
}

function validateManagedSkillSlug(rawSlug: string): string {
  const trimmedSlug = rawSlug.trim();
  if (
    !trimmedSlug ||
    trimmedSlug === '.' ||
    trimmedSlug === '..' ||
    trimmedSlug.includes('/') ||
    trimmedSlug.includes('\\') ||
    trimmedSlug.includes('\0') ||
    !SAFE_SLUG_PATTERN.test(trimmedSlug)
  ) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: rawSlug });
  }
  return trimmedSlug;
}

/**
 * Resolves the target directory `<dataRoot>/skills/<slug>` after strictly
 * validating the slug against `SAFE_SLUG_PATTERN` without creating the target
 * directory yet (safe to pass to `commitManagedSkillAtomically`).
 */
export function resolveManagedSkillTargetDir(dataRoot: string, rawSlug: string): string {
  const safeSlug = validateManagedSkillSlug(rawSlug);
  const skillsBase = join(dataRoot, 'skills');
  mkdirSync(skillsBase, { recursive: true, mode: 0o700 });
  const realBase = realpathSync(skillsBase);
  const targetDir = resolve(realBase, safeSlug);
  if (dirname(targetDir) !== realBase || !within(realBase, targetDir) || targetDir === realBase) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: rawSlug });
  }
  return targetDir;
}

/**
 * Atomically installs or upgrades a managed Skill directory by validating the
 * slug and all file entries up front, staging `SKILL.md` and every companion
 * into a sibling `.stage-<uuid>` directory on the same volume, and swapping
 * `existing -> .bak`, `stage -> targetDir`, then removing `.bak` (rolling back
 * automatically on any swap failure).
 */
export function commitManagedSkillAtomically(
  targetDir: string,
  files: ReadonlyArray<AtomicSkillFileEntry>,
  hooks?: {
    renameImpl?: typeof renameSync;
  },
): { targetDir: string; manifestPath: string } {
  if (
    !targetDir ||
    targetDir.includes('\0') ||
    targetDir.endsWith('/') ||
    targetDir.endsWith('\\') ||
    targetDir.split(/[\\/]/).includes('..')
  ) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: targetDir });
  }
  const slug = validateManagedSkillSlug(basename(targetDir));
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  const realParent = realpathSync(parentDir);
  const resolvedTarget = resolve(realParent, slug);
  if (dirname(resolvedTarget) !== realParent || !within(realParent, resolvedTarget) || resolvedTarget === realParent) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
  }

  let existingPresent = false;
  try {
    const existingStat = lstatSync(resolvedTarget);
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    existingPresent = true;
  } catch (err) {
    if (err instanceof HostError) throw err;
    // Target directory does not exist yet.
  }

  let manifestEntry: { relPath: 'SKILL.md'; content: Buffer | string } | undefined;
  const companionInputs: Array<{ relPath: string; content: string; rawContent: Buffer | string }> = [];
  for (const entry of files) {
    if (!entry || typeof entry.relPath !== 'string') {
      throw new HostError('SKILL_FILE_FORBIDDEN', { reason: 'Invalid skill file entry.' });
    }
    const normalizedRel = entry.relPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (normalizedRel.toLowerCase() === 'skill.md') {
      if (normalizedRel !== 'SKILL.md' || manifestEntry) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { path: entry.relPath });
      }
      const bytes =
        typeof entry.content === 'string' ? Buffer.byteLength(entry.content, 'utf8') : entry.content.byteLength;
      if (bytes === 0) {
        throw new HostError('SKILL_MANIFEST_REQUIRED');
      }
      if (bytes > MAX_SKILL_MANIFEST_BYTES) {
        throw new HostError('RESOURCE_TOO_LARGE', { maxBytes: MAX_SKILL_MANIFEST_BYTES });
      }
      manifestEntry = { relPath: 'SKILL.md', content: entry.content };
    } else {
      const asText = typeof entry.content === 'string' ? entry.content : entry.content.toString('utf8');
      companionInputs.push({ relPath: entry.relPath, content: asText, rawContent: entry.content });
    }
  }
  if (!manifestEntry) {
    throw new HostError('SKILL_MANIFEST_REQUIRED');
  }
  const validatedCompanions = validateCompanionEntries(
    companionInputs.map((item) => ({ relPath: item.relPath, content: item.content })),
  );
  const rawByPath = new Map(
    companionInputs.map((item) => [
      item.relPath.replace(/\\/g, '/').trim().replace(/^\.\//u, '').replace(/^\/+/, ''),
      item.rawContent,
    ]),
  );

  const stageDir = join(realParent, `.stage-${randomUUID()}`);
  const backupDir = join(realParent, `.bak-${randomUUID()}`);
  const doRename = hooks?.renameImpl ?? renameSync;

  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const realStageDir = realpathSync(stageDir);

  try {
    writeFileSync(join(realStageDir, 'SKILL.md'), manifestEntry.content);
    for (const comp of validatedCompanions) {
      const dest = resolve(realStageDir, comp.relPath);
      if (!within(realStageDir, dest)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { path: comp.relPath });
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const realDestParent = realpathSync(dirname(dest));
      if (!within(realStageDir, realDestParent)) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { path: comp.relPath });
      }
      const rawContent = rawByPath.get(comp.relPath) ?? comp.content;
      writeFileSync(dest, rawContent);
    }

    // Re-verify right before swap in case a symlink appeared concurrently.
    try {
      const latestStat = lstatSync(resolvedTarget);
      if (latestStat.isSymbolicLink() || !latestStat.isDirectory()) {
        throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
      }
      existingPresent = true;
    } catch (err) {
      if (err instanceof HostError) throw err;
      existingPresent = false;
    }

    let movedExisting = false;
    let movedStage = false;
    try {
      if (existingPresent) {
        doRename(resolvedTarget, backupDir);
        movedExisting = true;
      }
      doRename(stageDir, resolvedTarget);
      movedStage = true;
    } catch (swapError) {
      if (movedExisting && !movedStage) {
        try {
          renameSync(backupDir, resolvedTarget);
        } catch {
          // Best-effort restoration of backup directory after failed swap.
        }
      }
      throw swapError;
    }

    if (movedExisting) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of superseded backup directory.
      }
    }

    const finalDir = realpathSync(resolvedTarget);
    const finalManifest = realpathSync(join(finalDir, 'SKILL.md'));
    return { targetDir: finalDir, manifestPath: finalManifest };
  } catch (error) {
    try {
      rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of failed staging directory.
    }
    throw error;
  }
}

/**
 * Safely creates and validates a managed Skill target directory under
 * `<dataRoot>/skills/<slug>`, rejecting path traversal and symlink targets.
 */
export function prepareManagedSkillDir(dataRoot: string, rawSlug: string): string {
  const safeSlug = validateManagedSkillSlug(rawSlug);
  const skillsBase = join(dataRoot, 'skills');
  mkdirSync(skillsBase, { recursive: true, mode: 0o700 });
  const realBase = realpathSync(skillsBase);
  const targetDir = resolve(realBase, safeSlug);
  if (dirname(targetDir) !== realBase || !within(realBase, targetDir) || targetDir === realBase) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: rawSlug });
  }
  try {
    const existingStat = lstatSync(targetDir);
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug: rawSlug });
    }
  } catch (err) {
    if (err instanceof HostError) throw err;
    // Target directory does not exist yet.
  }
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const realTarget = realpathSync(targetDir);
  if (!within(realBase, realTarget) || realTarget === realBase) {
    throw new HostError('SKILL_FILE_FORBIDDEN', { slug: rawSlug });
  }
  return realTarget;
}

/**
 * Scans well-known local Skill directories and optional extra directories for
 * readable `SKILL.md` manifests (bounded by `MAX_SKILL_MANIFEST_BYTES`).
 */
export function discoverLocalSkills(
  extraDirs: string[],
  existingPaths: Set<string>,
  dataRoot?: string,
  homeDir = homedir(),
): Array<{ name: string; description?: string; path: string; source: string; alreadyAdded: boolean }> {
  const sources: Array<{ source: string; dir: string }> = [
    { source: '~/.agents/skills', dir: join(homeDir, '.agents', 'skills') },
    { source: '~/.claude/skills', dir: join(homeDir, '.claude', 'skills') },
    { source: '~/.codex/skills', dir: join(homeDir, '.codex', 'skills') },
    { source: '~/.cursor/skills', dir: join(homeDir, '.cursor', 'skills') },
    { source: '~/.config/opencode/skills', dir: join(homeDir, '.config', 'opencode', 'skills') },
    { source: '~/.gemini/skills', dir: join(homeDir, '.gemini', 'skills') },
    { source: '~/.dsh/skills', dir: join(homeDir, '.dsh', 'skills') },
    ...(dataRoot ? [{ source: 'TideHand installed', dir: join(dataRoot, 'skills') }] : []),
    ...extraDirs.map((dir) => ({ source: dir, dir })),
  ];
  const seenRoots = new Set<string>();
  const seenManifestPaths = new Set<string>();
  const discovered: Array<{ name: string; description?: string; path: string; source: string; alreadyAdded: boolean }> =
    [];
  const collectImportableSkill = (realFolder: string, manifestPath: string, source: string): void => {
    const content = readBoundedFile(manifestPath, realFolder, MAX_SKILL_MANIFEST_BYTES);
    if (!content.trim()) return;
    const realManifest = realpathSync(manifestPath);
    if (seenManifestPaths.has(realManifest)) return;
    seenManifestPaths.add(realManifest);
    const parsedName =
      parseSkillFrontmatter(content, { fallbackName: basename(realFolder), maxNameChars: 120 }).name ??
      basename(realFolder);
    const parsedDescription = parseSkillFrontmatter(content, { maxDescriptionChars: 160 }).description;
    discovered.push({
      name: parsedName,
      description: parsedDescription,
      path: realManifest,
      source,
      alreadyAdded: existingPaths.has(realManifest),
    });
  };
  for (const entry of sources) {
    if (!isAbsolute(entry.dir)) continue;
    let base: string;
    try {
      base = realpathSync(entry.dir);
      if (!statSync(base).isDirectory()) continue;
    } catch {
      continue;
    }
    if (seenRoots.has(base)) continue;
    seenRoots.add(base);
    let children;
    try {
      children = readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const child of children) {
      if (discovered.length >= 120) break;
      if (child.name.startsWith('.')) continue;
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      const folder = join(base, child.name);
      try {
        const realFolder = realpathSync(folder);
        if (!statSync(realFolder).isDirectory()) continue;
        const manifestPath = findSkillManifestPath(realFolder);
        if (manifestPath) {
          collectImportableSkill(realFolder, manifestPath, entry.source);
          continue;
        }
        // Support 1-level namespaced subdirectories (<dir>/<namespace>/<skill>/SKILL.md or skill.md)
        // when the top-level folder has no manifest of its own.
        const nestedChildren = readdirSync(realFolder, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const nested of nestedChildren) {
          if (discovered.length >= 120) break;
          if (nested.name.startsWith('.')) continue;
          if (!nested.isDirectory() && !nested.isSymbolicLink()) continue;
          try {
            const realNested = realpathSync(join(realFolder, nested.name));
            if (!statSync(realNested).isDirectory()) continue;
            const nestedManifest = findSkillManifestPath(realNested);
            if (!nestedManifest) continue;
            collectImportableSkill(realNested, nestedManifest, entry.source);
          } catch {
            // Ignore unreadable or non-conforming nested folders.
          }
        }
      } catch {
        // Ignore folders without a readable SKILL.md/skill.md manifest.
      }
    }
  }
  return discovered;
}
