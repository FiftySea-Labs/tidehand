import { statSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type Execution, type Run, type Store } from '../../../shared/host';
import { isSensitiveCredentialPath, isZeroFloorProtectedPath, resolveRealOrParent } from '../../policy/sensitive-paths';
import { listIsolatedHostContainerRoots } from '../../policy/storage-layout';
import {
  hasWorkspaceReadAccess,
  resolveExecutorWorkspace,
  type WorkspacePolicyInfo,
} from '../../policy/workspace-scope';
import type { PrincipalAclPolicy } from '../../remote/acl';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from '../fs-async-guard';
import { safeRealpath, safeRealpathSync } from '../safe-realpath';
import { within } from '../skills';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from '../trusted-policy';
export { hasWorkspaceReadAccess, resolveExecutorWorkspace, type WorkspacePolicyInfo };
import { isSafeSshConfigOrPublicKeyPath, isSensitiveWorkspacePath } from '../turn-changes';

export async function pathExists(target: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await withFsTimeout(() => access(target), {
      targetPath: target,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    return true;
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    return false;
  }
}

export type ReadGrantRow = {
  toolName: string;
  access: 'read' | 'write';
  resourcePath?: string;
  resourceIdentity?: string;
};

export function directoryIdentity(path: string): string {
  const info = statSync(path, { bigint: true });
  if (!info.isDirectory()) throw new HostError('INVALID_DIRECTORY');
  return `${String(info.dev)}:${String(info.ino)}`;
}

export async function directoryIdentityAsync(path: string, signal?: AbortSignal): Promise<string> {
  const info = await withFsTimeout(() => stat(path, { bigint: true }), {
    targetPath: path,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal,
  });
  if (!info.isDirectory()) throw new HostError('INVALID_DIRECTORY');
  return `${String(info.dev)}:${String(info.ino)}`;
}

export function getRunReadFilePaths(execution: Execution): string[] {
  return Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : [];
}

export function getTrustedDefaultDirectoryPaths(execution: Execution): string[] {
  return Array.isArray(execution.prepared.metadata?.trustedDefaultDirectoryPaths)
    ? (execution.prepared.metadata.trustedDefaultDirectoryPaths as string[]).filter(
        (p): p is string => typeof p === 'string',
      )
    : [];
}

const SSH_DIR_HINT_RE = /(?:^|[\\/])\.ssh(?:[\\/]|$)/i;

export function throwSensitivePathBlocked(targetPath: string): never {
  if (SSH_DIR_HINT_RE.test(targetPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      hint: 'Private SSH keys cannot be read directly into chat. Use ssh_list_hosts / ssh_exec (via tool_call) for ~/.ssh/config aliases and remote commands, or run ssh directly via run_shell in Full access (trusted) mode.',
    });
  }
  throw new HostError('SENSITIVE_PATH_BLOCKED');
}

export interface DirectoryBoundaryCheckOptions {
  dataRoot?: string;
  ownWorkspacePath?: string;
  allowOwnWorkspace?: boolean;
  /** True when called for Flow runtime `directory` inputs or non-owner callers. */
  rejectRootAndHomeDirs?: boolean;
  field?: string;
}

function isProtectedBroadSystemOrHomeRoot(realDir: string, rejectRootAndHomeDirs: boolean): boolean {
  const norm = realDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  if (dirname(realDir) === realDir || norm === '/') return true;
  const homeReal = resolveRealOrParent(homedir()).replace(/\\/g, '/').replace(/\/+$/, '');
  const lower = norm.toLowerCase();
  if (
    lower === '/users' ||
    lower === '/home' ||
    lower === '/etc' ||
    lower === '/private/etc' ||
    lower === '/system' ||
    lower === '/library'
  ) {
    return true;
  }
  if (norm === homeReal) return true;
  if (rejectRootAndHomeDirs) {
    const homeLib = `${homeReal}/Library`;
    const homeAppSupport = `${homeReal}/Library/Application Support`;
    if (norm === homeLib || norm === homeAppSupport) return true;
  }
  return false;
}

/**
 * Synchronous fail-closed directory admission guard shared by Flow `directory` inputs,
 * Flow presets/defaults, `grants.save`, and run preparation.
 */
