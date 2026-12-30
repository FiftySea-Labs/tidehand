import type { PrepareWrite } from './project-receipts';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_BINARY_STREAM_BYTES,
  MAX_PROJECT_PINNED_FILES,
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  PROJECT_METADATA_DIR,
  type ProjectFileEntry,
  type ProjectFileFilterKind,
  type ProjectFileSortMode,
  type ProjectFileReadResult,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  classifyProjectFileCapability,
  companionNotesRelPathFor,
  doesPathContainExcludedSubdir,
  doesPathContainImmutableDir,
  isCompanionNotesPath,
  isPathInExcludedSubdir,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { parseDelimitedPreview } from './csv-preview';
import { captureProjectFileSnapshot, type ProjectFileHistorySource } from './file-history';
import { applyFrontmatterPatch, parseMarkdownFrontmatter, resolveDirectoryPropertySchema } from './frontmatter';
import { createProjectFileFromTemplate } from './document-templates';
import {
  readProjectManifest,
  sha256Utf8,
  validateInboxDirInput,
  writeFileAtomicChecked,
  writeProjectManifest,
} from './manifest';
import { getOrExtractFileSidecar } from './sidecar-extractors';

export { parseDelimitedPreview } from './csv-preview';
export { parseMarkdownFrontmatter } from './frontmatter';

const IGNORED_DIR_ENTRIES = new Set([
  PROJECT_METADATA_DIR,
  '.git',
  '.obsidian',
  '.DS_Store',
  'Thumbs.db',
  'node_modules',
  'dist',
  '.next',
  '.turbo',
]);

const MAX_DIR_ENTRIES = 500;
const MAX_LOCAL_READ_BYTES = 2 * 1024 * 1024;
export const MAX_PROJECT_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_IMAGE_DATA_URL_BYTES = 6 * 1024 * 1024;
const MAX_FRONTMATTER_SNIFF_BYTES = 16 * 1024;

const IMAGE_MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

