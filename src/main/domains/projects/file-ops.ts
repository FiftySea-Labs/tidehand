import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, join, posix } from 'node:path';
import { classifyAttachment } from '../attachments';
import { validateImageBuffer } from '../image-validation';
import { HostError } from '../../../shared/host';
import {
  MAX_PROJECT_REMOTE_EDIT_BYTES,
  type ProjectFrontmatterValue,
  type ProjectRecord,
} from '../../../shared/projects';
import {
  classifyProjectFileCapability,
  doesPathContainExcludedSubdir,
  doesPathContainImmutableDir,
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
import {
  buildUnifiedFilePreview,
  MAX_EPUB_PREVIEW_BYTES,
  MAX_OFFICE_PREVIEW_BYTES,
  type UnifiedFilePreviewBody,
} from '../file-preview';
import { captureProjectFileSnapshot } from './file-history';
import { resolveSafeProjectPath } from './files';
import { applyFrontmatterPatch, parseMarkdownFrontmatterYaml } from './frontmatter';
import { readProjectManifest, writeFileAtomicChecked, writeProjectManifest } from './manifest';

const MAX_LOCAL_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_SAVED_ASSET_BYTES = 10 * 1024 * 1024;
const MAX_LOCAL_IMPORT_BYTES = 50 * 1024 * 1024;
const ALLOWED_ASSET_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg', '.pdf']);

function uniqueFileNameInDir(absDir: string, desiredName: string): string {
  const safeName = desiredName.replace(/[/\\:*?"<>|\u0000-\u001f]+/g, '-').trim() || 'file';
  if (!existsSync(join(absDir, safeName))) return safeName;
  const ext = extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 2; i <= 999; i++) {
    const candidate = `${stem}-${i}${ext}`;
    if (!existsSync(join(absDir, candidate))) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Losslessly updates YAML frontmatter properties on a Markdown file via `yaml` AST (`parseDocument`),
 * preserving existing comments, formatting, and untouched body bytes under `expectedSha256` optimistic lock.
 */
export function updateProjectFileFrontmatter(
  project: ProjectRecord,
  params: {
    relPath: string;
    patch: Record<string, ProjectFrontmatterValue | null | undefined>;
    expectedSha256?: string;
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
  },
): {
  relPath: string;
  sha256: string;
  bytes: number;
  mtimeMs: number;
  frontmatter?: Record<string, ProjectFrontmatterValue>;
  content: string;
} {
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
  }
  const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  if (isPathInExcludedSubdir(realRoot, absPath, params.excludedSubdirs)) {
    throw new HostError('FILE_NOT_FOUND', { relPath });
  }
  const ext = extname(relPath).toLowerCase();
  if (ext !== '.md' && ext !== '.markdown') {
    throw new HostError('FILE_NOT_EDITABLE', { relPath, reason: 'Frontmatter updates only apply to Markdown files.' });
  }
  if (params.isRemote && (!params.expectedSha256 || !params.expectedSha256.trim())) {
    throw new HostError('INVALID_FIELD', {
      field: 'expectedSha256',
      reason: 'Remote frontmatter updates require expectedSha256.',
    });
  }

  const immutableDirs = readProjectImmutableDirsSync(realRoot);
  const st = statSync(absPath);
  const maxBytes = params.isRemote ? MAX_PROJECT_REMOTE_EDIT_BYTES : MAX_LOCAL_EDIT_BYTES;
  if (st.size > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath, bytes: st.size, maxBytes });
  }
  const cap = classifyProjectFileCapability({
    rootPath: realRoot,
    relPath,
    sizeBytes: st.size,
    immutableDirs,
    isRemote: params.isRemote,
    canWrite: true,
  });
  if (!params.isOwner && (cap.aiReadOnly || isPathInImmutableDir(realRoot, absPath, immutableDirs).blocked)) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath });
  }

  const original = readFileSync(absPath, 'utf8');
  const updated = applyFrontmatterPatch(original, params.patch);
  const nextBytes = Buffer.byteLength(updated, 'utf8');
  if (nextBytes > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { relPath, bytes: nextBytes, maxBytes });
  }

  const written = writeFileAtomicChecked(absPath, updated, params.expectedSha256);
  if (params.dataRoot) {
    captureProjectFileSnapshot({
      dataRoot: params.dataRoot,
      project,
      relPath,
      beforeContent: original,
      afterContent: updated,
      source: params.isRemote ? 'mobile' : 'desktop',
    });
  }
  const nextStat = statSync(absPath);
  const frontmatter = parseMarkdownFrontmatterYaml(updated);
  return {
    relPath,
    sha256: written.sha256,
    bytes: written.bytes,
    mtimeMs: nextStat.mtimeMs,
    ...(frontmatter ? { frontmatter } : {}),
    content: updated,
  };
}

