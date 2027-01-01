import * as FileSystem from 'expo-file-system';
import { resolveShareBatchRootDir, type IncomingShareBatch } from './incomingShareStore';

/**
 * Best-effort recursive removal of all isolated per-file directories AND their
 * enclosing `tidehand-share-<batchId>/` parent directory for a finished, cancelled,
 * or superseded incoming share batch.
 */
export async function cleanupIncomingShareBatchFiles(batch: IncomingShareBatch | null): Promise<void> {
  if (!batch?.files.length) return;
  const targets = new Set<string>();
  for (const file of batch.files) {
    if (!file.isolatedDir) continue;
    const rootDir = resolveShareBatchRootDir(file.isolatedDir);
    targets.add(rootDir ?? file.isolatedDir);
  }
  await Promise.all(
    Array.from(targets).map((dir) =>
      FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => {
        // Best-effort cleanup of ephemeral share cache directories.
      }),
    ),
  );
}
