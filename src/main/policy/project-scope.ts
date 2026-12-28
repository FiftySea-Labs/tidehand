import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_FILE_FORMAT_REGISTRY,
  DEFAULT_LARGE_TEXT_READONLY_BYTES,
  isBinaryProbeBuffer,
  NON_TEXT_FALLBACK_EXTS,
  SAFE_TEXT_PROBE_BYTES,
  type FileFormatRegistry,
} from '../../shared/file-formats';
import type { Store } from '../../shared/host';
import {
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  PROJECT_MANIFEST_FILE,
  PROJECT_METADATA_DIR,
  type ProjectEntityKind,
  type ProjectFileCapabilityInfo,
  type ProjectRecord,
  type ProjectSyncEnvFlags,
} from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { readBoundedFile, within } from '../platform/safe-fs';
import { resolveRealOrParentStrict } from './sensitive-paths';

const COMPANION_NOTES_SUFFIX = '.notes.md';
const MAX_MANIFEST_READ_BYTES = 128 * 1024;

function probeFileIsSafeUtf8Text(absPath: string, sizeBytes: number): boolean {
  let fd: number | undefined;
  try {
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    if (sizeBytes <= 0) return true;
    fd = openSync(absPath, 'r');
    const len = Math.min(sizeBytes, SAFE_TEXT_PROBE_BYTES);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, 0);
    return !isBinaryProbeBuffer(buf.subarray(0, bytesRead));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export function normalizeProjectRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * Returns true if any segment of `relPath` targets the `.tidehand` metadata directory
 * (case-insensitive to protect macOS/Windows case-insensitive filesystems).
 */
export function isProjectMetadataRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  return normalized
    .split('/')
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === PROJECT_METADATA_DIR);
}

/**
 * Collapses a linked Git worktree directory back to its main repository root using pure FS
 * `.git` file inspection (no subprocess spawn), preserving single-project identity across worktrees.
 */
export function collapseGitWorktreeRoot(realDir: string): string {
  const dotGit = join(realDir, '.git');
  if (!existsSync(dotGit)) return realDir;
  try {
    if (!statSync(dotGit).isFile()) return realDir;
    const raw = readFileSync(dotGit, 'utf8');
    const match = raw.match(/^\s*gitdir:\s*(.+?)\s*$/m);
    if (!match?.[1]) return realDir;
    const gitDirPath = resolve(realDir, match[1]);
    const normalized = gitDirPath.replace(/\\/g, '/');
    const marker = '/.git/worktrees/';
    const idx = normalized.lastIndexOf(marker);
    if (idx <= 0) return realDir;
    const mainRepoCandidate = normalized.slice(0, idx);
    if (existsSync(mainRepoCandidate) && statSync(mainRepoCandidate).isDirectory()) {
      return realpathSync(mainRepoCandidate);
    }
  } catch {
    // Fall back cleanly to the validated directory realpath when `.git` cannot be resolved.
  }
  return realDir;
}

export function isCompanionNotesPath(filePath: string): boolean {
  return basename(filePath).toLowerCase().endsWith(COMPANION_NOTES_SUFFIX);
}

export function companionNotesRelPathFor(relPath: string): string {
  const normalized = normalizeProjectRelPath(relPath);
  const ext = extname(normalized);
  const stem = ext ? normalized.slice(0, -ext.length) : normalized;
  return `${stem}${COMPANION_NOTES_SUFFIX}`;
}

function resolveProjectRelPosix(
  rootPath: string,
  candidatePath: string,
): { resolvedCandidate: string; relPosix?: string } {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootPath);
  } catch {
    realRoot = resolve(rootPath);
  }

  const candidateAbs = isAbsolute(candidatePath) ? candidatePath : resolve(realRoot, candidatePath);
  let resolvedCandidate: string;
  try {
    resolvedCandidate = resolveRealOrParentStrict(candidateAbs);
  } catch {
    resolvedCandidate = resolve(candidateAbs);
  }

  const rel = relative(realRoot, resolvedCandidate);
  if (rel === '' || rel === '.') {
    return { resolvedCandidate, relPosix: '' };
  }
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { resolvedCandidate };
  }
  return { resolvedCandidate, relPosix: rel.split(sep).join('/').toLowerCase() };
}

/**
 * Checks whether `candidatePath` lies inside any declared `immutableDirs` of `rootPath`.
 * Resolves symlinks strictly before checking companion `*.notes.md` exemptions so a symlink
 * named `foo.notes.md` pointing at a protected source file cannot bypass immutability.
 */
