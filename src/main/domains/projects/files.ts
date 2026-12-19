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
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_PINNED_FILES,
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  PROJECT_METADATA_DIR,
  type ProjectCsvPreview,
  type ProjectFileEntry,
  type ProjectFileFilterKind,
  type ProjectFileSortMode,
  type ProjectFileReadResult,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  classifyProjectFileCapability,
  companionNotesRelPathFor,
  doesPathContainImmutableDir,
  isCompanionNotesPath,
  isPathInImmutableDir,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import {
  isSensitiveCredentialPath,
  isSensitiveWorkspacePath,
  isZeroFloorProtectedPath,
} from '../../policy/sensitive-paths';
import { readProjectManifest, sha256Utf8, writeFileAtomicChecked, writeProjectManifest } from './manifest';
import { applyFrontmatterPatch, parseMarkdownFrontmatterYaml, resolveDirectoryPropertySchema } from './frontmatter';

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
const MAX_IMAGE_DATA_URL_BYTES = 6 * 1024 * 1024;
const MAX_FRONTMATTER_SNIFF_BYTES = 16 * 1024;
const MAX_CSV_PREVIEW_ROWS = 400;
const MAX_CSV_PREVIEW_COLS = 40;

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
      return lower === PROJECT_METADATA_DIR || lower === '.git';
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

/**
 * Full YAML frontmatter parser for Markdown documents powered by `yaml` (Eemeli Aro).
 * Supports multiline arrays, scalars, dates, booleans, numbers, and inline arrays.
 */
export function parseMarkdownFrontmatter(
  content: string,
): Record<string, string | string[] | number | boolean> | undefined {
  return parseMarkdownFrontmatterYaml(content);
}

