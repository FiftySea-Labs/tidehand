import { clearProjectReading, createProjectReadingHandlers } from './reading';
import { ProjectInitialization } from './initialization';
import { clearProjectReceipts } from './project-receipts';
import { createProjectSnippetHandlers, clearProjectSnippets } from './snippets';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type Models,
  type PreparedRun,
  type Run,
  type Store,
  type TurnChangeSetSummary,
} from '../../../shared/host';
import type { Secrets } from '../../models/types';
import {
  isProjectDailyNoteEnabled,
  type ProjectAutomationConsentRecord,
  type ProjectAutomationStatusItem,
  type ProjectConfigBundle,
  type ProjectEntityKind,
  type ProjectFsDeltaEvent,
  type ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  findNonOwnerPrincipalsSharingProject,
  reconcileSharesOnEnablePrivacyIsolated,
} from '../../policy/project-privacy';
import { detectProjectSyncEnvironment, isPathInExcludedSubdir } from '../../policy/project-scope';
import {
  createRemoteAclStore,
  getBotGrantMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  isBotReadable,
  isProjectCollaborator,
  isProjectManager,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
} from '../../remote/acl';
import {
  materializeApprovedAutomation as materializeApprovedAutomationHelper,
  pauseUnapprovedMaterializedAutomations as pauseUnapprovedMaterializedAutomationsHelper,
} from './automations';
import { deleteOwnerFileHistory } from '../session-file-history';
import { optionalText, text, version } from '../common';
import { resolveCallerPrincipalId } from '../entity-list-enrichment';
import { projectBindingPaths } from './binding-paths';
import { decorateProjectRun, resolveProjectPromptContext } from './decorate';
import { createProjectFileHandlers } from './file-handlers';
import { deleteProjectFileHistory } from './file-history';
import { resolveSafeProjectPath } from './files';
import { createProjectIndexer, invalidateProjectIndexCache, type ProjectIndexer } from './indexer';
import {
  evaluateProjectConversationRollover,
  evaluateProjectCrossTopicNudge,
  listProjectConversations,
  notifyProjectRunSettled,
  recordSessionFileReference,
} from './lifecycle';
import { listProjectSchedules } from './schedules';
import type { InstalledScenarioPackRecord } from '../../../shared/scenario-packs';
import { materializeScenarioPackFlows, validateScenarioPackImportBundle } from './scenario-packs';
import {
  DEFAULT_SCENARIO_PACK_REGISTRY,
  exportSanitizedScenarioPack,
  listProjectTemplates,
  scaffoldProjectTemplate,
} from './templates';
import {
  consentRecordId,
  evaluateProjectAutomationsConsent,
  patchProjectManifestForUpdate,
  projectMetadataDirPath,
  readProjectManifest,
  resolveInstructionsFileName,
  validateInboxDirInput,
} from './manifest';
import type { SemanticIndexer } from '../semantic-indexer';
import type { TurnChanges } from '../turn-changes';
import { createProjectChangesHandlers, listProjectChangesInStore } from './changes';
import {
  createProjectMemoryProposalHandlers,
  removeProjectMemoryProposalsForProject,
  restoreRejectedProjectMemoryProposal,
} from './memory-proposals';
import { createProjectRemoteAdminHandlers } from './remote-admin-handlers';
import { searchProjectForMcp } from './search-tool';
import { createProjectSearchAndMediaHandlers } from './search-media-handlers';
import { readObsidianVaultConfig } from './obsidian-compat';
import {
  cleanupDeletedProjectEntity,
  createProjectV10Handlers,
  exportProjectConfigBundleHelper,
  importProjectConfigBundleHelper,
} from './v10-handlers';
import type { TranscribeProjectAudioOptions } from './audio-transcribe';
import type { PdfPageRendererFn } from './ocr-batch';
import { createProjectWatcher } from './watcher';
import {
  deleteProjectMemoryFile,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  writeProjectMemoryFile,
} from './memory';

export * from './exports';

const MAX_PROJECTS = 100;
const MAX_PROJECT_NAME_CHARS = 60;

export interface CreateProjectsDomainOptions {
  createDedicatedBot?: (spec: Data) => string;
  dataRoot?: string;
  aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  turnChanges?: Pick<TurnChanges, 'getDetail' | 'applyAction' | 'revertHunk'>;
  now?: () => number;
  trashItem?: (targetPath: string) => Promise<void>;
  onChanged?: () => void;
  onScheduleChanged?: (scheduleId: string) => void;
  onWatcherChanged?: (watcherId: string) => void;
  onProjectFsChanged?: (event: ProjectFsDeltaEvent) => void;
  onAclChanged?: (principalId: string) => void;
  homeDirOverride?: string;
  registerProjectProposalRejectUndo?: (proposalId: string, principalId: string) => string;
  watcherDebounceMs?: number;
  indexerDebounceMs?: number;
  getModels?: () => Models | undefined;
  getSecrets?: () => Secrets | undefined;
  getLanguage?: () => string | undefined;
  localAudioRunner?: TranscribeProjectAudioOptions['localRunner'];
  cloudAudioTranscriber?: TranscribeProjectAudioOptions['cloudTranscriber'];
  pdfPageRenderer?: PdfPageRendererFn;
  isTitleNaming?: (sessionId: string) => boolean;
  semanticIndexer?: SemanticIndexer;
}

function assertOwnerDirectOrigin(input: Data): string {
  const origin = input.origin as Data | undefined;
  const principalId =
    origin && typeof origin.principalId === 'string' && origin.principalId.trim()
      ? origin.principalId.trim()
      : OWNER_PRINCIPAL_ID;
  if (principalId !== OWNER_PRINCIPAL_ID) {
    throw new HostError('FORBIDDEN', { reason: 'Only the host owner may perform this project administration action.' });
  }
  const source = origin && typeof origin.source === 'string' ? origin.source : '';
  if (source === 'schedule' || source === 'watcher' || source === 'webhook' || source === 'channel') {
    throw new HostError('ORIGIN_NOT_ALLOWED', {
      reason:
        'Automated schedules, watchers, webhooks, and external channels cannot mutate project boundaries or approvals.',
    });
  }
  return principalId;
}