export function assertSafeDirectoryRootSync(rawPath: string, options: DirectoryBoundaryCheckOptions = {}): string {
  const trimmed = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!trimmed || trimmed.length > 4096 || !isAbsolute(trimmed)) {
    throw new HostError('INVALID_DIRECTORY', options.field ? { field: options.field } : undefined);
  }
  let real: string;
  try {
    real = safeRealpathSync(trimmed);
    if (!statSync(real).isDirectory()) {
      throw new HostError('INVALID_DIRECTORY', options.field ? { field: options.field } : undefined);
    }
  } catch (error) {
    if (error instanceof HostError) throw error;
    throw new HostError('INVALID_DIRECTORY', options.field ? { field: options.field } : undefined);
  }

  const rejectBroad = options.rejectRootAndHomeDirs === true;
  if (isProtectedBroadSystemOrHomeRoot(real, rejectBroad)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      ...(options.field ? { field: options.field } : {}),
      reason: 'System root, home directory, or broad protected parent directories cannot be authorized.',
    });
  }

  if (options.dataRoot) {
    const ownWsReal = options.ownWorkspacePath ? resolveRealOrParent(options.ownWorkspacePath) : undefined;
    for (const container of listIsolatedHostContainerRoots(options.dataRoot)) {
      const realContainer = resolveRealOrParent(container);
      if (within(realContainer, real)) {
        const allowedOwn = Boolean(
          options.allowOwnWorkspace && ownWsReal && real !== realContainer && within(ownWsReal, real),
        );
        if (!allowedOwn) {
          throw new HostError('SENSITIVE_PATH_BLOCKED', {
            ...(options.field ? { field: options.field } : {}),
            reason: 'Directory cannot point inside TideHand isolated host data or sibling workspace containers.',
          });
        }
      }
      if (real !== realContainer && within(real, realContainer)) {
        if (rejectBroad) {
          throw new HostError('SENSITIVE_PATH_BLOCKED', {
            ...(options.field ? { field: options.field } : {}),
            reason: 'Directory cannot encompass TideHand isolated host data or workspace containers.',
          });
        }
      }
    }
  }

  const normalized = real.replace(/\\/g, '/');
  const lowerSegments = normalized.toLowerCase().split('/').filter(Boolean);
  for (let i = 0; i < lowerSegments.length - 1; i++) {
    if (lowerSegments[i] === 'library' && lowerSegments[i + 1] === 'keychains') {
      throwSensitivePathBlocked(real);
    }
  }
  if (isSensitiveCredentialPath(normalized) || isSensitiveWorkspacePath(normalized)) {
    throwSensitivePathBlocked(real);
  }

  return real;
}

/**
 * Blocks hard-protected OS credential stores and TideHand's internal dataRoot
 * (SQLite DB, Vault, sibling BOT workspaces, other BOTs' attachments) while
 * permitting the executor's own workspace and explicitly authorized run attachments.
 *
 * When `options.trustedOwnerBypass` is true (verified owner single-user `trusted`
 * context), non-Keychain host development paths are allowed while zero-floor
 * protections (`dataRoot`, `Library/Keychains`, DB & runtime token files) remain blocked.
 */
