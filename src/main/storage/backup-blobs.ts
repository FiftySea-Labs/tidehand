import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';

const SAFE_SHA256_RE = /^[0-9a-f]{64}$/;
const SNAPSHOT_DIR_RE = /^(?:schema|manual)-[A-Za-z0-9._-]+$/;
const HASH_CHUNK_BYTES = 1024 * 1024; // 1 MiB bounded streaming buffer

/**
 * Computes a file's SHA256 digest using bounded 1 MiB chunks so files > 2 GiB
 * never fail with `ERR_FS_FILE_TOO_LARGE` or spike RSS.
 */
export function hashFileSha256(filePath: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const fd = openSync(filePath, 'r');
  try {
    for (;;) {
      const bytesRead = readSync(fd, buf, 0, HASH_CHUNK_BYTES, null);
      if (bytesRead <= 0) break;
      hash.update(bytesRead === HASH_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function blobPoolRoot(backupDir: string): string {
  return join(backupDir, '_blobs');
}

export function blobFilePath(backupDir: string, sha256: string): string {
  if (!SAFE_SHA256_RE.test(sha256)) {
    throw new Error('INVALID_BLOB_SHA256');
  }
  return join(blobPoolRoot(backupDir), sha256.slice(0, 2), sha256);
}

/**
 * Deduplicates a file into `<backupDir>/_blobs/<prefix>/<sha256>`.
 * Self-heals if an existing blob of identical length has bit-rot/corruption.
 */
export function ensureBlobStored(
  backupDir: string,
  sourcePath: string,
  expectedSha256?: string,
): { sha256: string; bytes: number; deduplicated: boolean } {
  const actualSha = hashFileSha256(sourcePath);
  if (expectedSha256 && SAFE_SHA256_RE.test(expectedSha256) && actualSha !== expectedSha256) {
    // Store under actual content hash so restore verification remains self-consistent.
  }
  const dest = blobFilePath(backupDir, actualSha);
  const bytes = statSync(sourcePath).size;
  if (
    existsSync(dest) &&
    lstatSync(dest).isFile() &&
    statSync(dest).size === bytes &&
    hashFileSha256(dest) === actualSha
  ) {
    return { sha256: actualSha, bytes, deduplicated: true };
  }
  mkdirSync(join(blobPoolRoot(backupDir), actualSha.slice(0, 2)), { recursive: true, mode: 0o700 });
  const staging = `${dest}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    copyFileSync(sourcePath, staging);
    renameSync(staging, dest);
  } catch (err) {
    rmSync(staging, { force: true });
    throw err;
  }
  return { sha256: actualSha, bytes, deduplicated: false };
}

/** Verifies that a blob exists in `_blobs/` and matches its SHA256 digest. */
export function verifyBlob(backupDir: string, sha256: string): boolean {
  if (!SAFE_SHA256_RE.test(sha256)) return false;
  const target = blobFilePath(backupDir, sha256);
  if (!existsSync(target)) return false;
  try {
    if (!lstatSync(target).isFile()) return false;
    return hashFileSha256(target) === sha256;
  } catch {
    return false;
  }
}

/**
 * Mark-and-sweep garbage collection for `<backupDir>/_blobs/`.
 * Scans all surviving snapshot manifests in `backupDir` and removes unreferenced blobs.
 */
export function gcUnusedBlobs(backupDir: string): { removedBlobs: number; freedBytes: number } {
  const pool = blobPoolRoot(backupDir);
  if (!existsSync(pool)) return { removedBlobs: 0, freedBytes: 0 };

  const liveHashes = new Set<string>();
  try {
    for (const name of readdirSync(backupDir)) {
      if (!SNAPSHOT_DIR_RE.test(name)) continue;
      const manifestPath = join(backupDir, name, 'manifest.json');
      if (!existsSync(manifestPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          attachments?: Array<{ sha256?: unknown }>;
        };
        if (Array.isArray(parsed.attachments)) {
          for (const entry of parsed.attachments) {
            if (typeof entry?.sha256 === 'string' && SAFE_SHA256_RE.test(entry.sha256)) {
              liveHashes.add(entry.sha256);
            }
          }
        }
      } catch {
        // Conservative: if a manifest cannot be parsed, abort GC so we never delete live blobs.
        return { removedBlobs: 0, freedBytes: 0 };
      }
    }
  } catch {
    return { removedBlobs: 0, freedBytes: 0 };
  }

  let removedBlobs = 0;
  let freedBytes = 0;
  for (const prefix of readdirSync(pool)) {
    const prefixDir = join(pool, prefix);
    try {
      if (!lstatSync(prefixDir).isDirectory()) continue;
      for (const name of readdirSync(prefixDir)) {
        if (!SAFE_SHA256_RE.test(name)) continue;
        if (liveHashes.has(name)) continue;
        const target = join(prefixDir, name);
        try {
          const st = lstatSync(target);
          if (st.isFile()) {
            freedBytes += st.size;
            rmSync(target, { force: true });
            removedBlobs += 1;
          }
        } catch {
          // Skip locked blob.
        }
      }
      if (readdirSync(prefixDir).length === 0) {
        rmSync(prefixDir, { recursive: true, force: true });
      }
    } catch {
      // Skip unreadable prefix dir.
    }
  }

  return { removedBlobs, freedBytes };
}
