import { lstatSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HostError } from '../../../shared/host';
import { PROJECT_MEMORY_DIR, PROJECT_METADATA_DIR } from '../../../shared/projects';
import { readBoundedUtf8File } from '../../platform/safe-fs';
import { normalizePathForCompare } from '../../policy/sensitive-paths';

function blocked(): never {
  throw new HostError('SENSITIVE_PATH_BLOCKED');
}

export function assertBoundProjectRoot(rootPath: string): void {
  try {
    if (normalizePathForCompare(realpathSync(rootPath)) !== normalizePathForCompare(resolve(rootPath))) blocked();
  } catch {
    blocked();
  }
}

// Validate every component, including the metadata directory. A missing component
// is allowed for new projects, but dangling links must never look like absence.
export function checkedMemoryDirectory(rootPath: string): string {
  assertBoundProjectRoot(rootPath);
  let path = rootPath;
  for (const component of [PROJECT_METADATA_DIR, PROJECT_MEMORY_DIR]) {
    path = join(path, component);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isDirectory() || info.isSymbolicLink())) blocked();
  }
  return path;
}

export function checkedProjectFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (
    info &&
    (!info.isFile() ||
      info.nlink !== 1 ||
      normalizePathForCompare(realpathSync(path)) !== normalizePathForCompare(resolve(path)))
  )
    blocked();
  return info;
}

// Callers supply a fixed or validated basename under a canonical project root.
export function readProjectText(rootPath: string, name: string, limit: number, memory = true): string | undefined {
  if (!name || /[\\/]/u.test(name) || (!memory && name !== 'PROJECT.md')) blocked();
  if (!memory) assertBoundProjectRoot(rootPath);
  const directory = memory ? checkedMemoryDirectory(rootPath) : rootPath;
  const path = join(directory, name);
  if (!checkedProjectFile(path)) return undefined;
  return readBoundedUtf8File(path, directory, limit, { requireCanonicalPath: true, preserveBOM: true }).text;
}

// Bind a pending project operation to the directories checked before approval.
export function snapshotProjectDirectories(root: string, cwd?: string): () => void {
  const identity = (path: string) => {
    assertBoundProjectRoot(path);
    const info = statSync(path, { bigint: true });
    if (!info.isDirectory()) blocked();
    return { dev: info.dev, ino: info.ino };
  };
  const paths = cwd && cwd !== root ? [root, cwd] : [root];
  const snapshots = paths.map(identity);
  return () => {
    for (const [index, path] of paths.entries()) {
      const current = identity(path);
      const expected = snapshots[index]!;
      if (current.dev !== expected.dev || current.ino !== expected.ino) blocked();
    }
  };
}
