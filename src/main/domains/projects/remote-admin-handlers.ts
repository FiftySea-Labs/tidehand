import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type {
  BotGrantMode,
  GroupGrantMode,
  ProjectConversationMode,
  ProjectGrantMode,
  ProjectGrantScope,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { isProjectMetadataRelPath, normalizeProjectRelPath } from '../../policy/project-scope';
import { OWNER_PRINCIPAL_ID, type RemoteAclStore, type SavePrincipalInput } from '../../remote/acl';
import { optionalText, text } from '../common';

const SENSITIVE_HOST_DIR_NAMES = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.npm',
  '.config',
  '.Trash',
  'Keychains',
]);

const SENSITIVE_RELATIVE_PREFIXES = ['library/keychains', 'library/application support', 'library/cookies'];

const MAX_HOST_DIR_ENTRIES = 200;
const MAX_EXCLUDED_SUBDIRS = 64;

export interface HostDirEntry {
  name: string;
  path: string;
  hasGit: boolean;
  isObsidian: boolean;
  alreadyBoundProjectId?: string;
  canBind: boolean;
}

export interface ProjectSharingMemberView {
  principalId: string;
  displayName: string;
  preset: string;
  version: number;
  mode: ProjectGrantMode;
  conversationMode: ProjectConversationMode;
  excludedSubdirs: string[];
  missingBoundExecutorsCount: number;
}

function isPathInsideOrEqual(candidate: string, ancestor: string): boolean {
  const normCand = resolve(candidate);
  const normAnc = resolve(ancestor);
  if (normCand === normAnc) return true;
  const rel = relative(normAnc, normCand);
  return Boolean(rel && !rel.startsWith('..') && !rel.startsWith(`..${sep}`) && rel !== '..');
}

function isForbiddenBindRoot(realPath: string, homeReal: string, dataRootReal?: string): boolean {
  const norm = resolve(realPath);
  if (norm === '/' || norm === dirname(norm)) return true;
  if (norm === homeReal) return true;
  if (dataRootReal && isPathInsideOrEqual(norm, dataRootReal)) return true;
  return false;
}

function isSensitiveHostDir(realPath: string, homeReal: string, dataRootReal?: string): boolean {
  const norm = resolve(realPath);
  if (dataRootReal && isPathInsideOrEqual(norm, dataRootReal)) return true;
  const base = basename(norm);
  if (SENSITIVE_HOST_DIR_NAMES.has(base)) return true;
  if (isPathInsideOrEqual(norm, homeReal)) {
    const rel = relative(homeReal, norm).replace(/\\/g, '/').toLowerCase();
    for (const prefix of SENSITIVE_RELATIVE_PREFIXES) {
      if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
    }
  }
  return false;
}

function normalizeExcludedSubdirs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const clean = normalizeProjectRelPath(entry);
    if (!clean || clean.includes('..') || clean.includes('\0') || isProjectMetadataRelPath(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_EXCLUDED_SUBDIRS) break;
  }
  return out;
}

function countMissingBoundExecutors(
  principal: ReturnType<RemoteAclStore['listPrincipals']>[number],
  project: ProjectRecord,
  mode: ProjectGrantMode,
): number {
  if (mode === 'none') return 0;
  const boundBots = [...new Set([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean))];
  const boundGroups = project.groupChatIds ?? [];
  let missing = 0;
  for (const botId of boundBots) {
    const grant = principal.bots.grants[botId];
    if (!grant || grant === 'none') missing += 1;
  }
  for (const groupId of boundGroups) {
    const grant = principal.groups?.grants?.[groupId];
    if (!grant || grant === 'none') missing += 1;
  }
  return missing;
}