/**
 * Moves a file or folder into another directory inside the same project root, respecting
 * `immutableDirs` protection and keeping `.tidehand/project.json` `pinnedFiles` in sync.
 */
export function moveProjectEntry(
  project: ProjectRecord,
  params: {
    relPath: string;
    targetParentRelDir?: string;
    targetName?: string;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
  },
): { oldRelPath: string; newRelPath: string } {
  if (params.excludedSubdirs && params.excludedSubdirs.length > 0) {
    if (
      isPathInExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs) ||
      doesPathContainExcludedSubdir(project.rootPath, params.relPath, params.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.relPath) });
    }
    if (
      params.targetParentRelDir &&
      isPathInExcludedSubdir(project.rootPath, params.targetParentRelDir, params.excludedSubdirs)
    ) {
      throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.targetParentRelDir) });
    }
  }
  const src = resolveSafeProjectPath(project.rootPath, params.relPath, { mustExist: true });
  const targetParent = normalizeProjectRelPath(params.targetParentRelDir ?? '');
  const dstDir = resolveSafeProjectPath(project.rootPath, targetParent, { allowEmpty: true, mustExist: true });
  if (
    isPathInExcludedSubdir(src.realRoot, src.absPath, params.excludedSubdirs) ||
    doesPathContainExcludedSubdir(src.realRoot, src.absPath, params.excludedSubdirs) ||
    isPathInExcludedSubdir(dstDir.realRoot, dstDir.absPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: src.relPath });
  }
  if (!statSync(dstDir.absPath).isDirectory()) {
    throw new HostError('INVALID_DIRECTORY', { relDir: targetParent });
  }

  const baseName = params.targetName?.trim() ?? basename(src.relPath);
  if (
    params.targetName !== undefined &&
    (!baseName ||
      baseName.length > 160 ||
      baseName.startsWith('.') ||
      baseName.includes('..') ||
      /[\\/:*?"<>|\x00-\x1f]/.test(baseName))
  )
    throw new HostError('INVALID_FIELD', { field: 'targetName' });
  const newRelPath = dstDir.relPath ? `${dstDir.relPath}/${baseName}` : baseName;
  if (newRelPath === src.relPath) {
    return { oldRelPath: src.relPath, newRelPath: src.relPath };
  }
  if (newRelPath.startsWith(`${src.relPath}/`)) {
    throw new HostError('INVALID_FIELD', { field: 'targetParentRelDir', reason: 'Cannot move a folder into itself.' });
  }

  const dst = resolveSafeProjectPath(project.rootPath, newRelPath);
  if (
    isPathInExcludedSubdir(dst.realRoot, dst.absPath, params.excludedSubdirs) ||
    doesPathContainExcludedSubdir(dst.realRoot, dst.absPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: dst.relPath });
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

  // Sync pinnedFiles entries if the moved file or folder contains pinned paths.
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

/**
 * Persists a pasted or dropped editor image/asset into the project's assets folder (never writing
 * inside AI-protected `immutableDirs`) and returns both project-relative and Markdown-relative paths.
 */
export function saveProjectAsset(
  project: ProjectRecord,
  params: {
    currentRelPath?: string;
    fileName?: string;
    dataBase64: string;
    isRemote?: boolean;
    isOwner?: boolean;
    excludedSubdirs?: readonly string[];
    dataRoot?: string;
  },
): { relPath: string; markdownRelPath: string; bytes: number } {
  if (
    params.currentRelPath &&
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(project.rootPath, params.currentRelPath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(params.currentRelPath) });
  }
  const cleanB64 = params.dataBase64.replace(/^data:[^;]+;base64,/, '').trim();
  const maxBase64Chars = Math.ceil((MAX_SAVED_ASSET_BYTES * 4) / 3) + 16;
  if (cleanB64.length > maxBase64Chars) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_SAVED_ASSET_BYTES });
  }
  const buf = Buffer.from(cleanB64, 'base64');
  if (buf.byteLength === 0) {
    throw new HostError('INVALID_FIELD', { field: 'dataBase64', reason: 'Empty asset payload.' });
  }
  if (buf.byteLength > MAX_SAVED_ASSET_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { bytes: buf.byteLength, maxBytes: MAX_SAVED_ASSET_BYTES });
  }

  const rawFileName = (params.fileName ?? `paste-${Date.now()}.png`).trim();
  const ext = extname(rawFileName).toLowerCase() || '.png';
  if (!ALLOWED_ASSET_EXTS.has(ext) || (!params.isOwner && ext === '.svg')) {
    throw new HostError('INVALID_FIELD', { field: 'fileName', reason: `Unsupported asset extension: ${ext}` });
  }

  if (ext === '.pdf') {
    if (buf.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new HostError('INVALID_FIELD', { field: 'dataBase64', reason: 'Invalid PDF file header.' });
    }
  } else if (ext === '.avif') {
    const ftyp = buf.byteLength >= 12 ? buf.subarray(4, 8).toString('ascii') : '';
    const brandBox = buf.byteLength >= 12 ? buf.subarray(8, Math.min(buf.byteLength, 32)).toString('ascii') : '';
    if (ftyp !== 'ftyp' || (!brandBox.includes('avif') && !brandBox.includes('avis'))) {
      throw new HostError('INVALID_FIELD', { field: 'dataBase64', reason: 'Invalid AVIF file header.' });
    }
  } else if (ext !== '.svg') {
    const classified = classifyAttachment(`asset${ext}`);
    const check = validateImageBuffer(buf, classified.mimeType);
    if (!check.ok || check.format === 'svg' || check.mimeType !== classified.mimeType) {
      throw new HostError(check.ok ? 'INVALID_FIELD' : check.code, {
        reason: check.ok ? `Asset content (${check.mimeType}) does not match extension ${ext}.` : check.reason,
      });
    }
  }

  const manifest = readProjectManifest(project.rootPath);
  const immutableDirs = manifest.data?.immutableDirs ?? readProjectImmutableDirsSync(project.rootPath);
  const configuredAssetsDir = normalizeProjectRelPath(manifest.data?.assetsDir ?? 'assets') || 'assets';
  const targetDirInfo = resolveSafeProjectPath(project.rootPath, configuredAssetsDir, { allowEmpty: true });

  const finalAssetsDir = isPathInImmutableDir(targetDirInfo.realRoot, targetDirInfo.absPath, immutableDirs).blocked
    ? resolveSafeProjectPath(project.rootPath, 'assets', { allowEmpty: true })
    : targetDirInfo;

  if (!params.isOwner && isPathInImmutableDir(finalAssetsDir.realRoot, finalAssetsDir.absPath, immutableDirs).blocked) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: finalAssetsDir.relPath });
  }
  if (isPathInExcludedSubdir(finalAssetsDir.realRoot, finalAssetsDir.absPath, params.excludedSubdirs)) {
    throw new HostError('FORBIDDEN', { reason: 'Target asset directory is outside your allowed project scope.' });
  }

  if (!existsSync(finalAssetsDir.absPath)) {
    mkdirSync(finalAssetsDir.absPath, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base =
    basename(rawFileName, ext)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'asset';
  const uniqueName = uniqueFileNameInDir(finalAssetsDir.absPath, `${base}-${stamp}${ext}`);
  const relPath = finalAssetsDir.relPath ? `${finalAssetsDir.relPath}/${uniqueName}` : uniqueName;
  const resolved = resolveSafeProjectPath(project.rootPath, relPath);
  if (!params.isOwner && isPathInImmutableDir(resolved.realRoot, resolved.absPath, immutableDirs).blocked) {
    throw new HostError('IMMUTABLE_SOURCE_DIR', { relPath: resolved.relPath });
  }

  writeFileSync(resolved.absPath, buf);

  let markdownRelPath = resolved.relPath;
  if (params.currentRelPath) {
    const curDir = dirname(normalizeProjectRelPath(params.currentRelPath));
    if (curDir && curDir !== '.') {
      markdownRelPath = posix.relative(curDir, resolved.relPath);
    } else {
      markdownRelPath = `./${resolved.relPath}`;
    }
  } else {
    markdownRelPath = `./${resolved.relPath}`;
  }

  return {
    relPath: resolved.relPath,
    markdownRelPath,
    bytes: buf.byteLength,
  };
}

/**
 * Local-only helper that copies external files dragged from Finder/OS into a target project directory.
 */
export function importLocalProjectFiles(
  project: ProjectRecord,
  params: { sourcePaths: string[]; targetParentRelDir?: string },
): { imported: Array<{ relPath: string; name: string; bytes: number }> } {
  const targetDir = resolveSafeProjectPath(project.rootPath, params.targetParentRelDir ?? '', {
    allowEmpty: true,
    mustExist: true,
  });
  if (!statSync(targetDir.absPath).isDirectory()) {
    throw new HostError('INVALID_DIRECTORY', { relDir: targetDir.relPath });
  }

  const imported: Array<{ relPath: string; name: string; bytes: number }> = [];
  for (const rawSource of params.sourcePaths.slice(0, 30)) {
    const trimmed = rawSource.trim();
    if (!trimmed || !existsSync(trimmed)) continue;
    let realSource: string;
    let st: ReturnType<typeof statSync>;
    try {
      realSource = realpathSync(trimmed);
      st = statSync(realSource);
    } catch {
      continue;
    }
    if (!st.isFile() || st.size > MAX_LOCAL_IMPORT_BYTES) continue;
    if (isSensitiveCredentialPath(realSource) || isZeroFloorProtectedPath(realSource)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { name: basename(realSource) });
    }
    const baseName = basename(realSource);
    if (baseName.startsWith('.') || isSensitiveWorkspacePath(baseName)) continue;

    const uniqueName = uniqueFileNameInDir(targetDir.absPath, baseName);
    const destRel = targetDir.relPath ? `${targetDir.relPath}/${uniqueName}` : uniqueName;
    const dest = resolveSafeProjectPath(project.rootPath, destRel);
    copyFileSync(realSource, dest.absPath);
    imported.push({ relPath: dest.relPath, name: uniqueName, bytes: st.size });
  }

  return { imported };
}

