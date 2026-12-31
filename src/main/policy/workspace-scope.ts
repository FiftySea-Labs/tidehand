import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  HostError,
  type PreparedRun,
  type ExecutorPermissionPolicy,
  type Item,
  type Run,
  type Store,
} from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  collapseGitWorktreeRoot,
  findAllProjectsForExecutor,
  findProjectForExecutor,
  isExecutorBoundToProject,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from './project-scope';
import { normalizePathForCompare, resolveRealOrParent } from './sensitive-paths';
import { listBotWorkspacesBaseDirs, resolveBotWorkspacesRoot } from './storage-layout';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerChannelOrigin,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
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
    readonly allowTrustedMode?: boolean;
  };
}

const SAFE_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/u;

export interface SecondaryWorkspaceEntry {
  readonly rootPath: string;
  readonly kind: 'bot_workspace' | 'project';
  readonly label: string;
  readonly projectId?: string;
  readonly immutableDirs?: readonly string[];
}

export type WorkspacePolicyInfo = {
  workspacePath?: string;
  readWorkspacePath?: string;
  secondaryWorkspaces?: SecondaryWorkspaceEntry[];
  /** Exact path of this BOT's own `<dataRoot>/bots/<botId>` when mounted as a secondary workspace for Owner 1:1. */
  ownBotSandboxPath?: string;
  projectId?: string;
  projectRootPath?: string;
  immutableDirs?: string[];
  excludedSubdirs?: string[];
  policy: 'ask' | 'workspace_auto' | 'trusted';
  allowWorkspaceWrite: boolean;
  isEphemeralOutput?: boolean;
};

export function defaultBotWorkspacesRoot(dataRoot: string): string {
  return resolveBotWorkspacesRoot(dataRoot);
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
    const segment = sanitizeBotWorkspaceSegment(botId);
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
    const normalizedCandidate = normalizePathForCompare(normalize(candidatePath));
    return listBotWorkspacesBaseDirs(dataRoot).some(
      (baseDir) => normalizePathForCompare(normalize(join(baseDir, segment))) === normalizedCandidate,
    );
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

function isSameCanonicalDir(a: string, b: string): boolean {
  const canonA = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(a)));
  const canonB = normalizePathForCompare(collapseGitWorktreeRoot(resolveRealOrParent(b)));
  return canonA === canonB;
}

/**
 * Resolves the active Project for a specific Run strictly from session / run scope:
 * 1. Explicit `run.request.origin.projectId` (automations, watchers, flows, inherited subagents)
 * 2. Schedule record `projectId` (when `run.request.origin.scheduleId` is set)
 * 3. Native Group Chat: `group_sessions[groupSessionId].projectId`, falling back to the group's bound project
 *    only when the group session has no explicit `projectId`
 * 4. 1:1 BOT run: `bot_sessions[sessionId].projectId` ONLY (never falls back to "first active project" so
 *    unscoped BOT-list conversations remain anchored to the BOT's own workspace)
 * 5. Flow run: explicit `origin.projectId` or `findProjectForExecutor(store, 'flow', flowId)`
 *
 * Always verifies the resolved project is non-archived and that the executor (or group) is still bound to it.
 */
