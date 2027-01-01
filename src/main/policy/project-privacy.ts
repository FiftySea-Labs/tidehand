import { HostError, type Run, type Store } from '../../shared/host';
import type { ProjectGrantMode, ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { resolveActiveProjectForRun } from './workspace-scope';

const OWNER_ID = 'owner';

export interface PrivacyPrincipalSnapshot {
  readonly id: string;
  readonly version: number;
  readonly displayName: string;
  readonly preset?: string;
  readonly bots: {
    readonly grants: Readonly<Record<string, unknown>>;
    readonly canCreateDedicatedBot?: boolean;
    readonly maxDedicatedBots?: number;
  };
  readonly groups?: { readonly grants?: Readonly<Record<string, unknown>> };
  readonly flows: {
    readonly grants: Readonly<Record<string, unknown>>;
    readonly canToggleSchedules?: boolean;
    readonly canManagePersonalSchedules?: boolean;
    readonly maxPersonalSchedules?: number;
  };
  readonly projects?: {
    readonly defaultMode?: ProjectGrantMode;
    readonly grants?: Readonly<Record<string, ProjectGrantMode>>;
    readonly scopes?: Readonly<Record<string, unknown>>;
  };
  readonly capabilities: Readonly<Record<string, unknown>>;
  readonly notifications: Readonly<Record<string, unknown>>;
  readonly quota?: unknown;
}

export interface PrivacyAclStoreLike {
  listPrincipals(): readonly PrivacyPrincipalSnapshot[];
  savePrincipal(input: never): unknown;
}

/**
 * Returns true when `projectId` refers to an existing Project with `privacyIsolated: true`.
 */
export function isProjectPrivacyIsolated(store: Store, projectId?: string): boolean {
  if (!projectId) return false;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  return project?.privacyIsolated === true;
}

/**
 * Returns true when a BOT or group session belongs to a `privacyIsolated` Project
 * (including sessions with a sticky `privacyIsolated` marker after project removal).
 */
export function isSessionInPrivacyIsolatedProject(
  store: Store,
  session?: { projectId?: string; privacyIsolated?: boolean },
): boolean {
  if (!session) return false;
  if (session.privacyIsolated === true) return true;
  if (!session.projectId) return false;
  return isProjectPrivacyIsolated(store, session.projectId);
}

/**
 * Resolves the active Project for `run` (preferring an explicit `preparedProjectId`
 * when present) and returns true if that Project has `privacyIsolated: true`.
 */
export function isRunInPrivacyIsolatedProject(store: Store, run: Run, preparedProjectId?: string): boolean {
  if (preparedProjectId) {
    const explicit = store.get<ProjectRecord>(STORE_TABLES.projects, preparedProjectId);
    if (explicit) return explicit.privacyIsolated === true;
  }
  const active = resolveActiveProjectForRun(store, run);
  return active?.privacyIsolated === true;
}

/**
 * Visibility predicate for Fence 4 (cross-session history lookup):
 * - Sessions stamped `privacyIsolated` or belonging to a `privacyIsolated` Project are visible
 *   ONLY when `callerActiveProjectId === session.projectId`.
 * - Orphaned project sessions whose `projectId` no longer exists in `STORE_TABLES.projects`
 *   (removed projects, including legacy pre-upgrade removals) remain hidden from global lists
 *   until reclaimed by re-importing the project folder.
 */
export function isSessionVisibleForActiveProject(
  store: Store,
  session?: { projectId?: string; privacyIsolated?: boolean },
  callerActiveProjectId?: string,
): boolean {
  if (!session) return true;
  if (session.privacyIsolated === true) {
    return Boolean(callerActiveProjectId && session.projectId && callerActiveProjectId === session.projectId);
  }
  if (!session.projectId) return true;
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, session.projectId);
  if (!project) {
    return Boolean(callerActiveProjectId && callerActiveProjectId === session.projectId);
  }
  if (project.privacyIsolated !== true) return true;
  return Boolean(callerActiveProjectId && callerActiveProjectId === session.projectId);
}

/**
 * Finds all non-owner principals that currently hold an effective non-`'none'`
 * grant on `projectId` (via explicit grant or non-`'none'` `projects.defaultMode`).
 */
export function findNonOwnerPrincipalsSharingProject<T extends PrivacyPrincipalSnapshot>(
  principals: readonly T[],
  projectId: string,
): T[] {
  return principals.filter((principal) => {
    if (principal.id === OWNER_ID) return false;
    const mode: ProjectGrantMode = principal.projects?.grants?.[projectId] ?? principal.projects?.defaultMode ?? 'none';
    return mode !== 'none';
  });
}

