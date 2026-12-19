import { randomUUID } from 'node:crypto';
import { existsSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type Store,
  type TurnChangeSetSummary,
} from '../../../shared/host';
import {
  MAX_PROJECT_EXTRA_READ_PATHS,
  type ProjectAutomationConsentRecord,
  type ProjectAutomationScheduleSpec,
  type ProjectAutomationStatusItem,
  type ProjectAutomationWatcherSpec,
  type ProjectConfigBundle,
  type ProjectEntityKind,
  type ProjectFileFilterKind,
  type ProjectFileSortMode,
  type ProjectManifestV1,
  type ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import {
  classifyProjectFileCapability,
  collapseGitWorktreeRoot,
  detectProjectSyncEnvironment,
  normalizeProjectRelPath,
  readProjectImmutableDirsSync,
} from '../../policy/project-scope';
import {
  createRemoteAclStore,
  getProjectGrantMode,
  isProjectCollaborator,
  OWNER_PRINCIPAL_ID,
  type RemoteAclStore,
} from '../../remote/acl';
import { nextPoint, parseCron } from '../../schedules/calendar';
import { optionalText, text, version } from '../common';
import { assertSafeDirectoryRootSync } from '../workspace/path-policy';
import { decorateProjectRun, resolveProjectPromptContext } from './decorate';
import {
  createProjectEntry,
  listProjectDir,
  readProjectFile,
  renameProjectEntry,
  resolveSafeProjectPath,
  togglePinnedProjectFile,
  trashProjectEntry,
  writeProjectFile,
} from './files';
import {
  evaluateProjectConversationRollover,
  evaluateProjectCrossTopicNudge,
  listProjectConversations,
  recordSessionFileReference,
} from './lifecycle';
import { listProjectSchedules } from './schedules';
import { listProjectTemplates, scaffoldProjectTemplate } from './templates';
import {
  buildProjectConfigBundle,
  consentRecordId,
  evaluateProjectAutomationsConsent,
  projectMetadataDirPath,
  readProjectManifest,
  sha256Utf8,
  writeFileAtomicChecked,
  writeProjectAutomations,
  writeProjectManifest,
} from './manifest';
import {
  deleteProjectMemoryFile,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  writeProjectMemoryFile,
  type ProjectMemoryWriteAuth,
} from './memory';

export { collapseGitWorktreeRoot } from '../../policy/project-scope';
export { decorateProjectRun, resolveProjectPromptContext, type ProjectPromptContext } from './decorate';

export {
  evaluateProjectConversationRollover,
  evaluateProjectCrossTopicNudge,
  listProjectConversations,
  recordSessionFileReference,
} from './lifecycle';
export {
  buildProjectConfigBundle,
  evaluateProjectAutomationsConsent,
  mergeLayeredInstructions,
  readProjectAutomations,
  readProjectManifest,
  resolveInstructionsFileName,
  writeProjectAutomations,
  writeProjectManifest,
} from './manifest';
export {
  assertProjectMemoryWritable,
  deleteProjectMemoryFile,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  renderProjectMemoryPromptBlock,
  writeProjectMemoryFile,
} from './memory';

const MAX_PROJECTS = 100;
const MAX_PROJECT_NAME_CHARS = 60;

export interface CreateProjectsDomainOptions {
  dataRoot?: string;
  aclStore?: Pick<RemoteAclStore, 'resolvePolicy'>;
  now?: () => number;
  trashItem?: (targetPath: string) => Promise<void>;
  onChanged?: () => void;
  onScheduleChanged?: (scheduleId: string) => void;
  onWatcherChanged?: (watcherId: string) => void;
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

  function notify() {
    options.onChanged?.();
  }

  function resolveCallerAccess(
    input: Data,
    projectId: string,
  ): {
    isRemote: boolean;
    principalId: string;
    isOwner: boolean;
    canWrite: boolean;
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
    let canWrite: boolean;
    if (isRemote) {
      if (isOwner) {
        canWrite = input.canWrite !== false;
      } else {
        const policy = aclStore.resolvePolicy(principalId);
        const mode = getProjectGrantMode(policy, projectId);
        canWrite = isProjectCollaborator(mode);
      }
    } else {
      canWrite = input.canWrite !== false;
    }
    return { isRemote, principalId, isOwner, canWrite };
  }

  function pauseUnapprovedMaterializedAutomations(
    project: ProjectRecord,
    items: readonly ProjectAutomationStatusItem[],
  ): void {
    // Fail-closed whitelist: ANY materialized schedule or watcher for this project whose
    // `automationKey` is no longer in the currently-approved set (drifted, removed, or corrupt manifest)
    // is paused immediately.
    const approvedScheduleKeys = new Set(
      items.filter((i) => i.kind === 'schedule' && i.status === 'approved').map((i) => i.key),
    );
    const approvedWatcherKeys = new Set(
      items.filter((i) => i.kind === 'watcher' && i.status === 'approved').map((i) => i.key),
    );
    const now = nowFn();
    for (const row of store.list<
      Item & {
        projectId?: string;
        automationKey?: string;
        enabled?: boolean;
        deleted?: boolean;
        version?: number;
      }
    >(STORE_TABLES.schedules)) {
      if (row.deleted || !row.enabled) continue;
      if (row.projectId === project.id && row.automationKey && !approvedScheduleKeys.has(row.automationKey)) {
        store.put(STORE_TABLES.schedules, {
          ...row,
          enabled: false,
          autoPausedReason: 'AUTOMATION_CONSENT_REQUIRED',
          version: (row.version ?? 0) + 1,
          updatedAt: now,
        });
        options.onScheduleChanged?.(row.id);
      }
    }
    for (const row of store.list<
      Item & {
        projectId?: string;
        automationKey?: string;
        enabled?: boolean;
        version?: number;
      }
    >(STORE_TABLES.workspace_watchers)) {
      if (!row.enabled) continue;
      if (row.projectId === project.id && row.automationKey && !approvedWatcherKeys.has(row.automationKey)) {
        store.put(STORE_TABLES.workspace_watchers, {
          ...row,
          enabled: false,
          pausedReason: 'AUTOMATION_CONSENT_REQUIRED',
          version: (row.version ?? 0) + 1,
          updatedAt: now,
        });
        options.onWatcherChanged?.(row.id);
      }
    }
  }

  function materializeApprovedAutomation(
    project: ProjectRecord,
    match: ProjectAutomationStatusItem,
    now: number,
  ): { id: string; kind: 'schedule' | 'watcher' } {
    if (match.kind === 'schedule') {
      const spec = match.spec as ProjectAutomationScheduleSpec;
      const cronExpr = typeof spec.cron === 'string' ? spec.cron.trim() : '';
      parseCron(cronExpr);

      let mode: 'bot' | 'flow' = 'bot';
      let targetId = project.leadBotId;
      if (spec.target === 'flow') {
        const flowIds = project.flowIds ?? [];
        const matchedFlow = spec.targetKey
          ? flowIds.find((fid) => {
              if (fid === spec.targetKey) return true;
              const f = store.get<Item & { name?: string }>(STORE_TABLES.flows, fid);
              return f?.name === spec.targetKey;
            })
          : flowIds[0];
        if (!matchedFlow) {
          throw new HostError('SCHEDULE_TARGET_UNAVAILABLE', {
            projectId: project.id,
            automationKey: match.key,
            targetKey: spec.targetKey,
          });
        }
        mode = 'flow';
        targetId = matchedFlow;
      }

      const existing = store
        .list<
          Item & {
            projectId?: string;
            automationKey?: string;
            version?: number;
            createdAt?: number;
            instruction?: string;
            deleted?: boolean;
          }
        >(STORE_TABLES.schedules)
        .find((row) => row.projectId === project.id && row.automationKey === match.key && !row.deleted);
      const scheduleId = existing?.id ?? `prj_sched_${sha256Utf8(`${project.id}:${match.key}`).slice(0, 16)}`;
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
      const timing = { frequency: 'cron' as const, time: '00:00', timeZone, cronExpr };
      const point = nextPoint(timing, now);
      const instruction =
        typeof spec.instruction === 'string' && spec.instruction.trim()
          ? spec.instruction.trim()
          : existing?.instruction || (mode === 'bot' ? spec.name || match.key : undefined);

      store.put(STORE_TABLES.schedules, {
        ...(existing ?? {}),
        id: scheduleId,
        version: (existing?.version ?? 0) + 1,
        owner: { kind: mode, id: targetId },
        name: spec.name || match.key,
        mode,
        targetId,
        ...(instruction ? { instruction } : {}),
        frequency: 'cron',
        time: '00:00',
        timeZone,
        cronExpr,
        silentByDefault: spec.silentByDefault === true,
        enabled: true,
        deleted: false,
        autoPausedReason: undefined,
        ...(point ? { point, nextAt: point.at } : {}),
        projectId: project.id,
        automationKey: match.key,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      options.onScheduleChanged?.(scheduleId);
      return { id: scheduleId, kind: 'schedule' };
    }

    const spec = match.spec as ProjectAutomationWatcherSpec;
    const cleanRel = normalizeProjectRelPath(spec.relativePath || '.') || '.';
    if (cleanRel.includes('..')) {
      throw new HostError('INVALID_FIELD', { field: 'relativePath' });
    }
    const cooldownSeconds =
      typeof spec.cooldownSeconds === 'number' && Number.isFinite(spec.cooldownSeconds)
        ? Math.max(15, Math.min(86_400, Math.floor(spec.cooldownSeconds)))
        : 300;
    const existing = store
      .list<
        Item & {
          projectId?: string;
          automationKey?: string;
          version?: number;
          createdAt?: number;
          maxRuns?: number;
          runCount?: number;
        }
      >(STORE_TABLES.workspace_watchers)
      .find((row) => row.projectId === project.id && row.automationKey === match.key);
    const watcherId = existing?.id ?? `prj_watch_${sha256Utf8(`${project.id}:${match.key}`).slice(0, 16)}`;

    store.put(STORE_TABLES.workspace_watchers, {
      ...(existing ?? {}),
      id: watcherId,
      version: (existing?.version ?? 0) + 1,
      botId: project.leadBotId,
      name: spec.name || match.key,
      enabled: true,
      pausedReason: undefined,
      kind: spec.kind === 'file_added' || spec.kind === 'git_change' ? spec.kind : 'file_changed',
      relativePath: cleanRel,
      ...(spec.glob ? { glob: spec.glob } : {}),
      instruction: spec.instruction || spec.name || match.key,
      silentByDefault: spec.silentByDefault !== false,
      cooldownSeconds,
      maxRuns: existing?.maxRuns ?? 100,
      runCount: existing?.runCount ?? 0,
      projectId: project.id,
      automationKey: match.key,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });
    options.onWatcherChanged?.(watcherId);
    return { id: watcherId, kind: 'watcher' };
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

  function validateProjectDir(rawPath: string, field: string): string {
    const safeReal = assertSafeDirectoryRootSync(rawPath, {
      dataRoot: options.dataRoot,
      rejectRootAndHomeDirs: true,
      field,
    });
    const collapsed = collapseGitWorktreeRoot(safeReal);
    if (collapsed !== safeReal) {
      return assertSafeDirectoryRootSync(collapsed, {
        dataRoot: options.dataRoot,
        rejectRootAndHomeDirs: true,
        field,
      });
    }
    return collapsed;
  }

  function sanitizeExtraReadPaths(raw: unknown, rootPath: string): string[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>([rootPath]);
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) continue;
      const safe = assertSafeDirectoryRootSync(item, {
        dataRoot: options.dataRoot,
        rejectRootAndHomeDirs: true,
        field: 'extraReadPaths',
      });
      if (seen.has(safe)) continue;
      seen.add(safe);
      out.push(safe);
      if (out.length >= MAX_PROJECT_EXTRA_READ_PATHS) break;
    }
    return out;
  }

  function createProject(input: Data): ProjectRecord {
    assertOwnerDirectOrigin(input);
    if (list(false).length >= MAX_PROJECTS) {
      throw new HostError('LIMIT_EXCEEDED', { resource: 'projects', limit: MAX_PROJECTS });
    }
    const name = text(input.name, 'name', MAX_PROJECT_NAME_CHARS).replace(/\s+/g, ' ').trim();
    const rootPath = validateProjectDir(text(input.rootPath, 'rootPath', 4096), 'rootPath');

    const duplicate = list(false).find((row) => row.rootPath === rootPath);
    if (duplicate) {
      throw new HostError('PROJECT_ROOT_ALREADY_BOUND', {
        existingProjectId: duplicate.id,
        existingProjectName: duplicate.name,
        rootPath,
      });
    }

    const leadBotId = text(input.leadBotId, 'leadBotId', 200);
    if (!store.get(STORE_TABLES.bots, leadBotId)) {
      throw new HostError('BOT_NOT_FOUND', { botId: leadBotId });
    }

    const extraReadPaths = sanitizeExtraReadPaths(input.extraReadPaths, rootPath);
    const memberBotIds = [
      ...new Set(
        [leadBotId, ...(Array.isArray(input.memberBotIds) ? input.memberBotIds : [])].filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      ),
    ];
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
    const templateId = optionalText(input.templateId, 'templateId', 64);
    const now = nowFn();
    const syncEnvFlags = detectProjectSyncEnvironment(rootPath);

    // Non-destructive initialization: preserves all pre-existing user files and manifests,
    // scaffolding only missing template folders/files when a starter template is chosen.
    const immutableDirs = Array.isArray(input.immutableDirs)
      ? input.immutableDirs.filter((d): d is string => typeof d === 'string')
      : undefined;
    const scaffolded = scaffoldProjectTemplate({
      rootPath,
      templateId,
      projectName: name,
      icon,
      color,
      immutableDirs,
    });

    const record: ProjectRecord = {
      id: `prj_${randomUUID()}`,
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
      flowIds,
      archived: false,
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
    };

    store.put<ProjectRecord>(STORE_TABLES.projects, record);
    notify();
    return record;
  }

  function updateProject(input: Data): ProjectRecord {
    assertOwnerDirectOrigin(input);
    const projectId = text(input.projectId ?? input.id, 'projectId', 200);
    const current = get(projectId);
    if (input.expectedVersion !== undefined) {
      version(current, input.expectedVersion);
    }

    const patch = (input.patch && typeof input.patch === 'object' ? input.patch : input) as Data;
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

    const nextMemberBots = [...new Set([nextLeadBotId, ...current.memberBotIds])];

    if (
      patch.immutableDirs !== undefined ||
      patch.pinnedFiles !== undefined ||
      patch.actions !== undefined ||
      patch.name !== undefined
    ) {
      const loaded = readProjectManifest(current.rootPath);
      if (!loaded.corruptError && !loaded.readOnlyHigherVersion) {
        const nextManifest: Partial<ProjectManifestV1> = {
          ...(loaded.data ?? {}),
          name: nextName,
          ...(Array.isArray(patch.immutableDirs)
            ? { immutableDirs: patch.immutableDirs.filter((d): d is string => typeof d === 'string') }
            : {}),
          ...(Array.isArray(patch.pinnedFiles)
            ? { pinnedFiles: patch.pinnedFiles.filter((f): f is string => typeof f === 'string') }
            : {}),
          ...(Array.isArray(patch.actions) ? { actions: patch.actions as ProjectManifestV1['actions'] } : {}),
        };
        writeProjectManifest(current.rootPath, nextManifest, loaded.sha256);
      }
    }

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
      syncEnvFlags: detectProjectSyncEnvironment(current.rootPath),
      updatedAt: now,
    };
    store.put<ProjectRecord>(STORE_TABLES.projects, updated);
    notify();
    return updated;
  }

  function linkOrUnlinkEntity(input: Data, mode: 'link' | 'unlink'): ProjectRecord {
    assertOwnerDirectOrigin(input);
    const projectId = text(input.projectId, 'projectId', 200);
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
    store.remove(STORE_TABLES.projects, projectId);
    notify();
    return { deleted: true, projectId, metadataRemoved };
  }

  function approveAutomation(
    input: Data,
  ): ProjectAutomationConsentRecord & { materializedId?: string; materializedKind?: 'schedule' | 'watcher' } {
    const principalId = assertOwnerDirectOrigin(input);
    const projectId = text(input.projectId, 'projectId', 200);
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
    const project = get(projectId);
    const boundBotIds = new Set<string>([project.leadBotId, ...project.memberBotIds]);
    return store
      .list<TurnChangeSetSummary>(STORE_TABLES.turn_change_sets)
      .filter((row) => {
        if ((row as Data).projectId === projectId) return true;
        if (boundBotIds.has(row.botId) && row.cwd === project.rootPath) return true;
        return false;
      })
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  function cleanupDeletedEntity(kind: ProjectEntityKind, entityId: string): void {
    const now = nowFn();
    for (const project of store.list<ProjectRecord>(STORE_TABLES.projects)) {
      if (kind === 'bot' && project.memberBotIds.includes(entityId)) {
        const nextMembers = project.memberBotIds.filter((id) => id !== entityId);
        const nextLead = project.leadBotId === entityId ? (nextMembers[0] ?? project.leadBotId) : project.leadBotId;
        store.put<ProjectRecord>(STORE_TABLES.projects, {
          ...project,
          version: project.version + 1,
          leadBotId: nextLead,
          memberBotIds: nextMembers,
          updatedAt: now,
        });
      } else if (kind === 'group' && project.groupChatIds.includes(entityId)) {
        store.put<ProjectRecord>(STORE_TABLES.projects, {
          ...project,
          version: project.version + 1,
          groupChatIds: project.groupChatIds.filter((id) => id !== entityId),
          updatedAt: now,
        });
      } else if (kind === 'flow' && project.flowIds.includes(entityId)) {
        store.put<ProjectRecord>(STORE_TABLES.projects, {
          ...project,
          version: project.version + 1,
          flowIds: project.flowIds.filter((id) => id !== entityId),
          updatedAt: now,
        });
      }
    }
  }

  function exportConfigBundle(projectId: string): ProjectConfigBundle {
    const project = get(projectId);
    const memoryFiles = listProjectMemoryFiles(project.rootPath).map((entry) => ({
      fileName: entry.fileName,
      content: readProjectMemoryFile(project.rootPath, entry.fileName).content,
    }));
    return buildProjectConfigBundle(project, memoryFiles, nowFn());
  }

  function importConfigBundle(input: Data): { imported: true; projectId: string; memoryCount: number } {
    assertOwnerDirectOrigin(input);
    const projectId = text(input.projectId, 'projectId', 200);
    const project = get(projectId);
    const bundle = input.bundle as ProjectConfigBundle | undefined;
    if (bundle?.format !== 'tidehand-project-config-v1') {
      throw new HostError('INVALID_FIELD', { field: 'bundle', reason: 'Unsupported project config bundle format.' });
    }
    if (bundle.manifest) {
      writeProjectManifest(project.rootPath, bundle.manifest);
    }
    if (bundle.automations) {
      // Imported automations deliberately require fresh local SHA-256 owner consent before activating.
      writeProjectAutomations(project.rootPath, bundle.automations);
    }
    if (bundle.instructionsFileName && typeof bundle.instructionsContent === 'string') {
      const safeName = basename(bundle.instructionsFileName);
      if (safeName === 'PROJECT.md' || safeName === 'AGENTS.md' || safeName === 'CLAUDE.md') {
        writeFileAtomicChecked(join(project.rootPath, safeName), bundle.instructionsContent);
      }
    }
    let memoryCount = 0;
    const auth: ProjectMemoryWriteAuth = { isOwnerUiEdit: true };
    for (const mem of bundle.memoryFiles ?? []) {
      if (!mem?.fileName || typeof mem.content !== 'string') continue;
      writeProjectMemoryFile(project, { fileName: mem.fileName, content: mem.content, auth, nowMs: nowFn() });
      memoryCount++;
    }
    notify();
    return { imported: true, projectId, memoryCount };
  }

  const handlers: Handlers = {
    'projects.list': (input) => ({
      projects: list(input.includeArchived === true).map((project) => {
        const manifest = readProjectManifest(project.rootPath);
        const automations = evaluateProjectAutomationsConsent(store, project);
        return {
          ...project,
          folderLabel: basename(project.rootPath),
          manifestStatus: manifest.corruptError ? 'corrupt' : manifest.readOnlyHigherVersion ? 'higher_version' : 'ok',
          pendingConsentCount: automations.items.filter((i) => i.status === 'pending_consent').length,
        };
      }),
    }),
    'projects.get': (input) => {
      const project = get(text(input.projectId ?? input.id, 'projectId', 200));
      const manifest = readProjectManifest(project.rootPath);
      const automations = evaluateProjectAutomationsConsent(store, project);
      return {
        project,
        folderLabel: basename(project.rootPath),
        manifest: manifest.data,
        manifestSha256: manifest.sha256,
        ...(manifest.corruptError ? { manifestError: manifest.corruptError } : {}),
        ...(manifest.readOnlyHigherVersion ? { manifestReadOnlyHigherVersion: true } : {}),
        automations: automations.items,
        ...(automations.corruptError ? { automationsError: automations.corruptError } : {}),
      };
    },
    'projects.create': (input) => ({ project: createProject(input) }),
    'projects.update': (input) => ({ project: updateProject(input) }),
    'projects.archive': (input) => {
      assertOwnerDirectOrigin(input);
      const projectId = text(input.projectId ?? input.id, 'projectId', 200);
      const current = get(projectId);
      const archived = input.archived !== false;
      const updated: ProjectRecord = {
        ...current,
        version: current.version + 1,
        archived,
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
    'projects.memory.list': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      return { files: listProjectMemoryFiles(project.rootPath) };
    },
    'projects.memory.get': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const fileName = optionalText(input.fileName, 'fileName', 160);
      return readProjectMemoryFile(project.rootPath, fileName);
    },
    'projects.memory.put': (input) => {
      assertOwnerDirectOrigin(input);
      const project = get(text(input.projectId, 'projectId', 200));
      const fileName = optionalText(input.fileName, 'fileName', 160);
      const content = typeof input.content === 'string' ? input.content : '';
      const expectedSha256 = optionalText(input.expectedSha256, 'expectedSha256', 128);
      const res = writeProjectMemoryFile(project, {
        fileName,
        content,
        expectedSha256,
        auth: { isOwnerUiEdit: true },
        nowMs: nowFn(),
      });
      notify();
      return res;
    },
    'projects.memory.delete': (input) => {
      assertOwnerDirectOrigin(input);
      const project = get(text(input.projectId, 'projectId', 200));
      const fileName = text(input.fileName, 'fileName', 160);
      const res = deleteProjectMemoryFile(project, fileName, { isOwnerUiEdit: true });
      notify();
      return res;
    },
    'projects.conversations.list': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const conversations = listProjectConversations(store, project, {
        entityId: optionalText(input.entityId, 'entityId', 200),
        query: optionalText(input.query, 'query', 200),
        relPath: optionalText(input.relPath, 'relPath', 400),
        limit: typeof input.limit === 'number' ? input.limit : undefined,
      });
      return { conversations };
    },
    'projects.conversations.forFile': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 400);
      return { conversations: listProjectConversations(store, project, { relPath }) };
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
    'projects.changes.list': (input) => {
      const projectId = text(input.projectId, 'projectId', 200);
      const limit = typeof input.limit === 'number' ? input.limit : 50;
      return { changes: listProjectChanges(projectId, limit) };
    },
    'projects.files.classify': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(
        project.rootPath,
        text(input.relPath, 'relPath', 600),
      );
      const access = resolveCallerAccess(input, project.id);
      const sizeBytes =
        typeof input.sizeBytes === 'number'
          ? input.sizeBytes
          : existsSync(absPath) && statSync(absPath).isFile()
            ? statSync(absPath).size
            : 0;
      const immutableDirs = readProjectImmutableDirsSync(realRoot);
      return classifyProjectFileCapability({
        rootPath: realRoot,
        relPath,
        sizeBytes,
        immutableDirs,
        isRemote: access.isRemote,
        canWrite: access.canWrite,
      });
    },
    'projects.files.listDir': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const filterRaw = optionalText(input.filter, 'filter', 24) as ProjectFileFilterKind | undefined;
      const sortRaw = optionalText(input.sort, 'sort', 24) as ProjectFileSortMode | undefined;
      return listProjectDir(project, {
        relDir: optionalText(input.relDir, 'relDir', 600),
        filter:
          filterRaw === 'md' || filterRaw === 'pdf' || filterRaw === 'media' || filterRaw === 'sheet'
            ? filterRaw
            : 'all',
        sort: sortRaw === 'recent' ? 'recent' : 'name',
        isRemote: access.isRemote,
        canWrite: access.canWrite,
        includeFrontmatter: input.includeFrontmatter === true,
      });
    },
    'projects.files.read': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const access = resolveCallerAccess(input, project.id);
      return readProjectFile(project, relPath, {
        isRemote: access.isRemote,
        canWrite: access.canWrite,
      });
    },
    'projects.files.write': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const relPath = text(input.relPath, 'relPath', 600);
      const content = typeof input.content === 'string' ? input.content : '';
      const expectedSha256 =
        input.expectedSha256 === '' ? '' : optionalText(input.expectedSha256, 'expectedSha256', 128);
      const access = resolveCallerAccess(input, project.id);
      const res = writeProjectFile(project, {
        relPath,
        content,
        expectedSha256,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
      });
      notify();
      return res;
    },
    'projects.files.createEntry': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const kindRaw = text(input.kind, 'kind', 24);
      if (kindRaw !== 'md' && kindRaw !== 'thesis' && kindRaw !== 'csv' && kindRaw !== 'folder') {
        throw new HostError('INVALID_FIELD', { field: 'kind' });
      }
      const access = resolveCallerAccess(input, project.id);
      const res = createProjectEntry(project, {
        parentRelDir: optionalText(input.parentRelDir, 'parentRelDir', 600),
        name: text(input.name, 'name', 160),
        kind: kindRaw,
        initialContent: typeof input.initialContent === 'string' ? input.initialContent : undefined,
        isRemote: access.isRemote,
        isOwner: access.isOwner,
      });
      notify();
      return res;
    },
    'projects.files.rename': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const res = renameProjectEntry(project, {
        relPath: text(input.relPath, 'relPath', 600),
        newName: text(input.newName, 'newName', 160),
        isOwner: access.isOwner,
      });
      notify();
      return res;
    },
    'projects.files.trash': async (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const access = resolveCallerAccess(input, project.id);
      const res = await trashProjectEntry(
        project,
        {
          relPath: text(input.relPath, 'relPath', 600),
          isOwner: access.isOwner,
        },
        options.trashItem,
      );
      notify();
      return res;
    },
    'projects.files.togglePin': (input) => {
      assertOwnerDirectOrigin(input);
      const project = get(text(input.projectId, 'projectId', 200));
      const res = togglePinnedProjectFile(project, text(input.relPath, 'relPath', 600));
      notify();
      return res;
    },
    'projects.schedules.list': (input) => {
      const project = get(text(input.projectId, 'projectId', 200));
      const consent = evaluateProjectAutomationsConsent(store, project);
      pauseUnapprovedMaterializedAutomations(project, consent.items);
      return listProjectSchedules(store, project, { nowMs: nowFn() });
    },
    'projects.templates.list': () => ({ templates: listProjectTemplates() }),
    'projects.config.exportBundle': (input) => {
      assertOwnerDirectOrigin(input);
      const projectId = text(input.projectId, 'projectId', 200);
      return { bundle: exportConfigBundle(projectId) };
    },
    'projects.config.importBundle': (input) => importConfigBundle(input),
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
    recordSessionFileReference: (kind: 'bot' | 'group', sessionId: string, relPath: string, projectId?: string) =>
      recordSessionFileReference(store, kind, sessionId, relPath, projectId),
    resolvePromptContext: (params: Parameters<typeof resolveProjectPromptContext>[1]) =>
      resolveProjectPromptContext(store, params),
    decorate: (
      run: Parameters<typeof decorateProjectRun>[1],
      prepared: Parameters<typeof decorateProjectRun>[2],
      opts?: Parameters<typeof decorateProjectRun>[3],
    ) => decorateProjectRun(store, run, prepared, { aclStore, ...opts }),
    handlers,
  };
}
