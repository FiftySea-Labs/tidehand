import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';
import { HostError, type Data, type Handlers, type ObjectRef, type Store } from '../../shared/host';
import type { CapabilitySnapshot } from '../capabilities/registry';
import { readBoundedFile, within } from '../platform/safe-fs';
import { listManagedSkillsBaseDirs } from '../policy/storage-layout';
import { resolveEffectiveSkillAccess } from '../remote/acl';
import { MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_BYTES } from '../skills/limits';
import { bool, optionalText, text, version } from './common';
import type { Flows } from './flows';
import {
  defaultSharedHomeSkillsDir,
  discoverLocalSkills,
  discoverWorkspaceSkills,
  exportSkillDirectoryToSharedHome,
  isWorkspaceSkillId,
  listSkillCompanionFiles,
  type SkillOrigin,
  type WorkspaceSkillEntry,
} from './skill-files';
import { parseGitHubSkillSource, type ParsedGitHubSkillSource } from './skill-github-source';
import { markSkillLearningSuggestionsStaleForSkill } from './skill-learning-suggestions';
import {
  buildSkillSyncSettingsPayload,
  escapeXmlText,
  frameUntrustedWorkspaceSkill,
  isWorkspaceSkillPathTrusted,
  readSkillSettingsRow,
  resolveExecutorWorkspacePathFromStore,
  resolveTrustWorkspaceTargetPath,
  type SkillSettingsRow,
  updateWorkspaceSkillTrust,
} from './skill-learning-tools';
import { slugifySkillName } from './skill-package';
import { buildExecutorSkillEntries } from './skill-safety';
import { createSkillInstallers } from './skills/installers';
import { formatSkillRow, resolveSkillOrigin } from './skills/manifest';
import { createSkillRunContext } from './skills/run-context';
import {
  bindingKey,
  CAPABILITY_REFS_TABLE,
  checkExecutor,
  executorRef,
  SKILL_OPTOUTS_TABLE,
  SKILL_SETTINGS_TABLE,
  skillOptOutKey,
  SKILLS_TABLE,
  type Binding,
  type CreateSkillsOptions,
  type ResolvedExecutorSkill,
  type ResolvedSkillTarget,
  type Skill,
  type SkillOptOut,
} from './skills/types';
import { createSkillWatcherController } from './skills/watcher';
import {
  isSystemSkillAllowedByCapabilities,
  isSystemSkillEligible,
  isSystemSkillId,
  materializeSystemSkills,
  type MaterializedSystemSkill,
} from './system-skills';

export { escapeXmlText, frameUntrustedWorkspaceSkill };
export { readBoundedFile, within };
export { checkExecutor, executorRef, type CreateSkillsOptions };
export { parseGitHubSkillSource, type ParsedGitHubSkillSource };

