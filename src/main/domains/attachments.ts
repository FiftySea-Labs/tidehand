import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import {
  HostError,
  type AttachmentKind,
  type AttachmentMeta,
  type AttachmentOrigin,
  type Data,
  type Handlers,
  type ObjectRef,
  type PromptPart,
  type Store,
} from '../../shared/host';
import { OWNER_PRINCIPAL_ID } from '../remote/acl/types';
import {
  formatAnnotationPromptHint,
  sanitizeAnnotationSummary,
  type ImageAnnotationSummary,
} from '../../shared/image-annotation';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  queryAttachmentsByGroupChat,
  queryAttachmentsByGroupSession,
  queryAttachmentsBySession,
} from '../storage/domain-indexed-queries';
import { object, optionalText, text } from './common';
import { parseImageDimensions } from './image-dimensions';
import { safeRealpathSync } from './safe-realpath';

import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE } from '../../shared/attachments';
import { buildUnifiedFilePreview, isInlinePlayableVideo } from './file-preview';
export { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_MESSAGE };
const MAX_INLINE_TEXT_PREVIEW = 32_000;
const MAX_PREVIEW_BYTES = 15 * 1024 * 1024;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.svg']);
const TEXT_EXTS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.csv',
  '.tsv',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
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
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.zsh',
  '.bash',
  '.sql',
  '.graphql',
  '.env',
  '.ini',
  '.conf',
  '.log',
  '.diff',
  '.patch',
]);
const KNOWN_TEXT_NAMES = new Set(['dockerfile', 'makefile', 'procfile', 'readme', 'license', '.gitignore']);
const DANGEROUS_EXTS = new Set([
  '.app',
  '.bat',
  '.cmd',
  '.com',
  '.command',
  '.cpl',
  '.dmg',
  '.exe',
  '.hta',
  '.jar',
  '.jnlp',
  '.lnk',
  '.msi',
  '.msp',
  '.pkg',
  '.ps1',
  '.reg',
  '.scr',
  '.sh',
  '.vbs',
  '.vbe',
  '.wsf',
]);

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.epub': 'application/epub+zip',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.svg': 'image/svg+xml',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.py': 'text/x-python',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.m4v': 'video/x-m4v',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.ogv': 'video/ogg',
  '.avi': 'video/x-msvideo',
};

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw.trim())
    .replace(/[\u0000-\u001f/\\]/g, '_')
    .slice(0, 180);
  if (!base || base === '.' || base === '..') return 'attachment';
  return base;
}

export function classifyAttachment(
  name: string,
  mimeType?: string,
): { kind: AttachmentKind; mimeType: string; dangerous: boolean } {
  const ext = extname(name).toLowerCase();
  const lower = name.toLowerCase();
  const dangerous = DANGEROUS_EXTS.has(ext);
  const normalizedInputMime = mimeType && /^[\w.+-]+\/[\w.+-]+$/i.test(mimeType) ? mimeType.toLowerCase() : undefined;
  const isGenericBinaryMime =
    normalizedInputMime === 'application/octet-stream' || normalizedInputMime === 'binary/octet-stream';
  const resolvedMime =
    (!isGenericBinaryMime ? normalizedInputMime : undefined) ??
    MIME_BY_EXT[ext] ??
    normalizedInputMime ??
    'application/octet-stream';
  if (IMAGE_EXTS.has(ext) || resolvedMime.startsWith('image/')) {
    return { kind: 'image', mimeType: resolvedMime, dangerous };
  }
  if (ext === '.pdf' || resolvedMime === 'application/pdf') {
    return { kind: 'pdf', mimeType: 'application/pdf', dangerous };
  }
  if (
    TEXT_EXTS.has(ext) ||
    KNOWN_TEXT_NAMES.has(lower) ||
    resolvedMime.startsWith('text/') ||
    resolvedMime === 'application/json'
  ) {
    return { kind: 'text', mimeType: resolvedMime, dangerous };
  }
  return { kind: 'file', mimeType: resolvedMime, dangerous };
}

