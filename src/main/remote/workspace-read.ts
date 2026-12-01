import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { HostError, type Item, type Store } from '../../shared/host';
import { redactOutboundText } from '../channels/redact';

export const MAX_REMOTE_WORKSPACE_READ_BYTES = 256 * 1024;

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
