import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { HostError, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { redactOutboundText } from '../channels/redact';
import { validateImageBuffer } from '../platform/image-validation';

export const MAX_REMOTE_WORKSPACE_READ_BYTES = 256 * 1024;
export const MAX_REMOTE_WORKSPACE_IMAGE_BYTES = 4 * 1024 * 1024;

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
  const segments = normalized.split('/');
  const leaf = basename(normalized);
  if (BLOCKED_BASENAME_PATTERNS.some((re) => re.test(leaf))) return true;
  if (segments.some((seg) => seg === '.ssh' || seg === '.gnupg' || seg === '.aws')) return true;
  return false;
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
): { relativePath: string; bytes: number; text: string; truncated: boolean } {
  const cleanBotId = botId.trim();
  const rawRel = relativePath.trim();
  if (!cleanBotId || !rawRel || rawRel.includes('\0') || isAbsolute(rawRel)) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }

  const bot = store.get<Item & { workspacePath?: string }>('bots', cleanBotId);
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
 * Safe read-only workspace image reader for Mobile Markdown local image rendering.
 * Enforces identical workspace containment, symlink resolution, sensitive-path denial,
 * pixel decode validation, and a 4 MiB payload ceiling.
 */
export function readSafeWorkspaceImage(
  store: Store,
  botId: string,
  rawPath: string,
): { relativePath: string; name: string; mimeType: string; bytes: number; base64: string } {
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

  const stat = lstatSync(realTarget);
  if (!stat.isFile()) {
    throw new HostError('WORKSPACE_PATH_BLOCKED');
  }
  const ext = extname(realTarget).toLowerCase();
  const mimeType = REMOTE_IMAGE_MIME_BY_EXT[ext];
  if (!mimeType) {
    throw new HostError('BINARY_FILE_UNSUPPORTED');
  }
  if (stat.size > MAX_REMOTE_WORKSPACE_IMAGE_BYTES) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_REMOTE_WORKSPACE_IMAGE_BYTES, actualBytes: stat.size });
  }

  const buf = readFileSync(realTarget);
  const check = validateImageBuffer(buf, mimeType);
  if (!check.ok) {
    throw new HostError('CORRUPT_IMAGE_DATA', { reason: check.reason });
  }

  return {
    relativePath: realRelPosix,
    name: basename(realTarget),
    mimeType,
    bytes: buf.byteLength,
    base64: buf.toString('base64'),
  };
}