const MEDIA_EXTS = new Set([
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

const SHEET_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.xls']);

function isWithinRoot(realRoot: string, candidate: string): boolean {
  const rel = relative(realRoot, candidate);
  return rel === '' || (!isAbsolute(rel) && !rel.startsWith('..') && !rel.startsWith(`..${sep}`));
}

function hasBlockedInternalSegment(relPath: string): boolean {
  return relPath
    .split('/')
    .filter(Boolean)
    .some((seg) => {
      const lower = seg.toLowerCase();
      return lower === PROJECT_METADATA_DIR || lower === '.git' || lower === '.obsidian';
    });
}

function isDanglingSymlink(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Resolves a project-relative path strictly inside `project.rootPath`, defending against
 * path traversal, case-insensitive `.tidehand` / `.git` bypasses, symlink & dangling-symlink
 * escapes, and sensitive credential/workspace paths.
 */
export function resolveSafeProjectPath(
  rootPath: string,
  rawRelPath: string,
  options: { allowEmpty?: boolean; mustExist?: boolean; allowMetadataDir?: boolean } = {},
): { realRoot: string; relPath: string; absPath: string } {
  const realRoot = realpathSync(rootPath);
  const relPath = normalizeProjectRelPath(rawRelPath);
  if (!relPath) {
    if (options.allowEmpty) {
      return { realRoot, relPath: '', absPath: realRoot };
    }
    throw new HostError('INVALID_FIELD', { field: 'relPath' });
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new HostError('INVALID_FIELD', { field: 'relPath' });
  }
  if (!options.allowMetadataDir && hasBlockedInternalSegment(relPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
  }

  const candidate = resolve(realRoot, relPath);
  if (!isWithinRoot(realRoot, candidate)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
  }

  let checkPath = candidate;
  if (existsSync(candidate)) {
    checkPath = realpathSync(candidate);
    if (!isWithinRoot(realRoot, checkPath)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
    }
  } else {
    // Reject dangling symlinks at the target or any intermediate non-existent segment.
    let probe = candidate;
    while (!existsSync(probe) && probe !== dirname(probe)) {
      if (isDanglingSymlink(probe)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
      }
      probe = dirname(probe);
    }
    if (options.mustExist) {
      throw new HostError('FILE_NOT_FOUND', { relPath });
    }
    if (existsSync(probe)) {
      const realProbe = realpathSync(probe);
      if (!isWithinRoot(realRoot, realProbe)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
      }
      const tail = relative(probe, candidate);
      checkPath = tail ? resolve(realProbe, tail) : realProbe;
      if (!isWithinRoot(realRoot, checkPath)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
      }
    }
  }

  const realRelPath = relative(realRoot, checkPath).split(sep).join('/');
  if (
    !options.allowMetadataDir &&
    (hasBlockedInternalSegment(realRelPath) ||
      isSensitiveWorkspacePath(realRelPath) ||
      isSensitiveWorkspacePath(relPath))
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
  }
  if (isSensitiveCredentialPath(checkPath) || isZeroFloorProtectedPath(checkPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath });
  }

  return { realRoot, relPath: realRelPath || relPath, absPath: checkPath };
}

function extractMarkdownTitle(content: string, fallbackName: string): string {
  const fm = parseMarkdownFrontmatter(content);
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  const headingMatch = content.match(/^#\s+(.+)$/m);
  if (headingMatch?.[1]) return headingMatch[1].trim();
  return fallbackName.replace(/\.md$/i, '');
}

function matchesFilter(ext: string, filter: ProjectFileFilterKind): boolean {
  if (filter === 'all') return true;
  if (filter === 'md') return ext === '.md' || ext === '.markdown' || ext === '.txt';
  if (filter === 'pdf') return ext === '.pdf';
  if (filter === 'media') return MEDIA_EXTS.has(ext);
  if (filter === 'sheet') return SHEET_EXTS.has(ext);
  return true;
}

function countVisibleChildren(realRoot: string, dirPath: string, excludedSubdirs?: readonly string[]): number {
  try {
    let count = 0;
    for (const name of readdirSync(dirPath)) {
      if (IGNORED_DIR_ENTRIES.has(name) || name.startsWith('.')) continue;
      if (excludedSubdirs && excludedSubdirs.length > 0) {
        const childAbs = join(dirPath, name);
        if (isPathInExcludedSubdir(realRoot, childAbs, excludedSubdirs)) continue;
      }
      count += 1;
    }
    return count;
  } catch {
    return 0;
  }
}

export function listProjectDir(
  project: ProjectRecord,
  options: {
    relDir?: string;
    filter?: ProjectFileFilterKind;
    sort?: ProjectFileSortMode;
    isRemote?: boolean;
    canWrite?: boolean;
    includeFrontmatter?: boolean;
    excludedSubdirs?: readonly string[];
  } = {},
): {
  relDir: string;
  entries: ProjectFileEntry[];
  pinnedEntries: ProjectFileEntry[];
  aiReadOnlyDir: boolean;
  truncated: boolean;
} {
  const excludedSubdirs = options.excludedSubdirs;
  if (
    options.relDir &&
    excludedSubdirs &&
    excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, options.relDir, excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(options.relDir) });
  }
  const {
    realRoot,
    relPath: relDir,
    absPath,
  } = resolveSafeProjectPath(project.rootPath, options.relDir ?? '', {
    allowEmpty: true,
    mustExist: true,
  });
  if (relDir && isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: relDir });
  }
  const dirStat = statSync(absPath);
  if (!dirStat.isDirectory()) {
    throw new HostError('INVALID_DIRECTORY', { relDir });
  }

  const manifest = readProjectManifest(project.rootPath);
  const immutableDirs = manifest.data?.immutableDirs ?? readProjectImmutableDirsSync(project.rootPath);
  const pinnedSet = new Set((manifest.data?.pinnedFiles ?? []).map(normalizeProjectRelPath));
  const filter = options.filter ?? 'all';
  const sort = options.sort ?? 'name';

  const dirents = readdirSync(absPath, { withFileTypes: true });
  const nameSet = new Set(dirents.map((d) => d.name));

  // Build lookup of companion notes whose parent file exists in the same folder so we fold them cleanly.
  const foldedCompanionNames = new Set<string>();
  for (const d of dirents) {
    if (!d.isFile()) continue;
    if (isCompanionNotesPath(d.name)) continue;
    const ext = extname(d.name);
    const stem = ext ? d.name.slice(0, -ext.length) : d.name;
    const companion = `${stem}.notes.md`;
    if (nameSet.has(companion)) {
      foldedCompanionNames.add(companion);
    }
  }

  const entries: ProjectFileEntry[] = [];
  let truncated = false;

  for (const dirent of dirents) {
    const name = dirent.name;
    if (IGNORED_DIR_ENTRIES.has(name) || name.startsWith('.')) continue;
    if (foldedCompanionNames.has(name)) continue;

    const childAbs = join(absPath, name);
    if (isPathInExcludedSubdir(realRoot, childAbs, excludedSubdirs)) continue;
    let realChild: string;
    let st: ReturnType<typeof statSync>;
    try {
      realChild = realpathSync(childAbs);
      if (!isWithinRoot(realRoot, realChild)) continue;
      if (isPathInExcludedSubdir(realRoot, realChild, excludedSubdirs)) continue;
      const realChildRel = relative(realRoot, realChild).split(sep).join('/');
      if (hasBlockedInternalSegment(realChildRel) || isSensitiveWorkspacePath(realChildRel)) continue;
      if (isSensitiveCredentialPath(realChild) || isZeroFloorProtectedPath(realChild)) continue;
      st = statSync(realChild);
    } catch {
      continue;
    }

    const childRel = relDir ? `${relDir}/${name}` : name;
    if (st.isDirectory()) {
      const imm = isPathInImmutableDir(realRoot, realChild, immutableDirs);
      entries.push({
        name,
        relPath: childRel,
        kind: 'dir',
        ext: '',
        size: 0,
        mtimeMs: st.mtimeMs,
        tier: 'view_only',
        editable: false,
        aiReadOnly: imm.blocked,
        childCount: countVisibleChildren(realRoot, childAbs, excludedSubdirs),
      });
    } else if (st.isFile()) {
      const ext = extname(name).toLowerCase();
      if (!matchesFilter(ext, filter)) continue;

      const cap = classifyProjectFileCapability({
        rootPath: realRoot,
        relPath: childRel,
        sizeBytes: st.size,
        immutableDirs,
        isRemote: options.isRemote,
        canWrite: options.canWrite,
      });

      const companionRel = companionNotesRelPathFor(childRel);
      const companionAbs = join(realRoot, companionRel);
      const hasCompanionNotes =
        !isCompanionNotesPath(name) &&
        existsSync(companionAbs) &&
        !isPathInExcludedSubdir(realRoot, companionAbs, excludedSubdirs);

      let frontmatter: Record<string, string | string[] | number | boolean> | undefined;
      let title: string | undefined;
      let sha256: string | undefined;
      if (options.includeFrontmatter && (ext === '.md' || ext === '.markdown') && st.size <= 512 * 1024) {
        try {
          const fullText = readFileSync(childAbs, 'utf8');
          sha256 = sha256Utf8(fullText);
          const head = fullText.slice(0, MAX_FRONTMATTER_SNIFF_BYTES);
          frontmatter = parseMarkdownFrontmatter(head);
          title = extractMarkdownTitle(head, name);
        } catch {
          // Best-effort frontmatter extraction.
        }
      }

      entries.push({
        name,
        relPath: childRel,
        kind: 'file',
        ext,
        size: st.size,
        mtimeMs: st.mtimeMs,
        tier: cap.tier,
        editable: cap.editable,
        aiReadOnly: cap.aiReadOnly,
        pinned: pinnedSet.has(childRel),
        ...(hasCompanionNotes ? { hasCompanionNotes: true, companionNotesRelPath: companionRel } : {}),
        ...(sha256 ? { sha256 } : {}),
        ...(frontmatter ? { frontmatter } : {}),
        ...(title ? { title } : {}),
      });
    }

    if (entries.length >= MAX_DIR_ENTRIES) {
      truncated = true;
      break;
    }
  }

  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    if (sort === 'recent') {
      return b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name);
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });

  // Resolve pinned files at root level so the sidebar can render the top Pinned section cleanly.
  const pinnedEntries: ProjectFileEntry[] = [];
  if (!relDir && pinnedSet.size > 0) {
    for (const pinnedRel of pinnedSet) {
      try {
        if (isPathInExcludedSubdir(realRoot, pinnedRel, excludedSubdirs)) continue;
        const resolved = resolveSafeProjectPath(project.rootPath, pinnedRel, { mustExist: true });
        if (isPathInExcludedSubdir(realRoot, resolved.absPath, excludedSubdirs)) continue;
        const st = statSync(resolved.absPath);
        if (!st.isFile()) continue;
        const name = basename(resolved.relPath);
        const ext = extname(name).toLowerCase();
        const cap = classifyProjectFileCapability({
          rootPath: realRoot,
          relPath: resolved.relPath,
          sizeBytes: st.size,
          immutableDirs,
          isRemote: options.isRemote,
          canWrite: options.canWrite,
        });
        const companionRel = companionNotesRelPathFor(resolved.relPath);
        const companionAbs = join(realRoot, companionRel);
        const hasCompanionNotes =
          !isCompanionNotesPath(name) &&
          existsSync(companionAbs) &&
          !isPathInExcludedSubdir(realRoot, companionAbs, excludedSubdirs);
        pinnedEntries.push({
          name,
          relPath: resolved.relPath,
          kind: 'file',
          ext,
          size: st.size,
          mtimeMs: st.mtimeMs,
          tier: cap.tier,
          editable: cap.editable,
          aiReadOnly: cap.aiReadOnly,
          pinned: true,
          ...(hasCompanionNotes ? { hasCompanionNotes: true, companionNotesRelPath: companionRel } : {}),
        });
      } catch {
        // Ignore stale pinned paths that were moved or deleted externally.
      }
    }
  }

  const aiReadOnlyDir = relDir ? isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked : false;
  return { relDir, entries, pinnedEntries, aiReadOnlyDir, truncated };
}

