import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { HostError, type ExecutorPermissionPolicy, type Item, type Run, type Store } from '../../shared/host';
import {
  collapseGitWorktreeRoot,
  findProjectForExecutor,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from './project-scope';
import { normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isTrustedOwnerBypass,
  normalizeExecutorPermissionPolicy,
  resolveEffectiveExecutorPolicy,
} from './trusted-policy';

export interface WorkspacePrincipalPolicy {
  readonly id?: string;
  readonly bots?: {
    readonly defaultMode?: string;
    readonly grants?: Readonly<Record<string, string>>;
  };
  readonly projects?: {
    readonly defaultMode?: string;
    readonly grants?: Readonly<Record<string, string>>;
    readonly scopes?: Readonly<
      Record<string, { readonly excludedSubdirs?: readonly string[]; readonly conversationMode?: string }>
    >;
  };
  readonly capabilities?: {
    readonly workspaceApplyUndo?: boolean;
  };
}

const BOT_WORKSPACES_DIR = 'bots';
const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u;

export type WorkspacePolicyInfo = {
  workspacePath?: string;
  readWorkspacePath?: string;
  projectId?: string;
  projectRootPath?: string;
  immutableDirs?: string[];
  excludedSubdirs?: string[];
  policy: 'ask' | 'workspace_auto' | 'trusted';
  allowWorkspaceWrite: boolean;
  isEphemeralOutput?: boolean;
};

export function defaultBotWorkspacesRoot(dataRoot: string): string {
  return join(dataRoot, BOT_WORKSPACES_DIR);
}

export function sanitizeBotWorkspaceSegment(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || !SAFE_SEGMENT.test(trimmed)) {
    throw new HostError('INVALID_FIELD', { field: 'botId' });
  }
  return trimmed;
}

export function defaultBotWorkspacePath(dataRoot: string, botId: string): string {
  return join(defaultBotWorkspacesRoot(dataRoot), sanitizeBotWorkspaceSegment(botId));
}

export function isDefaultBotWorkspace(dataRoot: string, botId: string, candidatePath?: string): boolean {
  if (!candidatePath) return false;
  try {
    const expectedRaw = defaultBotWorkspacePath(dataRoot, botId);
    const normalize = (p: string) => {
      try {
        return realpathSync(p);
      } catch {
        try {
          return join(realpathSync(dirname(p)), basename(p));
        } catch {
          return resolve(p);
        }
      }
    };
    return normalize(expectedRaw) === normalize(candidatePath);
  } catch {
    return false;
  }
}

