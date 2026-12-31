import { lstatSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HostError } from '../../../shared/host';
import { PROJECT_MEMORY_DIR, PROJECT_METADATA_DIR } from '../../../shared/projects';
import { readBoundedUtf8File } from '../../platform/safe-fs';
import { normalizePathForCompare } from '../../policy/sensitive-paths';

function blocked(): never {
  throw new HostError('SENSITIVE_PATH_BLOCKED');
}

// Validate every component, including the metadata directory. A missing component
// is allowed for new projects, but dangling links must never look like absence.
export function checkedMemoryDirectory(rootPath: string): string {
  if (lstatSync(rootPath).isSymbolicLink()) blocked();
  let path = realpathSync(rootPath);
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
  const directory = memory ? checkedMemoryDirectory(rootPath) : realpathSync(rootPath);
  const path = join(directory, name);
  if (!checkedProjectFile(path)) return undefined;
  return readBoundedUtf8File(path, directory, limit, { requireCanonicalPath: true }).text;
}