const binarySha256Cache = new Map<string, { mtimeMs: number; size: number; sha256: string }>();
const MAX_BINARY_SHA_CACHE_ENTRIES = 512;
const MAX_XLSX_SHA_BYTES = 25 * 1024 * 1024;

function computeCachedBinarySha256(absPath: string, mtimeMs: number, size: number): string | undefined {
  const cached = binarySha256Cache.get(absPath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
    binarySha256Cache.delete(absPath);
    binarySha256Cache.set(absPath, cached);
    return cached.sha256;
  }
  try {
    const sha256 = createHash('sha256').update(readFileSync(absPath)).digest('hex');
    binarySha256Cache.set(absPath, { mtimeMs, size, sha256 });
    while (binarySha256Cache.size > MAX_BINARY_SHA_CACHE_ENTRIES) {
      const oldest = binarySha256Cache.keys().next().value;
      if (!oldest) break;
      binarySha256Cache.delete(oldest);
    }
    return sha256;
  } catch {
    return undefined;
  }
}

export function readProjectFile(
  project: ProjectRecord,
  rawRelPath: string,
  options: { isRemote?: boolean; canWrite?: boolean; excludedSubdirs?: readonly string[]; dataRoot?: string } = {},
): ProjectFileReadResult {
  if (
    options.excludedSubdirs &&
    options.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, rawRelPath, options.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, options.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new HostError('INVALID_FIELD', { field: 'relPath', reason: 'Path is not a file.' });
  }
  const name = basename(relPath);
  const ext = extname(name).toLowerCase();
  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const capability = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: st.size,
    immutableDirs,
    isRemote: options.isRemote,
    canWrite: options.canWrite,
  });

  if (capability.tier === 'editable') {
    const maxBytes = options.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_READ_BYTES;
    const rawBuf = readFileSync(absPath);
    const truncated = rawBuf.byteLength > maxBytes;
    const content = (truncated ? rawBuf.subarray(0, maxBytes) : rawBuf).toString('utf8');
    const sha256 = sha256Utf8(rawBuf.toString('utf8'));
    const frontmatter = ext === '.md' || ext === '.markdown' ? parseMarkdownFrontmatter(content) : undefined;
    const csvPreview =
      ext === '.csv' || ext === '.tsv' ? parseDelimitedPreview(content, ext === '.tsv' ? '\t' : ',') : undefined;
    const sidecar = options.dataRoot
      ? getOrExtractFileSidecar({
          dataRoot: options.dataRoot,
          projectId: project.id,
          filePath: absPath,
        })
      : undefined;
    return {
      relPath,
      name,
      ext,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256,
      content,
      ...(truncated ? { truncated: true } : {}),
      ...(frontmatter ? { frontmatter } : {}),
      ...(csvPreview ? { csvPreview } : {}),
      ...(sidecar?.summaryMarkdown ? { sidecarSummary: sidecar.summaryMarkdown } : {}),
      capability,
    };
  }

  const imageMime = IMAGE_MIME_MAP[ext];
  if (imageMime && st.size <= MAX_IMAGE_DATA_URL_BYTES) {
    const buf = readFileSync(absPath);
    return {
      relPath,
      name,
      ext,
      size: st.size,
      mtimeMs: st.mtimeMs,
      binary: true,
      mimeType: imageMime,
      dataUrl: `data:${imageMime};base64,${buf.toString('base64')}`,
      capability,
    };
  }

  const sidecar = options.dataRoot
    ? getOrExtractFileSidecar({
        dataRoot: options.dataRoot,
        projectId: project.id,
        filePath: absPath,
      })
    : undefined;

  const binarySha256 =
    (ext === '.pdf' && st.size <= MAX_PROJECT_BINARY_STREAM_BYTES) || (ext === '.xlsx' && st.size <= MAX_XLSX_SHA_BYTES)
      ? computeCachedBinarySha256(absPath, st.mtimeMs, st.size)
      : undefined;

  return {
    relPath,
    name,
    ext,
    size: st.size,
    mtimeMs: st.mtimeMs,
    binary: true,
    ...(binarySha256 ? { sha256: binarySha256 } : {}),
    ...(ext === '.pdf' ? { mimeType: 'application/pdf' } : {}),
    ...(sidecar?.summaryMarkdown ? { sidecarSummary: sidecar.summaryMarkdown } : {}),
    capability,
  };
}

