import { randomUUID } from 'node:crypto';
import { HostError, type Data, type Store } from '../../../shared/host';
import type { ProjectReclaimSummary, ProjectRecord } from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { detectProjectSyncEnvironment } from '../../policy/project-scope';
import { optionalText, text } from '../common';
import {
  finalizeReclaimedPdfAnnotations,
  normalizeProjectRootCompare,
  reclaimRemovedProjectSessionsInTx,
} from './directory-inspection';
import { ProjectInitialization } from './initialization';
import { patchProjectManifestForUpdate, readProjectManifest } from './manifest';
import { materializeScenarioPackFlows } from './scenario-packs';
import { DEFAULT_SCENARIO_PACK_REGISTRY, scaffoldProjectTemplate } from './templates';

const MAX_PROJECTS = 100;
const MAX_PROJECT_NAME_CHARS = 60;

export interface ExecuteCreateOrImportDeps {
  store: Store;
  dataRoot?: string;
  now: () => number;
  list: (includeArchived?: boolean) => ProjectRecord[];
  validateProjectDir: (rawPath: string, field: string) => string;
  sanitizeExtraReadPaths: (raw: unknown, rootPath: string) => string[];
  resolveEffectiveLocale: (input: Data) => string;
  assertOwnerDirectOrigin: (input: Data) => string;
  createDedicatedBot?: (spec: Data) => string;
  notify: () => void;
}

/**
 * Executes `projects.create` for both fresh project creation and smart existing-directory import
 * (with optional transactional reclaim of orphaned conversations and post-commit PDF annotation migration).
 */