export function resolveActiveProjectForRun(store: Store, run: Run): ProjectRecord | undefined {
  const isBot = run.request.executor.kind === 'bot';
  const executorId = run.request.executor.id;
  const originGroupChatId =
    typeof run.request.origin?.groupChatId === 'string' && run.request.origin.groupChatId.trim()
      ? run.request.origin.groupChatId.trim()
      : undefined;
  const targetGroupChatId =
    typeof run.request.target?.groupChatId === 'string' && run.request.target.groupChatId.trim()
      ? run.request.target.groupChatId.trim()
      : undefined;
  const groupChatId = originGroupChatId ?? targetGroupChatId;

  const verifyBoundProject = (projectId: string | undefined): ProjectRecord | undefined => {
    const cleanId = typeof projectId === 'string' ? projectId.trim() : '';
    if (!cleanId) return undefined;
    const project = store.get<ProjectRecord>(STORE_TABLES.projects, cleanId);
    if (!project || project.archived) return undefined;
    if (groupChatId) {
      if (isExecutorBoundToProject(project, 'group', groupChatId)) return project;
      if (isBot && isExecutorBoundToProject(project, 'bot', executorId)) return project;
      return undefined;
    }
    return isExecutorBoundToProject(project, isBot ? 'bot' : 'flow', executorId) ? project : undefined;
  };

  // 1. Explicit run origin `projectId`
  const originProjectId =
    typeof run.request.origin?.projectId === 'string' ? run.request.origin.projectId.trim() : undefined;
  if (originProjectId) {
    return verifyBoundProject(originProjectId);
  }

  // 2. Schedule record `projectId`
  const scheduleId =
    typeof run.request.origin?.scheduleId === 'string' ? run.request.origin.scheduleId.trim() : undefined;
  if (scheduleId) {
    const sched = store.get<Item & { projectId?: string }>(STORE_TABLES.schedules, scheduleId);
    if (sched?.projectId) {
      return verifyBoundProject(sched.projectId);
    }
  }

  // 3. Native Group Chat session
  if (groupChatId) {
    const groupSessionId =
      typeof run.request.target?.groupSessionId === 'string' && run.request.target.groupSessionId.trim()
        ? run.request.target.groupSessionId.trim()
        : typeof run.request.target?.sessionId === 'string' && run.request.target.sessionId.trim()
          ? run.request.target.sessionId.trim()
          : undefined;
    if (groupSessionId) {
      const gSession = store.get<Item & { projectId?: string }>(STORE_TABLES.group_sessions, groupSessionId);
      if (gSession?.projectId) {
        return verifyBoundProject(gSession.projectId);
      }
    }
    return findProjectForExecutor(store, 'group', groupChatId);
  }

  // 4. 1:1 BOT run: strictly scoped to `bot_sessions[sessionId].projectId`
  if (isBot) {
    const sessionId =
      typeof run.request.target?.sessionId === 'string' && run.request.target.sessionId.trim()
        ? run.request.target.sessionId.trim()
        : undefined;
    if (!sessionId) return undefined;
    const session = store.get<Item & { projectId?: string }>(STORE_TABLES.bot_sessions, sessionId);
    if (!session?.projectId) return undefined;
    return verifyBoundProject(session.projectId);
  }

  // 5. Flow run
  return findProjectForExecutor(store, 'flow', executorId);
}

// A null snapshot means the turn started without a project. Older callers
// without a snapshot retain the pre-existing workspace checks.
export function assertLiveProjectScope(store: Store, run: Run, prepared: PreparedRun): void {
  const meta = prepared.metadata;
  if (!meta || !Object.hasOwn(meta, 'sessionProjectId') || run.request.executor.kind !== 'bot') return;
  const sessionId = meta.sessionId ?? run.request.target.sessionId;
  const session =
    typeof sessionId === 'string'
      ? store.get<Item & { botId: string; projectId?: string; archived?: boolean }>(
          STORE_TABLES.bot_sessions,
          sessionId,
        )
      : undefined;
  if (
    !session ||
    session.archived ||
    session.botId !== run.request.executor.id ||
    (session.projectId ?? null) !== meta.sessionProjectId ||
    (session.projectId && resolveActiveProjectForRun(store, run)?.id !== session.projectId)
  ) {
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
  }
}