export function writeProjectFile(
  project: ProjectRecord,
  params: {
    relPath: string;
    content: string;
    expectedSha256?: string;
    autoTouchFrontmatter?: boolean;
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
    historySource?: ProjectFileHistorySource;
    prepareWrite?: PrepareWrite;
    forceNewSnapshot?: boolean;
  },
): { relPath: string; sha256: string; bytes: number; mtimeMs: number; content: string } {
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath);
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  if (params.isRemote) {
    const isNewCompanionNotes = params.expectedSha256 === '' && isCompanionNotesPath(relPath) && !existsSync(absPath);
    if (!isNewCompanionNotes && (!params.expectedSha256 || !params.expectedSha256.trim())) {
      throw new HostError('INVALID_FIELD', {
        field: 'expectedSha256',
        reason: 'Remote file writes require a non-empty expectedSha256.',
      });
    }
  }
  const byteLen = Buffer.byteLength(params.content, 'utf8');
  const maxBytes = params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_READ_BYTES;
  if (byteLen > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath, bytes: byteLen, maxBytes });
  }

  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const cap = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: byteLen,
    immutableDirs,
    isRemote: params.isRemote,
    canWrite: true,
  });
  if (cap.tier !== 'editable') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, tier: cap.tier });
  }
  // Non-owner collaborators cannot mutate files inside `immutableDirs` (owner human edits remain allowed).
  if (!params.isOwner && (cap.aiReadOnly || isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked)) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', {
      relPath,
      reason: 'Files inside protected source directories cannot be modified by non-owner collaborators.',
    });
  }

  let finalContent = params.content;
  const ext = extname(relPath).toLowerCase();
  if (params.autoTouchFrontmatter && (ext === '.md' || ext === '.markdown')) {
    try {
      const manifest = readProjectManifest(realRoot).data;
      const schema = resolveDirectoryPropertySchema(manifest, relPath);
      const touchFields = (schema?.fields ?? []).filter((f) => f.autoTouchOnSave);
      if (touchFields.length > 0) {
        const today = new Date().toISOString().slice(0, 10);
        const patch: Record<string, string> = {};
        for (const f of touchFields) patch[f.key] = today;
        finalContent = applyFrontmatterPatch(finalContent, patch);
      }
    } catch {
      // Preserve user's raw edits rather than blocking save when frontmatter YAML has syntax errors.
    }
  }

  let previousContent: string | undefined;
  if (params.dataRoot && existsSync(absPath)) {
    try {
      const prevStat = statSync(absPath);
      if (prevStat.isFile() && prevStat.size <= MAX_LOCAL_READ_BYTES) {
        previousContent = readFileSync(absPath, 'utf8');
      }
    } catch {
      previousContent = undefined;
    }
  }

  params.prepareWrite?.(relPath, previousContent ?? '', finalContent);
  const result = writeFileAtomicChecked(absPath, finalContent, params.expectedSha256);
  if (previousContent !== undefined && params.dataRoot) {
    captureProjectFileSnapshot({
      dataRoot: params.dataRoot,
      project,
      relPath,
      beforeContent: previousContent,
      afterContent: finalContent,
      source: params.historySource ?? (params.isRemote ? 'mobile' : 'desktop'),
      forceNewSnapshot: params.forceNewSnapshot,
    });
  }
  const st = statSync(absPath);
  return {
    relPath,
    sha256: result.sha256,
    bytes: result.bytes,
    mtimeMs: st.mtimeMs,
    content: finalContent,
  };
}