function extractMarkdownTitle(content: string, fallbackName: string): string {
  const fm = parseMarkdownFrontmatter(content);
  if (typeof fm?.title === 'string' && fm.title.trim()) return fm.title.trim();
  const headingMatch = content.match(/^#\s+(.+)$/m);
  if (headingMatch?.[1]) return headingMatch[1].trim();
  return fallbackName.replace(/\.md$/i, '');
}

/**
 * Lightweight RFC-4180 CSV/TSV parser bounded for interactive table rendering.
 */
export function parseDelimitedPreview(content: string, delimiter: ',' | '\t' = ','): ProjectCsvPreview {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let totalRows = 0;
  let colsTruncated = false;

  const pushRow = () => {
    row.push(field);
    field = '';
    if (row.some((cell) => cell.trim() !== '')) {
      totalRows += 1;
      if (row.length > MAX_CSV_PREVIEW_COLS) {
        colsTruncated = true;
      }
      if (rows.length <= MAX_CSV_PREVIEW_ROWS) {
        rows.push(row.slice(0, MAX_CSV_PREVIEW_COLS));
      }
    }
    row = [];
  };

  for (let i = 0; i < content.length; i++) {
    const ch = content[i];
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      pushRow();
    } else if (ch === '\r') {
      if (content[i + 1] === '\n') i += 1;
      pushRow();
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    pushRow();
  }

  const headers = rows[0] ?? [];
  const dataRows = rows.slice(1);
  return {
    headers,
    rows: dataRows,
    totalRows: Math.max(0, totalRows - 1),
    truncated: colsTruncated || totalRows - 1 > dataRows.length,
  };
}

function matchesFilter(ext: string, filter: ProjectFileFilterKind): boolean {
  if (filter === 'all') return true;
  if (filter === 'md') return ext === '.md' || ext === '.markdown' || ext === '.txt';
  if (filter === 'pdf') return ext === '.pdf';
  if (filter === 'media') return MEDIA_EXTS.has(ext);
  if (filter === 'sheet') return SHEET_EXTS.has(ext);
  return true;
}

function countVisibleChildren(dirPath: string): number {
  try {
    return readdirSync(dirPath).filter((name) => !IGNORED_DIR_ENTRIES.has(name) && !name.startsWith('.')).length;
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
  } = {},
): {
  relDir: string;
  entries: ProjectFileEntry[];
  pinnedEntries: ProjectFileEntry[];
  aiReadOnlyDir: boolean;
  truncated: boolean;
} {
  const {
    realRoot,
    relPath: relDir,
    absPath,
  } = resolveSafeProjectPath(project.rootPath, options.relDir ?? '', {
    allowEmpty: true,
    mustExist: true,
  });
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
    let realChild: string;
    let st: ReturnType<typeof statSync>;
    try {
      realChild = realpathSync(childAbs);
      if (!isWithinRoot(realRoot, realChild)) continue;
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
        childCount: countVisibleChildren(childAbs),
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
      const hasCompanionNotes = !isCompanionNotesPath(name) && existsSync(join(realRoot, companionRel));

      let frontmatter: Record<string, string | string[] | number | boolean> | undefined;
      let title: string | undefined;
      if (options.includeFrontmatter && (ext === '.md' || ext === '.markdown') && st.size <= 512 * 1024) {
        try {
          const head = readFileSync(childAbs, 'utf8').slice(0, MAX_FRONTMATTER_SNIFF_BYTES);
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
        const resolved = resolveSafeProjectPath(project.rootPath, pinnedRel, { mustExist: true });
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
        const hasCompanionNotes = !isCompanionNotesPath(name) && existsSync(join(realRoot, companionRel));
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

export function readProjectFile(
  project: ProjectRecord,
  rawRelPath: string,
  options: { isRemote?: boolean; canWrite?: boolean } = {},
): ProjectFileReadResult {
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, { mustExist: true });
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

  return {
    relPath,
    name,
    ext,
    size: st.size,
    mtimeMs: st.mtimeMs,
    binary: true,
    ...(ext === '.pdf' ? { mimeType: 'application/pdf' } : {}),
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
  },
): { relPath: string; sha256: string; bytes: number; mtimeMs: number; content: string } {
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath);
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

  const result = writeFileAtomicChecked(absPath, finalContent, params.expectedSha256);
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
    initialContent?: string;
    isRemote?: boolean;
    isOwner?: boolean;
  },
): { relPath: string; kind: 'file' | 'dir'; sha256?: string } {
  const rawName = params.name.trim();
  if (!rawName || rawName.length > 160 || rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) {
    throw new HostError('INVALID_FIELD', { field: 'name' });
  }
  if (rawName.startsWith('.')) {
    throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Dot-prefixed entries cannot be created here.' });
  }

  let fileName = rawName;
  if ((params.kind === 'md' || params.kind === 'thesis') && !/\.(md|markdown)$/i.test(fileName)) {
    fileName = `${fileName}.md`;
  } else if (params.kind === 'csv' && !/\.csv$/i.test(fileName)) {
    fileName = `${fileName}.csv`;
  }

  const parentClean = normalizeProjectRelPath(params.parentRelDir ?? '');
  const relPath = parentClean ? `${parentClean}/${fileName}` : fileName;
  const { realRoot, relPath: canonicalRelPath, absPath } = resolveSafeProjectPath(project.rootPath, relPath);

  if (existsSync(absPath)) {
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

  const written = writeFileAtomicChecked(absPath, content);
  return { relPath: canonicalRelPath, kind: 'file', sha256: written.sha256 };
}

export function renameProjectEntry(
  project: ProjectRecord,
  params: { relPath: string; newName: string; isOwner?: boolean },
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

  const src = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  const parentRel = normalizeProjectRelPath(dirname(src.relPath) === '.' ? '' : dirname(src.relPath));
  const newRelPath = parentRel ? `${parentRel}/${rawNewName}` : rawNewName;
  const dst = resolveSafeProjectPath(project.rootPath, newRelPath);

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
  return { oldRelPath: src.relPath, newRelPath: dst.relPath };
}

export async function trashProjectEntry(
  project: ProjectRecord,
  params: { relPath: string; isOwner?: boolean },
  trashItem?: (targetPath: string) => Promise<void>,
): Promise<{ relPath: string; trashed: true }> {
  const target = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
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
