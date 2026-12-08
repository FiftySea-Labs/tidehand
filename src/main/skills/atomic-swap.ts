import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostError } from '../../shared/host';

/**
 * Verifies that a managed skill target directory is either absent (`ENOENT`)
 * or a real directory (rejecting symlinks and non-directories with `SKILL_FILE_FORBIDDEN`,
 * and rethrowing unexpected filesystem errors such as `EACCES` or `EIO`).
 */
export function verifyManagedTargetDir(targetDir: string, slug: string): boolean {
  try {
    const st = lstatSync(targetDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new HostError('SKILL_FILE_FORBIDDEN', { slug });
    }
    return true;
  } catch (err) {
    if (err instanceof HostError) throw err;
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Atomically swaps a staged skill directory into `targetDir` using a sibling
 * backup directory so a failed rename restores the previous managed skill cleanly.
 */
export function swapStagedSkillDirAtomically(
  realStagingDir: string,
  targetDir: string,
  slug: string,
  doRename: typeof renameSync = renameSync,
): string {
  const backupDir = join(dirname(targetDir), `.bak-zip-${slug}-${randomUUID()}`);
  const existingPresent = verifyManagedTargetDir(targetDir, slug);
  let movedExisting = false;
  let movedStage = false;
  try {
    if (existingPresent) {
      doRename(targetDir, backupDir);
      movedExisting = true;
    }
    doRename(realStagingDir, targetDir);
    movedStage = true;
  } catch (swapErr) {
    if (movedExisting && !movedStage) {
      try {
        renameSync(backupDir, targetDir);
      } catch {
        // Best-effort restore of previous managed skill directory.
      }
    }
    throw swapErr;
  }
  if (movedExisting) {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of superseded backup directory.
    }
  }
  return realpathSync(targetDir);
}