export function executeCreateOrImportProject(
  deps: ExecuteCreateOrImportDeps,
  input: Data,
): { project: ProjectRecord; reclaimed?: ProjectReclaimSummary } {
  const { store } = deps;
  deps.assertOwnerDirectOrigin(input);

  const name = text(input.name, 'name', MAX_PROJECT_NAME_CHARS).replace(/\s+/g, ' ').trim();
  const rootPath = deps.validateProjectDir(text(input.rootPath, 'rootPath', 4096), 'rootPath');

  const creationId = optionalText(input.creationId, 'creationId', 128);
  if (creationId) {
    const existing = deps.list(true).find((p) => p.creationId === creationId);
    if (existing) {
      if (existing.rootPath !== rootPath || existing.name !== name)
        throw new HostError('INVALID_FIELD', { field: 'creationId' });
      return { project: existing };
    }
  }
  if (deps.list(false).length >= MAX_PROJECTS)
    throw new HostError('LIMIT_EXCEEDED', { resource: 'projects', limit: MAX_PROJECTS });

  const normRoot = normalizeProjectRootCompare(rootPath);
  const duplicate = deps.list(false).find((row) => normalizeProjectRootCompare(row.rootPath) === normRoot);
  if (duplicate) {
    throw new HostError('PROJECT_ROOT_ALREADY_BOUND', {
      existingProjectId: duplicate.id,
      existingProjectName: duplicate.name,
      rootPath,
    });
  }
  const archivedDuplicate = deps
    .list(true)
    .find((row) => row.archived && normalizeProjectRootCompare(row.rootPath) === normRoot);
  if (archivedDuplicate) {
    throw new HostError('PROJECT_ROOT_ARCHIVED', {
      existingProjectId: archivedDuplicate.id,
      existingProjectName: archivedDuplicate.name,
      rootPath,
    });
  }

  const dedicated = input.dedicatedBot;
  const existingLead = dedicated === undefined ? text(input.leadBotId, 'leadBotId', 200) : undefined;
  if (
    !existingLead &&
    (!deps.createDedicatedBot || !dedicated || typeof dedicated !== 'object' || Array.isArray(dedicated))
  ) {
    throw new HostError('INVALID_FIELD', { field: 'dedicatedBot' });
  }
  if (existingLead && !store.get(STORE_TABLES.bots, existingLead)) {
    throw new HostError('BOT_NOT_FOUND', { botId: existingLead });
  }

  const extraReadPaths = deps.sanitizeExtraReadPaths(input.extraReadPaths, rootPath);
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
  const rawMode = optionalText(input.mode, 'mode', 16);
  const isImportMode = rawMode === 'import';
  const reclaimHistory = input.reclaimHistory === true;
  const preExistingManifest = readProjectManifest(rootPath);
  const rawTemplateId = isImportMode ? undefined : optionalText(input.templateId, 'templateId', 64);
  const templateId = rawTemplateId && rawTemplateId !== 'blank' ? rawTemplateId : undefined;
  const focusMode = isImportMode ? undefined : optionalText(input.focusMode, 'focusMode', 64);
  const now = deps.now();
  const syncEnvFlags = detectProjectSyncEnvironment(rootPath);

  const immutableDirs = Array.isArray(input.immutableDirs)
    ? input.immutableDirs.filter((d): d is string => typeof d === 'string')
    : undefined;
  const explicitPrivacyIsolated = typeof input.privacyIsolated === 'boolean' ? input.privacyIsolated : undefined;
  const explicitSecondaryLock = typeof input.secondaryLock === 'boolean' ? input.secondaryLock : undefined;
  const initialization = new ProjectInitialization(rootPath);
  let created: ProjectRecord;
  let reclaimTx:
    | {
        conversations: number;
        reclaimedBotIds: string[];
        reclaimedGroupChatIds: string[];
        consumedOldProjectIds: string[];
      }
    | undefined;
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
      const locale = deps.resolveEffectiveLocale(input);
      const materializedFlows = materializeScenarioPackFlows({
        store,
        project: { id: projectId, rootPath, flowIds },
        pack: selectedPack,
        focusMode: scaffolded.focusMode ?? focusMode,
        locale,
        nowMs: now,
      });
      const postManifest = readProjectManifest(rootPath);
      const secondaryLock =
        explicitSecondaryLock !== undefined ? explicitSecondaryLock : postManifest.data?.secondaryLock === true;

      const spec = dedicated as Data;
      const leadBotId =
        existingLead ??
        deps.createDedicatedBot!({
          name: spec.name,
          role: spec.role,
          avatar: spec.avatar,
          permissionPolicy: 'workspace_auto',
          allowShell: spec.allowShell !== false,
          allowWebSearch: spec.allowWebSearch === true,
        });

      if (reclaimHistory) {
        reclaimTx = reclaimRemovedProjectSessionsInTx({
          store,
          rootPath,
          newProjectId: projectId,
          privacyIsolated,
          nowMs: now,
        });
      }

      const memberBotIds = [
        ...new Set(
          [
            leadBotId,
            ...(Array.isArray(input.memberBotIds) ? input.memberBotIds : []),
            ...(reclaimTx?.reclaimedBotIds ?? []),
          ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        ),
      ];
      const mergedGroupChatIds = [...new Set([...groupChatIds, ...(reclaimTx?.reclaimedGroupChatIds ?? [])])];
      const effectiveTemplateId =
        templateId ??
        (preExistingManifest.data?.templateId && preExistingManifest.data.templateId !== 'blank'
          ? preExistingManifest.data.templateId
          : undefined);
      const effectiveTemplateVersion = templateId
        ? (scaffolded.templateVersion ?? 1)
        : effectiveTemplateId
          ? (preExistingManifest.data?.templateVersion ?? 1)
          : undefined;
      const record: ProjectRecord = {
        id: projectId,
        ...(creationId ? { creationId } : {}),
        version: 1,
        name,
        ...(icon ? { icon } : preExistingManifest.data?.icon ? { icon: preExistingManifest.data.icon } : {}),
        ...(color ? { color } : preExistingManifest.data?.color ? { color: preExistingManifest.data.color } : {}),
        rootPath,
        extraReadPaths,
        syncEnvFlags,
        ...(effectiveTemplateId ? { templateId: effectiveTemplateId, templateVersion: effectiveTemplateVersion } : {}),
        leadBotId,
        memberBotIds,
        groupChatIds: mergedGroupChatIds,
        flowIds: materializedFlows.boundFlowIds,
        ...(privacyIsolated ? { privacyIsolated: true } : {}),
        ...(secondaryLock ? { secondaryLock: true } : {}),
        archived: false,
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
      };

      store.put<ProjectRecord>(STORE_TABLES.projects, record);

      // Perform manifest sync as the final step inside the transaction so failed BOT/DB steps
      // never leave an already-existing `.tidehand/project.json` mutated on disk.
      if (
        preExistingManifest.exists &&
        !preExistingManifest.corruptError &&
        !preExistingManifest.readOnlyHigherVersion &&
        (isImportMode || !templateId)
      ) {
        patchProjectManifestForUpdate({
          rootPath,
          patch: {
            name,
            ...(icon !== undefined ? { icon } : {}),
            ...(color !== undefined ? { color } : {}),
          },
          nextName: name,
          nextIcon: icon ?? preExistingManifest.data?.icon,
          nextColor: color ?? preExistingManifest.data?.color,
          hasPrivacyPatch: explicitPrivacyIsolated !== undefined,
          nextPrivacyIsolated: privacyIsolated,
          hasSecondaryLockPatch: explicitSecondaryLock !== undefined,
          nextSecondaryLock: secondaryLock,
          hasInboxDirPatch: false,
        });
      } else if (input.secondaryLock === true) {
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

      return record;
    });
  } catch (error) {
    const retained = initialization.rollback();
    if (retained.length) throw new HostError('PROJECT_INITIALIZATION_INCOMPLETE', { retained });
    throw error;
  }

  let reclaimed: ProjectReclaimSummary | undefined;
  if (reclaimTx && reclaimTx.consumedOldProjectIds.length > 0) {
    const pdfAnnotationFiles = finalizeReclaimedPdfAnnotations(
      deps.dataRoot,
      reclaimTx.consumedOldProjectIds,
      created.id,
      now,
    );
    reclaimed = {
      conversations: reclaimTx.conversations,
      pdfAnnotationFiles,
    };
    if (reclaimTx.conversations > 0) {
      store.emitScopeChange?.(STORE_TABLES.bot_sessions, false);
      store.emitScopeChange?.(STORE_TABLES.group_sessions, false);
    }
  }
  deps.notify();
  return { project: created, ...(reclaimed ? { reclaimed } : {}) };
}