export function createProjectEntry(
  project: ProjectRecord,
  params: {
    parentRelDir?: string;
    name: string;
    kind: 'md' | 'thesis' | 'csv' | 'folder';
    prepareWrite?: PrepareWrite;
    templateBody?: string;
    initialContent?: string;
    templateId?: string;
    templateVars?: Record<string, string>;
    onExists?: 'error' | 'open_or_append';
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
  },
): { relPath: string; kind: 'file' | 'dir'; sha256?: string; existed?: boolean } {
  const manifest = readProjectManifest(project.rootPath).data;
  if (params.kind === 'md' && params.templateId) {
    const matchedTemplate = manifest?.documentTemplates?.find((t) => t.id === params.templateId);
    if (!matchedTemplate) {
      throw new HostError('INVALID_FIELD', {
        field: 'templateId',
        reason: `Unknown document template "${params.templateId}".`,
      });
    }
    return createProjectFileFromTemplate({
      ...params,
      project,
      template: matchedTemplate,
      title: params.name,
      resolveSafePath: (root, rel, opts) => resolveSafeProjectPath(root, rel, opts),
    });
  }

  const rawName = params.name.trim();
  if (!rawName || rawName.length > 160 || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
    throw new HostError('INVALID_FIELD', { field: 'name' });
  }
  if (rawName.startsWith('.')) {
    throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Dot-prefixed entries cannot be created here.' });
  }

  let fileName = rawName;
  if (params.kind === 'md' || params.kind === 'thesis') {
    const extLower = extname(fileName).toLowerCase();
    const preserveEditableTextExt =
      params.kind === 'md' &&
      params.initialContent !== undefined &&
      Boolean(extLower) &&
      classifyProjectFileCapability({
        rootPath: project.rootPath,
        relPath: fileName,
        sizeBytes: 0,
        canWrite: true,
      }).tier === 'editable';
    if (!/\.(md|markdown)$/i.test(fileName) && !preserveEditableTextExt) {
      fileName = `${fileName}.md`;
    }
  } else if (params.kind === 'csv' && !/\.csv$/i.test(fileName)) {
    fileName = `${fileName}.csv`;
  }

  const parentClean = normalizeProjectRelPath(params.parentRelDir ?? '');
  const relPath = parentClean ? `${parentClean}/${fileName}` : fileName;
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    ((parentClean && isPathInExcludedSubdir(project.rootPath, parentClean, params.excludedSubdirs)) ||
      isPathInExcludedSubdir(project.rootPath, relPath, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const { realRoot, relPath: canonicalRelPath, absPath } = resolveSafeProjectPath(project.rootPath, relPath);
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath: canonicalRelPath });
  }

  if (existsSync(absPath)) {
    if (params.onExists === 'open_or_append' && params.kind !== 'folder') {
      const st = statSync(absPath);
      if (st.isFile()) {
        const existingSha = st.size <= MAX_LOCAL_READ_BYTES ? sha256Utf8(readFileSync(absPath, 'utf8')) : undefined;
        return {
          relPath: canonicalRelPath,
          kind: 'file',
          ...(existingSha ? { sha256: existingSha } : {}),
          existed: true,
        };
      }
    }
    throw new HostError('FILE_ALREADY_EXISTS', { relPath: canonicalRelPath });
  }

  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  if (!params.isOwner && isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: canonicalRelPath });
  }

  if (params.kind === 'folder') {
    mkdirSync(absPath, { recursive: true });
    return { relPath: canonicalRelPath, kind: 'dir' };
  }

  const title = fileName.replace(/\.(md|markdown|csv)$/i, '');
  let content = params.initialContent;
  if (content === undefined) {
    if (params.kind === 'thesis') {
      const today = new Date().toISOString().slice(0, 10);
      content = [
        '---',
        `title: ${title}`,
        'status: tracking',
        `updated: ${today}`,
        '---',
        '',
        `# ${title}`,
        '',
        '## Core Thesis',
        '',
        '- ',
        '',
        '## Key Risks',
        '',
        '- ',
        '',
      ].join('\n');
    } else if (params.kind === 'csv') {
      content = 'Date,Item,Category,Value,Notes\n';
    } else {
      content = `# ${title}\n\n`;
      const manifest = readProjectManifest(project.rootPath).data;
      const schema = resolveDirectoryPropertySchema(manifest, canonicalRelPath);
      if (schema && schema.fields.length > 0) {
        const today = new Date().toISOString().slice(0, 10);
        const seed: Record<string, string | string[] | number | boolean> = { title };
        for (const f of schema.fields) {
          if (f.defaultValue !== undefined) seed[f.key] = f.defaultValue;
          else if (f.autoTouchOnSave || f.type === 'date') seed[f.key] = today;
          else if (f.type === 'select' && f.options?.[0]) seed[f.key] = f.options[0];
        }
        content = applyFrontmatterPatch(content, seed);
      }
    }
  }

  const byteLen = Buffer.byteLength(content, 'utf8');
  const maxBytes = params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_READ_BYTES;
  if (byteLen > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath: canonicalRelPath, bytes: byteLen, maxBytes });
  }

  params.prepareWrite?.(canonicalRelPath, '', content);
  const written = writeFileAtomicChecked(absPath, content, '', canonicalRelPath);
  return { relPath: canonicalRelPath, kind: 'file', sha256: written.sha256 };
}