// A session with a stale binding is never an unscoped BOT conversation.
export function invalidBotProjectScope(
  store: Store,
  run: Run,
  active: ProjectRecord | undefined,
  preparedId?: string,
): boolean {
  if (run.request.executor.kind !== 'bot' || isNativeGroupChatRun(run) || run.request.origin?.ephemeralSubagent)
    return false;
  const id = run.request.target?.sessionId;
  const session =
    typeof id === 'string'
      ? store.get<Item & { botId?: string; projectId?: string }>(STORE_TABLES.bot_sessions, id)
      : undefined;
  const bound = session?.projectId;
  if (bound && (bound !== active?.id || (session.botId && session.botId !== run.request.executor.id))) return true;
  if (
    preparedId &&
    session &&
    run.request.trigger === 'bot_message' &&
    (preparedId !== bound || preparedId !== active?.id)
  )
    return true;
  return Boolean(run.request.origin?.projectId && !active);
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
  const activeProject = resolveActiveProjectForRun(store, run);
  if (invalidBotProjectScope(store, run, activeProject)) return { policy: 'ask', allowWorkspaceWrite: false };
  const entityUsesDefaultDir = Boolean(
    isBot &&
      dataRoot &&
      rawEntityWorkspace &&
      isDefaultBotWorkspace(dataRoot, run.request.executor.id, rawEntityWorkspace),
  );
  const isNonOwner = isNonOwnerRun(run, principalPolicy);
  const isExternalGroup = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const isUnattendedOrAutomated =
    run.request.origin?.unattended === true ||
    run.request.origin?.kind === 'webhook' ||
    run.request.origin?.kind === 'schedule' ||
    run.request.origin?.kind === 'watcher' ||
    run.request.origin?.ephemeralSubagent === true ||
    run.request.trigger === 'schedule' ||
    run.request.trigger === 'schedule_trial' ||
    run.request.trigger === 'proactive' ||
    run.request.trigger === 'follow_up' ||
    run.request.trigger === 'object_call';
  const isOwner1on1Bot = isBot && !isNonOwner && !isExternalGroup && !isNativeGroupChat && !isUnattendedOrAutomated;

  // Confused-deputy defense: non-owner callers talking to a shared BOT/Group/Flow that happens to
  // be bound to a Project must NEVER inherit the Project's root folder (nor read a rawEntityWorkspace
  // pointing/symlinking into any unauthorized bound project) unless they hold an explicit non-'none' grant.
  const projectGrantMode =
    activeProject && isNonOwner
      ? (principalPolicy?.projects?.grants?.[activeProject.id] ?? principalPolicy?.projects?.defaultMode ?? 'none')
      : 'manage';
  const canInheritProjectRoot = Boolean(activeProject) && (!isNonOwner || projectGrantMode !== 'none');

  const isRawWorkspaceBlockedByUnauthorizedProject = (): boolean => {
    if (!isNonOwner || !rawEntityWorkspace) return false;
    const boundProjects = findAllProjectsForExecutor(store, isBot ? 'bot' : 'flow', run.request.executor.id);
    for (const prj of boundProjects) {
      const mode = principalPolicy?.projects?.grants?.[prj.id] ?? principalPolicy?.projects?.defaultMode ?? 'none';
      if (mode === 'none' && isPathMatchingOrWithinProjectRoot(rawEntityWorkspace, prj.rootPath)) {
        return true;
      }
    }
    return false;
  };

  // Unified primary workspace resolution:
  // - Inside a Project-scoped session: primary workspace is ALWAYS `activeProject.rootPath`
  //   (for both default-sandbox and custom-directory BOTs), provided the caller is authorized.
  // - Outside a Project-scoped session: primary workspace is `rawEntityWorkspace` (BOT's own dir).
  const workspacePath =
    activeProject && canInheritProjectRoot
      ? activeProject.rootPath
      : isRawWorkspaceBlockedByUnauthorizedProject()
        ? undefined
        : rawEntityWorkspace;

  const immutableDirs = workspacePath ? readProjectImmutableDirsSync(workspacePath) : [];
  let effectiveExclusionProject: ProjectRecord | undefined =
    isNonOwner && activeProject && canInheritProjectRoot ? activeProject : undefined;
  if (isNonOwner && !effectiveExclusionProject && workspacePath) {
    // Defense-in-depth: if a BOT's own workspacePath points directly at or inside a bound Project's
    // root folder, enforce that Project's `excludedSubdirs` even in unscoped BOT-list sessions.
    const boundProjects = findAllProjectsForExecutor(store, isBot ? 'bot' : 'flow', run.request.executor.id);
    for (const prj of boundProjects) {
      const mode = principalPolicy?.projects?.grants?.[prj.id] ?? principalPolicy?.projects?.defaultMode ?? 'none';
      if (mode !== 'none' && isPathMatchingOrWithinProjectRoot(workspacePath, prj.rootPath)) {
        effectiveExclusionProject = prj;
        break;
      }
    }
  }
  const rawExcludedSubdirs =
    isNonOwner && effectiveExclusionProject
      ? (principalPolicy?.projects?.scopes?.[effectiveExclusionProject.id]?.excludedSubdirs ?? [])
      : [];
  const excludedSubdirs = rawExcludedSubdirs
    .filter((entry): entry is string => typeof entry === 'string')
    .map(normalizeProjectRelPath)
    .filter((entry) => entry.length > 0 && !entry.split('/').includes('..'));

  // Secondary workspaces (strictly Owner 1:1 only; never mounted for non-owners, external groups, or group chats):
  // - In a Project session: mount BOT's own workspace (default sandbox or custom folder) as secondary.
  // - In an unscoped BOT session: mount all active bound Projects as secondary.
  const secondaryWorkspaces: SecondaryWorkspaceEntry[] = [];
  let ownBotSandboxPath: string | undefined;
  if (isOwner1on1Bot) {
    if (activeProject && canInheritProjectRoot) {
      if (rawEntityWorkspace && !isSameCanonicalDir(rawEntityWorkspace, activeProject.rootPath)) {
        secondaryWorkspaces.push({
          rootPath: rawEntityWorkspace,
          kind: 'bot_workspace',
          label: 'BOT Workspace',
        });
        if (entityUsesDefaultDir) {
          ownBotSandboxPath = rawEntityWorkspace;
        }
      }
    } else {
      const boundProjects = findAllProjectsForExecutor(store, 'bot', run.request.executor.id, {
        excludePrivacyIsolated: true,
      });
      for (const prj of boundProjects) {
        if (workspacePath && isSameCanonicalDir(prj.rootPath, workspacePath)) continue;
        const prjImmutable = readProjectImmutableDirsSync(prj.rootPath);
        secondaryWorkspaces.push({
          rootPath: prj.rootPath,
          kind: 'project',
          label: prj.name,
          projectId: prj.id,
          ...(prjImmutable.length > 0 ? { immutableDirs: prjImmutable } : {}),
        });
      }
    }
  }

  const projectMeta = {
    ...(activeProject && canInheritProjectRoot
      ? { projectId: activeProject.id, projectRootPath: activeProject.rootPath }
      : effectiveExclusionProject && excludedSubdirs.length > 0
        ? { projectRootPath: effectiveExclusionProject.rootPath }
        : {}),
    ...(immutableDirs.length > 0 ? { immutableDirs } : {}),
    ...(excludedSubdirs.length > 0 ? { excludedSubdirs } : {}),
    ...(secondaryWorkspaces.length > 0 ? { secondaryWorkspaces } : {}),
    ...(ownBotSandboxPath ? { ownBotSandboxPath } : {}),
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
  if (isExternalGroup) {
    return { workspacePath, policy: 'ask', allowWorkspaceWrite: false };
  }

  if (isNonOwner) {
    const allowNonOwnerTrusted = principalPolicy?.capabilities?.allowTrustedMode === true;
    const botGrantMode = principalPolicy?.bots?.grants?.[run.request.executor.id] ?? principalPolicy?.bots?.defaultMode;
    const dedicatedDefaultSandbox =
      Boolean(principalPolicy) &&
      isBot &&
      botGrantMode === 'dedicated' &&
      Boolean(workspacePath && dataRoot && isDefaultBotWorkspace(dataRoot, run.request.executor.id, workspacePath)) &&
      principalPolicy?.capabilities?.workspaceApplyUndo === true;
    if (allowNonOwnerTrusted && policy === 'trusted') {
      policy = 'trusted';
    } else {
      policy = dedicatedDefaultSandbox && policy !== 'ask' ? 'workspace_auto' : 'ask';
    }
  }

  // Optional parent Flow cap (`capChildPolicyToFlow`): clamp child effective policy rank.
  policy = resolveEffectiveExecutorPolicy(isBot ? 'bot' : 'flow', policy, run.request.origin);

  const trustedOwnerFlow =
    !isBot &&
    isTrustedOwnerBypass(policy, {
      isGroupChannel: false,
      nonOwnerRun: isNonOwner,
      isNativeGroupChat,
      privateOwnerGroup: isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, principalPolicy) : false,
      allowNonOwnerTrusted: principalPolicy?.capabilities?.allowTrustedMode === true,
    });
  const projectReadOnlyForNonOwner = Boolean(
    isNonOwner && activeProject && projectGrantMode !== 'collaborate' && projectGrantMode !== 'manage',
  );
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
  if (
    run.request.origin?.ephemeralSubagent === true &&
    typeof run.request.origin.subagentWorktreePath === 'string' &&
    run.request.origin.subagentWorktreePath.trim() &&
    workspacePath
  ) {
    const candidate = run.request.origin.subagentWorktreePath.trim();
    const realWorkspace = existsSync(workspacePath) ? realpathSync(workspacePath) : undefined;
    // Walk upward from `realWorkspace` to locate the enclosing Git repository root so
    // projects/BOTs bound to a repository subdirectory stay scoped to `<worktree>/<relSubdir>`.
    let repoRoot: string | undefined;
    if (realWorkspace) {
      let cur = realWorkspace;
      while (true) {
        if (existsSync(join(cur, '.git'))) {
          repoRoot = collapseGitWorktreeRoot(cur) ?? cur;
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
    if (!repoRoot || !realWorkspace || !existsSync(candidate)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', { path: candidate });
    }
    const realRepoRoot = realpathSync(repoRoot);
    const container = join(realRepoRoot, '.worktree');
    const realCandidate = realpathSync(candidate);
    const rel = relative(container, realCandidate);
    const firstSeg = rel.split(sep)[0] ?? '';
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || !firstSeg.startsWith('sub-')) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', { path: candidate });
    }
    const relSubdir = relative(realRepoRoot, realWorkspace);
    const scopedWorktreePath =
      relSubdir && !relSubdir.startsWith('..') && !isAbsolute(relSubdir)
        ? join(realCandidate, relSubdir)
        : realCandidate;
    if (!existsSync(scopedWorktreePath)) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE', { path: scopedWorktreePath });
    }
    return {
      workspacePath: realpathSync(scopedWorktreePath),
      ...projectMeta,
      secondaryWorkspaces: undefined,
      policy,
      allowWorkspaceWrite,
    };
  }
  return { workspacePath, ...projectMeta, policy, allowWorkspaceWrite };
}