export function isPathInImmutableDir(
  rootPath: string,
  candidatePath: string,
  immutableDirs?: readonly string[],
): { blocked: boolean; matchedDir?: string } {
  if (!immutableDirs || immutableDirs.length === 0) return { blocked: false };

  const { resolvedCandidate, relPosix } = resolveProjectRelPosix(rootPath, candidatePath);
  if (!relPosix) return { blocked: false };
  if (isCompanionNotesPath(resolvedCandidate)) return { blocked: false };

  for (const rawDir of immutableDirs) {
    const dirPosix = normalizeProjectRelPath(rawDir).toLowerCase();
    if (!dirPosix || dirPosix === '.') continue;
    if (relPosix === dirPosix || relPosix.startsWith(`${dirPosix}/`)) {
      return { blocked: true, matchedDir: normalizeProjectRelPath(rawDir) };
    }
  }
  return { blocked: false };
}

/**
 * Checks whether `candidatePath` is an ancestor directory containing any configured `immutableDir`
 * (e.g. `04-Research` when `immutableDirs` includes `04-Research/sec`), blocking directory
 * rename/trash operations that would silently relocate or delete protected subtrees.
 */
export function doesPathContainImmutableDir(
  rootPath: string,
  candidatePath: string,
  immutableDirs?: readonly string[],
): { blocked: boolean; matchedDir?: string } {
  if (!immutableDirs || immutableDirs.length === 0) return { blocked: false };

  const { relPosix } = resolveProjectRelPosix(rootPath, candidatePath);
  if (relPosix === undefined) return { blocked: false };

  for (const rawDir of immutableDirs) {
    const dirPosix = normalizeProjectRelPath(rawDir).toLowerCase();
    if (!dirPosix || dirPosix === '.') continue;
    if (relPosix === '' || dirPosix === relPosix || dirPosix.startsWith(`${relPosix}/`)) {
      return { blocked: true, matchedDir: normalizeProjectRelPath(rawDir) };
    }
  }
  return { blocked: false };
}

function resolveProjectCandidateRelPosixList(
  rootPath: string,
  candidatePath: string,
  caseInsensitive: boolean,
): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(rootPath);
  } catch {
    realRoot = resolve(rootPath);
  }
  const absRoot = resolve(rootPath);
  const fold = (value: string) => (caseInsensitive ? value.toLowerCase() : value);

  const relCandidates = new Set<string>();
  const addIfInsideRoot = (absTarget: string) => {
    for (const root of realRoot === absRoot ? [realRoot] : [realRoot, absRoot]) {
      const rel = relative(root, absTarget);
      if (rel === '' || rel === '.') {
        relCandidates.add('');
        return;
      }
      if (!rel.startsWith('..') && !isAbsolute(rel)) {
        relCandidates.add(fold(rel.split(sep).join('/')));
        return;
      }
    }
  };

  const candidateAbs = isAbsolute(candidatePath) ? resolve(candidatePath) : resolve(realRoot, candidatePath);
  // 1. Lexical relative path (catches dangling symlinks inside excluded dirs and non-existent paths).
  addIfInsideRoot(candidateAbs);

  // 2. Strict realpath / nearest-existing-parent resolution (catches symlinks pointing into excluded dirs).
  try {
    addIfInsideRoot(resolveRealOrParentStrict(candidateAbs));
  } catch {
    // Ignore resolution errors; lexical check and symlink probe below still apply.
  }

  // 3. Explicit dangling-symlink probe on the leaf and intermediate path segments via lstat/readlink.
  let probe = candidateAbs;
  const tailSegments: string[] = [];
  for (let depth = 0; depth < 64; depth++) {
    try {
      const lst = lstatSync(probe);
      if (lst.isSymbolicLink()) {
        const linkTarget = readlinkSync(probe);
        const resolvedLinkBase = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(probe), linkTarget);
        const fullLinkTarget =
          tailSegments.length > 0 ? resolve(resolvedLinkBase, ...tailSegments.slice().reverse()) : resolvedLinkBase;
        addIfInsideRoot(fullLinkTarget);
        try {
          addIfInsideRoot(resolveRealOrParentStrict(fullLinkTarget));
        } catch {
          // Best-effort secondary resolution.
        }
      }
    } catch {
      // Non-existent intermediate segment; continue walking upward.
    }
    if (probe === realRoot || probe === absRoot) break;
    const parent = dirname(probe);
    if (parent === probe) break;
    tailSegments.push(basename(probe));
    probe = parent;
  }

  return [...relCandidates];
}

