import { realpathSync } from 'node:fs';
import type { Item, Store } from '../../shared/host';
import type { ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import {
  doesPathContainExcludedSubdir,
  findAllProjectsForExecutor,
  isExecutorBoundToProject,
  isPathInExcludedSubdir,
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

export function buildWorkspaceExclusionPredicate(
  exclusions: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>,
): ((candidatePath: string) => boolean) | undefined {
  if (exclusions.length === 0) return undefined;
  return (candidatePath: string) =>
    exclusions.some((ex) => isPathInExcludedSubdir(ex.rootPath, candidatePath, ex.excludedSubdirs));
}

export function buildWorkspaceContainsExcludedPredicate(
  exclusions: ReadonlyArray<{ rootPath: string; excludedSubdirs: string[] }>,
): ((candidatePath: string) => boolean) | undefined {
  if (exclusions.length === 0) return undefined;
  return (candidatePath: string) =>
    exclusions.some((ex) => doesPathContainExcludedSubdir(ex.rootPath, candidatePath, ex.excludedSubdirs));
}
