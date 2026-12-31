import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { HostError } from '../../shared/host';

/**
 * Checks whether `target` stays strictly inside `root` (including equality),
 * preventing directory traversal via `..` or absolute path escapes.
 */
export function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel));
}

/**
 * Safely reads a UTF-8 file strictly inside `approvedRoot` up to `limit` bytes,
 * defending against symlink escapes and TOCTOU swaps via `O_NOFOLLOW` + `dev`/`ino` checks.
 */
export function readBoundedUtf8File(
  filePath: string,
  approvedRoot: string,
  limit: number,
  options?: { includeLimitDetails?: boolean; requireCanonicalPath?: boolean; preserveBOM?: boolean },
): { text: string; bytes: number } {
  try {
    const realRoot = realpathSync(approvedRoot);
    const realFile = realpathSync(filePath);
    if (options?.requireCanonicalPath && (realRoot !== approvedRoot || realFile !== filePath)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    if (!within(realRoot, realFile)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const handle = openSync(realFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const file = fstatSync(handle, { bigint: true });
      const named = statSync(realFile, { bigint: true });
      if (
        (options?.requireCanonicalPath && file.nlink !== 1n) ||
        !file.isFile() ||
        file.dev !== named.dev ||
        file.ino !== named.ino ||
        realpathSync(realFile) !== realFile
      ) {
        throw new HostError('RESOURCE_CHANGED');
      }
      if (file.size > BigInt(limit)) {
        throw new HostError('RESOURCE_TOO_LARGE', options?.includeLimitDetails ? { maxBytes: limit } : undefined);
      }
      const data = Buffer.allocUnsafe(limit + 1);
      let length = 0;
      while (length < data.length) {
        const count = readSync(handle, data, length, data.length - length, null);
        if (!count) break;
        length += count;
      }
      if (length > limit) {
        throw new HostError('RESOURCE_TOO_LARGE', options?.includeLimitDetails ? { maxBytes: limit } : undefined);
      }
      return {
        text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: options?.preserveBOM }).decode(
          data.subarray(0, length),
        ),
        bytes: length,
      };
    } finally {
      closeSync(handle);
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('RESOURCE_UNREADABLE');
  }
}

/**
 * Convenience wrapper returning only the UTF-8 content string of `readBoundedUtf8File`.
 */
export function readBoundedFile(filePath: string, approvedRoot: string, limit: number): string {
  return readBoundedUtf8File(filePath, approvedRoot, limit).text;
}