export function createSkills(store: Store, flows: Flows, options?: CreateSkillsOptions) {
  const watchEnabled = options?.watchEnabled !== false;
  const sharedHomeDir = options?.sharedHomeDir ?? defaultSharedHomeSkillsDir(options?.homeDir ?? homedir());
  const materializedSystem = materializeSystemSkills({
    dataRoot: options?.dataRoot,
    sourceDir: options?.systemSkillsSourceDir,
  });
  const systemSkills: readonly MaterializedSystemSkill[] = materializedSystem?.skills ?? [];

  const resolveOrigin = (skill: Skill) => resolveSkillOrigin(skill, options?.dataRoot);
  const resolveExecutorWorkspacePath = (executor: ObjectRef) => resolveExecutorWorkspacePathFromStore(store, executor);

  function workspaceSkillsFor(executor: ObjectRef): WorkspaceSkillEntry[] {
    const wsPath = resolveExecutorWorkspacePath(executor);
    if (!wsPath) return [];
    return discoverWorkspaceSkills(wsPath);
  }

  function activeWorkspaceSkillsFor(executor: ObjectRef): WorkspaceSkillEntry[] {
    return workspaceSkillsFor(executor).filter((entry) => !isOptedOut(executor, entry.id));
  }

  function systemSkillsFor(executor?: ObjectRef): MaterializedSystemSkill[] {
    return systemSkills.filter((entry) =>
      isSystemSkillEligible(entry, { platform: options?.platform, executorKind: executor?.kind }),
    );
  }

  function activeSystemSkillsFor(
    executor: ObjectRef,
    capabilitySnapshot?: CapabilitySnapshot,
  ): MaterializedSystemSkill[] {
    return systemSkillsFor(executor).filter(
      (entry) => !isOptedOut(executor, entry.id) && isSystemSkillAllowedByCapabilities(entry, capabilitySnapshot),
    );
  }

  const readSettingsRow = () => readSkillSettingsRow(store, SKILL_SETTINGS_TABLE);
  const listTrustedWorkspaceSkillRoots = () => [...(readSettingsRow().trustedWorkspaceSkillRoots ?? [])];
  const isWorkspaceSkillTrusted = (workspacePath: string | undefined) =>
    isWorkspaceSkillPathTrusted(store, SKILL_SETTINGS_TABLE, workspacePath);
  const isExecutorWorkspaceSkillTrusted = (executor: ObjectRef) =>
    isWorkspaceSkillTrusted(resolveExecutorWorkspacePath(executor));
  const trustWorkspace = (workspacePath: string, trusted = true) =>
    updateWorkspaceSkillTrust(store, SKILL_SETTINGS_TABLE, workspacePath, trusted);
  const isSharedHomeSyncEnabled = () => readSettingsRow().sharedHomeSync === true;

  function hasActiveUserSkillsFor(executor: ObjectRef): boolean {
    return (
      activeFor(executor).length > 0 ||
      (isExecutorWorkspaceSkillTrusted(executor) && activeWorkspaceSkillsFor(executor).length > 0)
    );
  }

  function hasActiveSkillsFor(executor: ObjectRef, capabilitySnapshot?: CapabilitySnapshot): boolean {
    return (
      activeFor(executor).length > 0 ||
      activeWorkspaceSkillsFor(executor).length > 0 ||
      activeSystemSkillsFor(executor, capabilitySnapshot).length > 0
    );
  }

  const get = (skillId: string) => {
    const skill = store.get<Skill>(SKILLS_TABLE, skillId);
    if (!skill) throw new HostError('SKILL_NOT_FOUND');
    return skill;
  };

  function isOptedOut(executor: ObjectRef, skillId: string): boolean {
    return Boolean(store.get<SkillOptOut>(SKILL_OPTOUTS_TABLE, skillOptOutKey(executor, skillId)));
  }

  function optOutsFor(executor: ObjectRef): SkillOptOut[] {
    return store
      .list<SkillOptOut>(SKILL_OPTOUTS_TABLE)
      .filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id);
  }

  function activeFor(executor: ObjectRef): Skill[] {
    return store
      .list<Skill>(SKILLS_TABLE)
      .filter((row) => row.enabled && row.status === 'ready' && !isOptedOut(executor, row.id));
  }

  function bindingsFor(executor: ObjectRef) {
    return store
      .list<Binding>(CAPABILITY_REFS_TABLE)
      .filter((row) => row.executor.kind === executor.kind && row.executor.id === executor.id);
  }

  const watcher = createSkillWatcherController({
    store,
    watchEnabled,
    sharedHomeDir,
    dataRoot: options?.dataRoot,
    isSharedHomeSyncEnabled,
    onHotReload: options?.onHotReload,
  });
  const { refresh, watchSkill, unwatchSkill, cleanupRemovedSkillBindings, reconcileSharedHomeSkills, close } = watcher;

  // Hydrate watchers for already-installed enabled skills.
  watcher.hydrateWatchers();

  const installers = createSkillInstallers({
    store,
    dataRoot: options?.dataRoot,
    fetchImpl: options?.fetchImpl,
    renameImpl: options?.renameImpl,
    refresh,
    watchSkill,
    unwatchSkill,
  });

  const { computeRequiredSkillDigest, computeSkillBindingDigest, decorate, validatePrepared } = createSkillRunContext({
    store,
    aclStore: options?.aclStore,
    get,
    refresh,
    isOptedOut,
    optOutsFor,
    activeFor,
    activeWorkspaceSkillsFor,
    activeSystemSkillsFor,
    bindingsFor,
    resolveExecutorWorkspacePath,
    isWorkspaceSkillTrusted,
    resolveOrigin,
  });

  function bind(input: Data, attaching: boolean) {
    return store.transaction(() => {
      const executor = executorRef(input.executor);
      checkExecutor(store, executor);
      const requestedId = text(input.skillId ?? input.id, 'skillId', 200);
      if (isSystemSkillId(requestedId)) {
        const sysSkill = systemSkills.find((entry) => entry.id === requestedId);
        if (!sysSkill) throw new HostError('SKILL_NOT_FOUND');
        const optKey = skillOptOutKey(executor, sysSkill.id);
        if (attaching) {
          store.remove(SKILL_OPTOUTS_TABLE, optKey);
        } else {
          store.put<SkillOptOut>(SKILL_OPTOUTS_TABLE, {
            id: optKey,
            executor,
            skillId: sysSkill.id,
            disabledAt: Date.now(),
          });
        }
        return { id: optKey, definitionVersion: undefined };
      }
      if (isWorkspaceSkillId(requestedId)) {
        const wsSkill = workspaceSkillsFor(executor).find((entry) => entry.id === requestedId);
        if (!wsSkill) throw new HostError('SKILL_NOT_FOUND');
        const optKey = skillOptOutKey(executor, wsSkill.id);
        if (attaching) {
          store.remove(SKILL_OPTOUTS_TABLE, optKey);
        } else {
          store.put<SkillOptOut>(SKILL_OPTOUTS_TABLE, {
            id: optKey,
            executor,
            skillId: wsSkill.id,
            disabledAt: Date.now(),
          });
        }
        return { id: optKey, definitionVersion: undefined };
      }
      const skill = get(requestedId);
      const key = bindingKey(skill.id, executor);
      const optKey = skillOptOutKey(executor, skill.id);
      const previous = store.get<Binding>(CAPABILITY_REFS_TABLE, key);
      const required = input.required === true;
      if (attaching) {
        if (!skill.enabled) throw new HostError('SKILL_DISABLED');
        // Clear any explicit opt-out so this skill is active for the executor again.
        store.remove(SKILL_OPTOUTS_TABLE, optKey);
        if (previous?.required !== required) {
          store.put<Binding>(CAPABILITY_REFS_TABLE, { id: key, skillId: skill.id, executor, required });
        }
      } else {
        // Persist an explicit opt-out record so this skill is excluded for this executor.
        store.put<SkillOptOut>(SKILL_OPTOUTS_TABLE, {
          id: optKey,
          executor,
          skillId: skill.id,
          disabledAt: Date.now(),
        });
        if (previous) {
          store.remove(CAPABILITY_REFS_TABLE, key);
        }
      }
      const definitionVersion =
        executor.kind === 'flow'
          ? flows.saveSkillRefs(
              executor.id,
              bindingsFor(executor).map(({ skillId, required }) => ({ skillId, required })),
            )
          : undefined;
      return { id: key, definitionVersion };
    });
  }

  const change = (input: Data) => {
    const row = get(text(input.id ?? input.skillId, 'skillId', 200));
    version(row, input.expectedVersion);
    return row;
  };

  function changeMutable(input: Data): Skill {
    const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
    if (isSystemSkillId(requestedId)) throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
    return change(input);
  }

  function resolveSkillTarget(skillId: string, executor?: ObjectRef): ResolvedSkillTarget | undefined {
    if (isSystemSkillId(skillId)) {
      const sysSkill = systemSkills.find((entry) => entry.id === skillId);
      if (!sysSkill) return undefined;
      return {
        id: sysSkill.id,
        version: 1,
        name: sysSkill.name,
        origin: 'system',
        enabled: true,
        status: 'ready',
        readOnly: true,
      };
    }
    if (isWorkspaceSkillId(skillId)) {
      if (!executor) return undefined;
      const wsSkill = workspaceSkillsFor(executor).find((entry) => entry.id === skillId);
      if (!wsSkill) return undefined;
      return {
        id: wsSkill.id,
        version: 1,
        name: wsSkill.name,
        origin: 'workspace',
        enabled: true,
        status: 'ready',
        readOnly: false,
      };
    }
    const row = store.get<Skill>(SKILLS_TABLE, skillId);
    if (!row || row.status === 'removed') return undefined;
    return {
      id: row.id,
      version: row.version,
      name: row.name,
      origin: resolveOrigin(row),
      enabled: row.enabled,
      status: row.status,
      readOnly: false,
    };
  }

  function resolveSkillForExecutor(
    skillId: string,
    executor?: ObjectRef,
    resolveOptions?: { includeOptedOut?: boolean },
  ): ResolvedExecutorSkill | undefined {
    if (isSystemSkillId(skillId)) {
      const sysSkill = systemSkills.find((entry) => entry.id === skillId);
      if (!sysSkill) return undefined;
      if (
        executor &&
        (!isSystemSkillEligible(sysSkill, { platform: options?.platform, executorKind: executor.kind }) ||
          (!resolveOptions?.includeOptedOut && isOptedOut(executor, skillId)))
      ) {
        return undefined;
      }
      try {
        const content = readBoundedFile(sysSkill.path, sysSkill.root, MAX_SKILL_BYTES);
        if (!content.trim()) return undefined;
        return {
          id: sysSkill.id,
          version: 1,
          name: sysSkill.name,
          ...(sysSkill.description ? { description: sysSkill.description } : {}),
          path: sysSkill.path,
          root: sysSkill.root,
          origin: 'system',
          sourceLabel: 'TideHand System',
          enabled: true,
          status: 'ready',
          content,
          files: sysSkill.files,
        };
      } catch {
        return undefined;
      }
    }

    if (isWorkspaceSkillId(skillId)) {
      if (!executor) return undefined;
      const wsSkill = workspaceSkillsFor(executor).find((entry) => entry.id === skillId);
      if (!wsSkill) return undefined;
      try {
        const content = readBoundedFile(wsSkill.path, wsSkill.root, MAX_SKILL_BYTES);
        if (!content.trim()) return undefined;
        return {
          id: wsSkill.id,
          version: 1,
          name: wsSkill.name,
          ...(wsSkill.description ? { description: wsSkill.description } : {}),
          path: wsSkill.path,
          root: wsSkill.root,
          origin: 'workspace',
          sourceLabel: wsSkill.sourceLabel,
          enabled: true,
          status: 'ready',
          content,
          files: listSkillCompanionFiles(wsSkill.root),
        };
      } catch {
        return undefined;
      }
    }

    const row = store.get<Skill>(SKILLS_TABLE, skillId);
    if (!row || row.status === 'removed') return undefined;
    const snap = refresh(row);
    if (!snap.content) return undefined;
    return {
      id: snap.skill.id,
      version: snap.skill.version,
      name: snap.skill.name,
      ...(snap.skill.description ? { description: snap.skill.description } : {}),
      path: snap.skill.path,
      root: snap.skill.root,
      origin: resolveOrigin(snap.skill),
      ...(snap.skill.sourceUrl ? { sourceUrl: snap.skill.sourceUrl } : {}),
      enabled: snap.skill.enabled,
      status: snap.skill.status,
      content: snap.content,
      files: listSkillCompanionFiles(snap.skill.root),
    };
  }

  function readActiveSkillContent(
    skillId: string,
    executor?: ObjectRef,
  ): { id: string; name: string; content: string; files: string[]; origin: SkillOrigin } | undefined {
    const resolved = resolveSkillForExecutor(skillId, executor);
    if (!resolved?.enabled || resolved.status !== 'ready') return undefined;
    if (executor && isOptedOut(executor, resolved.id)) return undefined;
    return {
      id: resolved.id,
      name: resolved.name,
      content: resolved.content,
      files: resolved.files,
      origin: resolved.origin,
    };
  }

  const handlers: Handlers = {
    'skills.list': () => {
      const bindings = store.list<Binding>(CAPABILITY_REFS_TABLE);
      const optOuts = store.list<SkillOptOut>(SKILL_OPTOUTS_TABLE);
      return store
        .list<Skill>(SKILLS_TABLE)
        .filter((row) => row.status !== 'removed')
        .map((skill) => formatSkillRow(skill, bindings, optOuts, options?.dataRoot));
    },
    'skills.listSystem': () => {
      const optOuts = store.list<SkillOptOut>(SKILL_OPTOUTS_TABLE);
      return systemSkillsFor().map((entry) => ({
        ...entry,
        version: 1,
        bindings: [],
        optOuts: optOuts.filter((row) => row.skillId === entry.id).map((row) => row.executor),
      }));
    },
    'skills.listForExecutor': (input) => {
      const executor = executorRef(input.executor);
      checkExecutor(store, executor);
      const bindings = store.list<Binding>(CAPABILITY_REFS_TABLE);
      const optOuts = store.list<SkillOptOut>(SKILL_OPTOUTS_TABLE);
      const workspacePath = resolveExecutorWorkspacePath(executor);
      return buildExecutorSkillEntries({
        origin: input.origin,
        resolveSkillAccess: (pid) =>
          options?.aclStore ? resolveEffectiveSkillAccess(options.aclStore.resolvePolicy(pid)) : 'none',
        executor,
        isOptedOut: (skillId) => isOptedOut(executor, skillId),
        globalRows: store
          .list<Skill>(SKILLS_TABLE)
          .filter((row) => row.enabled && row.status === 'ready')
          .map((skill) => formatSkillRow(skill, bindings, optOuts, options?.dataRoot)),
        workspaceRows: workspaceSkillsFor(executor),
        systemRows: systemSkillsFor(executor),
        workspacePath,
        workspaceTrusted: isWorkspaceSkillTrusted(workspacePath),
      });
    },
    'skills.inspect': (input) => {
      const skillId = text(input.id ?? input.skillId, 'skillId', 200);
      const executor = input.executor && typeof input.executor === 'object' ? executorRef(input.executor) : undefined;
      const resolved = resolveSkillForExecutor(skillId, executor);
      if (!resolved) throw new HostError('SKILL_NOT_FOUND');
      return resolved;
    },
    'skills.getSyncSettings': () =>
      buildSkillSyncSettingsPayload({
        store,
        skillsTable: SKILLS_TABLE,
        settingsRow: readSettingsRow(),
        sharedHomeDir,
      }),
    'skills.setSyncSettings': (input) => {
      const sharedHomeSync = bool(input.sharedHomeSync, 'sharedHomeSync');
      const current = readSettingsRow();
      const nextRow: SkillSettingsRow = { ...current, id: 'default', sharedHomeSync, updatedAt: Date.now() };
      store.put<SkillSettingsRow>(SKILL_SETTINGS_TABLE, nextRow);
      reconcileSharedHomeSkills();
      return buildSkillSyncSettingsPayload({ store, skillsTable: SKILLS_TABLE, settingsRow: nextRow, sharedHomeDir });
    },
    'skills.trustWorkspace': (input) => {
      const workspacePath = resolveTrustWorkspaceTargetPath({
        store,
        input,
        parseOptionalText: optionalText,
        parseExecutorRef: executorRef,
        assertExecutor: checkExecutor,
      });
      return trustWorkspace(workspacePath, input.trusted === undefined ? true : bool(input.trusted, 'trusted'));
    },
    'skills.exportToSharedHome': (input) => {
      const requestedId = text(input.id ?? input.skillId, 'skillId', 200);
      if (isSystemSkillId(requestedId)) {
        throw new HostError('SYSTEM_SKILL_READ_ONLY', { skillId: requestedId });
      }
      const skill = get(requestedId);
      if (skill.status === 'removed') throw new HostError('SKILL_NOT_FOUND');
      const overwrite = input.overwrite === true;
      const slug = optionalText(input.slug, 'slug', 64) ?? slugifySkillName(basename(skill.root) || skill.name);
      return exportSkillDirectoryToSharedHome({
        sourceRoot: skill.root,
        slug,
        sharedHomeDir,
        overwrite,
      });
    },
    'skills.previewZip': (input) => installers.previewZip(input),
    'skills.installFromZip': (input) => installers.installFromZip(input),
    'skills.listOptOuts': (input) => {
      const all = store.list<SkillOptOut>(SKILL_OPTOUTS_TABLE);
      if (input.executor && typeof input.executor === 'object') {
        const exec = executorRef(input.executor);
        return all.filter((row) => row.executor.kind === exec.kind && row.executor.id === exec.id);
      }
      return all;
    },
    'skills.clearOptOuts': (input) =>
      store.transaction(() => {
        const executor = executorRef(input.executor);
        checkExecutor(store, executor);
        let cleared = 0;
        for (const row of optOutsFor(executor)) {
          store.remove(SKILL_OPTOUTS_TABLE, row.id);
          cleared++;
        }
        return { cleared };
      }),
    'skills.discover': (input) => {
      const extra = Array.isArray(input.directories)
        ? input.directories.filter((item): item is string => typeof item === 'string' && isAbsolute(item)).slice(0, 6)
        : [];
      const existingPaths = new Set(
        store
          .list<Skill>(SKILLS_TABLE)
          .filter((row) => row.status !== 'removed')
          .map((row) => row.path),
      );
      return discoverLocalSkills(extra, existingPaths, options?.dataRoot, options?.homeDir);
    },
    'skills.add': (input) => installers.addLocalSkill(input),
    'skills.installFromGitHub': (input) => installers.installFromGitHub(input),
    'skills.installFromRegistry': (input) => installers.installFromRegistry(input),
    'skills.refresh': (input) =>
      store.transaction(() => {
        const excludeId = optionalText(input.excludeSuggestionId, 'excludeSuggestionId', 200);
        return refresh(changeMutable(input), excludeId).skill;
      }),
    'skills.setEnabled': (input) =>
      store.transaction(() => {
        const row = changeMutable(input);
        if (row.status === 'removed') throw new HostError('SKILL_NOT_FOUND');
        const enabled = bool(input.enabled, 'enabled');
        const saved = store.put<Skill>(SKILLS_TABLE, {
          ...row,
          enabled,
          version: row.version + 1,
          updatedAt: Date.now(),
        });
        markSkillLearningSuggestionsStaleForSkill(store, row.id, saved.updatedAt);
        watchSkill(saved);
        return saved;
      }),
    'skills.remove': (input) => {
      let managedDirToClean: string | undefined;
      const removed = store.transaction(() => {
        const row = changeMutable(input);
        unwatchSkill(row.id);
        cleanupRemovedSkillBindings(row.id);
        markSkillLearningSuggestionsStaleForSkill(store, row.id);
        const saved = store.put<Skill>(SKILLS_TABLE, {
          ...row,
          enabled: false,
          status: 'removed',
          version: row.version + 1,
          updatedAt: Date.now(),
        });

        // Only remove on-disk directories for TideHand-managed skills inside the managed skills root
        // when no other active skill shares that root; external linked/shared_home skills are never touched.
        if (options?.dataRoot && resolveOrigin(row) === 'managed') {
          try {
            if (existsSync(row.root)) {
              const targetStat = lstatSync(row.root);
              if (!targetStat.isSymbolicLink() && targetStat.isDirectory()) {
                const realRoot = realpathSync(row.root);
                const inManagedBase = listManagedSkillsBaseDirs(options.dataRoot).some((skillsBase) => {
                  if (!existsSync(skillsBase)) return false;
                  const realBase = realpathSync(skillsBase);
                  return within(realBase, realRoot) && realRoot !== realBase;
                });
                const stillReferenced = store
                  .list<Skill>(SKILLS_TABLE)
                  .some((other) => other.id !== row.id && other.status !== 'removed' && other.root === realRoot);
                if (!stillReferenced && inManagedBase) {
                  managedDirToClean = realRoot;
                }
              }
            }
          } catch {
            // Best-effort managed directory verification; never block removal.
          }
        }
        return saved;
      });

      if (!managedDirToClean) return removed;
      const dirToClean = managedDirToClean;
      if (options?.trashItem) {
        return options
          .trashItem(dirToClean)
          .catch(() => {
            // Fallback to direct removal when OS Trash is unavailable.
            try {
              rmSync(dirToClean, { recursive: true, force: true });
            } catch {
              // Best-effort cleanup.
            }
          })
          .then(() => removed);
      }
      try {
        rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
      return removed;
    },
    'skills.bind': (input) => bind(input, true),
    'skills.unbind': (input) => bind(input, false),
  };

  return {
    handlers,
    decorate,
    validatePrepared,
    readActiveSkillContent,
    resolveSkillTarget,
    resolveSkillForExecutor,
    resolveExecutorWorkspacePath,
    systemSkillsFor,
    activeSystemSkillsFor,
    workspaceSkillsFor,
    activeWorkspaceSkillsFor,
    listTrustedWorkspaceSkillRoots,
    isWorkspaceSkillTrusted,
    isExecutorWorkspaceSkillTrusted,
    trustWorkspace,
    hasActiveUserSkillsFor,
    hasActiveSkillsFor,
    reconcileSharedHomeSkills,
    close,
    isOptedOut,
    activeFor,
    computeSkillBindingDigest,
    computeRequiredSkillDigest,
  };
}
