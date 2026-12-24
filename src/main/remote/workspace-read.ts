import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { HostError, type Item, type Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';
import { getActiveImageEncoder } from '../platform/image-encoder';
import { validateImageBuffer } from '../platform/image-validation';
import { within } from '../platform/safe-fs';
import { findProjectForExecutor, isPathInExcludedSubdir, isProjectMetadataRelPath } from '../policy/project-scope';
import { getProjectExcludedSubdirs, getProjectGrantMode, isOwnerPolicy, isProjectReadable } from './acl/grants';
import type { PrincipalAclPolicy } from './acl/types';

export const MAX_REMOTE_WORKSPACE_READ_BYTES = 256 * 1024;
export const MAX_REMOTE_WORKSPACE_IMAGE_SOURCE_BYTES = 8 * 1024 * 1024;
export const MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES = 450 * 1024;

const REMOTE_IMAGE_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

const BLOCKED_BASENAME_PATTERNS: readonly RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.kdbx$/i,
  /^id_rsa(?:\..+)?$/i,
  /^id_ed25519(?:\..+)?$/i,
  /^id_ecdsa(?:\..+)?$/i,
  /secret/i,
  /credentials/i,
];

function isSensitiveRelativePath(relPosix: string): boolean {
  const normalized = relPosix.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized === '.git/config' || normalized.endsWith('/.git/config')) {
    return true;
  }
  if (isProjectMetadataRelPath(normalized)) {
    return true;
  }
  const segments = normalized.split('/');
  const leaf = basename(normalized);
  if (BLOCKED_BASENAME_PATTERNS.some((re) => re.test(leaf))) return true;
  if (segments.some((seg) => seg === '.ssh' || seg === '.gnupg' || seg === '.aws')) return true;
  return false;
}

function assertWorkspaceReadProjectScope(
  store: Store,
  botId: string,
  rootReal: string,
  candidate: string,
  realTarget: string | undefined,
  requestedPath: string,
  policy?: PrincipalAclPolicy,
): void {
  if (typeof store.list !== 'function') return;
  const activeProjects = store
    .list<ProjectRecord>(STORE_TABLES.projects)
    .filter((p) => !p.archived && Boolean(p.rootPath));
  if (activeProjects.length === 0) return;

  const linkedProject = findProjectForExecutor(store, 'bot', botId);
  const relevantProjects = new Map<string, { project: ProjectRecord; realPrjRoot: string }>();

  const inspectProject = (project: ProjectRecord, isLinked: boolean) => {
    if (relevantProjects.has(project.id)) return;
    let realPrjRoot: string;
    try {
      realPrjRoot = realpathSync(project.rootPath);
    } catch {
      realPrjRoot = resolve(project.rootPath);
    }
    const workspaceInsideProject = within(realPrjRoot, rootReal);
    const targetInsideProject =
      within(realPrjRoot, candidate) || (realTarget !== undefined && within(realPrjRoot, realTarget));
    if (isLinked || workspaceInsideProject || targetInsideProject) {
      relevantProjects.set(project.id, { project, realPrjRoot });
    }
  };

  if (linkedProject) inspectProject(linkedProject, true);
  for (const project of activeProjects) {
    const isLinked = project.leadBotId === botId || Boolean(project.memberBotIds?.includes(botId));
    inspectProject(project, isLinked);
  }

  for (const { project, realPrjRoot } of relevantProjects.values()) {
    for (const target of realTarget !== undefined ? [candidate, realTarget] : [candidate]) {
      if (within(realPrjRoot, target)) {
        const relFromPrj = relative(realPrjRoot, target).split(sep).join('/');
        if (isProjectMetadataRelPath(relFromPrj)) {
          throw new HostError('WORKSPACE_PATH_BLOCKED');
        }
      }
    }

    if (!policy || isOwnerPolicy(policy)) continue;

    const workspaceInsideProject = within(realPrjRoot, rootReal);
    const targetInsideProject =
      within(realPrjRoot, candidate) || (realTarget !== undefined && within(realPrjRoot, realTarget));
    if (!workspaceInsideProject && !targetInsideProject) continue;

    if (!isProjectReadable(getProjectGrantMode(policy, project.id))) {
      // Confused-deputy defense: non-owner without project grant cannot read project files via BOT workspace.
      throw new HostError('FILE_NOT_FOUND', { path: requestedPath });
    }

    const excludedSubdirs = getProjectExcludedSubdirs(policy, project.id);
    if (
      excludedSubdirs.length > 0 &&
      (isPathInExcludedSubdir(project.rootPath, candidate, excludedSubdirs) ||
        (realTarget !== undefined && isPathInExcludedSubdir(project.rootPath, realTarget, excludedSubdirs)))
    ) {
      throw new HostError('FILE_NOT_FOUND', { path: requestedPath });
    }
  }
}

