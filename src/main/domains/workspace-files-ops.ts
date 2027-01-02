import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, dirname, extname, join, relative } from 'node:path';
import { parseLocalFileTarget } from '@tidehand/composer-kit';
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments';
import { HostError, type Handlers } from '../../shared/host';
import { redactOutboundText } from '../channels/redact';
import { isSensitivePath } from '../policy/sensitive-paths';
import { OWNER_PRINCIPAL_ID } from '../remote/acl';
import { classifyAttachment } from './attachments';
import { integer, optionalText, text } from './common';
import {
  buildUnifiedFilePreview,
  isInlinePlayableAudio,
  isInlinePlayableVideo,
  MAX_EPUB_PREVIEW_BYTES,
  MAX_HTML_PREVIEW_BYTES,
  MAX_INLINE_BINARY_PREVIEW_BYTES,
  MAX_INLINE_TEXT_PREVIEW_BYTES,
  MAX_LOCAL_AUDIO_PREVIEW_BYTES,
  MAX_LOCAL_PDF_PREVIEW_BYTES,
  MAX_OFFICE_PREVIEW_BYTES,
  MAX_REMOTE_HTML_PREVIEW_BYTES,
  MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES,
  MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES,
  type UnifiedFilePreviewBody,
} from './file-preview';
import type { DeferredHtmlAssetDescriptor, SkippedHtmlAssetInfo } from '@tidehand/remote-protocol';
import { bundleWorkspaceHtmlPreview, bundleWorkspaceHtmlPreviewAsync } from './projects/html-preview-bundle';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';
import {
  isHardBlockedPreviewPath,
  resolveOwnerExternalFileToken,
  type WorkspaceResolveFileResult,
} from './workspace-file-resolver';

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
  relativePath?: string;
  displayPath: string;
  name: string;
  mimeType: string;
  bytes: number;
  mtimeMs: number;
  writable: boolean;
  editable: boolean;
  isExternal?: boolean;
  fileToken?: string;
  renderedHtml?: string;
  skippedAssets?: SkippedHtmlAssetInfo[];
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount?: number;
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

function readSafeBoundedBytesNoFollow(
  filePath: string,
  maxBytes: number,
  options?: { truncateAtCap?: boolean; expectedDev?: number; expectedIno?: number },
): { bytes: Buffer; info: import('node:fs').Stats } {
  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(filePath, openFlags);
  } catch {
    throw new HostError('RESOURCE_UNREADABLE');
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
    if (
      (options?.expectedDev !== undefined && info.dev !== options.expectedDev) ||
      (options?.expectedIno !== undefined && info.ino !== options.expectedIno)
    ) {
      throw new HostError('RESOURCE_UNREADABLE');
    }
    if (!options?.truncateAtCap && info.size > maxBytes) {
      throw new HostError('FILE_TOO_LARGE', { maxBytes, actualBytes: info.size });
    }
    const targetLen = Math.min(info.size, maxBytes);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const read = readSync(fd, buf, offset, targetLen - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return { bytes: offset === targetLen ? buf : buf.subarray(0, offset), info };
  } finally {
    closeSync(fd);
  }
}