export async function isProtectedExternalPath(
  realPath: string,
  dataRoot?: string,
  ownWorkspacePath?: string,
  allowedReadFilePaths: readonly string[] = [],
  signal?: AbortSignal,
  options?: {
    allowSafeSshConfig?: boolean;
    trustedOwnerBypass?: boolean;
    interactiveTrustedOwnerPassthrough?: boolean;
    allowedDataRootDirs?: readonly string[];
  },
): Promise<boolean> {
  if (options?.interactiveTrustedOwnerPassthrough === true) {
    return false;
  }
  const allowedDataRootDirs = options?.allowedDataRootDirs;
  if (isZeroFloorProtectedPath(realPath, dataRoot, ownWorkspacePath, allowedReadFilePaths, allowedDataRootDirs)) {
    return true;
  }
  for (const allowed of allowedReadFilePaths) {
    try {
      const allowedReal = await withFsTimeout(() => safeRealpath(resolve(allowed)), {
        targetPath: allowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (allowedReal === realPath) return false;
    } catch {
      // Ignore stale attachment path.
    }
  }
  let matchedAllowedDataRootDir: string | undefined;
  let resolvedRealPathForCheck: string | undefined;
  if (dataRoot) {
    try {
      const resolvedRealPath = await withFsTimeout(() => safeRealpath(resolve(realPath)), {
        targetPath: realPath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      resolvedRealPathForCheck = resolvedRealPath;
      for (const container of listIsolatedHostContainerRoots(dataRoot)) {
        let realContainer: string;
        try {
          realContainer = await safeRealpath(container);
        } catch {
          realContainer = resolveRealOrParent(container);
        }
        if (!within(realContainer, resolvedRealPath)) continue;
        if (ownWorkspacePath) {
          try {
            const realOwnWs = await safeRealpath(ownWorkspacePath);
            if (!within(realOwnWs, realContainer) && within(realOwnWs, resolvedRealPath)) {
              matchedAllowedDataRootDir = realOwnWs;
            }
          } catch {
            // Fall through to secondary allowlist check.
          }
        }
        if (!matchedAllowedDataRootDir && allowedDataRootDirs?.length) {
          for (const dir of allowedDataRootDirs) {
            if (!dir) continue;
            try {
              const realAllowedDir = await safeRealpath(dir);
              // Reject the container root itself or any ancestor (e.g. `/` or `$HOME`).
              if (!within(realAllowedDir, realContainer) && within(realAllowedDir, resolvedRealPath)) {
                matchedAllowedDataRootDir = realAllowedDir;
                break;
              }
            } catch {
              // Ignore unresolvable allowlist directory.
            }
          }
        }
        if (!matchedAllowedDataRootDir) return true;
      }
    } catch {
      // Ignore unavailable dataRoot or unresolvable candidate (already checked by isZeroFloorProtectedPath).
    }
  }
  if (options?.trustedOwnerBypass === true) {
    return false;
  }
  const normalized = realPath.replace(/\\/g, '/');
  if (options?.allowSafeSshConfig && isSafeSshConfigOrPublicKeyPath(normalized)) {
    return false;
  }
  // When the path resides inside an allowed dataRoot workspace (e.g. `~/.tidehand/bots/<botId>`),
  // check sensitive credential paths on the full path, and check workspace-relative rules
  // (such as `.tidehand`, `.env`, `.git/hooks`) strictly on the relative path inside that workspace
  // so a `dataRoot` located under `~/.tidehand` does not falsely reject its own BOT sandbox.
  if (matchedAllowedDataRootDir && resolvedRealPathForCheck) {
    if (isSensitiveCredentialPath(normalized)) return true;
    const relInsideAllowed = relative(matchedAllowedDataRootDir, resolvedRealPathForCheck).replace(/\\/g, '/');
    return relInsideAllowed ? isSensitiveWorkspacePath(relInsideAllowed) : false;
  }
  return isSensitiveWorkspacePath(normalized);
}

export async function resolveRunReadFileTarget(
  requested: string,
  runReadFilePaths: readonly string[],
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!runReadFilePaths.length || !isAbsolute(requested)) return undefined;
  let candidateReal: string;
  try {
    candidateReal = await withFsTimeout(() => safeRealpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    return undefined;
  }
  for (const allowed of runReadFilePaths) {
    try {
      const allowedReal = await withFsTimeout(() => safeRealpath(resolve(allowed)), {
        targetPath: allowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (allowedReal === candidateReal) {
        return { realPath: candidateReal, matchedRoot: { root: dirname(candidateReal), label: 'attachments' } };
      }
    } catch {
      // Ignore missing/stale blob path.
    }
  }
  return undefined;
}

export async function resolveTrustedExternalReadTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  run: Run,
  principalPolicy: PrincipalAclPolicy | undefined,
  dataRoot: string | undefined,
  runReadFilePaths: readonly string[] = [],
  signal?: AbortSignal,
  options?: {
    allowSafeSshConfig?: boolean;
    trustedOwnerBypass?: boolean;
    interactiveTrustedOwnerPassthrough?: boolean;
    privateOwnerGroup?: boolean;
    store?: Store;
    allowedDataRootDirs?: readonly string[];
  },
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!isAbsolute(requested)) return undefined;
  const nonOwner = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const privateOwnerGroup =
    options?.privateOwnerGroup !== undefined
      ? options.privateOwnerGroup === true
      : isNativeGroupChat && options?.store
        ? isPrivateOwnerNativeGroupChat(options.store, run, principalPolicy)
        : false;
  if (
    !isTrustedOwnerBypass(ws.policy, {
      isGroupChannel,
      nonOwnerRun: nonOwner,
      isNativeGroupChat,
      privateOwnerGroup,
      allowNonOwnerTrusted: principalPolicy?.capabilities?.allowTrustedMode === true,
    })
  ) {
    return undefined;
  }
  let realPath: string;
  try {
    realPath = await withFsTimeout(() => safeRealpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }
  const mergedAllowedDataRootDirs = [
    ...(ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : []),
    ...(options?.allowedDataRootDirs ?? []),
  ];
  if (
    await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths, signal, {
      ...options,
      trustedOwnerBypass: options?.trustedOwnerBypass ?? true,
      ...(mergedAllowedDataRootDirs.length > 0 ? { allowedDataRootDirs: mergedAllowedDataRootDirs } : {}),
    })
  ) {
    throwSensitivePathBlocked(realPath);
  }
  const info = await withFsTimeout(() => stat(realPath), {
    targetPath: realPath,
    timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
    signal,
  });
  const root = info.isDirectory() ? realPath : dirname(realPath);
  return { realPath, matchedRoot: { root, label: basename(root) || root } };
}

export async function resolveAuthorizedReadRoots(
  run: Run,
  ws: WorkspacePolicyInfo,
  activeGrants: readonly ReadGrantRow[],
  runDirs: readonly string[],
  signal?: AbortSignal,
  options?: { dataRoot?: string; nonOwner?: boolean; trustedDefaultDirs?: readonly string[] },
): Promise<Array<{ root: string; label: string; secondary?: boolean }>> {
  const seen = new Set<string>();
  const roots: Array<{ root: string; label: string; secondary?: boolean }> = [];
  const realOwnWorkspace = ws.workspacePath ? resolveRealOrParent(ws.workspacePath) : undefined;
  const realDataRoot = options?.dataRoot ? resolveRealOrParent(options.dataRoot) : undefined;
  const allowedDataRootDirs = ws.ownBotSandboxPath ? [ws.ownBotSandboxPath] : undefined;
  const trustedDefaultRealSet = new Set<string>();
  for (const dir of options?.trustedDefaultDirs ?? []) {
    try {
      trustedDefaultRealSet.add(
        await withFsTimeout(() => safeRealpath(dir), {
          targetPath: dir,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal,
        }),
      );
    } catch {
      // Ignore stale/unavailable default dir.
    }
  }

  const pushRoot = async (
    candidate: string | undefined,
    expectedIdentity?: string,
    source: 'workspace' | 'secondary' | 'grant' | 'runDir' = 'workspace',
    customLabel?: string,
  ) => {
    if (!candidate) return;
    try {
      const real = await withFsTimeout(() => safeRealpath(candidate), {
        targetPath: candidate,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (expectedIdentity && (await directoryIdentityAsync(real, signal)) !== expectedIdentity) return;
      const info = await withFsTimeout(() => stat(real), {
        targetPath: real,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (!info.isDirectory()) return;
      if (source !== 'workspace') {
        if (
          await isProtectedExternalPath(real, options?.dataRoot, ws.workspacePath, [], signal, {
            ...(source === 'secondary' && allowedDataRootDirs ? { allowedDataRootDirs } : {}),
          })
        ) {
          return;
        }
        if (source === 'runDir') {
          if (realDataRoot && within(real, realDataRoot)) return;
          const isTrustedOwnerDefault = trustedDefaultRealSet.has(real);
          if (options?.nonOwner && !isTrustedOwnerDefault && (!realOwnWorkspace || !within(realOwnWorkspace, real))) {
            return;
          }
        }
      }
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({
        root: real,
        label: customLabel || basename(real) || real,
        ...(source === 'secondary' ? { secondary: true } : {}),
      });
    } catch {
      // Ignore unavailable directories.
    }
  };

  if (isNonOwnerChannelOrigin(run.request.origin)) {
    return [];
  }
  if (ws.workspacePath) {
    await pushRoot(ws.workspacePath, undefined, 'workspace');
  }
  if (ws.readWorkspacePath) {
    await pushRoot(ws.readWorkspacePath, undefined, 'workspace');
  }
  for (const sec of ws.secondaryWorkspaces ?? []) {
    await pushRoot(sec.rootPath, undefined, 'secondary', sec.label);
  }
  for (const grant of activeGrants) {
    if (grant.toolName === 'read_file' && grant.access === 'read' && grant.resourcePath) {
      await pushRoot(grant.resourcePath, grant.resourceIdentity, 'grant');
    }
  }
  for (const dir of runDirs) {
    await pushRoot(dir, undefined, 'runDir');
  }
  return roots;
}

export async function resolveScopedTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  roots: ReadonlyArray<{ root: string; label: string }>,
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } }> {
  const resolveBaseRoot = async (base: string): Promise<string> => {
    try {
      return await withFsTimeout(() => safeRealpath(base), {
        targetPath: base,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
  };

  let candidatePath: string;
  let fallbackReadCandidate: string | undefined;
  if (isAbsolute(requested)) {
    candidatePath = resolve(requested);
  } else {
    const primaryBase = ws.isEphemeralOutput && ws.readWorkspacePath ? ws.readWorkspacePath : ws.workspacePath;
    if (!primaryBase) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const realPrimary = await resolveBaseRoot(primaryBase);
    candidatePath = resolve(realPrimary, requested);
    if (!within(realPrimary, candidatePath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    if (ws.isEphemeralOutput && ws.readWorkspacePath && ws.workspacePath) {
      const realEphemeral = await resolveBaseRoot(ws.workspacePath);
      const ephemeralCand = resolve(realEphemeral, requested);
      if (within(realEphemeral, ephemeralCand)) {
        fallbackReadCandidate = ephemeralCand;
      }
    }
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => safeRealpath(candidatePath), {
      targetPath: candidatePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    if (fallbackReadCandidate) {
      try {
        realPath = await withFsTimeout(() => safeRealpath(fallbackReadCandidate), {
          targetPath: fallbackReadCandidate,
          timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
          signal,
        });
      } catch (err2) {
        if (
          err2 instanceof HostError &&
          (err2.code === 'FS_PERMISSION_TIMEOUT' || err2.code === 'EXECUTION_CANCELLED')
        ) {
          throw err2;
        }
        throw new HostError('RESOURCE_UNREADABLE');
      }
    } else {
      throw new HostError('RESOURCE_UNREADABLE');
    }
  }

  const matchedRoot = roots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) {
    if (!isAbsolute(requested)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason:
        'Reading an absolute path outside the bound workspace requires Full access (trusted) mode or an authorized read-only folder.',
      requiredState: { permissionPolicy: 'trusted', alternative: 'authorize read-only folder or copy into workspace' },
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "permissions" }) to guide the user to Permissions or Workspace & Folders.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'permissions',
        reason: 'Adjust permission policy or authorized folders in the inspector.',
      },
    });
  }
  return { realPath, matchedRoot };
}

const CODEX_PROFILE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODEX_SYSTEM_SKILL_READ_EXTS = new Set(['.md', '.txt']);

/**
 * Allows bounded read-only access to Codex bundled system skill docs inside
 * `<dataRoot>/model-runtimes/codex/<uuid>/skills/.system/` (e.g. `imagegen/SKILL.md`)
 * without exposing auth credentials, sessions, or SQLite state.
 */
export async function resolveCodexSystemSkillTarget(
  requested: string,
  dataRoot: string | undefined,
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!dataRoot || !isAbsolute(requested)) return undefined;
  const ext = extname(requested).toLowerCase();
  if (!CODEX_SYSTEM_SKILL_READ_EXTS.has(ext)) return undefined;
  let codexBase: string;
  let realPath: string;
  try {
    codexBase = await withFsTimeout(() => safeRealpath(join(dataRoot, 'model-runtimes', 'codex')), {
      targetPath: dataRoot,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    realPath = await withFsTimeout(() => safeRealpath(resolve(requested)), {
      targetPath: requested,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch {
    return undefined;
  }
  if (!within(codexBase, realPath)) return undefined;
  const relFromCodex = relative(codexBase, realPath).replace(/\\/g, '/');
  const parts = relFromCodex.split('/');
  if (parts.length < 4 || !CODEX_PROFILE_UUID_RE.test(parts[0]!) || parts[1] !== 'skills' || parts[2] !== '.system') {
    return undefined;
  }
  const systemRoot = join(codexBase, parts[0]!, 'skills', '.system');
  try {
    const realSystemRoot = await safeRealpath(systemRoot);
    if (!within(realSystemRoot, realPath)) return undefined;
    return { realPath, matchedRoot: { root: realSystemRoot, label: 'codex-system-skills' } };
  } catch {
    return undefined;
  }
}
