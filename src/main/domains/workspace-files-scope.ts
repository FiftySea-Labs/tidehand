import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import type { Item, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { allocateUniqueRootLabel } from './workspace-file-resolver';
import {
  doesPathContainExcludedSubdir,
  findAllProjectsForExecutor,
  isExecutorBoundToProject,
  isPathInExcludedSubdir,
  isProjectMetadataRelPath,
} from '../policy/project-scope';
import {
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isOwnerPolicy,
  isProjectReadable,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
} from '../remote/acl';
import { within } from './skills';

export function resolveEffectiveBotWorkspacePathInStore(params: {
  store: Store;
  aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  botId: string;
  principalId: string;
  rawWorkspacePath?: string;
  sessionId?: string;
}): string | undefined {
  const { store, aclStore, botId, principalId, rawWorkspacePath, sessionId } = params;
  const isOwner = !principalId || principalId === OWNER_PRINCIPAL_ID || !aclStore;
  const policy = !isOwner ? aclStore.resolvePolicy(principalId) : undefined;
  const effectiveOwner = isOwner || (policy ? isOwnerPolicy(policy) : true);

  // When a specific Project-scoped session is open in the BOT inspector, align file browsing
  // with that session's Primary Workspace (Project root) if authorized.
  if (sessionId) {
    const session = store.get<Item & { botId?: string; projectId?: string }>(STORE_TABLES.bot_sessions, sessionId);
    if (session?.botId === botId && typeof session.projectId === 'string' && session.projectId.trim()) {
      const prj = store.get<ProjectRecord>(STORE_TABLES.projects, session.projectId.trim());
      if (prj && !prj.archived && isExecutorBoundToProject(prj, 'bot', botId)) {
        if (effectiveOwner || (policy && isProjectReadable(getProjectGrantMode(policy, prj.id)))) {
          return prj.rootPath;
        }
        return undefined;
      }
    }
  }

  if (!rawWorkspacePath) return undefined;
  if (effectiveOwner || !policy) {
    return rawWorkspacePath;
  }
  // Confused-deputy defense: non-owner without a readable grant on a bound project cannot browse
  // a BOT workspace that points or symlinks inside that project's root directory.
  const boundProjects = findAllProjectsForExecutor(store, 'bot', botId);
  for (const linkedProject of boundProjects) {
    if (isProjectReadable(getProjectGrantMode(policy, linkedProject.id))) continue;
    try {
      const realRaw = realpathSync(rawWorkspacePath);
      const realPrj = realpathSync(linkedProject.rootPath);
      if (within(realPrj, realRaw)) return undefined;
    } catch {
      // Fall through if directory cannot be resolved.
    }
  }
  return rawWorkspacePath;
}

export function resolveExclusionsForPrincipalInStore(
  store: Store,
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'> | undefined,
  principalId: string,
): Array<{ rootPath: string; excludedSubdirs: string[] }> {
  if (!principalId || principalId === OWNER_PRINCIPAL_ID || !aclStore) return [];
  const policy = aclStore.resolvePolicy(principalId);
  if (isOwnerPolicy(policy)) return [];
  const rawScopes = policy.projects?.scopes;
  if (!rawScopes) return [];
  const list: Array<{ rootPath: string; excludedSubdirs: string[] }> = [];
  for (const projectId of Object.keys(rawScopes)) {
    const excluded = getProjectExcludedSubdirs(policy, projectId);
    if (excluded.length === 0) continue;
    const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
    if (!project || project.archived || !project.rootPath) continue;
    list.push({ rootPath: project.rootPath, excludedSubdirs: excluded });
  }
  return list;
}

export function isWorkspacePrincipalOwnerInStore(
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'> | undefined,
  principalId: string,
): boolean {
  if (!principalId || principalId === OWNER_PRINCIPAL_ID || !aclStore) return true;
  return isOwnerPolicy(aclStore.resolvePolicy(principalId));
}

/**
 * Builds a project-scope path exclusion predicate preventing any caller from reading
 * `.tidehand/` metadata and preventing non-owner principals from using a BOT workspace
 * or parent directory as a confused-deputy to read unauthorized projects or excluded subdirs.
 */
export function buildWorkspaceProjectScopeGuardPredicate(
  store: Store,
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'> | undefined,
  principalId: string,
): ((candidatePath: string) => boolean) | undefined {
  if (typeof store.list !== 'function') return undefined;
  const activeProjects = store
    .list<ProjectRecord>(STORE_TABLES.projects)
    .filter((p) => !p.archived && Boolean(p.rootPath));
  if (activeProjects.length === 0) return undefined;

  const isOwner = isWorkspacePrincipalOwnerInStore(aclStore, principalId);
  const policy = !isOwner && aclStore ? aclStore.resolvePolicy(principalId) : undefined;

  const projectEntries = activeProjects.map((project) => {
    let realRoot = project.rootPath;
    try {
      realRoot = realpathSync(project.rootPath);
    } catch {
      // Keep raw root if temporarily unreachable.
    }
    const readable = isOwner || !policy || isProjectReadable(getProjectGrantMode(policy, project.id));
    const excludedSubdirs = !isOwner && policy && readable ? getProjectExcludedSubdirs(policy, project.id) : [];
    return { realRoot, rawRoot: project.rootPath, readable, excludedSubdirs };
  });

  return (candidatePath: string) => {
    let resolved = candidatePath;
    try {
      resolved = realpathSync(candidatePath);
    } catch {
      // Keep lexical path when probing non-existent targets.
    }
    for (const entry of projectEntries) {
      if (!within(entry.realRoot, resolved) && !within(entry.realRoot, candidatePath)) continue;
      if (!entry.readable) return true;
      const rel = relative(entry.realRoot, resolved).split(sep).join('/');
      if (rel && isProjectMetadataRelPath(rel)) return true;
      if (
        entry.excludedSubdirs.length > 0 &&
        (isPathInExcludedSubdir(entry.rawRoot, candidatePath, entry.excludedSubdirs) ||
          isPathInExcludedSubdir(entry.realRoot, resolved, entry.excludedSubdirs))
      ) {
        return true;
      }
    }
    return false;
  };
}

export function buildWorkspaceExclusionPredicate(
  exclusions: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>,
): ((candidatePath: string) => boolean) | undefined {
  if (exclusions.length === 0) return undefined;
  return (candidatePath: string) =>
    exclusions.some((ex) => isPathInExcludedSubdir(ex.rootPath, candidatePath, ex.excludedSubdirs));
}

export function buildCombinedWorkspaceExclusionPredicate(
  store: Store,
  aclStore: Pick<RemoteAclStore, 'resolvePolicy'> | undefined,
  principalId: string,
): ((candidatePath: string) => boolean) | undefined {
  const excl = buildWorkspaceExclusionPredicate(resolveExclusionsForPrincipalInStore(store, aclStore, principalId));
  const prjGuard = buildWorkspaceProjectScopeGuardPredicate(store, aclStore, principalId);
  if (!excl && !prjGuard) return undefined;
  return (candidatePath: string) => Boolean(excl?.(candidatePath) || prjGuard?.(candidatePath));
}

export function buildWorkspaceContainsExcludedPredicate(
  exclusions: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>,
): ((candidatePath: string) => boolean) | undefined {
  if (exclusions.length === 0) return undefined;
  return (candidatePath: string) =>
    exclusions.some((ex) => doesPathContainExcludedSubdir(ex.rootPath, candidatePath, ex.excludedSubdirs));
}

type GrantRow = Item & {
  executor?: { kind?: string; id?: string };
  toolName?: string;
  resourcePath?: string;
  revoked?: boolean;
};

function collectGrantRoots(store: Store, botId: string): string[] {
  const paths: string[] = [];
  for (const grant of store.list<GrantRow>(STORE_TABLES.grants)) {
    if (
      !grant.revoked &&
      grant.executor?.kind === 'bot' &&
      grant.executor?.id === botId &&
      grant.toolName === 'read_file' &&
      grant.resourcePath
    ) {
      paths.push(grant.resourcePath);
    }
  }
  return paths;
}

export async function resolveApprovedRootsAsync(
  store: Store,
  botId: string,
  workspacePath?: string,
  includeReadGrants = true,
): Promise<Array<{ root: string; label: string; writable: boolean }>> {
  const seen = new Set<string>();
  const usedLabels = new Set<string>();
  const roots: Array<{ root: string; label: string; writable: boolean }> = [];
  const pushRoot = async (candidate: string | undefined, writable: boolean) => {
    if (!candidate) return;
    try {
      const real = await realpath(candidate);
      if (!(await stat(real)).isDirectory() || seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: allocateUniqueRootLabel(usedLabels, real), writable });
    } catch {
      // Ignore inaccessible or deleted directories.
    }
  };
  await pushRoot(workspacePath, true);
  if (includeReadGrants) {
    for (const grantPath of collectGrantRoots(store, botId)) await pushRoot(grantPath, false);
  }
  return roots;
}

export function resolveApprovedRoots(
  store: Store,
  botId: string,
  workspacePath?: string,
  includeReadGrants = true,
): Array<{ root: string; label: string; writable: boolean }> {
  const seen = new Set<string>();
  const usedLabels = new Set<string>();
  const roots: Array<{ root: string; label: string; writable: boolean }> = [];
  const pushRoot = (candidate: string | undefined, writable: boolean) => {
    if (!candidate) return;
    try {
      const real = realpathSync(candidate);
      if (!statSync(real).isDirectory() || seen.has(real)) return;
      seen.add(real);
      roots.push({ root: real, label: allocateUniqueRootLabel(usedLabels, real), writable });
    } catch {
      // Ignore inaccessible or deleted directories.
    }
  };
  pushRoot(workspacePath, true);
  if (includeReadGrants) {
    for (const grantPath of collectGrantRoots(store, botId)) pushRoot(grantPath, false);
  }
  return roots;
}