export function renameProjectEntry(
  project: ProjectRecord,
  params: { relPath: string; newName: string; isOwner?: boolean; excludedSubdirs?: readonly string[] },
): { oldRelPath: string; newRelPath: string } {
  const rawNewName = params.newName.trim();
  if (
    !rawNewName ||
    rawNewName.length > 160 ||
    rawNewName.includes('/') ||
    rawNewName.includes('\\') ||
    rawNewName.includes('..') ||
    rawNewName.startsWith('.')
  ) {
    throw new HostError('INVALID_FIELD', { field: 'newName' });
  }

  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    (isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const src = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  const parentRel = normalizeProjectRelPath(dirname(src.relPath) === '.' ? '' : dirname(src.relPath));
  const newRelPath = parentRel ? `${parentRel}/${rawNewName}` : rawNewName;
  const dst = resolveSafeProjectPath(project.rootPath, newRelPath);

  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    (isPathInExcludedSubdir(src.realRoot, src.absPath, params.excludedSubdirs) ||
      isPathInExcludedSubdir(src.realRoot, dst.absPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(src.realRoot, src.absPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(src.realRoot, dst.absPath, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: src.relPath });
  }

  if (existsSync(dst.absPath)) {
    throw new HostError('FILE_ALREADY_EXISTS', { relPath: dst.relPath });
  }

  const immutableDirs = readProjectImmutableDirsSync(src.realRoot);
  if (
    !params.isOwner &&
    (isPathInImmutableDir(src.realRoot, src.absPath, immutableDirs).blocked ||
      isPathInImmutableDir(src.realRoot, dst.absPath, immutableDirs).blocked ||
      doesPathContainImmutableDir(src.realRoot, src.absPath, immutableDirs).blocked ||
      doesPathContainImmutableDir(src.realRoot, dst.absPath, immutableDirs).blocked)
  ) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: src.relPath });
  }

  renameSync(src.absPath, dst.absPath);

  // Sync pinnedFiles entries if the renamed file or directory contains pinned paths.
  try {
    const manifest = readProjectManifest(project.rootPath);
    const currentPinned = manifest.data?.pinnedFiles;
    if (manifest.data && !manifest.readOnlyHigherVersion && Array.isArray(currentPinned) && currentPinned.length > 0) {
      let changed = false;
      const nextPinned = currentPinned.map((p) => {
        const clean = normalizeProjectRelPath(p);
        if (clean === src.relPath) {
          changed = true;
          return dst.relPath;
        }
        if (clean.startsWith(`${src.relPath}/`)) {
          changed = true;
          return `${dst.relPath}${clean.slice(src.relPath.length)}`;
        }
        return clean;
      });
      if (changed) {
        writeProjectManifest(project.rootPath, { ...manifest.data, pinnedFiles: nextPinned }, manifest.sha256);
      }
    }
  } catch {
    // Non-fatal manifest pin update failure.
  }

  return { oldRelPath: src.relPath, newRelPath: dst.relPath };
}