function normalizeOwner(ownerOrBotId: ObjectRef | string): ObjectRef {
  if (typeof ownerOrBotId === 'string') return { kind: 'bot', id: ownerOrBotId };
  return ownerOrBotId;
}

function resolveOwnerInput(input: Data): ObjectRef {
  if (input.owner !== undefined) {
    const raw = object(input.owner, 'owner');
    const kind = raw.kind;
    if (kind !== 'bot' && kind !== 'flow') throw new HostError('INVALID_FIELD', { field: 'owner' });
    return { kind, id: text(raw.id, 'owner.id', 200) };
  }
  return { kind: 'bot', id: text(input.botId, 'botId', 200) };
}

function matchesOwner(meta: AttachmentMeta, owner: ObjectRef): boolean {
  if (meta.owner) return meta.owner.kind === owner.kind && meta.owner.id === owner.id;
  return owner.kind === 'bot' && meta.botId === owner.id;
}

export interface GroupAttachmentScope {
  readonly groupChatId: string;
  readonly groupSessionId: string;
  readonly botId: string;
}

function matchesGroupScope(meta: AttachmentMeta, scope: GroupAttachmentScope): boolean {
  if (meta.groupChatId === scope.groupChatId) {
    return !meta.sessionId || meta.sessionId === scope.groupSessionId;
  }
  // Backward compatibility for unmigrated attachments uploaded before group binding existed.
  if (!meta.groupChatId && !meta.sessionId && matchesOwner(meta, { kind: 'bot', id: scope.botId })) {
    return true;
  }
  return false;
}

/**
 * Managed per-executor local attachment store with strict path verification,
 * atomic persistence, dangerous extension tagging, and multimodal prompt projection.
 */
