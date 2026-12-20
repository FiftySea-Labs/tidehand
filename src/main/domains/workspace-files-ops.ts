import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { HostError, type Handlers } from '../../shared/host';
import { isSensitivePath } from '../policy/sensitive-paths';
import { classifyAttachment } from './attachments';
import { optionalText, text } from './common';
import {
  buildUnifiedFilePreview,
  isInlinePlayableVideo,
  MAX_HTML_PREVIEW_BYTES,
  MAX_INLINE_BINARY_PREVIEW_BYTES,
  MAX_INLINE_TEXT_PREVIEW_BYTES,
  MAX_LOCAL_PDF_PREVIEW_BYTES,
  MAX_OFFICE_PREVIEW_BYTES,
  MAX_REMOTE_HTML_PREVIEW_BYTES,
  MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES,
  MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES,
  type UnifiedFilePreviewBody,
} from './file-preview';
import { bundleWorkspaceHtmlPreview } from './projects/html-preview-bundle';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';

const MAX_LIGHT_EDIT_BYTES = 256 * 1024;
const MAX_DROP_COPY_COUNT = 20;
const MAX_DROP_COPY_BYTES = 100 * 1024 * 1024;

export interface ApprovedWorkspaceRoot {
  root: string;
  label: string;
  writable: boolean;
}

export interface WorkspaceFileEntryLike {
  path: string;
  displayPath: string;
  name: string;
  rootLabel: string;
  size: number;
  mtimeMs?: number;
  kind: 'file' | 'directory';
  depth?: number;
  writable?: boolean;
  isRoot?: boolean;
}

export type WorkspaceFilePreviewPayload = UnifiedFilePreviewBody & {
  path: string;
  displayPath: string;
  name: string;
  mimeType: string;
  bytes: number;
  mtimeMs: number;
  writable: boolean;
  editable: boolean;
  renderedHtml?: string;
};

/**
 * Validates a single file or directory name (no path separators, traversal tokens,
 * or control characters). Throws `HostError('INVALID_FIELD')` when invalid.
 */
export function validateWorkspaceEntryName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || trimmed === '.' || trimmed === '..' || /[/\\\0-\x1f\x7f]/.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field: 'name' });
  }
  return trimmed;
}