/**
 * Safe read-only single-file reader for BOT-bound workspaces (M12 §2).
 *
 * Security invariants (`AC-M12-3`):
 * - Rejects absolute paths, `..` traversal, and symlinks resolving outside workspaceRoot;
 * - Hard-blocks sensitive credential files (`.env*`, `*.pem`, `*.key`, `id_rsa*`, `.git/config`, `*secret*`);
 * - Limits payload to 256 KiB UTF-8 text (rejects binary NUL bytes) and redacts secrets.
 */
export function readSafeWorkspaceFile(
  store: Store,
  botId: string,
  relativePath: string,
  policy?: PrincipalAclPolicy,
): { relativePath: string; bytes: number; text: string; truncated: boolean } {
  const cleanBotId = botId.trim();
  const rawRel = relativePath.trim();
  if (!cleanBotId || !rawRel || rawRel.includes('\0') || isAbsolute(rawRel)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }

  const bot = store.get<Item & { workspacePath?: string }>(STORE_TABLES.bots, cleanBotId);
  if (!bot) throw new HostError('BOT_NOT_FOUND');
  if (!bot.workspacePath || !existsSync(bot.workspacePath)) {
    throw new HostError('WORKSPACE_NOT_BOUND');
  }

  const rootReal = realpathSync(bot.workspacePath);
  const candidate = resolve(rootReal, rawRel);
  const relFromRoot = relative(rootReal, candidate);
  if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }

  const relPosix = relFromRoot.split(sep).join('/');
  if (isSensitiveRelativePath(relPosix)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  assertWorkspaceReadProjectScope(store, cleanBotId, rootReal, candidate, undefined, rawRel, policy);

  if (!existsSync(candidate)) {
    throw new HostError('FILE_NOT_FOUND');
  }

  const realTarget = realpathSync(candidate);
  const realRel = relative(rootReal, realTarget);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  const realRelPosix = realRel.split(sep).join('/');
  if (isSensitiveRelativePath(realRelPosix)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  assertWorkspaceReadProjectScope(store, cleanBotId, rootReal, candidate, realTarget, rawRel, policy);

  const stat = lstatSync(realTarget);
  if (!stat.isFile()) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  if (stat.size > MAX_REMOTE_WORKSPACE_READ_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_REMOTE_WORKSPACE_READ_BYTES, actualBytes: stat.size });
  }

  const buf = readFileSync(realTarget);
  // Reject binary files containing NUL bytes in first 8 KiB.
  const probe = buf.subarray(0, Math.min(buf.byteLength, 8192));
  if (probe.includes(0)) {
    throw new HostError('BINARY_FILE_UNSUPPORTED');
  }

  const text = redactOutboundText(buf.toString('utf8'));
  return {
    relativePath: realRelPosix,
    bytes: buf.byteLength,
    text,
    truncated: false,
  };
}

/**
 * Safe read-only workspace image reader for Mobile/Remote Markdown local image rendering.
 * Enforces workspace containment, symlink resolution, sensitive-path denial, pixel decode
 * validation, and stays safely under the 1 MiB remote protocol frame ceiling (<= 450 KiB
 * inline payload; larger raster images up to 8 MiB are downsampled via the active encoder).
 */