function extractCallerPrincipalId(input: Record<string, unknown>): string {
  const origin = input.origin;
  if (origin && typeof origin === 'object' && !Array.isArray(origin)) {
    const raw = (origin as { principalId?: unknown }).principalId;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return OWNER_PRINCIPAL_ID;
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
  resolveFileForInput?: (input: Record<string, unknown>) => Promise<WorkspaceResolveFileResult>;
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
    resolveFileForInput,
  } = deps;

  return {
    ...(resolveFileForInput
      ? {
          'workspace.resolveFile': (input): Promise<WorkspaceResolveFileResult> => resolveFileForInput(input),
        }
      : {}),
    'workspace.previewFile': (input): WorkspaceFilePreviewPayload | Promise<WorkspaceFilePreviewPayload> => {
      const botId = text(input.botId, 'botId', 200);
      const fileToken = optionalText(input.fileToken, 'fileToken', 200);
      const requestedRaw =
        optionalText(input.path, 'path', 4096) ?? optionalText(input.relativePath, 'relativePath', 4096);
      if (!fileToken && !requestedRaw) {
        throw new HostError('INVALID_FIELD', { field: 'path' });
      }
      const requestedSheet = optionalText(input.sheet, 'sheet', 160);
      const requestedChapter = input.chapter !== undefined ? integer(input.chapter, 'chapter', 1, 10_000) : undefined;
      const isRemote = input.remote === true || Boolean(input.origin);
      const principalId = extractCallerPrincipalId(input);
      const isOwner = principalId === OWNER_PRINCIPAL_ID;
      const maskForCaller = (ownerCode: string): never => {
        throw new HostError(isOwner ? ownerCode : 'FILE_NOT_FOUND');
      };

      let realPath: string;
      let relPath = '';
      let displayPath: string;
      let matchedRoot: ApprovedWorkspaceRoot | undefined;
      let isExternal = false;

      if (fileToken) {
        const extTarget = resolveOwnerExternalFileToken({ token: fileToken, botId, principalId, dataRoot });
        if (!extTarget) throw new HostError('FILE_NOT_FOUND');
        realPath = extTarget.realPath;
        displayPath = extTarget.displayPath;
        isExternal = true;
      } else {
        const parsedTarget = parseLocalFileTarget(requestedRaw!);
        if (!parsedTarget) {
          throw new HostError(isOwner ? 'INVALID_FIELD' : 'FILE_NOT_FOUND');
        }
        const requested = parsedTarget.cleanPath;
        const roots = getApprovedRoots(botId, input);
        if (!roots.length) maskForCaller('WORKSPACE_NOT_BOUND');
        let resolved: { realPath: string; relPath: string; matchedRoot: ApprovedWorkspaceRoot };
        try {
          resolved = resolveTargetInRoots(requested, roots, false);
        } catch (err) {
          if (!isOwner) throw new HostError('FILE_NOT_FOUND');
          throw err;
        }
        realPath = resolved.realPath;
        relPath = resolved.relPath;
        matchedRoot = resolved.matchedRoot;
        displayPath = buildDisplayPath(roots, matchedRoot.label, relPath);
        if (isExcludedForInput?.(botId, realPath, input)) {
          throw new HostError('FILE_NOT_FOUND');
        }
      }

      if (isHardBlockedPreviewPath(realPath, relPath || undefined, { dataRoot, workspacePath: matchedRoot?.root })) {
        maskForCaller('SENSITIVE_PATH_BLOCKED');
      }

      let info: import('node:fs').Stats;
      try {
        info = statSync(realPath);
      } catch {
        maskForCaller('RESOURCE_UNREADABLE');
      }
      if (!info!.isFile()) maskForCaller('RESOURCE_UNREADABLE');

      const readNoFollow = (cap: number, truncateAtCap = false): Buffer =>
        readSafeBoundedBytesNoFollow(realPath, cap, {
          truncateAtCap,
          expectedDev: info!.dev,
          expectedIno: info!.ino,
        }).bytes;

      const name = basename(realPath);
      const ext = extname(name).toLowerCase();
      const classified = classifyAttachment(name);
      const mtimeMs = Math.round(info!.mtimeMs);

      const isPdf = classified.mimeType === 'application/pdf' || ext === '.pdf';
      const isImage = classified.kind === 'image';
      const isVideo = isInlinePlayableVideo(name, classified.mimeType);
      const isAudio = isInlinePlayableAudio(name, classified.mimeType);
      const isOffice = ext === '.xlsx' || ext === '.csv' || ext === '.tsv' || ext === '.docx' || ext === '.pptx';
      const isEpub = ext === '.epub';
      const isHtml = ext === '.html' || ext === '.htm';
      let renderedHtml: string | undefined;
      let skippedAssets: SkippedHtmlAssetInfo[] | undefined;
      let deferredAssets: DeferredHtmlAssetDescriptor[] | undefined;
      let optimizedAssetCount: number | undefined;
      let pendingRemoteHtmlBundle: ReturnType<typeof bundleWorkspaceHtmlPreviewAsync> | undefined;

      let body: UnifiedFilePreviewBody;
      if (isVideo) {
        if (info!.size > MAX_ATTACHMENT_BYTES) {
          body = { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        } else if (isRemote) {
          body = { previewKind: 'video', reason: 'TRANSFER_REQUIRED' };
        } else {
          body = { previewKind: 'video' };
        }
      } else if (isAudio) {
        const audioCap = isRemote ? MAX_ATTACHMENT_BYTES : MAX_LOCAL_AUDIO_PREVIEW_BYTES;
        if (info!.size > audioCap) {
          body = { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        } else if (isRemote) {
          body = { previewKind: 'audio', reason: 'TRANSFER_REQUIRED' };
        } else {
          body = { previewKind: 'audio' };
        }
      } else if (isPdf) {
        if (!isRemote) {
          body =
            info!.size <= MAX_LOCAL_PDF_PREVIEW_BYTES
              ? { previewKind: 'pdf' }
              : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        } else if (info!.size <= MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES) {
          body = buildUnifiedFilePreview(
            { name, mimeType: classified.mimeType },
            readNoFollow(MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES),
            { isRemote: true },
          );
        } else if (info!.size <= MAX_LOCAL_PDF_PREVIEW_BYTES) {
          body = { previewKind: 'pdf', reason: 'TRANSFER_REQUIRED' };
        } else {
          body = { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        }
      } else if (isImage) {
        const limit = isRemote ? MAX_REMOTE_INLINE_BINARY_PREVIEW_BYTES : MAX_INLINE_BINARY_PREVIEW_BYTES;
        if (info!.size <= limit) {
          body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readNoFollow(limit), { isRemote });
        } else if (isRemote && info!.size <= MAX_ATTACHMENT_BYTES) {
          body = { previewKind: 'image', reason: 'TRANSFER_REQUIRED' };
        } else {
          body = { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
        }
      } else if (isOffice) {
        body =
          info!.size <= MAX_OFFICE_PREVIEW_BYTES
            ? buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readNoFollow(MAX_OFFICE_PREVIEW_BYTES), {
                requestedSheet,
                isRemote,
              })
            : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
      } else if (isEpub) {
        body =
          info!.size <= MAX_EPUB_PREVIEW_BYTES
            ? buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, readNoFollow(MAX_EPUB_PREVIEW_BYTES), {
                requestedChapter,
                isRemote,
              })
            : { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW' };
      } else if (isHtml) {
        const htmlCap = isRemote ? MAX_REMOTE_HTML_PREVIEW_BYTES : MAX_HTML_PREVIEW_BYTES;
        const probeBytes = readNoFollow(Math.min(info!.size, htmlCap + 1), true);
        body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, probeBytes, {
          requestedSheet,
          isRemote,
        });
        if (info!.size > htmlCap) {
          body = { ...body, truncated: true };
        }
        if (body.previewKind === 'html' && typeof body.text === 'string' && !body.truncated && matchedRoot) {
          if (isRemote) {
            const rawTextBytes = Buffer.byteLength(body.text, 'utf8');
            // Reserve space so `text + renderedHtml` combined strictly stays below the 700 KiB gateway ceiling.
            const remainingBudgetForRendered = MAX_REMOTE_HTML_PREVIEW_BYTES - rawTextBytes;
            if (remainingBudgetForRendered >= rawTextBytes) {
              pendingRemoteHtmlBundle = bundleWorkspaceHtmlPreviewAsync({
                rootPath: matchedRoot.root,
                relPath,
                name,
                rawHtml: body.text,
                isRemote: true,
                preferDeferredAssets: input.preferDeferredAssets === true,
                maxTotalBytes: remainingBudgetForRendered,
                dataRoot,
                scopeId: botId,
                isExcluded: isExcludedForInput ? (abs) => Boolean(isExcludedForInput(botId, abs, input)) : undefined,
              });
            }
          } else {
            const bundled = bundleWorkspaceHtmlPreview({
              rootPath: matchedRoot.root,
              relPath,
              name,
              rawHtml: body.text,
              isRemote: false,
              isExcluded: isExcludedForInput ? (abs) => Boolean(isExcludedForInput(botId, abs, input)) : undefined,
            });
            renderedHtml = bundled.html;
            if (bundled.skippedAssets && bundled.skippedAssets.length > 0) skippedAssets = bundled.skippedAssets;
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
        }
      } else {
        const textCap = isRemote ? MAX_REMOTE_INLINE_TEXT_PREVIEW_BYTES : MAX_INLINE_TEXT_PREVIEW_BYTES;
        const probeBytes = readNoFollow(Math.min(info!.size, textCap + 1), true);
        body = buildUnifiedFilePreview({ name, mimeType: classified.mimeType }, probeBytes, {
          requestedSheet,
          isRemote,
        });
        if (
          info!.size > textCap &&
          (body.previewKind === 'text' || body.previewKind === 'markdown' || body.previewKind === 'html')
        ) {
          body = { ...body, truncated: true };
        }
        if (isRemote && typeof body.text === 'string') {
          body = { ...body, text: redactOutboundText(body.text) };
        }
      }

      const writable = Boolean(matchedRoot?.writable) && !isRemote && !isExternal;
      const editable =
        writable &&
        info!.size <= MAX_LIGHT_EDIT_BYTES &&
        !body.truncated &&
        (body.previewKind === 'text' ||
          body.previewKind === 'markdown' ||
          body.previewKind === 'html' ||
          (body.previewKind === 'image' && ext === '.svg' && typeof body.text === 'string'));

      const buildResult = (override?: {
        body: UnifiedFilePreviewBody;
        renderedHtml?: string;
        skippedAssets?: SkippedHtmlAssetInfo[];
        deferredAssets?: DeferredHtmlAssetDescriptor[];
        optimizedAssetCount?: number;
      }): WorkspaceFilePreviewPayload => ({
        ...(override?.body ?? body),
        path: isRemote ? displayPath : realPath,
        ...(relPath ? { relativePath: relPath } : {}),
        displayPath,
        name,
        mimeType: classified.mimeType,
        bytes: info!.size,
        mtimeMs,
        writable,
        editable,
        ...(isExternal ? { isExternal: true } : {}),
        ...(fileToken ? { fileToken } : {}),
        ...((override?.renderedHtml ?? renderedHtml) !== undefined
          ? { renderedHtml: override?.renderedHtml ?? renderedHtml }
          : {}),
        ...((override?.skippedAssets ?? skippedAssets)
          ? { skippedAssets: override?.skippedAssets ?? skippedAssets }
          : {}),
        ...((override?.deferredAssets ?? deferredAssets)
          ? { deferredAssets: override?.deferredAssets ?? deferredAssets }
          : {}),
        ...((override?.optimizedAssetCount ?? optimizedAssetCount)
          ? { optimizedAssetCount: override?.optimizedAssetCount ?? optimizedAssetCount }
          : {}),
      });

      if (pendingRemoteHtmlBundle) {
        return pendingRemoteHtmlBundle.then((bundled) =>
          buildResult({
            body: {
              ...body,
              ...(bundled.blockedExternalCount > 0
                ? {
                    blockedExternalCount: bundled.blockedExternalCount,
                    blockedExternalOrigins: bundled.blockedExternalOrigins,
                  }
                : {}),
            },
            renderedHtml: bundled.html,
            skippedAssets:
              bundled.skippedAssets && bundled.skippedAssets.length > 0 ? bundled.skippedAssets : undefined,
            deferredAssets:
              bundled.deferredAssets && bundled.deferredAssets.length > 0 ? bundled.deferredAssets : undefined,
            optimizedAssetCount:
              bundled.optimizedAssetCount && bundled.optimizedAssetCount > 0 ? bundled.optimizedAssetCount : undefined,
          }),
        );
      }

      return buildResult();
    },

    'workspace.downloadInit': (input) => {
      const botId = text(input.botId, 'botId', 200);
      const fileToken = optionalText(input.fileToken, 'fileToken', 200);
      const requestedRaw =
        optionalText(input.relativePath, 'relativePath', 4096) ?? optionalText(input.path, 'path', 4096);
      if (!fileToken && !requestedRaw) {
        throw new HostError('INVALID_FIELD', { field: 'relativePath' });
      }
      const principalId = extractCallerPrincipalId(input);
      const isOwner = principalId === OWNER_PRINCIPAL_ID;
      const maskForCaller = (ownerCode: string): never => {
        throw new HostError(isOwner ? ownerCode : 'FILE_NOT_FOUND');
      };

      let realPath: string;
      let relPath = '';
      let displayPath: string;
      let matchedRoot: ApprovedWorkspaceRoot | undefined;

      if (fileToken) {
        const extTarget = resolveOwnerExternalFileToken({ token: fileToken, botId, principalId, dataRoot });
        if (!extTarget) throw new HostError('FILE_NOT_FOUND');
        realPath = extTarget.realPath;
        displayPath = extTarget.displayPath;
      } else {
        const parsedTarget = parseLocalFileTarget(requestedRaw!);
        if (!parsedTarget) {
          throw new HostError(isOwner ? 'INVALID_FIELD' : 'FILE_NOT_FOUND');
        }
        const requested = parsedTarget.cleanPath;
        const roots = getApprovedRoots(botId, input);
        if (!roots.length) maskForCaller('WORKSPACE_NOT_BOUND');
        let resolved: { realPath: string; relPath: string; matchedRoot: ApprovedWorkspaceRoot };
        try {
          resolved = resolveTargetInRoots(requested, roots, false);
        } catch (err) {
          if (!isOwner) throw new HostError('FILE_NOT_FOUND');
          throw err;
        }
        realPath = resolved.realPath;
        relPath = resolved.relPath;
        matchedRoot = resolved.matchedRoot;
        displayPath = buildDisplayPath(roots, matchedRoot.label, relPath);
        if (isExcludedForInput?.(botId, realPath, input)) {
          throw new HostError('FILE_NOT_FOUND');
        }
      }

      if (isHardBlockedPreviewPath(realPath, relPath || undefined, { dataRoot, workspacePath: matchedRoot?.root })) {
        maskForCaller('SENSITIVE_PATH_BLOCKED');
      }

      let preStat: import('node:fs').Stats;
      try {
        preStat = statSync(realPath);
      } catch {
        maskForCaller('RESOURCE_UNREADABLE');
      }
      if (!preStat!.isFile()) maskForCaller('RESOURCE_UNREADABLE');

      const { bytes } = readSafeBoundedBytesNoFollow(realPath, MAX_ATTACHMENT_BYTES, {
        expectedDev: preStat!.dev,
        expectedIno: preStat!.ino,
      });
      const name = basename(realPath);
      const classified = classifyAttachment(name);
      return {
        botId,
        relativePath: relPath || displayPath,
        displayPath,
        name,
        mimeType: classified.mimeType || 'application/octet-stream',
        bytes,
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