export async function trashProjectEntry(
  project: ProjectRecord,
  params: { relPath: string; isOwner?: boolean; excludedSubdirs?: readonly string[] },
  trashItem?: (targetPath: string) => Promise<void>,
): Promise<{ relPath: string; trashed: true }> {
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    (isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const target = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    (isPathInExcludedSubdir(target.realRoot, target.absPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(target.realRoot, target.absPath, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: target.relPath });
  }
  const immutableDirs = readProjectImmutableDirsSync(target.realRoot);
  if (
    !params.isOwner &&
    (isPathInImmutableDir(target.realRoot, target.absPath, immutableDirs).blocked ||
      doesPathContainImmutableDir(target.realRoot, target.absPath, immutableDirs).blocked)
  ) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: target.relPath });
  }

  if (trashItem) {
    await trashItem(target.absPath);
  } else {
    rmSync(target.absPath, { recursive: true, force: false });
  }
  return { relPath: target.relPath, trashed: true };
}

export function togglePinnedProjectFile(
  project: ProjectRecord,
  rawRelPath: string,
): { relPath: string; pinned: boolean; pinnedFiles: string[] } {
  const resolved = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
  const manifest = readProjectManifest(project.rootPath);
  if (manifest.readOnlyHigherVersion) {
    throw new HostError('MANIFEST_READ_ONLY', { reason: 'Project manifest uses a higher schema version.' });
  }
  const current = (manifest.data?.pinnedFiles ?? []).map(normalizeProjectRelPath);
  const existsIdx = current.indexOf(resolved.relPath);
  let nextPinned: string[];
  let pinned: boolean;
  if (existsIdx >= 0) {
    nextPinned = current.filter((p) => p !== resolved.relPath);
    pinned = false;
  } else {
    if (current.length >= MAX_PROJECT_PINNED_FILES) {
      throw new HostError('LIMIT_EXCEEDED', { resource: 'pinnedFiles', limit: MAX_PROJECT_PINNED_FILES });
    }
    nextPinned = [...current, resolved.relPath];
    pinned = true;
  }

  writeProjectManifest(
    project.rootPath,
    {
      ...(manifest.data ?? { name: project.name }),
      pinnedFiles: nextPinned,
    },
    manifest.sha256,
  );

  return { relPath: resolved.relPath, pinned, pinnedFiles: nextPinned };
}

function sanitizeUploadedFileName(rawName: string): string {
  const leaf = rawName.split(/[\\/]/).pop()?.trim() ?? '';
  // Strip NUL/control characters and leading dots so hidden dotfiles or `.tidehand`/`.git` can never be written.
  // eslint-disable-next-line no-control-regex
  const cleaned = leaf
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || cleaned.includes('..')) {
    throw new HostError('INVALID_FIELD', { field: 'fileName', reason: 'Invalid upload file name.' });
  }
  const lower = cleaned.toLowerCase();
  if (lower === PROJECT_METADATA_DIR || lower === '.git') {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { relPath: cleaned });
  }
  if (cleaned.length <= 160) return cleaned;
  const ext = extname(cleaned);
  const stemMax = Math.max(1, 160 - ext.length);
  return `${cleaned.slice(0, stemMax)}${ext}`;
}

function writeBinaryAtomic(filePath: string, bytes: Buffer): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file after failed rename.
    }
    throw err;
  }
}

