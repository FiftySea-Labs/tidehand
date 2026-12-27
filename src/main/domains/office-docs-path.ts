import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { HostError, type Execution, type Store } from '../../shared/host';
import { isPathInExcludedSubdir, isPathInImmutableDir, isProjectMetadataRelPath } from '../policy/project-scope';
import type { PrincipalAclPolicy } from '../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from './fs-async-guard';
import { within } from './skills';
import { isInteractiveTrustedOwnerRun, isNonOwnerRun } from './trusted-policy';
import { isSensitiveWorkspacePath } from './turn-changes';
import {
  getRunReadFilePaths,
  isProtectedExternalPath,
  resolveAuthorizedReadRoots,
  resolveExecutorWorkspace,
  resolveRunReadFileTarget,
  resolveTrustedExternalReadTarget,
  type ReadGrantRow,
} from './workspace-tools';

export async function assertReadableDocSafePath(params: {
  relPath: string;
  realPath: string;
  isAttachmentRead: boolean;
  dataRoot?: string;
  workspacePath?: string;
  ownBotSandboxPath?: string;
  interactiveTrustedOwnerPassthrough?: boolean;
  runReadFilePaths: readonly string[];
  signal: AbortSignal;
}): Promise<void> {
  const {
    relPath,
    realPath,
    isAttachmentRead,
    dataRoot,
    workspacePath,
    ownBotSandboxPath,
    interactiveTrustedOwnerPassthrough,
    runReadFilePaths,
    signal,
  } = params;
  if (
    !relPath ||
    relPath.startsWith('..') ||
    (!isAttachmentRead && !interactiveTrustedOwnerPassthrough && isSensitiveWorkspacePath(relPath)) ||
    (!isAttachmentRead &&
      (await isProtectedExternalPath(realPath, dataRoot, workspacePath, runReadFilePaths, signal, {
        interactiveTrustedOwnerPassthrough,
        ...(ownBotSandboxPath ? { allowedDataRootDirs: [ownBotSandboxPath] } : {}),
      })))
  ) {
    throw new HostError('SENSITIVE_PATH_BLOCKED');
  }
}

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

export async function resolveReadableDocPath(
  store: Store,
  execution: Execution,
  activeGrants: readonly ReadGrantRow[],
  rawPath: string,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  maxBytes: number = 16 * 1024 * 1024,
): Promise<{ realPath: string; relPath: string; size: number; projectId?: string }> {
  const runOutputDir =
    typeof execution.prepared.metadata?.runOutputDir === 'string'
      ? execution.prepared.metadata.runOutputDir
      : undefined;
  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot, runOutputDir);
  const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
    ? (execution.prepared.metadata.runDirectoryPaths as string[])
    : [];
  const runReadFilePaths = getRunReadFilePaths(execution);
  const interactiveTrustedOwnerPassthrough = isInteractiveTrustedOwnerRun({
    store,
    run: execution.run,
    policy: ws.policy,
    principalPolicy,
    metadata: execution.prepared.metadata,
    planMode: execution.prepared.metadata?.planMode === true,
    allowWorkspaceWrite: ws.allowWorkspaceWrite,
  });
  const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal, {
    dataRoot,
    nonOwner: isNonOwnerRun(execution.run, principalPolicy),
  });

  let candidate: string;
  if (isAbsolute(rawPath)) {
    candidate = resolve(rawPath);
  } else {
    const baseRoot = ws.workspacePath ?? roots[0]?.root;
    if (!baseRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const realBase = await withFsTimeout(() => realpath(baseRoot), {
      targetPath: baseRoot,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    candidate = resolve(realBase, rawPath);
    if (!within(realBase, candidate)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(candidate), {
      targetPath: candidate,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }
  let matchedRoot = roots.find((r) => within(r.root, realPath));
  let isAttachmentRead = false;
  if (!matchedRoot && isAbsolute(rawPath)) {
    const attachmentTarget = await resolveRunReadFileTarget(rawPath, runReadFilePaths, execution.signal);
    if (attachmentTarget) {
      matchedRoot = attachmentTarget.matchedRoot;
      isAttachmentRead = true;
    } else {
      const trustedTarget = await resolveTrustedExternalReadTarget(
        rawPath,
        ws,
        execution.run,
        principalPolicy,
        dataRoot,
        runReadFilePaths,
        execution.signal,
        { store, interactiveTrustedOwnerPassthrough },
      );
      if (trustedTarget) {
        matchedRoot = trustedTarget.matchedRoot;
      }
    }
  }
  if (!matchedRoot) {
    if (!isAbsolute(rawPath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason: 'Reading a document outside the bound workspace requires Trusted mode or an authorized read-only folder.',
      requiredState: { permissionPolicy: 'trusted', alternative: 'authorize folder or place file inside workspace' },
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'permissions',
        reason: 'Adjust permission policy or authorized folders in the inspector.',
      },
    });
  }
  const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
  assertNotExcludedProjectPath({
    projectRootPath: ws.projectRootPath ?? ws.workspacePath,
    candidatePath: realPath,
    excludedSubdirs: ws.excludedSubdirs,
    displayPath: relPath || rawPath,
  });
  await assertReadableDocSafePath({
    relPath,
    realPath,
    isAttachmentRead,
    dataRoot,
    workspacePath: ws.workspacePath,
    ownBotSandboxPath: ws.ownBotSandboxPath,
    interactiveTrustedOwnerPassthrough,
    runReadFilePaths,
    signal: execution.signal,
  });
  const info = await withFsTimeout(() => stat(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal: execution.signal,
  });
  if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
  if (info.size > maxBytes) {
    throw new HostError('FILE_TOO_LARGE', { maxBytes });
  }
  return { realPath, relPath, size: info.size, projectId: ws.projectId };
}