export function resolveFlowEffectiveWorkspaceWrite(
  flow: { workspacePath?: string; allowWorkspaceWrite?: boolean; permissionPolicy?: ExecutorPermissionPolicy },
  run: Run,
  principalPolicy?: WorkspacePrincipalPolicy,
  store?: Store,
): boolean {
  if (!flow.workspacePath) return false;
  if (flow.allowWorkspaceWrite === true) return true;
  const effectivePolicy = resolveEffectiveExecutorPolicy('flow', flow.permissionPolicy, run.request.origin);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  return isTrustedOwnerBypass(effectivePolicy, {
    isGroupChannel: isExternalGroupChannel(run),
    nonOwnerRun: isNonOwnerRun(run, principalPolicy),
    isNativeGroupChat,
    privateOwnerGroup: isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, principalPolicy) : false,
    allowNonOwnerTrusted: principalPolicy?.capabilities?.allowTrustedMode === true,
  });
}

export function hasWorkspaceReadAccess(
  run: Run,
  ws: WorkspacePolicyInfo,
  hasReadGrant: boolean,
  runDirs: readonly string[],
  runReadFilePaths: readonly string[] = [],
  principalPolicy?: WorkspacePrincipalPolicy,
  store?: Store,
): boolean {
  if (isNonOwnerChannelOrigin(run.request.origin)) return false;
  if (hasReadGrant || runDirs.length > 0 || runReadFilePaths.length > 0) return true;
  const isNativeGroupChat = isNativeGroupChatRun(run);
  if (
    isTrustedOwnerBypass(ws.policy, {
      isGroupChannel: isExternalGroupChannel(run),
      nonOwnerRun: isNonOwnerRun(run, principalPolicy),
      isNativeGroupChat,
      privateOwnerGroup: isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, run, principalPolicy) : false,
      allowNonOwnerTrusted: principalPolicy?.capabilities?.allowTrustedMode === true,
    })
  ) {
    return true;
  }
  if (ws.isEphemeralOutput) return Boolean(ws.readWorkspacePath);
  if (!ws.workspacePath) return false;
  return run.request.executor.kind === 'bot' || Boolean(ws.workspacePath);
}
