import { statSync } from 'node:fs';
import { access, realpath, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type Execution, type Item, type Run, type Store } from '../../../shared/host';
import { getBotGrantMode, type PrincipalAclPolicy } from '../../remote/acl';
import { isDefaultBotWorkspace } from '../bot-workspace';
import { DEFAULT_FS_READ_TIMEOUT_MS, withFsTimeout } from '../fs-async-guard';
import { within } from '../skills';
import { isExternalGroupChannel, isNonOwnerRun, isTrustedOwnerBypass } from '../trusted-policy';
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

export type WorkspacePolicyInfo = {
  workspacePath?: string;
  readWorkspacePath?: string;
  policy: 'ask' | 'workspace_auto' | 'trusted';
  allowWorkspaceWrite: boolean;
  isEphemeralOutput?: boolean;
};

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

export function resolveExecutorWorkspace(
  store: Store,
  run: Run,
  principalPolicy?: PrincipalAclPolicy,
  dataRoot?: string,
  runOutputDir?: string,
): WorkspacePolicyInfo {
  const isBot = run.request.executor.kind === 'bot';
  const table = isBot ? 'bots' : 'flows';
  const entity = store.get<
    Item & {
      workspacePath?: string;
      permissionPolicy?: 'ask' | 'workspace_auto' | 'trusted';
      allowWorkspaceWrite?: boolean;
    }
  >(table, run.request.executor.id);
  let policy: WorkspacePolicyInfo['policy'] =
    entity?.permissionPolicy === 'workspace_auto' || entity?.permissionPolicy === 'trusted'
      ? entity.permissionPolicy
      : 'ask';
  const workspacePath =
    typeof entity?.workspacePath === 'string' && entity.workspacePath.trim() ? entity.workspacePath : undefined;
  const isNonOwner = isNonOwnerRun(run, principalPolicy);

  // SEC-03: Non-owner runs (remote members or non-owner IM DMs) may NEVER inherit `trusted` or `workspace_auto`
  // on shared BOTs/Flows. Only a dedicated remote BOT using its isolated default workspace with explicit owner
  // permission keeps `workspace_auto`.
  if (isNonOwner) {
    const dedicatedDefaultSandbox =
      Boolean(principalPolicy) &&
      isBot &&
      getBotGrantMode(principalPolicy!, run.request.executor.id) === 'dedicated' &&
      Boolean(workspacePath && dataRoot && isDefaultBotWorkspace(dataRoot, run.request.executor.id, workspacePath)) &&
      principalPolicy!.capabilities.workspaceApplyUndo === true;
    policy = dedicatedDefaultSandbox && policy !== 'ask' ? 'workspace_auto' : 'ask';
  }

  const allowWorkspaceWrite = isBot
    ? Boolean(workspacePath)
    : Boolean(workspacePath && entity?.allowWorkspaceWrite === true);
  // P1: Flows without an explicit writable workspace receive an isolated run-scoped output directory
  // so they can write generated deliverables (reports, CSV, JSON, ZIP) and attach them via attach_file.
  if (!isBot && !allowWorkspaceWrite && runOutputDir && !isNonOwner) {
    return {
      workspacePath: runOutputDir,
      ...(workspacePath && policy !== 'ask' ? { readWorkspacePath: workspacePath } : {}),
      policy: 'workspace_auto',
      allowWorkspaceWrite: true,
      isEphemeralOutput: true,
    };
  }
  return { workspacePath, policy, allowWorkspaceWrite };
}

/**
 * Determines whether the current run is allowed to read files from its workspace
 * or authorized folders. Both BOTs and Flows gain bounded L0 read access to their
 * explicitly bound `workspacePath` (while writes remain strictly gated by
 * `allowWorkspaceWrite` and `permissionPolicy`), plus explicit folder grants and
 * run-scoped directory inputs.
 */
export function getRunReadFilePaths(execution: Execution): string[] {
  return Array.isArray(execution.prepared.metadata?.runReadFilePaths)
    ? (execution.prepared.metadata.runReadFilePaths as string[]).filter((p): p is string => typeof p === 'string')
    : [];
}

const SSH_DIR_HINT_RE = /(?:^|[\\/])\.ssh(?:[\\/]|$)/i;

export function throwSensitivePathBlocked(targetPath: string): never {
  if (SSH_DIR_HINT_RE.test(targetPath)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', {
      hint: 'Private SSH keys cannot be read directly into chat. Use ssh_list_hosts / ssh_exec (via tool_call) for ~/.ssh/config aliases and remote commands, or run ssh directly via run_shell in Trusted mode.',
    });
  }
  throw new HostError('SENSITIVE_PATH_BLOCKED');
}

/**
 * Blocks hard-protected OS credential stores and TideHand's internal dataRoot
 * (SQLite DB, Vault, sibling BOT workspaces, other BOTs' attachments) while
 * permitting the executor's own workspace and explicitly authorized run attachments.
 */