/**
 * Builds a unified read-only preview payload (DOCX, XLSX, PPTX, HTML sandbox, PDF metadata,
 * Video metadata, Image dataUrl) by reusing TideHand's shared `buildUnifiedFilePreview`.
 */
export function previewProjectFile(
  project: ProjectRecord,
  rawRelPath: string,
  options: {
    requestedSheet?: string;
    requestedChapter?: number;
    isRemote?: boolean;
    excludedSubdirs?: readonly string[];
  } = {},
): UnifiedFilePreviewBody & {
  relPath: string;
  name: string;
  ext: string;
  mimeType: string;
  bytes: number;
  mtimeMs: number;
} {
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
  const classified = classifyAttachment(name);
  const maxPreviewRead =
    ext === '.epub'
      ? MAX_EPUB_PREVIEW_BYTES
      : ext === '.xlsx' || ext === '.xls' || ext === '.docx' || ext === '.pptx'
        ? MAX_OFFICE_PREVIEW_BYTES
        : options.isRemote
          ? 4 * 1024 * 1024
          : 20 * 1024 * 1024;

  // For large local videos/PDFs, avoid reading the whole file into RAM when renderer will stream via tidehand-preview://.
  if (!options.isRemote && (classified.mimeType === 'application/pdf' || classified.mimeType.startsWith('video/'))) {
    return {
      relPath,
      name,
      ext,
      mimeType: classified.mimeType,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
      previewKind: classified.mimeType === 'application/pdf' ? 'pdf' : 'video',
    };
  }

  if (st.size > maxPreviewRead) {
    return {
      relPath,
      name,
      ext,
      mimeType: classified.mimeType,
      bytes: st.size,
      mtimeMs: st.mtimeMs,
      previewKind: 'unsupported',
      reason: 'FILE_TOO_LARGE',
    };
  }

  const bytes = readFileSync(absPath);
  const body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, bytes, {
    requestedSheet: options.requestedSheet,
    requestedChapter: options.requestedChapter,
    isRemote: options.isRemote,
  });

  return {
    relPath,
    name,
    ext,
    mimeType: classified.mimeType,
    bytes: st.size,
    mtimeMs: st.mtimeMs,
    ...body,
  };
}