function isPathMatchingOrWithinProjectRoot(candidatePath: string, projectRootPath: string): boolean {
  const canonicalCandidate = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(candidatePath)));
  const canonicalProject = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(projectRootPath)));
  if (canonicalCandidate === canonicalProject) return true;
  const rel = relative(canonicalProject, canonicalCandidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function resolveExecutorWorkspace(
  store: Store,
  run: Run,
  principalPolicy?: WorkspacePrincipalPolicy,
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
  let policy: WorkspacePolicyInfo['policy'] = normalizeExecutorPermissionPolicy(
    isBot ? 'bot' : 'flow',
    entity?.permissionPolicy,
  );
  const rawEntityWorkspace =
    typeof entity?.workspacePath === 'string' && entity.workspacePath.trim() ? entity.workspacePath : undefined;
  const originGroupChatId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;
  const linkedProject =
    (originGroupChatId ? findProjectForExecutor(store, 'group', originGroupChatId) : undefined) ??
    findProjectForExecutor(store, isBot ? 'bot' : 'flow', run.request.executor.id);
  const entityUsesDefaultDir = Boolean(
    isBot &&
      dataRoot &&
      rawEntityWorkspace &&
      isDefaultBotWorkspace(dataRoot, run.request.executor.id, rawEntityWorkspace),
  );
  const isNonOwner = isNonOwnerRun(run, principalPolicy);
  // Confused-deputy defense: non-owner callers talking to a shared BOT/Group/Flow that happens to
  // be bound to a Project must NEVER inherit the Project's root folder unless they also hold an
  // explicit non-'none' grant on that Project.
  const projectGrantMode =
    linkedProject && isNonOwner
      ? (principalPolicy?.projects?.grants?.[linkedProject.id] ?? principalPolicy?.projects?.defaultMode ?? 'none')
      : 'manage';
  const canInheritProjectRoot = Boolean(linkedProject) && (!isNonOwner || projectGrantMode !== 'none');
  const workspacePath =
    linkedProject && canInheritProjectRoot && (!rawEntityWorkspace || entityUsesDefaultDir || originGroupChatId)
      ? linkedProject.rootPath
      : linkedProject &&
          !canInheritProjectRoot &&
          rawEntityWorkspace &&
          isPathMatchingOrWithinProjectRoot(rawEntityWorkspace, linkedProject.rootPath)
        ? undefined
        : rawEntityWorkspace;
  const immutableDirs = workspacePath ? readProjectImmutableDirsSync(workspacePath) : [];
  const rawExcludedSubdirs =
    isNonOwner && linkedProject && canInheritProjectRoot
      ? (principalPolicy?.projects?.scopes?.[linkedProject.id]?.excludedSubdirs ?? [])
      : [];
  const excludedSubdirs = rawExcludedSubdirs
    .filter((entry): entry is string => typeof entry === 'string')
    .map(normalizeProjectRelPath)
    .filter((entry) => entry.length > 0 && !entry.split('/').includes('..'));
  const projectMeta = {
    ...(linkedProject && canInheritProjectRoot
      ? { projectId: linkedProject.id, projectRootPath: linkedProject.rootPath }
      : {}),
    ...(immutableDirs.length > 0 ? { immutableDirs } : {}),
    ...(excludedSubdirs.length > 0 ? { excludedSubdirs } : {}),
  };

  // Fail-closed: non-owner external IM turns (DM guests and group members) never inherit
  // the bound host workspace for zero-approval reads or writes.
  if (isNonOwnerChannelOrigin(run.request.origin)) {
    return { workspacePath: undefined, policy: 'ask', allowWorkspaceWrite: false };
  }

  // Fail-closed: ephemeral subagents that explicitly opt out of mounting the parent workspace
  // (e.g. `web_only` / `none`) must never resolve or read the host workspace via any tool.
  if (run.request.origin?.ephemeralSubagent === true && run.request.origin?.mountWorkspace === false) {
    return { workspacePath: undefined, policy: 'ask', allowWorkspaceWrite: false };
  }

  // External IM group Owner turns may mount the bound workspace strictly read-only
  // under `policy: 'ask'` (never `workspace_auto` or `trusted`), and every workspace
  // read tool requires explicit per-call Owner DM approval.
  if (isExternalGroupChannel(run)) {
    return { workspacePath, policy: 'ask', allowWorkspaceWrite: false };
  }

  if (isNonOwner) {
    const botGrantMode = principalPolicy?.bots?.grants?.[run.request.executor.id] ?? principalPolicy?.bots?.defaultMode;
    const dedicatedDefaultSandbox =
      Boolean(principalPolicy) &&
      isBot &&
      botGrantMode === 'dedicated' &&
      Boolean(workspacePath && dataRoot && isDefaultBotWorkspace(dataRoot, run.request.executor.id, workspacePath)) &&
      principalPolicy?.capabilities?.workspaceApplyUndo === true;
    policy = dedicatedDefaultSandbox && policy !== 'ask' ? 'workspace_auto' : 'ask';
  }

  // Optional parent Flow cap (`capChildPolicyToFlow`): clamp child effective policy rank.
  policy = resolveEffectiveExecutorPolicy(isBot ? 'bot' : 'flow', policy, run.request.origin);

  const trustedOwnerFlow =
    !isBot &&
    isTrustedOwnerBypass(policy, {
      isGroupChannel: false,
      nonOwnerRun: isNonOwner,
      isNativeGroupChat: isNativeGroupChatRun(run),
    });
  const projectReadOnlyForNonOwner = Boolean(isNonOwner && linkedProject && projectGrantMode !== 'collaborate');
  const allowWorkspaceWrite = projectReadOnlyForNonOwner
    ? false
    : isBot
      ? Boolean(workspacePath)
      : Boolean(workspacePath && (entity?.allowWorkspaceWrite === true || trustedOwnerFlow));
  if (!isBot && !allowWorkspaceWrite && runOutputDir && !isNonOwner) {
    return {
      workspacePath: runOutputDir,
      ...(workspacePath ? { readWorkspacePath: workspacePath } : {}),
      ...projectMeta,
      policy,
      allowWorkspaceWrite: true,
      isEphemeralOutput: true,
    };
  }
  return { workspacePath, ...projectMeta, policy, allowWorkspaceWrite };
}

export function resolveFlowEffectiveWorkspaceWrite(
  flow: { workspacePath?: string; allowWorkspaceWrite?: boolean; permissionPolicy?: ExecutorPermissionPolicy },
  run: Run,
  principalPolicy?: WorkspacePrincipalPolicy,
): boolean {
  if (!flow.workspacePath) return false;
  if (flow.allowWorkspaceWrite === true) return true;
  const effectivePolicy = resolveEffectiveExecutorPolicy('flow', flow.permissionPolicy, run.request.origin);
  return isTrustedOwnerBypass(effectivePolicy, {
    isGroupChannel: isExternalGroupChannel(run),
    nonOwnerRun: isNonOwnerRun(run, principalPolicy),
    isNativeGroupChat: isNativeGroupChatRun(run),
  });
}

export function hasWorkspaceReadAccess(
  run: Run,
  ws: WorkspacePolicyInfo,
  hasReadGrant: boolean,
  runDirs: readonly string[],
  runReadFilePaths: readonly string[] = [],
  principalPolicy?: WorkspacePrincipalPolicy,
): boolean {
  if (isNonOwnerChannelOrigin(run.request.origin)) return false;
  if (hasReadGrant || runDirs.length > 0 || runReadFilePaths.length > 0) return true;
  if (
    isTrustedOwnerBypass(ws.policy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, principalPolicy),
      isNativeGroupChat: isNativeGroupChatRun(run),
    })
  ) {
    return true;
  }
  if (ws.isEphemeralOutput) return Boolean(ws.readWorkspacePath);
  if (!ws.workspacePath) return false;
  return run.request.executor.kind === 'bot' || Boolean(ws.workspacePath);
}