export async function isProtectedExternalPath(
  realPath: string,
  dataRoot?: string,
  ownWorkspacePath?: string,
  allowedReadFilePaths: readonly string[] = [],
  signal?: AbortSignal,
  options?: { allowSafeSshConfig?: boolean },
): Promise<boolean> {
  for (const allowed of allowedReadFilePaths) {
    try {
      const allowedReal = await withFsTimeout(() => realpath(resolve(allowed)), {
        targetPath: allowed,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
      if (allowedReal === realPath) return false;
    } catch {
      // Ignore stale attachment path.
    }
  }
  if (dataRoot) {
    try {
      const realDataRoot = await realpath(dataRoot);
      if (within(realDataRoot, realPath)) {
        if (ownWorkspacePath) {
          try {
            if (within(await realpath(ownWorkspacePath), realPath)) return false;
          } catch {
            // Fall through to block.
          }
        }
        return true;
      }
    } catch {
      // Ignore unavailable dataRoot.
    }
  }
  const normalized = realPath.replace(/\\/g, '/');
  const lowerSegments = normalized.toLowerCase().split('/').filter(Boolean);
  for (let i = 0; i < lowerSegments.length - 1; i++) {
    if (lowerSegments[i] === 'library' && lowerSegments[i + 1] === 'keychains') return true;
  }
  if (options?.allowSafeSshConfig && isSafeSshConfigOrPublicKeyPath(normalized)) {
    return false;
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
    candidateReal = await withFsTimeout(() => realpath(resolve(requested)), {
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
      const allowedReal = await withFsTimeout(() => realpath(resolve(allowed)), {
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
  options?: { allowSafeSshConfig?: boolean },
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } } | undefined> {
  if (!isAbsolute(requested)) return undefined;
  const nonOwner = isNonOwnerRun(run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(run);
  if (!isTrustedOwnerBypass(ws.policy, { isGroupChannel, nonOwnerRun: nonOwner })) return undefined;
  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(resolve(requested)), {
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
  if (await isProtectedExternalPath(realPath, dataRoot, ws.workspacePath, runReadFilePaths, signal, options)) {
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

export function hasWorkspaceReadAccess(
  run: Run,
  ws: WorkspacePolicyInfo,
  hasReadGrant: boolean,
  runDirs: readonly string[],
  runReadFilePaths: readonly string[] = [],
  principalPolicy?: PrincipalAclPolicy,
): boolean {
  if (hasReadGrant || runDirs.length > 0 || runReadFilePaths.length > 0) return true;
  if (
    isTrustedOwnerBypass(ws.policy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, principalPolicy),
    })
  ) {
    return true;
  }
  if (ws.isEphemeralOutput) return Boolean(ws.readWorkspacePath);
  if (!ws.workspacePath) return false;
  return run.request.executor.kind === 'bot' || ws.policy !== 'ask';
}

export async function resolveAuthorizedReadRoots(
  run: Run,
  ws: WorkspacePolicyInfo,
  activeGrants: readonly ReadGrantRow[],
  runDirs: readonly string[],
  signal?: AbortSignal,
): Promise<Array<{ root: string; label: string }>> {
  const seen = new Set<string>();
  const roots: Array<{ root: string; label: string }> = [];

  const pushRoot = async (candidate: string | undefined, expectedIdentity?: string) => {
    if (!candidate) return;
    try {
      const real = await withFsTimeout(() => realpath(candidate), {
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
      if (seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: basename(real) || real });
    } catch {
      // Ignore unavailable directories.
    }
  };

  if (ws.workspacePath && (run.request.executor.kind === 'bot' || ws.policy !== 'ask')) {
    await pushRoot(ws.workspacePath);
  }
  if (ws.readWorkspacePath) {
    await pushRoot(ws.readWorkspacePath);
  }
  for (const grant of activeGrants) {
    if (grant.toolName === 'read_file' && grant.access === 'read' && grant.resourcePath) {
      await pushRoot(grant.resourcePath, grant.resourceIdentity);
    }
  }
  for (const dir of runDirs) {
    await pushRoot(dir);
  }
  return roots;
}

export async function resolveScopedTarget(
  requested: string,
  ws: WorkspacePolicyInfo,
  roots: ReadonlyArray<{ root: string; label: string }>,
  signal?: AbortSignal,
): Promise<{ realPath: string; matchedRoot: { root: string; label: string } }> {
  let candidatePath: string;
  if (isAbsolute(requested)) {
    candidatePath = resolve(requested);
  } else {
    if (!ws.workspacePath) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    let realWorkspace: string;
    try {
      realWorkspace = await withFsTimeout(() => realpath(ws.workspacePath!), {
        targetPath: ws.workspacePath,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    candidatePath = resolve(realWorkspace, requested);
    if (!within(realWorkspace, candidatePath)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }

  let realPath: string;
  try {
    realPath = await withFsTimeout(() => realpath(candidatePath), {
      targetPath: candidatePath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
  } catch (err) {
    if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
      throw err;
    }
    throw new HostError('RESOURCE_UNREADABLE');
  }

  const matchedRoot = roots.find((entry) => within(entry.root, realPath));
  if (!matchedRoot) {
    if (!isAbsolute(requested)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      reason:
        'Reading an absolute path outside the bound workspace requires Trusted mode or an authorized read-only folder.',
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
    codexBase = await withFsTimeout(() => realpath(join(dataRoot, 'model-runtimes', 'codex')), {
      targetPath: dataRoot,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal,
    });
    realPath = await withFsTimeout(() => realpath(resolve(requested)), {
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
    const realSystemRoot = await realpath(systemRoot);
    if (!within(realSystemRoot, realPath)) return undefined;
    return { realPath, matchedRoot: { root: realSystemRoot, label: 'codex-system-skills' } };
  } catch {
    return undefined;
  }
}