export interface PrivacyIsolatedSharingCheckParams {
  previousGrants?: Readonly<Record<string, ProjectGrantMode>>;
  previousDefaultMode?: ProjectGrantMode;
  nextGrants?: Readonly<Record<string, ProjectGrantMode>>;
  nextDefaultMode?: ProjectGrantMode;
  confirmSharePrivacyIsolated?: boolean;
}

/**
 * Fence 7 (Dual-path Remote Family Sharing guard):
 * Enforced centrally inside `aclStore.savePrincipal` (covering `remote.savePrincipal`,
 * `remote.decidePairing`, and `projects.sharing.update`).
 *
 * Blocks granting any non-`'none'` access (including via a non-`'none'` `defaultMode`
 * without explicit `'none'` exclusion) to any `privacyIsolated` Project unless
 * `confirmSharePrivacyIsolated: true` is explicitly passed by the Owner.
 */
export function assertPrivacyIsolatedSharingAllowed(store: Store, params: PrivacyIsolatedSharingCheckParams): void {
  if (params.confirmSharePrivacyIsolated === true) return;
  const isolatedProjects = store
    .list<ProjectRecord>(STORE_TABLES.projects)
    .filter((prj) => !prj.archived && prj.privacyIsolated === true);
  if (isolatedProjects.length === 0) return;

  const prevDefault: ProjectGrantMode = params.previousDefaultMode ?? 'none';
  const nextDefault: ProjectGrantMode = params.nextDefaultMode ?? 'none';

  for (const prj of isolatedProjects) {
    const prevMode: ProjectGrantMode = params.previousGrants?.[prj.id] ?? prevDefault;
    const hasExplicitNext = Boolean(params.nextGrants && Object.hasOwn(params.nextGrants, prj.id));
    const nextMode: ProjectGrantMode = hasExplicitNext ? (params.nextGrants![prj.id] ?? 'none') : nextDefault;
    if (nextMode !== 'none' && (prevMode === 'none' || nextMode !== prevMode)) {
      throw new HostError('PROJECT_PRIVACY_ISOLATED_SHARING_BLOCKED', {
        projectId: prj.id,
        projectName: prj.name,
        mode: nextMode,
      });
    }
  }
}

/**
 * Enforces safe handling when an Owner toggles a Project from `privacyIsolated: false`
 * to `privacyIsolated: true` while non-owner principals currently hold access grants.
 */
export function reconcileSharesOnEnablePrivacyIsolated(params: {
  project: ProjectRecord;
  aclStore: PrivacyAclStoreLike;
  revokeExistingShares?: boolean;
  confirmKeepExistingShares?: boolean;
  onAclChanged?: (principalId: string) => void;
}): string[] {
  const shared = findNonOwnerPrincipalsSharingProject(params.aclStore.listPrincipals(), params.project.id);
  if (shared.length === 0) return [];
  if (params.revokeExistingShares === true) {
    const revokedIds: string[] = [];
    for (const principal of shared) {
      const nextGrants: Record<string, ProjectGrantMode> = { ...(principal.projects?.grants ?? {}) };
      const nextScopes = { ...(principal.projects?.scopes ?? {}) };
      delete nextGrants[params.project.id];
      delete nextScopes[params.project.id];
      const payload = {
        id: principal.id,
        expectedVersion: principal.version,
        displayName: principal.displayName,
        preset: principal.preset,
        bots: {
          grants: { ...principal.bots.grants },
          canCreateDedicatedBot: principal.bots.canCreateDedicatedBot,
          ...(principal.bots.maxDedicatedBots !== undefined
            ? { maxDedicatedBots: principal.bots.maxDedicatedBots }
            : {}),
        },
        groups: { grants: { ...(principal.groups?.grants ?? {}) } },
        flows: {
          grants: { ...principal.flows.grants },
          canToggleSchedules: principal.flows.canToggleSchedules,
          canManagePersonalSchedules: principal.flows.canManagePersonalSchedules,
          ...(principal.flows.maxPersonalSchedules !== undefined
            ? { maxPersonalSchedules: principal.flows.maxPersonalSchedules }
            : {}),
        },
        projects: {
          grants: nextGrants,
          scopes: nextScopes,
        },
        capabilities: { ...principal.capabilities },
        notifications: { ...principal.notifications },
        quota: principal.quota ?? null,
      };
      params.aclStore.savePrincipal(payload as never);
      params.onAclChanged?.(principal.id);
      revokedIds.push(principal.id);
    }
    return revokedIds;
  }
  if (params.confirmKeepExistingShares === true) {
    return [];
  }
  throw new HostError('PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES', {
    projectId: params.project.id,
    projectName: params.project.name,
    sharedPrincipalIds: shared.map((p) => p.id),
    sharedPrincipalNames: shared.map((p) => p.displayName),
  });
}