/**
 * Checks whether `candidatePath` falls inside any principal-excluded subdirectory/file of `rootPath`.
 * Symlink-safe, dangling-symlink-safe (`lstat`), case-insensitive on macOS/Windows, and strictly
 * WITHOUT any `*.notes.md` exemption.
 */
export function isPathInExcludedSubdir(
  rootPath: string,
  candidatePath: string,
  excludedSubdirs?: readonly string[],
  options?: { caseInsensitive?: boolean },
): boolean {
  if (!excludedSubdirs || excludedSubdirs.length === 0) return false;
  const caseInsensitive = options?.caseInsensitive ?? (process.platform === 'darwin' || process.platform === 'win32');
  const fold = (value: string) => (caseInsensitive ? value.toLowerCase() : value);

  const normalizedExcluded = excludedSubdirs
    .map((raw) => fold(normalizeProjectRelPath(raw)))
    .filter((entry) => entry.length > 0 && entry !== '.' && !entry.split('/').includes('..'));
  if (normalizedExcluded.length === 0) return false;

  const relCandidates = resolveProjectCandidateRelPosixList(rootPath, candidatePath, caseInsensitive);
  for (const relPosix of relCandidates) {
    if (!relPosix) continue;
    for (const dirPosix of normalizedExcluded) {
      if (relPosix === dirPosix || relPosix.startsWith(`${dirPosix}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Checks whether `candidatePath` is an ancestor directory containing (or equal to) any configured
 * `excludedSubdirs`, preventing non-owner rename/trash operations from affecting hidden subtrees.
 */
export function doesPathContainExcludedSubdir(
  rootPath: string,
  candidatePath: string,
  excludedSubdirs?: readonly string[],
  options?: { caseInsensitive?: boolean },
): boolean {
  if (!excludedSubdirs || excludedSubdirs.length === 0) return false;
  const caseInsensitive = options?.caseInsensitive ?? (process.platform === 'darwin' || process.platform === 'win32');
  const fold = (value: string) => (caseInsensitive ? value.toLowerCase() : value);

  const normalizedExcluded = excludedSubdirs
    .map((raw) => fold(normalizeProjectRelPath(raw)))
    .filter((entry) => entry.length > 0 && entry !== '.' && !entry.split('/').includes('..'));
  if (normalizedExcluded.length === 0) return false;

  const relCandidates = resolveProjectCandidateRelPosixList(rootPath, candidatePath, caseInsensitive);
  for (const relPosix of relCandidates) {
    for (const dirPosix of normalizedExcluded) {
      if (relPosix === '' || dirPosix === relPosix || dirPosix.startsWith(`${relPosix}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Lightweight, synchronous read of `immutableDirs` directly from `<rootPath>/.tidehand/project.json`.
 * Fail-open to empty array when no manifest exists so non-project workspaces incur zero overhead.
 */
export function readProjectImmutableDirsSync(rootPath?: string): string[] {
  if (!rootPath) return [];
  const manifestPath = join(rootPath, PROJECT_METADATA_DIR, PROJECT_MANIFEST_FILE);
  if (!existsSync(manifestPath)) return [];
  try {
    const raw = readBoundedFile(manifestPath, rootPath, MAX_MANIFEST_READ_BYTES);
    const parsed = JSON.parse(raw) as { immutableDirs?: unknown };
    if (!Array.isArray(parsed?.immutableDirs)) return [];
    return parsed.immutableDirs
      .filter((entry): entry is string => typeof entry === 'string')
      .map(normalizeProjectRelPath)
      .filter((entry) => entry.length > 0 && !entry.includes('..'));
  } catch {
    // Ignore malformed or unreadable manifest during fast path checks; manifest loader surfaces warnings in UI.
    return [];
  }
}

/**
 * Returns true if the given BOT, Group Chat, or Flow is bound to `project`.
 */
export function isExecutorBoundToProject(
  project: Pick<ProjectRecord, 'leadBotId' | 'memberBotIds' | 'groupChatIds' | 'flowIds'>,
  kind: ProjectEntityKind,
  entityId: string,
): boolean {
  if (!entityId) return false;
  if (kind === 'bot') {
    return project.leadBotId === entityId || Boolean(project.memberBotIds?.includes(entityId));
  }
  if (kind === 'group') {
    return Boolean(project.groupChatIds?.includes(entityId));
  }
  if (kind === 'flow') {
    return Boolean(project.flowIds?.includes(entityId));
  }
  return false;
}

/**
 * Returns all active (non-archived) projects bound to a BOT, Group Chat, or Flow,
 * sorted deterministically by most recent activity then project name.
 */
export function findAllProjectsForExecutor(
  store: Store,
  kind: ProjectEntityKind,
  entityId: string,
  options?: { excludePrivacyIsolated?: boolean },
): ProjectRecord[] {
  if (!entityId) return [];
  const excludePrivacyIsolated = options?.excludePrivacyIsolated === true;
  return store
    .list<ProjectRecord>(STORE_TABLES.projects)
    .filter(
      (project) =>
        !project.archived &&
        (!excludePrivacyIsolated || project.privacyIsolated !== true) &&
        isExecutorBoundToProject(project, kind, entityId),
    )
    .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name));
}

/**
 * Finds the active project associated with a BOT, Group Chat, or Flow.
 */
export function findProjectForExecutor(
  store: Store,
  kind: ProjectEntityKind,
  entityId: string,
): ProjectRecord | undefined {
  if (!entityId) return undefined;
  const rows = store.list<ProjectRecord>(STORE_TABLES.projects);
  for (const project of rows) {
    if (project.archived) continue;
    if (isExecutorBoundToProject(project, kind, entityId)) return project;
  }
  return undefined;
}

/**
 * Detects whether a local folder sits inside a cloud-synced drive, Obsidian vault, or Git repo
 * so the UI can surface clear sync guidance while keeping live SQLite strictly in host `dataRoot`.
 */
export function detectProjectSyncEnvironment(rootPath: string): ProjectSyncEnvFlags {
  const flags: ProjectSyncEnvFlags = {};
  const normalized = rootPath.replace(/\\/g, '/');
  const home = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  const lower = normalized.toLowerCase();

  if (
    lower.includes('/library/mobile documents/') ||
    lower.startsWith(`${home.toLowerCase()}/library/mobile documents`)
  ) {
    flags.isCloudSynced = 'icloud';
  } else if (lower.includes('/dropbox/') || lower.endsWith('/dropbox')) {
    flags.isCloudSynced = 'dropbox';
  } else if (lower.includes('/onedrive') || lower.includes('/cloudstorage/onedrive')) {
    flags.isCloudSynced = 'onedrive';
  }

  if (existsSync(join(rootPath, '.obsidian'))) {
    flags.isObsidianVault = true;
  }
  if (existsSync(join(rootPath, '.git'))) {
    flags.isGitRepo = true;
  }
  return flags;
}

/**
 * Classifies a project file into TideHand's 4-tier presentation & editability model:
 * - L1 `editable`: MD, CSV/TSV, plain text, code, JSON/YAML, HTML/SVG (within size cap)
 * - L2 `view_only`: PDF, Office docs, images, audio/video
 * - L3 `aiReadOnly`: orthogonal flag when inside `immutableDirs` (human can still edit/open)
 * - L4 `external_only`: archives and binary assets unsupported for inline preview
 */
export function classifyProjectFileCapability(params: {
  rootPath: string;
  relPath: string;
  sizeBytes: number;
  immutableDirs?: readonly string[];
  isRemote?: boolean;
  canWrite?: boolean;
  maxEditBytes?: number;
  registry?: FileFormatRegistry;
  probeTextFallback?: boolean;
}): ProjectFileCapabilityInfo {
  const relPath = normalizeProjectRelPath(params.relPath);
  const ext = extname(relPath).toLowerCase();
  const registry = params.registry ?? DEFAULT_FILE_FORMAT_REGISTRY;
  const descriptor = registry.resolve(ext);
  const baseMaxEdit = params.maxEditBytes ?? (params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : 2 * 1024 * 1024);
  const immutableCheck = isPathInImmutableDir(params.rootPath, relPath, params.immutableDirs);

  const isViewOnly = Boolean(
    descriptor && (descriptor.viewerPluginId || (!descriptor.editable && descriptor.strategy !== 'external_only')),
  );
  let companionNotesRelPath: string | undefined;
  if (!isCompanionNotesPath(relPath) && isViewOnly) {
    const candidateNotes = companionNotesRelPathFor(relPath);
    if (existsSync(join(params.rootPath, candidateNotes))) {
      companionNotesRelPath = candidateNotes;
    }
  }

  // Registered Viewer Plugins take precedence over raw text or external fallback.
  if (descriptor?.viewerPluginId) {
    return {
      relPath,
      tier: 'view_only',
      editable: false,
      aiReadOnly: immutableCheck.blocked,
      viewerPluginId: descriptor.viewerPluginId,
      ...(companionNotesRelPath ? { companionNotesRelPath } : {}),
    };
  }

  if (descriptor?.editable) {
    const effectiveMaxEdit =
      descriptor.maxEditBytes !== undefined ? Math.min(baseMaxEdit, descriptor.maxEditBytes) : baseMaxEdit;
    const withinLimit = params.sizeBytes <= effectiveMaxEdit;
    const editable = Boolean((params.canWrite ?? true) && withinLimit);
    return {
      relPath,
      tier: 'editable',
      editable,
      aiReadOnly: immutableCheck.blocked,
      ...(!withinLimit
        ? { reason: `File exceeds the ${Math.round(effectiveMaxEdit / 1024)} KiB light-edit limit; opened read-only.` }
        : {}),
    };
  }

  if (isViewOnly) {
    return {
      relPath,
      tier: 'view_only',
      editable: false,
      aiReadOnly: immutableCheck.blocked,
      ...(companionNotesRelPath ? { companionNotesRelPath } : {}),
    };
  }

  // Safe UTF-8 text-fallback probe for unregistered engineering/domain text extensions
  // (e.g. custom DSLs, logs, config formats) while excluding known binary/archive/executable extensions.
  if (params.probeTextFallback !== false && !NON_TEXT_FALLBACK_EXTS.has(ext) && params.sizeBytes <= baseMaxEdit) {
    const absCandidate = join(params.rootPath, relPath);
    if (existsSync(absCandidate) && probeFileIsSafeUtf8Text(absCandidate, params.sizeBytes)) {
      const fallbackEditCap = Math.min(baseMaxEdit, DEFAULT_LARGE_TEXT_READONLY_BYTES);
      const withinLimit = params.sizeBytes <= fallbackEditCap;
      return {
        relPath,
        tier: 'editable',
        editable: Boolean((params.canWrite ?? true) && withinLimit),
        aiReadOnly: immutableCheck.blocked,
        detectedByTextFallback: true,
        ...(!withinLimit
          ? {
              reason: `File exceeds the ${Math.round(fallbackEditCap / 1024)} KiB light-edit limit; opened read-only.`,
            }
          : {}),
      };
    }
  }

  return {
    relPath,
    tier: 'external_only',
    editable: false,
    aiReadOnly: immutableCheck.blocked,
    reason: 'This file format does not support inline preview; open it in its default application.',
  };
}

/**
 * Builds a single-source-of-truth project-scope path exclusion predicate shared by
 * both `domains/workspace-files-scope.ts` and `remote/project-link-rewrite.ts`:
 * blocks `.tidehand/` metadata for all callers and blocks unauthorized projects or
 * caller `excludedSubdirs` for non-owners.
 */
export function buildProjectScopeGuardPredicate(params: {
  store: Store;
  isProjectReadable: (projectId: string) => boolean;
  getProjectExcludedSubdirs: (projectId: string) => readonly string[];
}): ((candidatePath: string) => boolean) | undefined {
  if (typeof params.store.list !== 'function') return undefined;
  const activeProjects = params.store
    .list<ProjectRecord>(STORE_TABLES.projects)
    .filter((p) => !p.archived && Boolean(p.rootPath));
  if (activeProjects.length === 0) return undefined;

  const projectEntries = activeProjects.map((project) => {
    let realRoot = project.rootPath;
    try {
      realRoot = realpathSync(project.rootPath);
    } catch {
      // Keep raw root if temporarily unreachable.
    }
    const readable = params.isProjectReadable(project.id);
    const excludedSubdirs = readable ? params.getProjectExcludedSubdirs(project.id) : [];
    return { realRoot, rawRoot: project.rootPath, readable, excludedSubdirs };
  });

  return (candidatePath: string) => {
    let resolved = candidatePath;
    try {
      resolved = realpathSync(candidatePath);
    } catch {
      // Keep lexical path when probing non-existent targets.
    }
    for (const entry of projectEntries) {
      if (!within(entry.realRoot, resolved) && !within(entry.realRoot, candidatePath)) continue;
      if (!entry.readable) return true;
      const rel = relative(entry.realRoot, resolved).split(sep).join('/');
      if (rel && isProjectMetadataRelPath(rel)) return true;
      if (
        entry.excludedSubdirs.length > 0 &&
        (isPathInExcludedSubdir(entry.rawRoot, candidatePath, entry.excludedSubdirs) ||
          isPathInExcludedSubdir(entry.realRoot, resolved, entry.excludedSubdirs))
      ) {
        return true;
      }
    }
    return false;
  };
}
