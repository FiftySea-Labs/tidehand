import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { HostError } from '../../shared/host';
import { isPathInExcludedSubdir, isPathInImmutableDir, isProjectMetadataRelPath } from '../policy/project-scope';
import { within } from './skills';
import { isSensitiveWorkspacePath } from './turn-changes';

/**
 * Throws `FILE_NOT_FOUND` (anti-oracle) if `candidatePath` falls inside a non-owner's
 * `excludedSubdirs` for the active project root.
 */
export function assertNotExcludedProjectPath(params: {
  projectRootPath?: string;
  candidatePath: string;
  excludedSubdirs?: readonly string[];
  displayPath: string;
}): void {
  if (
    params.projectRootPath &&
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    isPathInExcludedSubdir(params.projectRootPath, params.candidatePath, params.excludedSubdirs)
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: params.displayPath });
  }
}

/**
 * Resolves and validates a target file path for generated Office/PDF documents inside the
 * executor workspace, blocking symlink escapes, dangling symlinks, sensitive/metadata
 * directories (`.tidehand/`, `.git/`, etc.), and project `immutableDirs`.
 */
export function resolveSafeOfficeWriteTarget(params: {
  workspacePath: string;
  rawPath: string;
  expectedExt: string;
  overwrite: boolean;
  immutableDirs?: readonly string[];
  excludedSubdirs?: readonly string[];
  projectRootPath?: string;
}): { candidate: string; relPath: string } {
  const finalRawPath =
    extname(params.rawPath).toLowerCase() === params.expectedExt
      ? params.rawPath
      : `${params.rawPath}${params.expectedExt}`;
  const realWs = realpathSync(params.workspacePath);
  const candidate = isAbsolute(finalRawPath) ? resolve(finalRawPath) : resolve(realWs, finalRawPath);
  if (!within(realWs, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');

  if (!existsSync(candidate)) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
    } catch (err) {
      if (err instanceof HostError) throw err;
    }
  }
  let probe = existsSync(candidate) ? candidate : dirname(candidate);
  while (!existsSync(probe)) {
    try {
      if (lstatSync(probe).isSymbolicLink()) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
    } catch (err) {
      if (err instanceof HostError) throw err;
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = realpathSync(probe);
  if (!within(realWs, realProbe)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  const resolvedTail = relative(probe, candidate);
  const resolvedCandidate = resolvedTail ? resolve(realProbe, resolvedTail) : realProbe;
  if (!within(realWs, resolvedCandidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  const relPath = relative(realWs, candidate).replace(/\\/g, '/');
  const resolvedRelPath = relative(realWs, resolvedCandidate).replace(/\\/g, '/');
  if (
    params.excludedSubdirs &&
    params.excludedSubdirs.length > 0 &&
    (isPathInExcludedSubdir(params.projectRootPath ?? realWs, candidate, params.excludedSubdirs) ||
      isPathInExcludedSubdir(params.projectRootPath ?? realWs, resolvedCandidate, params.excludedSubdirs))
  ) {
    throw new HostError('FILE_NOT_FOUND', { path: relPath });
  }
  if (
    !relPath ||
    !resolvedRelPath ||
    isProjectMetadataRelPath(relPath) ||
    isProjectMetadataRelPath(resolvedRelPath) ||
    isSensitiveWorkspacePath(relPath) ||
    isSensitiveWorkspacePath(resolvedRelPath)
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
  if (params.immutableDirs && params.immutableDirs.length > 0) {
    const immutable = isPathInImmutableDir(realWs, resolvedCandidate, params.immutableDirs);
    if (immutable.blocked) {
      throw new HostError('IMMUTABLE_SOURCE_DIR', {
        path: relPath,
        dir: immutable.matchedDir,
        reason: `Directory "${immutable.matchedDir}" is protected as AI read-only source material.`,
      });
    }
  }
  if (!params.overwrite && existsSync(resolvedCandidate)) {
    throw new HostError('FILE_ALREADY_EXISTS', { path: relPath });
  }
  return { candidate: resolvedCandidate, relPath };
}