export async function readSafeWorkspaceImage(
  store: Store,
  botId: string,
  rawPath: string,
  policy?: PrincipalAclPolicy,
): Promise<{ relativePath: string; name: string; mimeType: string; bytes: number; base64: string; preview?: boolean }> {
  const cleanBotId = botId.trim();
  const trimmed = rawPath.trim();
  if (!cleanBotId || !trimmed || trimmed.includes('\0')) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }

  const bot = store.get<Item & { workspacePath?: string }>(STORE_TABLES.bots, cleanBotId);
  if (!bot) throw new HostError('BOT_NOT_FOUND');
  if (!bot.workspacePath || !existsSync(bot.workspacePath)) {
    throw new HostError('WORKSPACE_NOT_BOUND');
  }

  const rootReal = realpathSync(bot.workspacePath);
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);
  const relFromRoot = relative(rootReal, candidate);
  if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }

  const relPosix = relFromRoot.split(sep).join('/');
  if (isSensitiveRelativePath(relPosix)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  assertWorkspaceReadProjectScope(store, cleanBotId, rootReal, candidate, undefined, trimmed, policy);
  if (!existsSync(candidate)) {
    throw new HostError('FILE_NOT_FOUND');
  }

  const realTarget = realpathSync(candidate);
  const realRel = relative(rootReal, realTarget);
  if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  const realRelPosix = realRel.split(sep).join('/');
  if (isSensitiveRelativePath(realRelPosix)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  assertWorkspaceReadProjectScope(store, cleanBotId, rootReal, candidate, realTarget, trimmed, policy);

  const stat = lstatSync(realTarget);
  if (!stat.isFile()) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  const ext = extname(realTarget).toLowerCase();
  const mimeType = REMOTE_IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new HostError('BINARY_FILE_UNSUPPORTED');
  }
  if (stat.size > MAX_REMOTE_WORKSPACE_IMAGE_SOURCE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', {
      maxBytes: MAX_REMOTE_WORKSPACE_IMAGE_SOURCE_BYTES,
      actualBytes: stat.size,
    });
  }

  const buf = readFileSync(realTarget);
  if (mimeType === 'image/avif') {
    if (buf.length < 12 || buf.subarray(4, 8).toString('ascii') !== 'ftyp') {
      throw new HostError('CORRUPT_IMAGE_DATA', { reason: 'AVIF missing ISO BMFF ftyp header.' });
    }
  } else {
    const check = validateImageBuffer(buf, mimeType);
    if (!check.ok) {
      throw new HostError('CORRUPT_IMAGE_DATA', { reason: check.reason });
    }
  }

  let outBuf: Buffer = buf;
  let outMime = mimeType;
  let preview = false;

  if (outBuf.byteLength > MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES) {
    if (mimeType !== 'image/svg+xml' && mimeType !== 'image/avif') {
      const encoder = getActiveImageEncoder();
      const pass1 = await encoder.resizeAndEncode(outBuf, { maxLongEdgePx: 1440, quality: 82 });
      if (pass1 && pass1.bytes.byteLength <= MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES) {
        outBuf = pass1.bytes;
        outMime = pass1.mimeType;
        preview = true;
      } else {
        const pass2 = await encoder.resizeAndEncode(outBuf, { maxLongEdgePx: 1024, quality: 70 });
        if (pass2 && pass2.bytes.byteLength <= MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES) {
          outBuf = pass2.bytes;
          outMime = pass2.mimeType;
          preview = true;
        }
      }
    }
    if (outBuf.byteLength > MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES) {
      throw new HostError('FILE_TOO_LARGE', {
        maxBytes: MAX_REMOTE_WORKSPACE_IMAGE_INLINE_BYTES,
        actualBytes: outBuf.byteLength,
      });
    }
  }

  return {
    relativePath: realRelPosix,
    name: basename(realTarget),
    mimeType: outMime,
    bytes: outBuf.byteLength,
    base64: outBuf.toString('base64'),
    ...(preview ? { preview: true } : {}),
  };
}