function readBoundedFileBytes(filePath: string, maxBytes: number): Buffer {
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const read = readSync(fd, buf, offset, maxBytes - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === maxBytes ? buf : buf.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

export interface WorkspaceFileOpsDeps {
  getApprovedRoots: (botId: string, input?: Record<string, unknown>) => ApprovedWorkspaceRoot[];
  isExcludedForInput?: (botId: string, candidatePath: string, input?: Record<string, unknown>) => boolean;
  containsExcludedForInput?: (botId: string, candidatePath: string, input?: Record<string, unknown>) => boolean;
  resolveTargetInRoots: (
    requestedPath: string,
    roots: ReadonlyArray<ApprovedWorkspaceRoot>,
    requireWritable: boolean,
  ) => { realPath: string; relPath: string; matchedRoot: ApprovedWorkspaceRoot };
  resolveDirectoryTargetInRoots: (
    requestedPath: string,
    roots: ReadonlyArray<ApprovedWorkspaceRoot>,
    requireWritable: boolean,
  ) => { realPath: string; relPath: string; matchedRoot: ApprovedWorkspaceRoot };
  buildDisplayPath: (roots: ReadonlyArray<ApprovedWorkspaceRoot>, rootLabel: string, relPath: string) => string;
  dataRoot?: string;
  trashItem?: (targetPath: string) => Promise<void>;
  notifyWorkspaceChanged?: () => void;
}

/**
 * Rich file preview and validated workspace write operations (`previewFile`,
 * `createEntry`, `renameEntry`, `copyIntoDir`, `trashEntry`) split from
 * `workspace-files.ts` to keep each module cohesive.
 */
export function createWorkspaceFileOpsHandlers(deps: WorkspaceFileOpsDeps): Handlers {
  const {
    getApprovedRoots,
    isExcludedForInput,
    containsExcludedForInput,
    resolveTargetInRoots,
    resolveDirectoryTargetInRoots,
    buildDisplayPath,
    dataRoot,
    trashItem,
    notifyWorkspaceChanged,
  } = deps;

  return {
    'workspace.previewFile': (input): WorkspaceFilePreviewPayload => {
      const botId = text(input.botId, 'botId', 200);
      const requested = optionalText(input.path, 'path', 4096) ?? text(input.relativePath, 'relativePath', 4096);
      const requestedSheet = optionalText(input.sheet, 'sheet', 160);
      const isRemote = input.remote === true;
      const roots = getApprovedRoots(botId, input);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
      const { realPath, relPath, matchedRoot } = resolveTargetInRoots(requested, roots, false);
      if (isExcludedForInput?.(botId, realPath, input)) {
        throw new HostError('FILE_NOT_FOUND');
      }

      let info: import('node:fs').Stats;
      try {
        info = statSync(realPath);
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');

      const name = basename(realPath);
      const ext = extname(name).toLowerCase();
      const classified = classifyAttachment(name);
      const displayPath = buildDisplayPath(roots, matchedRoot.label, relPath);
      const mtimeMs = Math.round(info.mtimeMs);

      const isPdf = classified.mimeType === 'application/pdf' || ext === '.pdf';
      const isImage = classified.kind === 'image';
      const isVideo = isInlinePlayableVideo(name, classified.mimeType);
      const isOffice = ext === '.xlsx' || ext === '.csv' || ext === '.tsv' || ext === '.docx' || ext === '.pptx';

      const isHtml = ext === '.html' || ext === '.htm';
      let renderedHtml: string | undefined;

      let body: UnifiedFilePreviewBody;
      if (isVideo) {
        if (!isRemote && info.size <= MAX_ATTACHMENT_BYTES) {
          body = { previewKind: 'video' };
        } else {
          body = {
            previewKind: 'unsupported',
            reason: info.size > MAX_ATTACHMENT_BYTES ? 'FILE_TOO_LARGE_FOR_PREVIEW' : 'BINARY_PREVIEW_UNSUPPORTED',
          };
        }
      } else if (isPdf) {
        if (!isRemote) {
          body =
            info.size <= MAX_LOCAL_PDF_PREVIEW_BYTES
              ? { previewKind: 'pdf' }
              : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        } else if (info.size <= MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES) {
          body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readFileSync(realPath), {
            isRemote: true,
          });
        } else {
          body = { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        }
      } else if (isImage) {
        const limit = isRemote ? MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES : MAX_INLINE_BINARY_PREVIEW_BYTES;
        body =
          info.size <= limit
            ? buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readFileSync(realPath), { isRemote })
            : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
      } else if (isOffice) {
        body =
          info.size <= MAX_OFFICE_PREVIEW_BYTES
            ? buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readFileSync(realPath), {
                requestedSheet,
                isRemote,
              })
            : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
      } else if (isHtml) {
        const htmlCap = isRemote ? MAX_REMOTE_HTML_PREVIEW_BYTES : MAX_HTML_PREVIEW_BYTES;
        const probeBytes = readBoundedFileBytes(realPath, Math.min(info.size, htmlCap + 1));
        body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, probeBytes, {
          requestedSheet,
          isRemote,
        });
        if (info.size > htmlCap) {
          body = { ...body, truncated: true };
        }
        if (body.previewKind === 'html' && typeof body.text === 'string' && !body.truncated) {
          const bundled = bundleWorkspaceHtmlPreview({
            rootPath: matchedRoot.root,
            relPath,
            name,
            rawHtml: body.text,
            isRemote,
            isExcluded: isExcludedForInput ? (abs) => Boolean(isExcludedForInput(botId, abs, input)) : undefined,
          });
          renderedHtml = bundled.html;
          body = {
            ...body,
            ...(bundled.blockedExternalCount > 0
              ? {
                  blockedExternalCount: bundled.blockedExternalCount,
                  blockedExternalOrigins: bundled.blockedExternalOrigins,
                }
              : {}),
          };
        }
      } else {
        const textCap = isRemote ? MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES : MAX_INLINE_TEXT_PREVIEW_BYTES;
        const probeBytes = readBoundedFileBytes(realPath, Math.min(info.size, textCap + 1));
        body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, probeBytes, {
          requestedSheet,
          isRemote,
        });
        if (
          info.size > textCap &&
          (body.previewKind === 'text' || body.previewKind === 'markdown' || body.previewKind === 'html')
        ) {
          body = { ...body, truncated: true };
        }
      }

      const editable =
        matchedRoot.writable &&
        !isRemote &&
        info.size <= MAX_LIGHT_EDIT_BYTES &&
        !body.truncated &&
        (body.previewKind === 'text' ||
          body.previewKind === 'markdown' ||
          body.previewKind === 'html' ||
          (body.previewKind === 'image' && ext === '.svg' && typeof body.text === 'string'));

      return {
        ...body,
        path: realPath,
        displayPath,
        name,
        mimeType: classified.mimeType,
        bytes: info.size,
        mtimeMs,
        writable: matchedRoot.writable && !isRemote,
        editable,
        ...(renderedHtml !== undefined ? { renderedHtml } : {}),
      };
    },

    'workspace.createEntry': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const parentPath = optionalText(input.parentPath, 'parentPath', 4096) ?? '';
      const kind = input.kind === 'directory' ? 'directory' : 'file';
      const entryName = validateWorkspaceEntryName(text(input.name, 'name', 255));
      const roots = getApprovedRoots(botId, input);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');

      const parent = resolveDirectoryTargetInRoots(parentPath, roots, true);
      const targetPath = join(parent.realPath, entryName);
      if (isExcludedForInput?.(botId, parent.realPath, input) || isExcludedForInput?.(botId, targetPath, input)) {
        throw new HostError('FILE_NOT_FOUND');
      }
      if (!within(parent.matchedRoot.root, targetPath)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      const targetRel = relative(parent.matchedRoot.root, targetPath).replace(/\\/g, '/');
      if (!targetRel || targetRel.startsWith('..') || isSensitiveWorkspacePath(targetRel)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }

      try {
        if (kind === 'directory') {
          mkdirSync(targetPath);
        } else {
          writeFileSync(targetPath, '', { encoding: 'utf8', flag: 'wx' });
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'EEXIST') throw new HostError('ALREADY_EXISTS');
        throw new HostError('RESOURCE_UNWRITABLE');
      }

      const info = statSync(targetPath);
      const displayPath = buildDisplayPath(roots, parent.matchedRoot.label, targetRel);
      notifyWorkspaceChanged?.();
      return {
        ok: true,
        entry: {
          path: targetPath,
          displayPath,
          name: entryName,
          rootLabel: parent.matchedRoot.label,
          size: kind === 'file' ? info.size : 0,
          mtimeMs: Math.round(info.mtimeMs),
          kind,
          writable: true,
        } satisfies WorkspaceFileEntryLike,
      };
    },

    'workspace.renameEntry': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const requested = text(input.path, 'path', 4096);
      const newName = validateWorkspaceEntryName(text(input.newName, 'newName', 255));
      const roots = getApprovedRoots(botId, input);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');

      const source = resolveTargetInRoots(requested, roots, true);
      if (source.realPath === source.matchedRoot.root) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      const oldDisplayPath = buildDisplayPath(roots, source.matchedRoot.label, source.relPath);
      const destPath = join(dirname(source.realPath), newName);
      if (
        isExcludedForInput?.(botId, source.realPath, input) ||
        isExcludedForInput?.(botId, destPath, input) ||
        containsExcludedForInput?.(botId, source.realPath, input) ||
        containsExcludedForInput?.(botId, destPath, input)
      ) {
        throw new HostError('FILE_NOT_FOUND');
      }
      if (!within(source.matchedRoot.root, destPath)) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      const destRel = relative(source.matchedRoot.root, destPath).replace(/\\/g, '/');
      if (!destRel || destRel.startsWith('..') || isSensitiveWorkspacePath(destRel)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }

      const srcStat = lstatSync(source.realPath);
      if (destPath !== source.realPath) {
        if (existsSync(destPath)) {
          const destStat = lstatSync(destPath);
          const sameInode = srcStat.ino === destStat.ino && srcStat.dev === destStat.dev;
          if (!sameInode) {
            throw new HostError('ALREADY_EXISTS');
          }
        }
        try {
          renameSync(source.realPath, destPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code === 'EEXIST') throw new HostError('ALREADY_EXISTS');
          throw new HostError('RESOURCE_UNWRITABLE');
        }
      }

      const finalStat = statSync(destPath);
      const kind: 'file' | 'directory' = finalStat.isDirectory() ? 'directory' : 'file';
      const displayPath = buildDisplayPath(roots, source.matchedRoot.label, destRel);
      notifyWorkspaceChanged?.();
      return {
        ok: true,
        oldDisplayPath,
        entry: {
          path: destPath,
          displayPath,
          name: newName,
          rootLabel: source.matchedRoot.label,
          size: kind === 'file' ? finalStat.size : 0,
          mtimeMs: Math.round(finalStat.mtimeMs),
          kind,
          writable: true,
        } satisfies WorkspaceFileEntryLike,
      };
    },

    'workspace.copyIntoDir': async (input) => {
      const botId = text(input.botId, 'botId', 200);
      const targetDir = optionalText(input.targetDir, 'targetDir', 4096) ?? '';
      const rawSources = Array.isArray(input.sourcePaths) ? input.sourcePaths : [];
      const sourcePaths = rawSources
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, MAX_DROP_COPY_COUNT);
      if (!sourcePaths.length) throw new HostError('INVALID_FIELD', { field: 'sourcePaths' });

      const roots = getApprovedRoots(botId, input);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');
      const destParent = resolveDirectoryTargetInRoots(targetDir, roots, true);
      if (isExcludedForInput?.(botId, destParent.realPath, input)) {
        throw new HostError('FILE_NOT_FOUND');
      }

      const copied: WorkspaceFileEntryLike[] = [];
      for (const rawSource of sourcePaths) {
        if (isSensitivePath(rawSource, dataRoot, destParent.matchedRoot.root)) {
          throw new HostError('SENSITIVE_PATH_BLOCKED');
        }
        let srcReal: string;
        let srcStat: import('node:fs').Stats;
        try {
          srcReal = realpathSync(rawSource);
          srcStat = statSync(srcReal);
        } catch {
          continue;
        }
        if (isSensitivePath(srcReal, dataRoot, destParent.matchedRoot.root)) {
          throw new HostError('SENSITIVE_PATH_BLOCKED');
        }
        if (!srcStat.isFile()) continue;
        if (srcStat.size > MAX_DROP_COPY_BYTES) {
          throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_DROP_COPY_BYTES });
        }
        const base = validateWorkspaceEntryName(basename(srcReal));
        const ext = extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;

        let chosenName = base;
        let chosenPath = '';
        let chosenRel = '';
        for (let attempt = 0; attempt <= 50; attempt++) {
          chosenName = attempt === 0 ? base : `${stem} (${attempt})${ext}`;
          const candidate = join(destParent.realPath, chosenName);
          if (!within(destParent.matchedRoot.root, candidate)) {
            throw new HostError('RESOURCE_OUT_OF_SCOPE');
          }
          const rel = relative(destParent.matchedRoot.root, candidate).replace(/\\/g, '/');
          if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) {
            throw new HostError('SENSITIVE_PATH_BLOCKED');
          }
          try {
            await copyFile(srcReal, candidate, constants.COPYFILE_EXCL);
            chosenPath = candidate;
            chosenRel = rel;
            break;
          } catch (err) {
            if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') continue;
            throw new HostError('RESOURCE_UNWRITABLE');
          }
        }
        if (!chosenPath) throw new HostError('ALREADY_EXISTS');
        const info = statSync(chosenPath);
        copied.push({
          path: chosenPath,
          displayPath: buildDisplayPath(roots, destParent.matchedRoot.label, chosenRel),
          name: chosenName,
          rootLabel: destParent.matchedRoot.label,
          size: info.size,
          mtimeMs: Math.round(info.mtimeMs),
          kind: 'file',
          writable: true,
        });
      }

      if (copied.length > 0) {
        notifyWorkspaceChanged?.();
      }
      return { ok: true, copied };
    },

    'workspace.trashEntry': async (input) => {
      if (!trashItem) throw new HostError('ACTION_UNSUPPORTED');
      const botId = text(input.botId, 'botId', 200);
      const requested = text(input.path, 'path', 4096);
      const roots = getApprovedRoots(botId, input);
      if (!roots.length) throw new HostError('WORKSPACE_NOT_BOUND');

      const target = resolveTargetInRoots(requested, roots, true);
      if (target.realPath === target.matchedRoot.root) {
        throw new HostError('RESOURCE_OUT_OF_SCOPE');
      }
      if (
        isExcludedForInput?.(botId, target.realPath, input) ||
        containsExcludedForInput?.(botId, target.realPath, input)
      ) {
        throw new HostError('FILE_NOT_FOUND');
      }
      await trashItem(target.realPath);
      notifyWorkspaceChanged?.();
      return {
        ok: true,
        displayPath: buildDisplayPath(roots, target.matchedRoot.label, target.relPath),
      };
    },
  };
}