export function createProjectRemoteAdminHandlers(deps: {
  store: Store;
  aclStore: RemoteAclStore;
  dataRoot?: string;
  homeDirOverride?: string;
  getProject: (projectId: string) => ProjectRecord;
  assertOwnerDirectOrigin: (input: Data) => string;
  onAclChanged?: (principalId: string) => void;
  notify: () => void;
}): Handlers {
  const { store, aclStore, getProject, assertOwnerDirectOrigin, onAclChanged, notify } = deps;

  function resolveHomeReal(): string {
    const rawHome = deps.homeDirOverride ?? homedir();
    try {
      return realpathSync(rawHome);
    } catch {
      return resolve(rawHome);
    }
  }

  function resolveDataRootReal(): string | undefined {
    if (!deps.dataRoot) return undefined;
    try {
      return realpathSync(deps.dataRoot);
    } catch {
      return resolve(deps.dataRoot);
    }
  }

  function getAllowedBrowseRoots(homeReal: string): string[] {
    const roots = new Set<string>([homeReal]);
    for (const proj of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (proj.archived || !proj.rootPath) continue;
      try {
        const parent = dirname(realpathSync(proj.rootPath));
        if (parent && parent !== '/' && parent !== dirname(parent)) {
          roots.add(parent);
        }
      } catch {
        // Ignore stale project paths.
      }
    }
    return [...roots];
  }

  function assertAllowedHostBrowsePath(rawPath: string, homeReal: string, dataRootReal?: string): string {
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new HostError('INVALID_FIELD', { field: 'path' });
    }
    let realTarget: string;
    try {
      realTarget = realpathSync(trimmed);
    } catch {
      throw new HostError('FILE_NOT_FOUND', { path: trimmed });
    }
    let st: import('node:fs').Stats;
    try {
      st = statSync(realTarget);
    } catch {
      throw new HostError('FILE_NOT_FOUND', { path: trimmed });
    }
    if (!st.isDirectory()) {
      throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected a directory path.' });
    }
    const allowedRoots = getAllowedBrowseRoots(homeReal);
    if (!allowedRoots.some((root) => isPathInsideOrEqual(realTarget, root))) {
      throw new HostError('FORBIDDEN', { reason: 'Directory browsing is restricted to user home roots.' });
    }
    if (isSensitiveHostDir(realTarget, homeReal, dataRootReal)) {
      throw new HostError('FORBIDDEN', { reason: 'Cannot browse sensitive or internal system directory.' });
    }
    return realTarget;
  }

  function boundProjectsByRealRoot(): Map<string, string> {
    const map = new Map<string, string>();
    for (const proj of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (proj.archived || !proj.rootPath) continue;
      try {
        map.set(realpathSync(proj.rootPath), proj.id);
      } catch {
        map.set(resolve(proj.rootPath), proj.id);
      }
    }
    return map;
  }

  return {
    'projects.hostDirs.list': (input) => {
      assertOwnerDirectOrigin(input);
      const homeReal = resolveHomeReal();
      const dataRootReal = resolveDataRootReal();
      const showHidden = input.showHidden === true;
      const requestedPath = optionalText(input.path, 'path', 1024);
      const currentPath = requestedPath
        ? assertAllowedHostBrowsePath(requestedPath, homeReal, dataRootReal)
        : homeReal;

      const boundMap = boundProjectsByRealRoot();
      const allowedRoots = getAllowedBrowseRoots(homeReal);

      const quickNames = ['Documents', 'Desktop', 'Downloads', 'Projects', 'Developer'];
      const quickRoots: Array<{ name: string; path: string }> = [{ name: 'Home', path: homeReal }];
      for (const qn of quickNames) {
        const candidate = join(homeReal, qn);
        try {
          if (existsSync(candidate) && statSync(candidate).isDirectory()) {
            quickRoots.push({ name: qn, path: realpathSync(candidate) });
          }
        } catch {
          // Ignore unreadable quick directories.
        }
      }

      const rawEntries = readdirSync(currentPath, { withFileTypes: true });
      const entries: HostDirEntry[] = [];
      for (const dirent of rawEntries) {
        if (entries.length >= MAX_HOST_DIR_ENTRIES) break;
        if (!showHidden && dirent.name.startsWith('.')) continue;
        if (SENSITIVE_HOST_DIR_NAMES.has(dirent.name)) continue;
        const full = join(currentPath, dirent.name);
        let realChild: string;
        try {
          realChild = realpathSync(full);
          if (!statSync(realChild).isDirectory()) continue;
        } catch {
          continue;
        }
        if (isSensitiveHostDir(realChild, homeReal, dataRootReal)) continue;
        if (!allowedRoots.some((root) => isPathInsideOrEqual(realChild, root))) continue;

        const alreadyBoundProjectId = boundMap.get(realChild);
        const canBind = !alreadyBoundProjectId && !isForbiddenBindRoot(realChild, homeReal, dataRootReal);
        entries.push({
          name: dirent.name,
          path: realChild,
          hasGit: existsSync(join(realChild, '.git')),
          isObsidian: existsSync(join(realChild, '.obsidian')),
          ...(alreadyBoundProjectId ? { alreadyBoundProjectId } : {}),
          canBind,
        });
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));

      const rawParent = dirname(currentPath);
      const parentPath =
        rawParent !== currentPath && allowedRoots.some((root) => isPathInsideOrEqual(rawParent, root))
          ? rawParent
          : null;

      return {
        currentPath,
        parentPath,
        canBindCurrent: !boundMap.has(currentPath) && !isForbiddenBindRoot(currentPath, homeReal, dataRootReal),
        roots: quickRoots,
        entries,
      };
    },

    'projects.hostDirs.create': (input) => {
      assertOwnerDirectOrigin(input);
      const homeReal = resolveHomeReal();
      const dataRootReal = resolveDataRootReal();
      const parentRaw = text(input.parentPath, 'parentPath', 1024);
      const parentReal = assertAllowedHostBrowsePath(parentRaw, homeReal, dataRootReal);
      const dirName = text(input.name, 'name', 120);
      if (
        !dirName ||
        dirName.startsWith('.') ||
        dirName.includes('/') ||
        dirName.includes('\\') ||
        dirName.includes('..') ||
        dirName.includes('\0') ||
        SENSITIVE_HOST_DIR_NAMES.has(dirName)
      ) {
        throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Invalid folder name.' });
      }
      const target = join(parentReal, dirName);
      if (existsSync(target)) {
        throw new HostError('ALREADY_EXISTS', { field: 'name', path: target });
      }
      mkdirSync(target, { recursive: false });
      const createdReal = realpathSync(target);
      const entry: HostDirEntry = {
        name: dirName,
        path: createdReal,
        hasGit: false,
        isObsidian: false,
        canBind: !isForbiddenBindRoot(createdReal, homeReal, dataRootReal),
      };
      return { entry };
    },

    'projects.sharing.list': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      const principals = aclStore.listPrincipals().filter((p) => p.id !== OWNER_PRINCIPAL_ID);
      const members: ProjectSharingMemberView[] = principals.map((principal) => {
        const mode: ProjectGrantMode = principal.projects?.grants?.[project.id] ?? 'none';
        const scope = principal.projects?.scopes?.[project.id];
        const conversationMode: ProjectConversationMode = scope?.conversationMode === 'shared' ? 'shared' : 'isolated';
        const excludedSubdirs = Array.isArray(scope?.excludedSubdirs) ? [...scope.excludedSubdirs] : [];
        return {
          principalId: principal.id,
          displayName: principal.displayName,
          preset: principal.preset,
          version: principal.version,
          mode,
          conversationMode,
          excludedSubdirs,
          missingBoundExecutorsCount: countMissingBoundExecutors(principal, project, mode),
        };
      });
      return { projectId: project.id, members };
    },

    'projects.sharing.update': (input) => {
      assertOwnerDirectOrigin(input);
      const project = getProject(text(input.projectId, 'projectId', 200));
      const principalId = text(input.principalId, 'principalId', 200);
      if (principalId === OWNER_PRINCIPAL_ID) {
        throw new HostError('FORBIDDEN', { reason: 'Cannot modify host owner project grant.' });
      }
      const rawMode = text(input.mode, 'mode', 32);
      if (rawMode !== 'none' && rawMode !== 'view_only' && rawMode !== 'collaborate') {
        throw new HostError('INVALID_FIELD', {
          field: 'mode',
          reason: 'Expected none, view_only, or collaborate.',
        });
      }
      const mode: ProjectGrantMode = rawMode;
      const conversationMode: ProjectConversationMode =
        input.conversationMode === 'shared' ? 'shared' : 'isolated';
      const excludedSubdirs = normalizeExcludedSubdirs(input.excludedSubdirs);
      const syncBaseExecutors = input.syncBaseExecutors === true;
      const expectedVersion = typeof input.expectedVersion === 'number' ? input.expectedVersion : undefined;

      const existing = aclStore.listPrincipals().find((p) => p.id === principalId);
      if (!existing) {
        throw new HostError('NOT_FOUND', { principalId });
      }

      const nextProjectGrants: Record<string, ProjectGrantMode> = { ...(existing.projects?.grants ?? {}) };
      const nextProjectScopes: Record<string, ProjectGrantScope> = {};
      for (const [pid, sc] of Object.entries(existing.projects?.scopes ?? {})) {
        nextProjectScopes[pid] = {
          ...(sc.conversationMode ? { conversationMode: sc.conversationMode } : {}),
          ...(Array.isArray(sc.excludedSubdirs) ? { excludedSubdirs: [...sc.excludedSubdirs] } : {}),
        };
      }

      if (mode === 'none') {
        delete nextProjectGrants[project.id];
        delete nextProjectScopes[project.id];
      } else {
        nextProjectGrants[project.id] = mode;
        nextProjectScopes[project.id] = {
          conversationMode,
          ...(excludedSubdirs.length > 0 ? { excludedSubdirs } : {}),
        };
      }

      const nextBotGrants: Record<string, BotGrantMode> = { ...existing.bots.grants };
      const nextGroupGrants: Record<string, GroupGrantMode> = { ...(existing.groups?.grants ?? {}) };
      if (mode !== 'none' && syncBaseExecutors) {
        const minMode = mode === 'view_only' ? 'read_only' : 'chat_isolated';
        const boundBots = [...new Set([project.leadBotId, ...(project.memberBotIds ?? [])].filter(Boolean))];
        for (const botId of boundBots) {
          if (!nextBotGrants[botId] || nextBotGrants[botId] === 'none') {
            nextBotGrants[botId] = minMode;
          }
        }
        for (const groupId of project.groupChatIds ?? []) {
          if (!nextGroupGrants[groupId] || nextGroupGrants[groupId] === 'none') {
            nextGroupGrants[groupId] = minMode;
          }
        }
      }

      const payload: SavePrincipalInput = {
        id: existing.id,
        ...(expectedVersion !== undefined ? { expectedVersion } : { expectedVersion: existing.version }),
        displayName: existing.displayName,
        preset: existing.preset,
        bots: { grants: nextBotGrants },
        groups: { grants: nextGroupGrants },
        flows: {
          grants: { ...existing.flows.grants },
          canToggleSchedules: existing.flows.canToggleSchedules,
        },
        projects: {
          grants: nextProjectGrants,
          scopes: nextProjectScopes,
        },
        capabilities: { ...existing.capabilities },
        notifications: { ...existing.notifications },
        quota: existing.quota ?? null,
      };

      const saved = aclStore.savePrincipal(payload);
      onAclChanged?.(saved.id);
      notify();

      const updatedScope = saved.projects?.scopes?.[project.id];
      const member: ProjectSharingMemberView = {
        principalId: saved.id,
        displayName: saved.displayName,
        preset: saved.preset,
        version: saved.version,
        mode: saved.projects?.grants?.[project.id] ?? 'none',
        conversationMode: updatedScope?.conversationMode === 'shared' ? 'shared' : 'isolated',
        excludedSubdirs: Array.isArray(updatedScope?.excludedSubdirs) ? [...updatedScope.excludedSubdirs] : [],
        missingBoundExecutorsCount: countMissingBoundExecutors(
          saved,
          project,
          saved.projects?.grants?.[project.id] ?? 'none',
        ),
      };
      return { member };
    },
  };
}