export function createProjectsDomain(store: Store, options: CreateProjectsDomainOptions = {}) {
  const nowFn = options.now ?? Date.now;
  const aclStore = options.aclStore ?? createRemoteAclStore(store);
  const projectIndexer: ProjectIndexer = createProjectIndexer(store, {
    dataRoot: options.dataRoot,
    debounceMs: options.indexerDebounceMs,
    now: nowFn,
    semanticIndexer: options.semanticIndexer,
  });

  function assertProjectManagerDirectOrigin(input: Data, projectId: string): string {
    const origin = input.origin as Data | undefined;
    const principalId =
      origin && typeof origin.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const source = origin && typeof origin.source === 'string' ? origin.source : '';
    if (source === 'schedule' || source === 'watcher' || source === 'webhook' || source === 'channel') {
      throw new HostError('ORIGIN_NOT_ALLOWED', {
        reason:
          'Automated schedules, watchers, webhooks, and external channels cannot mutate project boundaries or approvals.',
      });
    }
    if (principalId === OWNER_PRINCIPAL_ID) return principalId;
    if (!isProjectManager(getProjectGrantMode(aclStore.resolvePolicy(principalId), projectId))) {
      throw new HostError('FORBIDDEN', { reason: 'Project management access is required for this action.' });
    }
    return principalId;
  }

  // Hydrate persisted user-imported Scenario Packs into the process registry.
  for (const row of store.list<InstalledScenarioPackRecord>(STORE_TABLES.installed_scenario_packs)) {
    if (row?.pack?.id) {
      try {
        DEFAULT_SCENARIO_PACK_REGISTRY.register({ ...row.pack, source: 'installed' });
      } catch {
        // Ignore malformed legacy rows safely.
      }
    }
  }

  const projectWatcher = createProjectWatcher({
    debounceMs: options.watcherDebounceMs,
    now: nowFn,
    onDelta: (event) => {
      invalidateProjectIndexCache(event.projectId);
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, event.projectId);
      if (project) {
        if (event.automationsChanged) {
          try {
            const consent = evaluateProjectAutomationsConsent(store, project);
            pauseUnapprovedMaterializedAutomations(project, consent.items);
          } catch {
            // Best-effort fail-closed pause if automations file is momentarily unreadable during save.
          }
        }
        projectIndexer.scheduleDelta(project, event.relPaths, event.fullRefresh);
      }
      store.emitScopeChange?.(STORE_TABLES.projects, false);
      options.onProjectFsChanged?.(event);
      notify();
    },
  });

  function notify() {
    options.onChanged?.();
  }

  function resolveCallerAccess(
    input: Data,
    projectId: string,
  ): {
    isRemote: boolean;
    principalId: string;
    aclVersion?: number;
    isOwner: boolean;
    canWrite: boolean;
    excludedSubdirs: string[];
  } {
    const origin = input.origin as Data | undefined;
    const isRemote = Boolean(
      origin?.deviceId ||
        origin?.source === 'remote' ||
        origin?.kind === 'remote_mobile' ||
        origin?.kind === 'remote_desktop' ||
        input.isRemote === true,
    );
    const principalId =
      origin && typeof origin.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const isOwner = principalId === OWNER_PRINCIPAL_ID;
    const policy = !isOwner ? aclStore.resolvePolicy(principalId) : undefined;
    const excludedSubdirs = policy ? getProjectExcludedSubdirs(policy, projectId) : [];
    let canWrite: boolean;
    if (isRemote) {
      if (isOwner) {
        canWrite = input.canWrite !== false;
      } else {
        const mode = getProjectGrantMode(policy!, projectId);
        canWrite = isProjectCollaborator(mode);
      }
    } else {
      canWrite = input.canWrite !== false;
    }
    return { isRemote, principalId, aclVersion: policy?.version, isOwner, canWrite, excludedSubdirs };
  }

  const automationDeps = {
    store,
    now: nowFn,
    onScheduleChanged: options.onScheduleChanged,
    onWatcherChanged: options.onWatcherChanged,
  };

  function pauseUnapprovedMaterializedAutomations(
    project: ProjectRecord,
    items: readonly ProjectAutomationStatusItem[],
  ): void {
    pauseUnapprovedMaterializedAutomationsHelper(automationDeps, project, items);
  }

  function materializeApprovedAutomation(
    project: ProjectRecord,
    match: ProjectAutomationStatusItem,
    now: number,
  ): { id: string; kind: 'schedule' | 'watcher' } {
    return materializeApprovedAutomationHelper(automationDeps, project, match, now);
  }

  function list(includeArchived = false): ProjectRecord[] {
    return store
      .list<ProjectRecord>(STORE_TABLES.projects)
      .filter((row) => includeArchived || !row.archived)
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.name.localeCompare(b.name));
  }

  function get(projectId: string): ProjectRecord {
    const found = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
    if (!found) throw new HostError('PROJECT_NOT_FOUND', { projectId });
    return found;
  }

  const { validateProjectDir, sanitizeExtraReadPaths } = projectBindingPaths(options.dataRoot);
  function resolveEffectiveLocale(input: Data): string {
    const explicit = optionalText(input.locale, 'locale', 16);
    if (explicit) return explicit;
    const fromOpt = options.getLanguage?.();
    if (fromOpt) return fromOpt;
    const desktopSettings = store.get<Item & { language?: string }>(STORE_TABLES.settings, 'desktop');
    if (typeof desktopSettings?.language === 'string' && desktopSettings.language.trim()) {
      return desktopSettings.language.trim();
    }
    return 'en';
  }

  function createProject(input: Data): ProjectRecord {
    assertOwnerDirectOrigin(input);

    const name = text(input.name, 'name', MAX_PROJECT_NAME_CHARS).replace(/\s+/g, ' ').trim();
    const rootPath = validateProjectDir(text(input.rootPath, 'rootPath', 4096), 'rootPath');

    const creationId = optionalText(input.creationId, 'creationId', 128);
    if (creationId) {
      const existing = list(true).find((p) => p.creationId === creationId);
      if (existing) {
        if (existing.rootPath !== rootPath || existing.name !== name)
          throw new HostError('INVALID_FIELD', { field: 'creationId' });
        return existing;
      }
    }
    if (list(false).length >= MAX_PROJECTS)
      throw new HostError('LIMIT_EXCEEDED', { resource: 'projects', limit: MAX_PROJECTS });
    const duplicate = list(false).find((row) => row.rootPath === rootPath);
    if (duplicate) {
      throw new HostError('PROJECT_ROOT_ALREADY_BOUND', {
        existingProjectId: duplicate.id,
        existingProjectName: duplicate.name,
        rootPath,
      });
    }

    const dedicated = input.dedicatedBot;
    const existingLead = dedicated === undefined ? text(input.leadBotId, 'leadBotId', 200) : undefined;
    if (
      !existingLead &&
      (!options.createDedicatedBot || !dedicated || typeof dedicated !== 'object' || Array.isArray(dedicated))
    ) {
      throw new HostError('INVALID_FIELD', { field: 'dedicatedBot' });
    }
    if (existingLead && !store.get(STORE_TABLES.bots, existingLead)) {
      throw new HostError('BOT_NOT_FOUND', { botId: existingLead });
    }

    const extraReadPaths = sanitizeExtraReadPaths(input.extraReadPaths, rootPath);
    const groupChatIds = [
      ...new Set(
        (Array.isArray(input.groupChatIds) ? input.groupChatIds : []).filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    ];
    const flowIds = [
      ...new Set(
        (Array.isArray(input.flowIds) ? input.flowIds : []).filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    ];

    const icon = optionalText(input.icon, 'icon', 64);
    const color = optionalText(input.color, 'color', 32);
    const rawTemplateId = optionalText(input.templateId, 'templateId', 64);
    const templateId = rawTemplateId && rawTemplateId !== 'blank' ? rawTemplateId : undefined;
    const focusMode = optionalText(input.focusMode, 'focusMode', 64);
    const now = nowFn();
    const syncEnvFlags = detectProjectSyncEnvironment(rootPath);

    // Non-destructive initialization: preserves all pre-existing user files and manifests,
    // scaffolding only missing template folders/files when a starter template is chosen.
    const immutableDirs = Array.isArray(input.immutableDirs)
      ? input.immutableDirs.filter((d): d is string => typeof d === 'string')
      : undefined;
    const explicitPrivacyIsolated = typeof input.privacyIsolated === 'boolean' ? input.privacyIsolated : undefined;
    const initialization = new ProjectInitialization(rootPath);
    let created: ProjectRecord;
    try {
      created = store.transaction(() => {
        const scaffolded = scaffoldProjectTemplate({
          initialization,
          rootPath,
          templateId,
          focusMode,
          projectName: name,
          icon,
          color,
          immutableDirs,
          ...(explicitPrivacyIsolated !== undefined ? { privacyIsolated: explicitPrivacyIsolated } : {}),
        });
        const privacyIsolated =
          explicitPrivacyIsolated !== undefined ? explicitPrivacyIsolated : scaffolded.privacyIsolated === true;

        const projectId = `prj_${randomUUID()}`;
        const selectedPack = templateId ? DEFAULT_SCENARIO_PACK_REGISTRY.get(templateId) : undefined;
        const locale = resolveEffectiveLocale(input);
        const materializedFlows = materializeScenarioPackFlows({
          store,
          project: { id: projectId, rootPath, flowIds },
          pack: selectedPack,
          focusMode: scaffolded.focusMode ?? focusMode,
          locale,
          nowMs: now,
        });
        const secondaryLock =
          input.secondaryLock === true || readProjectManifest(rootPath).data?.secondaryLock === true;
        if (input.secondaryLock === true) {
          patchProjectManifestForUpdate({
            rootPath,
            patch: { secondaryLock: true },
            nextName: name,
            nextIcon: icon,
            nextColor: color,
            hasPrivacyPatch: false,
            hasSecondaryLockPatch: true,
            nextSecondaryLock: true,
            hasInboxDirPatch: false,
          });
        }

        // Wait for validation and folder scaffolding before provisioning the optional BOT.
        const spec = dedicated as Data;
        const leadBotId =
          existingLead ??
          options.createDedicatedBot!({
            name: spec.name,
            role: spec.role,
            avatar: spec.avatar,
            permissionPolicy: 'workspace_auto',
            allowShell: spec.allowShell !== false,
            allowWebSearch: spec.allowWebSearch === true,
          });
        const memberBotIds = [
          ...new Set(
            [leadBotId, ...(Array.isArray(input.memberBotIds) ? input.memberBotIds : [])].filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0,
            ),
          ),
        ];
        const record: ProjectRecord = {
          id: projectId,
          ...(creationId ? { creationId } : {}),
          version: 1,
          name,
          ...(icon ? { icon } : {}),
          ...(color ? { color } : {}),
          rootPath,
          extraReadPaths,
          syncEnvFlags,
          ...(templateId ? { templateId, templateVersion: scaffolded.templateVersion ?? 1 } : {}),
          leadBotId,
          memberBotIds,
          groupChatIds,
          flowIds: materializedFlows.boundFlowIds,
          ...(privacyIsolated ? { privacyIsolated: true } : {}),
          ...(secondaryLock ? { secondaryLock: true } : {}),
          archived: false,
          lastActivityAt: now,
          createdAt: now,
          updatedAt: now,
        };

        store.put<ProjectRecord>(STORE_TABLES.projects, record);
        return record;
      });
    } catch (error) {
      const retained = initialization.rollback();
      if (retained.length) throw new HostError('PROJECT_INITIALIZATION_INCOMPLETE', { retained });
      throw error;
    }
    notify();
    return created;
  }

  function updateProject(input: Data): ProjectRecord {
    const projectId = text(input.projectId ?? input.id, 'projectId', 200);
    const principalId = assertProjectManagerDirectOrigin(input, projectId);
    const isOwner = principalId === OWNER_PRINCIPAL_ID;
    const current = get(projectId);
    if (input.expectedVersion !== undefined) {
      version(current, input.expectedVersion);
    }

    const patch = (input.patch && typeof input.patch === 'object' ? input.patch : input) as Data;
    if (!isOwner) {
      for (const ownerField of [
        'extraReadPaths',
        'immutableDirs',
        'privacyIsolated',
        'allowCloudEmbeddingsOnIsolated',
        'secondaryLock',
      ] as const) {
        if (Object.hasOwn(patch, ownerField) || Object.hasOwn(input, ownerField)) {
          throw new HostError('FORBIDDEN', { field: ownerField });
        }
      }
    }
    const hasPrivacyPatch = typeof patch.privacyIsolated === 'boolean';
    const nextPrivacyIsolated = hasPrivacyPatch ? (patch.privacyIsolated as boolean) : current.privacyIsolated;
    const hasAllowCloudEmbeddingsPatch = typeof patch.allowCloudEmbeddingsOnIsolated === 'boolean';
    const nextAllowCloudEmbeddingsOnIsolated = hasAllowCloudEmbeddingsPatch
      ? (patch.allowCloudEmbeddingsOnIsolated as boolean)
      : current.allowCloudEmbeddingsOnIsolated;
    const hasSecondaryLockPatch = typeof patch.secondaryLock === 'boolean';
    const nextSecondaryLock = hasSecondaryLockPatch ? (patch.secondaryLock as boolean) : current.secondaryLock;
    const enablingPrivacyIsolated = nextPrivacyIsolated === true && current.privacyIsolated !== true;
    const revokeExistingShares = input.revokeExistingShares === true || patch.revokeExistingShares === true;
    const confirmKeepExistingShares =
      input.confirmKeepExistingShares === true || patch.confirmKeepExistingShares === true;
    const nextName =
      patch.name !== undefined
        ? text(patch.name, 'name', MAX_PROJECT_NAME_CHARS).replace(/\s+/g, ' ').trim()
        : current.name;
    const nextIcon = patch.icon !== undefined ? optionalText(patch.icon, 'icon', 64) : current.icon;
    const nextColor = patch.color !== undefined ? optionalText(patch.color, 'color', 32) : current.color;
    const nextExtraReadPaths =
      patch.extraReadPaths !== undefined
        ? sanitizeExtraReadPaths(patch.extraReadPaths, current.rootPath)
        : current.extraReadPaths;
    const nextLeadBotId = patch.leadBotId !== undefined ? text(patch.leadBotId, 'leadBotId', 200) : current.leadBotId;
    if (!store.get(STORE_TABLES.bots, nextLeadBotId)) {
      throw new HostError('BOT_NOT_FOUND', { botId: nextLeadBotId });
    }
    if (!isOwner && !isBotReadable(getBotGrantMode(aclStore.resolvePolicy(principalId), nextLeadBotId))) {
      throw new HostError('BOT_NOT_FOUND', { botId: nextLeadBotId });
    }

    const nextMemberBots = [...new Set([nextLeadBotId, ...current.memberBotIds])];
    const hasInboxDirPatch = Object.hasOwn(patch, 'inboxDir');
    const validatedInboxDir = hasInboxDirPatch ? validateInboxDirInput(patch.inboxDir) : undefined;
    const fullAclStore = enablingPrivacyIsolated
      ? 'listPrincipals' in aclStore && 'savePrincipal' in aclStore
        ? (aclStore as RemoteAclStore)
        : createRemoteAclStore(store)
      : undefined;
    if (enablingPrivacyIsolated && !revokeExistingShares && !confirmKeepExistingShares && fullAclStore) {
      const shared = findNonOwnerPrincipalsSharingProject(fullAclStore.listPrincipals(), current.id);
      if (shared.length > 0) {
        throw new HostError('PROJECT_PRIVACY_ISOLATED_HAS_ACTIVE_SHARES', {
          projectId: current.id,
          projectName: current.name,
          sharedPrincipalIds: shared.map((p) => p.id),
          sharedPrincipalNames: shared.map((p) => p.displayName),
        });
      }
    }

    patchProjectManifestForUpdate({
      rootPath: current.rootPath,
      patch,
      nextName,
      nextIcon,
      nextColor,
      hasPrivacyPatch,
      nextPrivacyIsolated,
      hasAllowCloudEmbeddingsPatch,
      nextAllowCloudEmbeddingsOnIsolated,
      hasSecondaryLockPatch,
      nextSecondaryLock,
      hasInboxDirPatch,
      validatedInboxDir,
    });

    const now = nowFn();
    const updated: ProjectRecord = {
      ...current,
      version: current.version + 1,
      name: nextName,
      ...(nextIcon ? { icon: nextIcon } : {}),
      ...(nextColor ? { color: nextColor } : {}),
      extraReadPaths: nextExtraReadPaths,
      leadBotId: nextLeadBotId,
      memberBotIds: nextMemberBots,
      ...(nextPrivacyIsolated ? { privacyIsolated: true } : { privacyIsolated: undefined }),
      ...(nextAllowCloudEmbeddingsOnIsolated
        ? { allowCloudEmbeddingsOnIsolated: true }
        : { allowCloudEmbeddingsOnIsolated: undefined }),
      ...(nextSecondaryLock ? { secondaryLock: true } : { secondaryLock: undefined }),
      syncEnvFlags: detectProjectSyncEnvironment(current.rootPath),
      updatedAt: now,
    };
    if (!updated.privacyIsolated) delete updated.privacyIsolated;
    if (!updated.allowCloudEmbeddingsOnIsolated) delete updated.allowCloudEmbeddingsOnIsolated;
    if (!updated.secondaryLock) delete updated.secondaryLock;
    let revokedPrincipalIds: string[] = [];
    store.transaction(() => {
      if (enablingPrivacyIsolated && fullAclStore) {
        revokedPrincipalIds = reconcileSharesOnEnablePrivacyIsolated({
          project: current,
          aclStore: fullAclStore,
          revokeExistingShares,
          confirmKeepExistingShares,
        });
      }
      if (updated.secondaryLock || updated.privacyIsolated) clearProjectReading(store, projectId);
      store.put<ProjectRecord>(STORE_TABLES.projects, updated);
    });
    for (const revokedId of revokedPrincipalIds) options.onAclChanged?.(revokedId);
    notify();
    return updated;
  }

  function linkOrUnlinkEntity(input: Data, mode: 'link' | 'unlink'): ProjectRecord {
    const projectId = text(input.projectId, 'projectId', 200);
    assertProjectManagerDirectOrigin(input, projectId);
    const entityKind = text(input.entityKind ?? input.kind, 'entityKind', 32) as ProjectEntityKind;
    const entityId = text(input.entityId, 'entityId', 200);
    if (entityKind !== 'bot' && entityKind !== 'group' && entityKind !== 'flow') {
      throw new HostError('INVALID_FIELD', { field: 'entityKind' });
    }
    const current = get(projectId);

    if (mode === 'link') {
      const table =
        entityKind === 'bot'
          ? STORE_TABLES.bots
          : entityKind === 'group'
            ? STORE_TABLES.group_chats
            : STORE_TABLES.flows;
      if (!store.get(table, entityId)) {
        throw new HostError('ENTITY_NOT_FOUND', { entityKind, entityId });
      }
    } else if (entityKind === 'bot' && entityId === current.leadBotId) {
      throw new HostError('CANNOT_UNLINK_LEAD_BOT', {
        reason: 'Assign another lead BOT before unlinking the current project lead BOT.',
      });
    }

    const applyList = (listValues: readonly string[]) =>
      mode === 'link' ? [...new Set([...listValues, entityId])] : listValues.filter((id) => id !== entityId);

    const now = nowFn();
    const updated: ProjectRecord = {
      ...current,
      version: current.version + 1,
      memberBotIds: entityKind === 'bot' ? applyList(current.memberBotIds) : current.memberBotIds,
      groupChatIds: entityKind === 'group' ? applyList(current.groupChatIds) : current.groupChatIds,
      flowIds: entityKind === 'flow' ? applyList(current.flowIds) : current.flowIds,
      updatedAt: now,
    };
    store.put<ProjectRecord>(STORE_TABLES.projects, updated);
    notify();
    return updated;
  }

  async function deleteProject(input: Data): Promise<{ deleted: true; projectId: string; metadataRemoved: boolean }> {
    assertOwnerDirectOrigin(input);
    const projectId = text(input.projectId ?? input.id, 'projectId', 200);
    const current = get(projectId);

    // Never delete user business files. Only move `.tidehand/` metadata to OS Trash when explicitly requested.
    let metadataRemoved = false;
    if (input.removeMetadataDir === true) {
      const metaDir = projectMetadataDirPath(current.rootPath);
      if (existsSync(metaDir)) {
        if (options.trashItem) {
          await options.trashItem(metaDir);
        } else {
          rmSync(metaDir, { recursive: true, force: true });
        }
        metadataRemoved = true;
      }
    }

    for (const consent of store.list<ProjectAutomationConsentRecord>(STORE_TABLES.project_automation_consents)) {
      if (consent.projectId === projectId) {
        store.remove(STORE_TABLES.project_automation_consents, consent.id);
      }
    }
    for (const idx of store.list(STORE_TABLES.project_file_index)) {
      if (idx.projectId === projectId) {
        store.remove(STORE_TABLES.project_file_index, idx.id);
      }
    }
    const now = nowFn();
    for (const sched of store.list<Item & { projectId?: string; deleted?: boolean; version?: number }>(
      STORE_TABLES.schedules,
    )) {
      if (sched.projectId === projectId && !sched.deleted) {
        store.put(STORE_TABLES.schedules, {
          ...sched,
          enabled: false,
          deleted: true,
          version: (sched.version ?? 0) + 1,
          updatedAt: now,
        });
        options.onScheduleChanged?.(sched.id);
      }
    }
    for (const watcher of store.list<Item & { projectId?: string }>(STORE_TABLES.workspace_watchers)) {
      if (watcher.projectId === projectId) {
        store.remove(STORE_TABLES.workspace_watchers, watcher.id);
        options.onWatcherChanged?.(watcher.id);
      }
    }
    projectWatcher.stopForProject(projectId);
    projectIndexer.removeProjectIndex(projectId);
    deleteProjectFileHistory(options.dataRoot, projectId);
    deleteOwnerFileHistory(store, 'project', projectId);
    removeProjectMemoryProposalsForProject(store, projectId);
    clearProjectReading(store, projectId);
    clearProjectReceipts(store, projectId);
    clearProjectSnippets(store, projectId);
    store.remove(STORE_TABLES.projects, projectId);
    notify();
    return { deleted: true, projectId, metadataRemoved };
  }

  function approveAutomation(
    input: Data,
  ): ProjectAutomationConsentRecord & { materializedId?: string; materializedKind?: 'schedule' | 'watcher' } {
    const projectId = text(input.projectId, 'projectId', 200);
    const principalId = assertProjectManagerDirectOrigin(input, projectId);
    const automationKey = text(input.automationKey ?? input.key, 'automationKey', 160);
    const expectedSha256 = text(input.sha256, 'sha256', 128);
    const project = get(projectId);

    const status = evaluateProjectAutomationsConsent(store, project);
    const match = status.items.find((item) => item.key === automationKey);
    if (!match) {
      throw new HostError('AUTOMATION_NOT_FOUND', { projectId, automationKey });
    }
    if (match.sha256 !== expectedSha256) {
      throw new HostError('AUTOMATION_HASH_MISMATCH', {
        expectedSha256,
        actualSha256: match.sha256,
        reason: 'The automation file changed on disk before approval; review the latest diff.',
      });
    }

    const now = nowFn();
    const materialized = materializeApprovedAutomation(project, match, now);
    const record: ProjectAutomationConsentRecord = {
      id: consentRecordId(projectId, automationKey),
      projectId,
      automationKey,
      approvedSha256: match.sha256,
      approvedAt: now,
      approvedByPrincipalId: principalId,
    };
    store.put<ProjectAutomationConsentRecord>(STORE_TABLES.project_automation_consents, record);
    notify();
    return {
      ...record,
      materializedId: materialized.id,
      materializedKind: materialized.kind,
    };
  }

  function listProjectChanges(projectId: string, limit = 50): TurnChangeSetSummary[] {
    return listProjectChangesInStore(store, get(projectId), limit);
  }

  function cleanupDeletedEntity(kind: ProjectEntityKind, entityId: string): void {
    cleanupDeletedProjectEntity(store, kind, entityId, nowFn());
  }

  function exportConfigBundle(projectId: string): ProjectConfigBundle {
    return exportProjectConfigBundleHelper(get(projectId), nowFn());
  }

  function importConfigBundle(input: Data): { imported: true; projectId: string; memoryCount: number } {
    return importProjectConfigBundleHelper({ input, getProject: get, assertOwnerDirectOrigin, nowMs: nowFn(), notify });
  }

  const handlers: Handlers = {
    'projects.list': (input) => ({
      projects: list(input.includeArchived === true).map((project) => {
        const manifest = readProjectManifest(project.rootPath);
        const automations = evaluateProjectAutomationsConsent(store, project);
        const dailyEnabled = isProjectDailyNoteEnabled(manifest.data?.dailyNote);
        const dailyPath = manifest.data?.dailyNote?.pathTemplate?.trim();
        return {
          ...project,
          ...(manifest.data?.secondaryLock || manifest.corruptError || manifest.readOnlyHigherVersion
            ? { secondaryLock: true }
            : {}),
          ...(manifest.data?.privacyIsolated ? { privacyIsolated: true } : {}),
          folderLabel: basename(project.rootPath),
          ...(manifest.data?.inboxDir ? { inboxDir: manifest.data.inboxDir } : {}),
          ...(dailyEnabled ? { dailyNoteEnabled: true } : {}),
          ...(dailyPath ? { dailyNotePathTemplate: dailyPath } : {}),
          manifestStatus: manifest.corruptError ? 'corrupt' : manifest.readOnlyHigherVersion ? 'higher_version' : 'ok',
          pendingConsentCount: automations.items.filter((i) => i.status === 'pending_consent').length,
        };
      }),
    }),
    'projects.get': (input) => {
      const project = get(text(input.projectId ?? input.id, 'projectId', 200));
      const manifest = readProjectManifest(project.rootPath);
      const automations = evaluateProjectAutomationsConsent(store, project);
      const obsidianConfig = readObsidianVaultConfig(project.rootPath);
      return {
        project: {
          ...project,
          ...(manifest.data?.secondaryLock || manifest.corruptError || manifest.readOnlyHigherVersion
            ? { secondaryLock: true }
            : {}),
          ...(manifest.data?.privacyIsolated ? { privacyIsolated: true } : {}),
        },
        folderLabel: basename(project.rootPath),
        resolvedInstructionsFile: resolveInstructionsFileName(project.rootPath, manifest.data),
        manifest: manifest.data,
        manifestSha256: manifest.sha256,
        ...(obsidianConfig.detected ? { obsidianConfig } : {}),
        ...(manifest.corruptError ? { manifestError: manifest.corruptError } : {}),
        ...(manifest.readOnlyHigherVersion ? { manifestReadOnlyHigherVersion: true } : {}),
        automations: automations.items,
        ...(automations.corruptError ? { automationsError: automations.corruptError } : {}),
      };
    },
    'projects.create': (input) => ({
      project: createProject(input),
    }),
    'projects.update': (input) => ({ project: updateProject(input) }),
    'projects.archive': (input) => {
      const projectId = text(input.projectId ?? input.id, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const current = get(projectId);
      const updated: ProjectRecord = {
        ...current,
        version: current.version + 1,
        archived: input.archived !== false,
        updatedAt: nowFn(),
      };
      store.put<ProjectRecord>(STORE_TABLES.projects, updated);
      notify();
      return { project: updated };
    },
    'projects.delete': (input) => deleteProject(input),
    'projects.linkEntity': (input) => ({ project: linkOrUnlinkEntity(input, 'link') }),
    'projects.unlinkEntity': (input) => ({ project: linkOrUnlinkEntity(input, 'unlink') }),
    'projects.automations.status': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const status = evaluateProjectAutomationsConsent(store, project);
      pauseUnapprovedMaterializedAutomations(project, status.items);
      return status;
    },
    'projects.automations.approve': (input) => ({ consent: approveAutomation(input) }),
    'projects.memory.list': (input) => ({
      files: listProjectMemoryFiles(get(text(input.projectId, 'projectId', 200)).rootPath),
    }),
    'projects.memory.get': (input) =>
      readProjectMemoryFile(
        get(text(input.projectId, 'projectId', 200)).rootPath,
        optionalText(input.fileName, 'fileName', 160),
      ),
    'projects.memory.put': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const project = get(projectId);
      const fileName = optionalText(input.fileName, 'fileName', 160);
      projectWatcher.markInternalWrite(project.id, `.tidehand/memory/${fileName ?? 'MEMORY.md'}`);
      const res = writeProjectMemoryFile(project, {
        fileName,
        content: typeof input.content === 'string' ? input.content : '',
        expectedSha256: optionalText(input.expectedSha256, 'expectedSha256', 128),
        auth: { isOwnerUiEdit: true },
        nowMs: nowFn(),
      });
      notify();
      return res;
    },
    'projects.memory.delete': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      assertProjectManagerDirectOrigin(input, projectId);
      const project = get(projectId);
      const fileName = text(input.fileName, 'fileName', 160);
      projectWatcher.markInternalWrite(project.id, `.tidehand/memory/${fileName}`);
      const res = deleteProjectMemoryFile(project, fileName, { isOwnerUiEdit: true });
      notify();
      return res;
    },
    ...createProjectMemoryProposalHandlers({
      store,
      getProject: get,
      assertOwnerDirectOrigin,
      assertProjectManagerDirectOrigin,
      resolveCallerAccess,
      nowFn,
      markInternalWrite: (projectId, relPath) => projectWatcher.markInternalWrite(projectId, relPath),
      registerRejectUndo: options.registerProjectProposalRejectUndo,
      notify,
    }),
    'projects.conversations.list': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const relPath = optionalText(input.relPath, 'relPath', 400);
      if (
        relPath &&
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, relPath, access.excludedSubdirs)
      ) {
        return { conversations: [] };
      }
      const conversations = listProjectConversations(store, project, {
        entityId: optionalText(input.entityId, 'entityId', 200),
        query: optionalText(input.query, 'query', 200),
        relPath,
        limit: typeof input.limit === 'number' ? input.limit : undefined,
        includeArchived: input.includeArchived === true,
        callerPrincipalId: resolveCallerPrincipalId(input),
        excludedSubdirs: access.excludedSubdirs,
        isTitleNaming: options.isTitleNaming,
      });
      return { conversations };
    },
    'projects.conversations.forFile': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 400);
      const access = resolveCallerAccess(input, project.id);
      if (
        access.excludedSubdirs.length > 0 &&
        isPathInExcludedSubdir(project.rootPath, relPath, access.excludedSubdirs)
      ) {
        return { conversations: [] };
      }
      const conversations = listProjectConversations(store, project, {
        relPath,
        callerPrincipalId: resolveCallerPrincipalId(input),
        excludedSubdirs: access.excludedSubdirs,
        isTitleNaming: options.isTitleNaming,
      });
      return { conversations };
    },
    'projects.conversations.evaluateRollover': (input) =>
      evaluateProjectConversationRollover({
        lastMessageAtMs: typeof input.lastMessageAtMs === 'number' ? input.lastMessageAtMs : undefined,
        nowMs: typeof input.nowMs === 'number' ? input.nowMs : nowFn(),
        turnCount: typeof input.turnCount === 'number' ? input.turnCount : 0,
        usedTokens: typeof input.usedTokens === 'number' ? input.usedTokens : undefined,
        windowTokens: typeof input.windowTokens === 'number' ? input.windowTokens : undefined,
      }),
    'projects.conversations.evaluateNudge': (input) =>
      evaluateProjectCrossTopicNudge({
        sessionReferencedRelPaths: Array.isArray(input.sessionReferencedRelPaths)
          ? input.sessionReferencedRelPaths.filter((p): p is string => typeof p === 'string')
          : [],
        turnCount: typeof input.turnCount === 'number' ? input.turnCount : 0,
        openedFileRelPath: text(input.openedFileRelPath, 'openedFileRelPath', 400),
      }),
    ...createProjectChangesHandlers({
      store,
      getProject: get,
      resolveCallerAccess,
      turnChanges: options.turnChanges,
      markInternalWrite: (projectId, relPath) => projectWatcher.markInternalWrite(projectId, relPath),
      notify,
    }),
    ...createProjectFileHandlers({
      store,
      dataRoot: options.dataRoot,
      getProject: get,
      resolveCallerAccess,
      assertOwnerDirectOrigin,
      assertProjectManagerDirectOrigin,
      nowFn,
      notify,
      trashItem: options.trashItem,
      projectWatcher,
      projectIndexer,
    }),
    'projects.schedules.list': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const consent = evaluateProjectAutomationsConsent(store, project);
      pauseUnapprovedMaterializedAutomations(project, consent.items);
      return listProjectSchedules(store, project, { nowMs: nowFn() });
    },
    ...createProjectReadingHandlers(store, aclStore, get, nowFn),
    ...createProjectSnippetHandlers(store, aclStore, get, nowFn),
    ...createProjectV10Handlers({
      store,
      aclStore,
      dataRoot: options.dataRoot,
      getProject: get,
      markInternalWrite: (id, rel) => projectWatcher.markInternalWrite(id, rel),
      scheduleDelta: (p, rels, full) => projectIndexer.scheduleDelta(p, rels, full),
      now: nowFn,
    }),
    ...createProjectSearchAndMediaHandlers({
      store,
      dataRoot: options.dataRoot,
      getProject: get,
      resolveCallerAccess,
      indexer: projectIndexer,
      markInternalWrite: (projectId, relPath) => projectWatcher.markInternalWrite(projectId, relPath),
      getModels: options.getModels,
      getSecrets: options.getSecrets,
      localAudioRunner: options.localAudioRunner,
      cloudAudioTranscriber: options.cloudAudioTranscriber,
      pdfPageRenderer: options.pdfPageRenderer,
      onProjectFsChanged: options.onProjectFsChanged,
      nowFn,
      notify,
    }),
    'projects.templates.list': (input) => {
      const category = optionalText(input?.category, 'category', 32);
      return {
        templates: listProjectTemplates(
          category
            ? {
                category: category as Parameters<typeof listProjectTemplates>[0] extends infer O
                  ? O extends { category?: infer C }
                    ? C
                    : never
                  : never,
              }
            : undefined,
        ),
      };
    },
    'projects.templates.apply': (input) => {
      assertOwnerDirectOrigin(input);
      const projectId = text(input.projectId, 'projectId', 200);
      const templateId = text(input.templateId, 'templateId', 64);
      const focusMode = optionalText(input.focusMode, 'focusMode', 64);
      const pack = DEFAULT_SCENARIO_PACK_REGISTRY.get(templateId);
      if (!pack || pack.id === 'blank') {
        throw new HostError('INVALID_FIELD', { field: 'templateId', reason: `Unknown scenario pack "${templateId}".` });
      }
      const project = get(projectId);
      const result = scaffoldProjectTemplate({
        rootPath: project.rootPath,
        templateId: pack.id,
        focusMode,
        projectName: project.name,
        icon: project.icon ?? pack.icon,
        color: project.color ?? pack.color,
      });
      const now = nowFn();
      const locale = resolveEffectiveLocale(input);
      const materializedFlows = materializeScenarioPackFlows({
        store,
        project,
        pack,
        focusMode: result.focusMode ?? focusMode,
        locale,
        nowMs: now,
      });
      const nextTemplateId = !project.templateId || project.templateId === 'blank' ? pack.id : project.templateId;
      const nextTemplateVersion =
        !project.templateId || project.templateId === 'blank'
          ? pack.version
          : (project.templateVersion ?? pack.version);
      const updated: ProjectRecord = {
        ...project,
        version: project.version + 1,
        templateId: nextTemplateId,
        templateVersion: nextTemplateVersion,
        flowIds: materializedFlows.boundFlowIds,
        updatedAt: now,
      };
      store.put<ProjectRecord>(STORE_TABLES.projects, updated);
      invalidateProjectIndexCache(updated.id);
      const changedRelPaths = [...result.createdFiles, ...result.createdDirs].filter(
        (p) => !p.startsWith('.tidehand/'),
      );
      projectIndexer.scheduleDelta(updated, changedRelPaths, true);
      notify();
      return {
        project: updated,
        appliedPackId: pack.id,
        createdDirs: result.createdDirs,
        createdFiles: result.createdFiles,
        createdFlowIds: materializedFlows.createdFlowIds,
        mergedManifest: Boolean(result.mergedManifest),
      };
    },
    'projects.templates.exportPack': (input) => {
      assertOwnerDirectOrigin(input);
      const projectId = text(input.projectId, 'projectId', 200);
      const project = get(projectId);
      const includeInstructions = input.includeInstructions !== false;
      const includeAutomations = input.includeAutomations !== false;
      return {
        bundle: exportSanitizedScenarioPack(project, {
          includeInstructions,
          includeAutomations,
          store,
          nowMs: nowFn(),
        }),
      };
    },
    'projects.templates.importPack': (input) => {
      assertOwnerDirectOrigin(input);
      const pack = validateScenarioPackImportBundle(input.bundle ?? input.pack ?? input);
      const now = nowFn();
      const existing = store.get<InstalledScenarioPackRecord>(STORE_TABLES.installed_scenario_packs, pack.id);
      const record: InstalledScenarioPackRecord = {
        id: pack.id,
        pack,
        importedAt: existing?.importedAt ?? now,
        updatedAt: now,
      };
      store.put<InstalledScenarioPackRecord>(STORE_TABLES.installed_scenario_packs, record);
      DEFAULT_SCENARIO_PACK_REGISTRY.register(pack);
      notify();
      return { pack: DEFAULT_SCENARIO_PACK_REGISTRY.list().find((item) => item.id === pack.id) };
    },
    'projects.templates.deletePack': (input) => {
      assertOwnerDirectOrigin(input);
      const packId = text(input.templateId ?? input.id, 'templateId', 64);
      const existing = store.get<InstalledScenarioPackRecord>(STORE_TABLES.installed_scenario_packs, packId);
      if (!existing) return { deleted: false };
      store.remove(STORE_TABLES.installed_scenario_packs, packId);
      DEFAULT_SCENARIO_PACK_REGISTRY.unregister(packId);
      notify();
      return { deleted: true, id: packId };
    },
    'projects.config.exportBundle': (input) => {
      assertOwnerDirectOrigin(input);
      return { bundle: exportConfigBundle(text(input.projectId, 'projectId', 200)) };
    },
    'projects.config.importBundle': (input) => importConfigBundle(input),
    ...createProjectRemoteAdminHandlers({
      store,
      aclStore:
        'listPrincipals' in aclStore && 'savePrincipal' in aclStore
          ? (aclStore as RemoteAclStore)
          : createRemoteAclStore(store),
      dataRoot: options.dataRoot,
      homeDirOverride: options.homeDirOverride,
      getProject: get,
      assertOwnerDirectOrigin,
      onAclChanged: options.onAclChanged,
      notify,
    }),
  };

  return {
    list,
    get,
    createProject,
    updateProject,
    linkOrUnlinkEntity,
    deleteProject,
    approveAutomation,
    listProjectChanges,
    cleanupDeletedEntity,
    indexer: projectIndexer,
    closeWatchers: () => {
      projectWatcher.closeAll();
      projectIndexer.close();
    },
    releaseWatcherOwner: (ownerKey: string) => projectWatcher.releaseOwner(ownerKey),
    markInternalWrite: (projectId: string, relPath: string) => projectWatcher.markInternalWrite(projectId, relPath),
    recordExternalEdit: (projectId: string, relPath: string, ts?: number) =>
      projectWatcher.recordExternalEdit(projectId, relPath, ts),
    getRecentExternalEditsSince: (projectId: string, sinceMs: number) =>
      projectWatcher.getRecentExternalEditsSince(projectId, sinceMs),
    restoreRejectedProposal: (proposalId: string) => restoreRejectedProjectMemoryProposal(store, proposalId),
    recordSessionFileReference: (kind: 'bot' | 'group', sessionId: string, relPath: string, projectId?: string) =>
      recordSessionFileReference(store, kind, sessionId, relPath, projectId),
    resolvePromptContext: (params: Parameters<typeof resolveProjectPromptContext>[1]) =>
      resolveProjectPromptContext(store, params),
    decorate: (
      run: Parameters<typeof decorateProjectRun>[1],
      prepared: Parameters<typeof decorateProjectRun>[2],
      opts?: Parameters<typeof decorateProjectRun>[3],
    ) => decorateProjectRun(store, run, prepared, { aclStore, ...opts }),
    notifyRunSettled: (run: Run, prepared?: PreparedRun) =>
      notifyProjectRunSettled({
        store,
        run,
        prepared,
        invalidateIndexCache: invalidateProjectIndexCache,
        scheduleFullIndex: (project) => projectIndexer.scheduleFullIndex(project),
        onProjectFsChanged: options.onProjectFsChanged,
      }),
    resolveFilePath: (projectId: string, relPath: string, allowEmpty = false) => {
      const project = get(projectId);
      return resolveSafeProjectPath(project.rootPath, relPath, { allowEmpty, mustExist: true });
    },
    searchForMcp: (params: {
      projectId: string;
      query: string;
      kinds?: string[];
      limit: number;
      excludedSubdirs?: string[];
    }) => searchProjectForMcp(store, projectIndexer, params),
    handlers,
  };
}