export function createAttachments(store: Store, root?: string, assertOwner?: (owner: ObjectRef) => void) {
  const memoryBlobs = new Map<string, Buffer>();
  const dir = root ? join(root, 'attachments') : undefined;
  const viewDir = root ? join(root, 'attachment-views') : undefined;
  if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (viewDir) mkdirSync(viewDir, { recursive: true, mode: 0o700 });

  function blobPath(id: string): string | undefined {
    if (!dir || !/^[0-9a-f-]{36}$/.test(id)) return undefined;
    return join(dir, id);
  }

  /**
   * Materializes a read-only named view preserving the original filename and extension
   * (e.g. `<root>/attachment-views/<uuid>/bundle.zip`) via zero-copy hard link (falling
   * back to atomic copy across devices) so sandboxed shell commands and skill installers
   * can access the attachment directly without lifting isolation on `attachments/`.
   */
  function materializeReadablePath(meta: AttachmentMeta): string | undefined {
    const blob = blobPath(meta.id);
    if (!blob || !viewDir || !existsSync(blob)) return undefined;
    const itemDir = join(viewDir, meta.id);
    const safeName = sanitizeFileName(meta.name);
    const dest = join(itemDir, safeName);
    try {
      if (existsSync(dest) && statSync(dest).size === meta.bytes) {
        return safeRealpathSync(dest);
      }
      mkdirSync(itemDir, { recursive: true, mode: 0o700 });
      try {
        if (existsSync(dest)) rmSync(dest, { force: true });
        linkSync(blob, dest);
      } catch {
        const tmp = join(itemDir, `.${meta.id}.tmp`);
        copyFileSync(blob, tmp);
        renameSync(tmp, dest);
      }
      return safeRealpathSync(dest);
    } catch {
      return blob;
    }
  }

  function writeBlob(id: string, bytes: Buffer): void {
    const dest = blobPath(id);
    if (!dest) {
      memoryBlobs.set(id, Buffer.from(bytes));
      return;
    }
    const tmp = join(dirname(dest), `.${id}.tmp`);
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, dest);
  }

  function readBlob(meta: AttachmentMeta): Buffer {
    const dest = blobPath(meta.id);
    if (!dest) {
      const mem = memoryBlobs.get(meta.id);
      if (!mem) throw new HostError('ATTACHMENT_UNAVAILABLE');
      return mem;
    }
    let fd: number | undefined;
    try {
      fd = openSync(dest, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size !== meta.bytes) throw new HostError('ATTACHMENT_CHANGED');
      const bytes = readFileSync(fd);
      if (sha256(bytes) !== meta.sha256) throw new HostError('ATTACHMENT_CHANGED');
      return bytes;
    } catch (error) {
      if (error instanceof HostError) throw error;
      throw new HostError('ATTACHMENT_UNAVAILABLE');
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  function getScoped(owner: ObjectRef, attachmentId: string): AttachmentMeta {
    const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
    if (!meta || !matchesOwner(meta, owner)) throw new HostError('ATTACHMENT_NOT_FOUND');
    return meta;
  }

  function stageBytes(
    owner: ObjectRef,
    rawName: string,
    bytes: Buffer,
    providedMime?: string,
    extras?: {
      annotationSummary?: ImageAnnotationSummary;
      originalAttachmentId?: string;
      sessionId?: string;
      groupChatId?: string;
      messageId?: string;
      runId?: string;
      uploadedByPrincipalId?: string;
      origin?: AttachmentOrigin;
      caption?: string;
    },
  ): AttachmentMeta {
    assertOwner?.(owner);
    if (bytes.length === 0) throw new HostError('ATTACHMENT_EMPTY');
    if (bytes.length > MAX_ATTACHMENT_BYTES)
      throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_ATTACHMENT_BYTES });
    const name = sanitizeFileName(rawName);
    const { kind, mimeType, dangerous } = classifyAttachment(name, providedMime);
    const id = randomUUID();
    writeBlob(id, bytes);
    const dims = kind === 'image' ? parseImageDimensions(bytes) : undefined;
    const resolvedOrigin: AttachmentOrigin =
      extras?.origin ??
      (extras?.originalAttachmentId || extras?.annotationSummary
        ? 'annotation'
        : extras?.runId
          ? 'deliverable'
          : 'upload');
    const cleanCaption = extras?.caption?.trim().slice(0, 240);
    const meta: AttachmentMeta = {
      id,
      botId: owner.kind === 'bot' ? owner.id : '',
      owner,
      ...(extras?.sessionId ? { sessionId: extras.sessionId } : {}),
      ...(extras?.groupChatId ? { groupChatId: extras.groupChatId } : {}),
      ...(extras?.messageId ? { messageId: extras.messageId } : {}),
      ...(extras?.runId ? { runId: extras.runId } : {}),
      uploadedByPrincipalId:
        typeof extras?.uploadedByPrincipalId === 'string' && extras.uploadedByPrincipalId.trim()
          ? extras.uploadedByPrincipalId.trim()
          : OWNER_PRINCIPAL_ID,
      origin: resolvedOrigin,
      ...(cleanCaption ? { caption: cleanCaption } : {}),
      name,
      mimeType,
      bytes: bytes.length,
      kind,
      ...(dims ? { width: dims.width, height: dims.height } : {}),
      ...(dangerous ? { dangerous: true } : {}),
      ...(kind === 'image' && extras?.annotationSummary ? { annotationSummary: extras.annotationSummary } : {}),
      ...(extras?.originalAttachmentId ? { originalAttachmentId: extras.originalAttachmentId } : {}),
      sha256: sha256(bytes),
      createdAt: Date.now(),
    };
    return store.put<AttachmentMeta>(STORE_TABLES.attachments, meta);
  }

  function updateMetadata(
    attachmentId: string,
    patch: Partial<Pick<AttachmentMeta, 'sessionId' | 'groupChatId' | 'messageId' | 'runId' | 'origin' | 'caption'>>,
  ): AttachmentMeta | undefined {
    const existing = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
    if (!existing) return undefined;
    const next: AttachmentMeta = {
      ...existing,
      ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
      ...(patch.groupChatId !== undefined ? { groupChatId: patch.groupChatId } : {}),
      ...(patch.messageId !== undefined ? { messageId: patch.messageId } : {}),
      ...(patch.runId !== undefined ? { runId: patch.runId } : {}),
      ...(patch.origin !== undefined ? { origin: patch.origin } : {}),
      ...(patch.caption !== undefined ? { caption: patch.caption } : {}),
    };
    return store.put<AttachmentMeta>(STORE_TABLES.attachments, next);
  }

  function blobExists(attachmentId: string): boolean {
    const dest = blobPath(attachmentId);
    if (!dest) return memoryBlobs.has(attachmentId);
    return existsSync(dest);
  }

  function bindToSession(botId: string, sessionId: string, attachmentIds: string[]): AttachmentMeta[] {
    if (attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new HostError('TOO_MANY_ATTACHMENTS', { max: MAX_ATTACHMENTS_PER_MESSAGE });
    }
    const owner: ObjectRef = { kind: 'bot', id: botId };
    const seen = new Set<string>();
    const results: AttachmentMeta[] = [];
    for (const rawId of attachmentIds) {
      const attachmentId = text(rawId, 'attachmentId', 200);
      if (seen.has(attachmentId)) continue;
      seen.add(attachmentId);
      const meta = getScoped(owner, attachmentId);
      if (meta.sessionId && meta.sessionId !== sessionId) throw new HostError('ATTACHMENT_NOT_FOUND');
      const bound =
        meta.sessionId === sessionId
          ? meta
          : store.put<AttachmentMeta>(STORE_TABLES.attachments, { ...meta, sessionId });
      results.push(bound);
    }
    return results;
  }

  function bindToGroupSession(params: {
    groupChatId: string;
    groupSessionId: string;
    memberBotIds: readonly string[];
    attachmentIds: readonly string[];
    principalId?: string;
    messageId?: string;
  }): AttachmentMeta[] {
    if (params.attachmentIds.length > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new HostError('TOO_MANY_ATTACHMENTS', { max: MAX_ATTACHMENTS_PER_MESSAGE });
    }
    const memberSet = new Set(params.memberBotIds);
    const seen = new Set<string>();
    const results: AttachmentMeta[] = [];
    for (const rawId of params.attachmentIds) {
      const attachmentId = text(rawId, 'attachmentId', 200);
      if (seen.has(attachmentId)) continue;
      seen.add(attachmentId);
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta) throw new HostError('ATTACHMENT_NOT_FOUND');
      // Prevent cross-session and cross-group attachment hijacking.
      if (meta.sessionId && meta.sessionId !== params.groupSessionId) {
        throw new HostError('ATTACHMENT_NOT_FOUND');
      }
      if (meta.groupChatId && meta.groupChatId !== params.groupChatId) {
        throw new HostError('ATTACHMENT_NOT_FOUND');
      }
      if (meta.groupChatId !== params.groupChatId) {
        const belongsToMember = meta.owner
          ? meta.owner.kind === 'bot' && memberSet.has(meta.owner.id)
          : Boolean(meta.botId && memberSet.has(meta.botId));
        if (!belongsToMember) throw new HostError('ATTACHMENT_NOT_FOUND');
      }
      if (params.principalId && params.principalId !== 'owner' && meta.uploadedByPrincipalId !== params.principalId) {
        throw new HostError('ATTACHMENT_NOT_FOUND');
      }
      const next: AttachmentMeta = {
        ...meta,
        groupChatId: params.groupChatId,
        sessionId: params.groupSessionId,
        ...(params.messageId ? { messageId: params.messageId } : {}),
        origin: meta.origin ?? 'upload',
      };
      results.push(store.put<AttachmentMeta>(STORE_TABLES.attachments, next));
    }
    return results;
  }

  function projectAttachmentsForPrompt(metas: readonly AttachmentMeta[]): {
    parts: PromptPart[];
    hasImages: boolean;
    textSummary: string;
  } {
    const parts: PromptPart[] = [];
    const lines: string[] = [];
    let hasImages = false;
    for (const meta of metas) {
      const localPath =
        materializeReadablePath(meta) ?? blobPath(meta.id) ?? `memory://attachments/${meta.id}/${meta.name}`;
      const isZipFile = extname(meta.name).toLowerCase() === '.zip' || meta.mimeType === 'application/zip';
      if (meta.kind === 'image') {
        hasImages = true;
        parts.push({ type: 'image', attachmentId: meta.id, path: localPath, mimeType: meta.mimeType, name: meta.name });
        const annotationHint = meta.annotationSummary
          ? formatAnnotationPromptHint(meta.name, meta.annotationSummary)
          : '';
        lines.push(
          annotationHint
            ? `- [Image] ${meta.name} (${meta.mimeType}, ${meta.bytes} bytes)\n  ${annotationHint}`
            : `- [Image] ${meta.name} (${meta.mimeType}, ${meta.bytes} bytes)`,
        );
      } else {
        let inlineExcerpt: string | undefined;
        if (meta.kind === 'text' && meta.bytes <= MAX_INLINE_TEXT_PREVIEW * 2) {
          try {
            const content = readBlob(meta).toString('utf8');
            inlineExcerpt = content.slice(0, MAX_INLINE_TEXT_PREVIEW);
          } catch {
            inlineExcerpt = undefined;
          }
        }
        parts.push({
          type: 'file',
          attachmentId: meta.id,
          path: localPath,
          mimeType: meta.mimeType,
          name: meta.name,
          ...(inlineExcerpt ? { inlineExcerpt } : {}),
        });
        lines.push(
          inlineExcerpt
            ? `- [File: ${meta.name}]\n\`\`\`\n${inlineExcerpt}\n\`\`\``
            : isZipFile
              ? `- [File] ${meta.name} (${meta.mimeType}, ${meta.bytes} bytes, read-only path: ${localPath} — accessible in run_shell e.g. unzip into workspace, or pass directly to create_skill({ sourcePath }) if installing a skill package)`
              : `- [File] ${meta.name} (${meta.mimeType}, ${meta.bytes} bytes, read-only path: ${localPath})`,
        );
      }
    }
    return {
      parts,
      hasImages,
      textSummary: lines.length ? `Attached files:\n${lines.join('\n')}` : '',
    };
  }

  function resolveForPrompt(
    ownerOrBotId: ObjectRef | string,
    attachmentIds: string[],
  ): { parts: PromptPart[]; hasImages: boolean; textSummary: string } {
    if (!attachmentIds.length) return { parts: [], hasImages: false, textSummary: '' };
    const owner = normalizeOwner(ownerOrBotId);
    const matched: AttachmentMeta[] = [];
    for (const attachmentId of attachmentIds) {
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesOwner(meta, owner)) continue;
      matched.push(meta);
    }
    return projectAttachmentsForPrompt(matched);
  }

  function resolveForGroupPrompt(
    scope: GroupAttachmentScope,
    attachmentIds: readonly string[],
  ): { parts: PromptPart[]; hasImages: boolean; textSummary: string } {
    if (!attachmentIds.length) return { parts: [], hasImages: false, textSummary: '' };
    const matched: AttachmentMeta[] = [];
    for (const attachmentId of attachmentIds) {
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesGroupScope(meta, scope)) continue;
      matched.push(meta);
    }
    return projectAttachmentsForPrompt(matched);
  }

  function purgeAttachmentRecord(meta: AttachmentMeta): void {
    store.remove(STORE_TABLES.attachments, meta.id);
    const dest = blobPath(meta.id);
    if (dest) rmSync(dest, { force: true });
    if (viewDir) rmSync(join(viewDir, meta.id), { recursive: true, force: true });
    memoryBlobs.delete(meta.id);
  }

  function removeUnboundAttachments(ownerOrBotId: ObjectRef | string, attachmentIds: readonly string[]): void {
    const owner = normalizeOwner(ownerOrBotId);
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !attachmentId.trim()) continue;
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesOwner(meta, owner) || meta.sessionId || meta.runId) continue;
      purgeAttachmentRecord(meta);
    }
  }

  function removeSessionAttachments(botId: string, sessionId: string): void {
    const owner: ObjectRef = { kind: 'bot', id: botId };
    for (const meta of queryAttachmentsBySession<AttachmentMeta>(store, sessionId)) {
      if (!matchesOwner(meta, owner)) continue;
      purgeAttachmentRecord(meta);
    }
  }

  function removeGroupSessionAttachments(groupChatId: string, groupSessionId: string): void {
    for (const meta of queryAttachmentsByGroupSession<AttachmentMeta>(store, groupChatId, groupSessionId)) {
      purgeAttachmentRecord(meta);
    }
  }

  function removeGroupAttachments(groupChatId: string): void {
    for (const meta of queryAttachmentsByGroupChat<AttachmentMeta>(store, groupChatId)) {
      purgeAttachmentRecord(meta);
    }
  }

  function readAttachmentFilePath(
    ownerOrBotId: ObjectRef | string,
    attachmentId: string,
  ): { meta: AttachmentMeta; path?: string } {
    const meta = getScoped(normalizeOwner(ownerOrBotId), attachmentId);
    return { meta, path: materializeReadablePath(meta) ?? blobPath(meta.id) };
  }

  function resolveSessionAttachmentViews(
    ownerOrBotId: ObjectRef | string,
    attachmentIds: readonly string[],
  ): Array<{ id: string; name: string; mimeType: string; bytes: number; kind: AttachmentKind; path: string }> {
    if (!attachmentIds.length) return [];
    const owner = normalizeOwner(ownerOrBotId);
    const seen = new Set<string>();
    const views: Array<{
      id: string;
      name: string;
      mimeType: string;
      bytes: number;
      kind: AttachmentKind;
      path: string;
    }> = [];
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !attachmentId.trim() || seen.has(attachmentId)) continue;
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesOwner(meta, owner)) continue;
      const viewPath = materializeReadablePath(meta) ?? blobPath(meta.id);
      if (!viewPath) continue;
      seen.add(attachmentId);
      views.push({
        id: meta.id,
        name: meta.name,
        mimeType: meta.mimeType,
        bytes: meta.bytes,
        kind: meta.kind,
        path: viewPath,
      });
    }
    return views;
  }

  function collectRealFilePaths(metas: readonly AttachmentMeta[]): string[] {
    const seen = new Set<string>();
    const paths: string[] = [];
    const pushReal = (candidate: string | undefined) => {
      if (!candidate) return;
      try {
        const real = safeRealpathSync(candidate);
        if (!statSync(real).isFile() || seen.has(real)) return;
        seen.add(real);
        paths.push(real);
      } catch {
        // Ignore missing/evicted blobs.
      }
    };
    for (const meta of metas) {
      pushReal(materializeReadablePath(meta));
      pushReal(blobPath(meta.id));
    }
    return paths;
  }

  function resolveFilePaths(ownerOrBotId: ObjectRef | string, attachmentIds: readonly string[]): string[] {
    if (!attachmentIds.length) return [];
    const owner = normalizeOwner(ownerOrBotId);
    const matched: AttachmentMeta[] = [];
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !attachmentId.trim()) continue;
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesOwner(meta, owner)) continue;
      matched.push(meta);
    }
    return collectRealFilePaths(matched);
  }

  function resolveGroupFilePaths(scope: GroupAttachmentScope, attachmentIds: readonly string[]): string[] {
    if (!attachmentIds.length) return [];
    const matched: AttachmentMeta[] = [];
    for (const attachmentId of attachmentIds) {
      if (typeof attachmentId !== 'string' || !attachmentId.trim()) continue;
      const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, attachmentId);
      if (!meta || !matchesGroupScope(meta, scope)) continue;
      matched.push(meta);
    }
    return collectRealFilePaths(matched);
  }

  const handlers: Handlers = {
    'attachments.stageFromPath': (input) => {
      const owner = resolveOwnerInput(input);
      const requested = text(input.path, 'path', 4096);
      if (!isAbsolute(requested)) throw new HostError('INVALID_FIELD', { field: 'path' });
      let real: string;
      try {
        real = safeRealpathSync(requested);
        const info = statSync(real);
        if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
        if (info.size > MAX_ATTACHMENT_BYTES)
          throw new HostError('ATTACHMENT_TOO_LARGE', { maxBytes: MAX_ATTACHMENT_BYTES });
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('RESOURCE_UNREADABLE');
      }
      const bytes = readFileSync(real);
      return stageBytes(owner, basename(real), bytes, optionalText(input.mimeType, 'mimeType', 120));
    },
    'attachments.stageFromData': (input) => {
      const owner = resolveOwnerInput(input);
      const name = text(input.name, 'name', 200);
      const raw = text(input.base64, 'base64', Math.ceil(MAX_ATTACHMENT_BYTES * 1.4));
      const mimeType = optionalText(input.mimeType, 'mimeType', 120);
      const originalAttachmentId = optionalText(input.originalAttachmentId, 'originalAttachmentId', 200);
      const annotationSummary = sanitizeAnnotationSummary(input.annotationSummary);
      const bytes = Buffer.from(raw, 'base64');
      return stageBytes(owner, name, bytes, mimeType, {
        ...(annotationSummary ? { annotationSummary } : {}),
        ...(originalAttachmentId ? { originalAttachmentId } : {}),
      });
    },
    'attachments.read': (input) => {
      const owner = resolveOwnerInput(input);
      const attachmentId = text(input.attachmentId ?? input.id, 'attachmentId', 200);
      const requestedSheet = optionalText(input.sheet, 'sheet', 120);
      const meta = getScoped(owner, attachmentId);
      const resolvedMime = classifyAttachment(meta.name, meta.mimeType).mimeType;
      const normalizedMeta = resolvedMime !== meta.mimeType ? { ...meta, mimeType: resolvedMime } : meta;
      // Avoid synchronously reading up to 50 MiB local videos into main-process RAM;
      // renderer streams them over `tidehand-preview://` via HTTP Range requests.
      if (isInlinePlayableVideo(normalizedMeta.name, normalizedMeta.mimeType)) {
        if (!blobExists(meta.id)) throw new HostError('ATTACHMENT_UNAVAILABLE');
        const dest = blobPath(meta.id);
        let sizeBytes = normalizedMeta.bytes;
        if (dest && existsSync(dest)) {
          try {
            sizeBytes = statSync(dest).size;
          } catch {
            // Fall back to stored byte count.
          }
        }
        if (sizeBytes > MAX_ATTACHMENT_BYTES) {
          return { previewKind: 'unsupported', reason: 'FILE_TOO_LARGE_FOR_PREVIEW', meta: normalizedMeta };
        }
        return { previewKind: 'video', meta: normalizedMeta };
      }
      const bytes = readBlob(meta);
      const unified = buildUnifiedFilePreview({ name: normalizedMeta.name, mimeType: normalizedMeta.mimeType }, bytes, {
        requestedSheet,
      });
      if (normalizedMeta.kind === 'text') {
        const truncated = bytes.length > MAX_INLINE_TEXT_PREVIEW * 4;
        return {
          ...unified,
          meta: normalizedMeta,
          text: unified.text ?? bytes.subarray(0, MAX_INLINE_TEXT_PREVIEW * 4).toString('utf8'),
          truncated: unified.truncated ?? truncated,
        };
      }
      if (normalizedMeta.kind === 'image' && bytes.length <= MAX_PREVIEW_BYTES) {
        return {
          ...unified,
          meta: normalizedMeta,
          base64: bytes.toString('base64'),
          dataUrl: unified.dataUrl ?? `data:${normalizedMeta.mimeType};base64,${bytes.toString('base64')}`,
        };
      }
      return { ...unified, meta: normalizedMeta };
    },
    'attachments.list': (input) => {
      const owner = resolveOwnerInput(input);
      const ids = Array.isArray(input.attachmentIds) ? input.attachmentIds : [];
      return ids.flatMap((entry) => {
        if (typeof entry !== 'string') return [];
        const meta = store.get<AttachmentMeta>(STORE_TABLES.attachments, entry);
        return meta && matchesOwner(meta, owner) ? [meta] : [];
      });
    },
  };

  return {
    handlers,
    stageBytes,
    updateMetadata,
    blobExists,
    bindToSession,
    bindToGroupSession,
    resolveForPrompt,
    resolveForGroupPrompt,
    resolveFilePaths,
    resolveGroupFilePaths,
    resolveSessionAttachmentViews,
    removeSessionAttachments,
    removeGroupSessionAttachments,
    removeGroupAttachments,
    removeUnboundAttachments,
    readAttachmentFilePath,
    readBlob,
  };
}

export type Attachments = ReturnType<typeof createAttachments>;
