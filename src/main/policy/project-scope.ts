import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
import { readBoundedFile } from '../platform/safe-fs';

const EDITABLE_TEXT_EXTS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.csv',
  '.tsv',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.html',
  '.htm',
  '.svg',
  '.xml',
  '.css',
  '.scss',
  '.less',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.sh',
  '.bash',
  '.zsh',
  '.mmd',
  '.mermaid',
]);

const VIEW_ONLY_EXTS = new Set([
  '.pdf',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.xlsx',
  '.xls',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.heic',
  '.mp4',
  '.mov',
  '.webm',
  '.m4v',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
]);

const COMPANION_NOTES_SUFFIX = '.notes.md';
const MAX_MANIFEST_READ_BYTES = 128 * 1024;

export function normalizeProjectRelPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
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

/**
 * Checks whether `candidatePath` lies inside any declared `immutableDirs` of `rootPath`.
 * Companion `*.notes.md` files remain writable so AI can attach notes beside read-only
 * research PDFs or source assets without mutating the original files.
 */
export function isPathInImmutableDir(
  rootPath: string,
  candidatePath: string,
  immutableDirs?: readonly string[],
): { blocked: boolean; matchedDir?: string } {
  if (!immutableDirs || immutableDirs.length === 0) return { blocked: false };
  if (isCompanionNotesPath(candidatePath)) return { blocked: false };

  let realRoot: string;
  try {
    realRoot = realpathSync(rootPath);
  } catch {
    realRoot = resolve(rootPath);
  }

  let resolvedCandidate: string;
  if (isAbsolute(candidatePath)) {
    try {
      resolvedCandidate = realpathSync(candidatePath);
    } catch {
      resolvedCandidate = resolve(candidatePath);
    }
  } else {
    resolvedCandidate = resolve(realRoot, candidatePath);
  }

  const rel = relative(realRoot, resolvedCandidate);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    return { blocked: false };
  }
  const relPosix = rel.split(sep).join('/').toLowerCase();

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
    if (kind === 'bot') {
      if (project.leadBotId === entityId || project.memberBotIds?.includes(entityId)) return project;
    } else if (kind === 'group') {
      if (project.groupChatIds?.includes(entityId)) return project;
    } else if (kind === 'flow') {
      if (project.flowIds?.includes(entityId)) return project;
    }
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
}): ProjectFileCapabilityInfo {
  const relPath = normalizeProjectRelPath(params.relPath);
  const ext = extname(relPath).toLowerCase();
  const maxEdit = params.maxEditBytes ?? (params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : 2 * 1024 * 1024);
  const immutableCheck = isPathInImmutableDir(params.rootPath, relPath, params.immutableDirs);

  let companionNotesRelPath: string | undefined;
  if (!isCompanionNotesPath(relPath) && VIEW_ONLY_EXTS.has(ext)) {
    const candidateNotes = companionNotesRelPathFor(relPath);
    if (existsSync(join(params.rootPath, candidateNotes))) {
      companionNotesRelPath = candidateNotes;
    }
  }

  if (EDITABLE_TEXT_EXTS.has(ext)) {
    const withinLimit = params.sizeBytes <= maxEdit;
    const editable = Boolean((params.canWrite ?? true) && withinLimit);
    return {
      relPath,
      tier: 'editable',
      editable,
      aiReadOnly: immutableCheck.blocked,
      ...(!withinLimit
        ? { reason: `File exceeds the ${Math.round(maxEdit / 1024)} KiB light-edit limit; opened read-only.` }
        : {}),
    };
  }

  if (VIEW_ONLY_EXTS.has(ext)) {
    return {
      relPath,
      tier: 'view_only',
      editable: false,
      aiReadOnly: immutableCheck.blocked,
      ...(companionNotesRelPath ? { companionNotesRelPath } : {}),
    };
  }

  return {
    relPath,
    tier: 'external_only',
    editable: false,
    aiReadOnly: immutableCheck.blocked,
    reason: 'This file format does not support inline preview; open it in its default application.',
  };
}