/**
 * Persists a validated binary upload into the project folder (Mobile Direct Drop / in-project capture).
 *
 * Security & correctness invariants:
 * - Enforces 50 MiB ceiling and non-empty payload;
 * - Resolves destination directory as explicit `targetRelDir` ?? `manifest.inboxDir` ?? `""` (project root);
 * - Enforces `resolveSafeProjectPath`, `excludedSubdirs` (non-owner -> `FILE_NOT_FOUND`),
 *   `immutableDirs` (non-owner -> `IMMUTABLE_SOURCE_DIR`), and `.tidehand/`/`.git/` protection;
 * - Allocates collision-safe names (`name (1).ext`, `name (2).ext`) so existing user files are NEVER overwritten;
 * - Writes atomically via temp file + rename.
 */
export function saveProjectUploadedFile(
  project: ProjectRecord,
  params: {
    bytes: Buffer;
    fileName: string;
    targetRelDir?: string;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
  },
): { relPath: string; size: number; sha256: string } {
  if (!Buffer.isBuffer(params.bytes) || params.bytes.byteLength === 0) {
    throw new HostError('ATTACHMENT_EMPTY');
  }
  if (params.bytes.byteLength > MAX_PROJECT_UPLOAD_BYTES) {
    throw new HostError('FILE_TOO_LARGE', {
      bytes: params.bytes.byteLength,
      maxBytes: MAX_PROJECT_UPLOAD_BYTES,
    });
  }

  let targetRelDir: string;
  if (params.targetRelDir !== undefined) {
    try {
      targetRelDir = validateInboxDirInput(params.targetRelDir) ?? '';
    } catch {
      throw new HostError('INVALID_FIELD', { field: 'targetRelDir' });
    }
  } else {
    const manifest = readProjectManifest(project.rootPath);
    targetRelDir = manifest.data?.inboxDir ?? '';
  }

  const safeFileName = sanitizeUploadedFileName(params.fileName);

  // Check excludedSubdirs before touching the filesystem to avoid existence/path side channels.
  if (
    !params.isOwner &&
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    targetRelDir &&
    isPathInExcludedSubdir(project.rootPath, targetRelDir, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: targetRelDir });
  }

  const resolvedDir = resolveSafeProjectPath(project.rootPath, targetRelDir, { allowEmpty: true });
  if (
    !params.isOwner &&
    targetRelDir &&
    isPathInExcludedSubdir(resolvedDir.realRoot, resolvedDir.absPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: resolvedDir.relPath });
  }

  const immutableDirs = readProjectImmutableDirsSync(resolvedDir.realRoot);
  if (
    !params.isOwner &&
    targetRelDir &&
    isPathInImmutableDir(resolvedDir.realRoot, resolvedDir.absPath, immutableDirs).blocked
  ) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolvedDir.relPath });
  }

  if (targetRelDir) {
    if (existsSync(resolvedDir.absPath)) {
      if (!statSync(resolvedDir.absPath).isDirectory()) {
        throw new HostError('INVALID_DIRECTORY', { relDir: resolvedDir.relPath });
      }
    } else {
      mkdirSync(resolvedDir.absPath, { recursive: true });
    }
  }

  const ext = extname(safeFileName);
  const stem = ext ? safeFileName.slice(0, -ext.length) : safeFileName;
  const dirPrefix = resolvedDir.relPath ? `${resolvedDir.relPath}/` : '';

  let chosen: { realRoot: string; relPath: string; absPath: string } | undefined;
  for (let attempt = 0; attempt <= 999; attempt++) {
    const candidateName = attempt === 0 ? safeFileName : `${stem} (${attempt})${ext}`;
    const candidateRel = `${dirPrefix}${candidateName}`;
    if (
      !params.isOwner &&
      params.excludedSubdirs &&
      params.excludedSubdirs.length > 0 &&
      isPathInExcludedSubdir(project.rootPath, candidateRel, params.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { relPath: candidateRel });
    }
    const resolved = resolveSafeProjectPath(project.rootPath, candidateRel);
    if (!params.isOwner && isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
      throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
    }
    if (!params.isOwner && isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
    }
    if (!existsSync(resolved.absPath)) {
      chosen = resolved;
      break;
    }
  }

  if (!chosen) {
    const fallbackName = `${stem}-${Date.now()}${ext}`;
    const resolved = resolveSafeProjectPath(project.rootPath, `${dirPrefix}${fallbackName}`);
    if (!params.isOwner && isPathInExcludedSubdir(resolved.realRoot, resolved.absPath, params.excludedSubdirs)) {
      throw new HostError('FILE_NOT_FOUND', { relPath: resolved.relPath });
    }
    if (!params.isOwner && isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
    }
    chosen = resolved;
  }

  writeBinaryAtomic(chosen.absPath, params.bytes);
  const sha256 = createHash('sha256').update(params.bytes).digest('hex');
  return {
    relPath: chosen.relPath,
    size: params.bytes.byteLength,
    sha256,
  };
}
