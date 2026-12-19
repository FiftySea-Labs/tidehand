import { STORE_TABLES } from '../../shared/store-tables';
import {
  defineTypedHandler,
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type ControlActionSummaryMeta,
  type ControlActionUndoResult,
  type Data,
  type Handlers,
  type Item,
  type Run,
  type Store,
} from '../../shared/host';
import type { ProjectMemoryProposalRecord, ProjectRecord } from '../../shared/projects';
import { deleteProjectMemoryFile, readProjectMemoryFile, writeProjectMemoryFile } from './projects/memory';
import { nextPoint, type Timing } from '../schedules/calendar';
import { queryControlActions } from '../storage/indexed-queries';
import { id, optionalText, text } from './common';

export const CONTROL_ACTIONS_TABLE = 'control_actions';

export interface ControlActionHooks {
  onScheduleChanged?(scheduleId: string, exemptRunId?: string): void;
  restoreMemory?(botId: string, memoryId: string, expectedVersion: number): void;
  undoDirectMemory?(botId: string, memoryId: string, expectedVersion: number, beforeSnapshot?: Data): void;
  restoreUserProfile?(beforeSnapshot: Data, expectedVersion: number): void;
  restoreSessionLifecycle?(
    kind: 'session_create' | 'session_rename' | 'session_archive',
    targetId: string,
    beforeSnapshot: Data | undefined,
    expectedVersion: number,
  ): void;
  restoreAppearance?(beforeSnapshot: Data, expectedAfterSnapshot?: Data): void;
  restoreDesktopSettings?(section: string, beforeSnapshot: Data, expectedVersion: number): void;
  restoreBotSettings?(botId: string, beforeSnapshot: Data, expectedVersion: number): void;
  restoreMcpSettings?(serverId: string, beforeSnapshot: Data, expectedVersion: number): void;
  restoreSkillSettings?(skillId: string, beforeSnapshot: Data, expectedVersion: number): void;
  restoreBotLifecycle?(
    kind: 'bot_create' | 'bot_update' | 'bot_archive' | 'bot_group_manage',
    targetId: string,
    beforeSnapshot: Data | undefined,
    expectedVersion: number,
  ): void;
  restoreSkillLifecycle?(
    kind: 'skill_create' | 'skill_update',
    targetId: string,
    beforeSnapshot: Data | undefined,
    expectedVersion: number,
  ): void;
  restoreFlowUpdate?(targetId: string, beforeSnapshot: Data | undefined, expectedVersion: number): void;
}

type StoredSchedule = Item &
  Timing & {
    version: number;
    enabled: boolean;
    deleted?: boolean;
    point?: unknown;
    nextAt?: number;
  };

type StoredFlow = Item & {
  version: number;
  archived: boolean;
  updatedAt?: number;
};

/**
 * Reversible control-plane action ledger (DEC-03 Option A).
 * Enables Direct-Apply + One-Line Undo with optimistic concurrency checks for
 * owner 1:1 BOT actions (`schedule_create`, `schedule_update`, `schedule_set_enabled`,
 * `create_flow`, `forget_memory`).
 */
export function createControlActions(store: Store, hooks?: ControlActionHooks) {
  function record(params: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    summaryMeta?: ControlActionSummaryMeta;
    settingsPath?: string;
    targetRoute?: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }): ControlActionRecord {
    const row: ControlActionRecord = {
      id: id(),
      version: 1,
      runId: params.runId,
      botId: params.botId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      kind: params.kind,
      targetId: params.targetId,
      targetName: params.targetName,
      summary: params.summary,
      ...(params.summaryMeta ? { summaryMeta: params.summaryMeta } : {}),
      ...(params.settingsPath ? { settingsPath: params.settingsPath } : {}),
      ...(params.targetRoute ? { targetRoute: params.targetRoute } : {}),
      ...(params.beforeSnapshot ? { beforeSnapshot: params.beforeSnapshot } : {}),
      ...(params.afterSnapshot ? { afterSnapshot: params.afterSnapshot } : {}),
      afterVersion: params.afterVersion,
      undone: false,
      createdAt: Date.now(),
    };
    return store.put<ControlActionRecord>(CONTROL_ACTIONS_TABLE, row);
  }

  function list(filter?: { botId?: string; sessionId?: string; runId?: string }): ControlActionRecord[] {
    return queryControlActions(store, filter);
  }

  function undo(actionId: string): ControlActionUndoResult {
    let scheduleChangedId: string | undefined;
    const result = store.transaction((): ControlActionUndoResult => {
      const action = store.get<ControlActionRecord>(CONTROL_ACTIONS_TABLE, actionId);
      if (!action) throw new HostError('CONTROL_ACTION_NOT_FOUND');
      if (action.undone) {
        return { ok: true, alreadyUndone: true, action };
      }

      if (action.kind === 'schedule_create') {
        const current = store.get<StoredSchedule>(STORE_TABLES.schedules, action.targetId);
        if (!current || current.deleted || current.version !== action.afterVersion) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This schedule was modified after creation and cannot be undone here.',
          });
        }
        store.put<StoredSchedule>(STORE_TABLES.schedules, {
          ...current,
          enabled: false,
          deleted: true,
          version: current.version + 1,
          point: undefined,
          nextAt: undefined,
        });
        scheduleChangedId = current.id;
      } else if (action.kind === 'schedule_update') {
        const current = store.get<StoredSchedule>(STORE_TABLES.schedules, action.targetId);
        if (!current || current.deleted || current.version !== action.afterVersion || !action.beforeSnapshot) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This schedule was modified again and cannot be undone here.',
          });
        }
        const before = action.beforeSnapshot as unknown as StoredSchedule;
        const point = before.enabled ? nextPoint(before, Date.now()) : undefined;
        store.put<StoredSchedule>(STORE_TABLES.schedules, {
          ...before,
          id: current.id,
          version: current.version + 1,
          point,
          nextAt: point?.at,
        });
        scheduleChangedId = current.id;
      } else if (action.kind === 'schedule_set_enabled') {
        const current = store.get<StoredSchedule>(STORE_TABLES.schedules, action.targetId);
        const beforeEnabled = action.beforeSnapshot?.enabled;
        if (
          !current ||
          current.deleted ||
          current.version !== action.afterVersion ||
          typeof beforeEnabled !== 'boolean'
        ) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This schedule was modified again and cannot be undone here.',
          });
        }
        const point = beforeEnabled ? nextPoint(current, Date.now()) : undefined;
        store.put<StoredSchedule>(STORE_TABLES.schedules, {
          ...current,
          enabled: beforeEnabled,
          version: current.version + 1,
          point,
          nextAt: point?.at,
        });
        scheduleChangedId = current.id;
      } else if (action.kind === 'create_flow') {
        const current = store.get<StoredFlow>(STORE_TABLES.flows, action.targetId);
        if (!current || current.archived || current.version !== action.afterVersion) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This Flow was modified after creation and cannot be undone here.',
          });
        }
        const hasRuns = store
          .list<Run>(STORE_TABLES.runs)
          .some((run) => run.request.executor.kind === 'flow' && run.request.executor.id === current.id);
        if (hasRuns) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This Flow already has execution history and cannot be undone here.',
          });
        }
        store.put<StoredFlow>(STORE_TABLES.flows, {
          ...current,
          archived: true,
          version: current.version + 1,
          updatedAt: Date.now(),
        });
      } else if (action.kind === 'delete_flow') {
        const current = store.get<StoredFlow>(STORE_TABLES.flows, action.targetId);
        if (!current || !current.archived || current.version !== action.afterVersion) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This Flow was modified after deletion and cannot be restored here.',
          });
        }
        store.put<StoredFlow>(STORE_TABLES.flows, {
          ...current,
          archived: false,
          version: current.version + 1,
          updatedAt: Date.now(),
        });
        const disabledIds = Array.isArray(action.beforeSnapshot?.disabledScheduleIds)
          ? (action.beforeSnapshot.disabledScheduleIds as unknown[]).filter((v): v is string => typeof v === 'string')
          : [];
        for (const sid of disabledIds) {
          const rule = store.get<StoredSchedule>(STORE_TABLES.schedules, sid);
          if (!rule || rule.deleted || rule.enabled) continue;
          const point = nextPoint(rule, Date.now());
          store.put<StoredSchedule>(STORE_TABLES.schedules, {
            ...rule,
            enabled: true,
            version: rule.version + 1,
            point,
            nextAt: point?.at,
          });
          scheduleChangedId = rule.id;
        }
      } else if (action.kind === 'user_profile_update') {
        if (!action.beforeSnapshot || !hooks?.restoreUserProfile) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        try {
          hooks.restoreUserProfile(action.beforeSnapshot, action.afterVersion);
        } catch (error) {
          if (error instanceof HostError && error.code === 'VERSION_CONFLICT') {
            throw new HostError('CONTROL_ACTION_STALE', {
              reason: 'Global user profile was modified again and cannot be undone here.',
            });
          }
          throw error;
        }
      } else if (
        action.kind === 'session_create' ||
        action.kind === 'session_rename' ||
        action.kind === 'session_archive'
      ) {
        if (!hooks?.restoreSessionLifecycle) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreSessionLifecycle(action.kind, action.targetId, action.beforeSnapshot, action.afterVersion);
      } else if (action.kind === 'save_memory') {
        if (!hooks?.undoDirectMemory) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        try {
          hooks.undoDirectMemory(action.botId, action.targetId, action.afterVersion, action.beforeSnapshot);
        } catch (error) {
          if (error instanceof HostError && (error.code === 'VERSION_CONFLICT' || error.code === 'MEMORY_NOT_FOUND')) {
            throw new HostError('CONTROL_ACTION_STALE', {
              reason: 'This memory was modified after being saved and cannot be undone here.',
            });
          }
          throw error;
        }
      } else if (action.kind === 'forget_memory') {
        if (!hooks?.restoreMemory) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        try {
          hooks.restoreMemory(action.botId, action.targetId, action.afterVersion);
        } catch (error) {
          if (error instanceof HostError && (error.code === 'VERSION_CONFLICT' || error.code === 'MEMORY_NOT_FOUND')) {
            throw new HostError('CONTROL_ACTION_STALE', {
              reason: 'This memory was modified after being disabled and cannot be undone here.',
            });
          }
          throw error;
        }
      } else if (action.kind === 'project_memory_write') {
        const snap = action.beforeSnapshot;
        const projectId = typeof snap?.projectId === 'string' ? snap.projectId : '';
        const fileName = typeof snap?.fileName === 'string' ? snap.fileName : '';
        const afterSha256 = typeof action.afterSnapshot?.sha256 === 'string' ? action.afterSnapshot.sha256 : '';
        const project = projectId ? store.get<ProjectRecord>(STORE_TABLES.projects, projectId) : undefined;
        if (!project || !fileName) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'The project or memory file is no longer available to undo.',
          });
        }
        const live = readProjectMemoryFile(project.rootPath, fileName);
        if (afterSha256 && live.sha256 !== afterSha256) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'Project memory file was modified again and cannot be undone here.',
          });
        }
        if (snap?.existed === true) {
          writeProjectMemoryFile(project, {
            fileName,
            content: typeof snap.content === 'string' ? snap.content : '',
            expectedSha256: live.sha256,
            auth: { isOwnerUiEdit: true },
          });
        } else {
          deleteProjectMemoryFile(project, fileName, { isOwnerUiEdit: true });
        }
      } else if (action.kind === 'project_memory_propose') {
        const proposal = store.get<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, action.targetId);
        if (!proposal || proposal.status !== 'pending') {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'This project memory proposal has already been resolved.',
          });
        }
        store.put<ProjectMemoryProposalRecord>(STORE_TABLES.project_memory_proposals, {
          ...proposal,
          version: proposal.version + 1,
          status: 'rejected',
          resolvedAt: new Date().toISOString(),
        });
      } else if (action.kind === 'app_settings_update' || action.kind === 'app_settings_reset') {
        if (!action.beforeSnapshot) {
          throw new HostError('CONTROL_ACTION_STALE', {
            reason: 'Missing previous snapshot for this settings change.',
          });
        }
        if (action.targetId === 'appearance') {
          if (!hooks?.restoreAppearance) {
            throw new HostError('CONTROL_ACTION_UNSUPPORTED');
          }
          hooks.restoreAppearance(action.beforeSnapshot, action.afterSnapshot);
        } else {
          if (!hooks?.restoreDesktopSettings) {
            throw new HostError('CONTROL_ACTION_UNSUPPORTED');
          }
          try {
            hooks.restoreDesktopSettings(action.targetId, action.beforeSnapshot, action.afterVersion);
          } catch (error) {
            if (error instanceof HostError && error.code === 'VERSION_CONFLICT') {
              throw new HostError('CONTROL_ACTION_STALE', {
                reason: 'This setting was modified again and cannot be undone here.',
              });
            }
            throw error;
          }
        }
      } else if (action.kind === 'bot_settings_update') {
        if (!action.beforeSnapshot || !hooks?.restoreBotSettings) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        try {
          hooks.restoreBotSettings(action.targetId, action.beforeSnapshot, action.afterVersion);
        } catch (error) {
          if (error instanceof HostError && (error.code === 'VERSION_CONFLICT' || error.code === 'BOT_NOT_FOUND')) {
            throw new HostError('CONTROL_ACTION_STALE', {
              reason: 'This BOT was modified again and cannot be undone here.',
            });
          }
          throw error;
        }
      } else if (action.kind === 'mcp_settings_update') {
        if (!action.beforeSnapshot || !hooks?.restoreMcpSettings) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreMcpSettings(action.targetId, action.beforeSnapshot, action.afterVersion);
      } else if (action.kind === 'skill_settings_update') {
        if (!action.beforeSnapshot || !hooks?.restoreSkillSettings) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreSkillSettings(action.targetId, action.beforeSnapshot, action.afterVersion);
      } else if (
        action.kind === 'bot_create' ||
        action.kind === 'bot_update' ||
        action.kind === 'bot_archive' ||
        action.kind === 'bot_group_manage'
      ) {
        if (!hooks?.restoreBotLifecycle) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreBotLifecycle(action.kind, action.targetId, action.beforeSnapshot, action.afterVersion);
      } else if (action.kind === 'skill_create' || action.kind === 'skill_update') {
        if (!hooks?.restoreSkillLifecycle) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreSkillLifecycle(action.kind, action.targetId, action.beforeSnapshot, action.afterVersion);
      } else if (action.kind === 'flow_update') {
        if (!hooks?.restoreFlowUpdate) {
          throw new HostError('CONTROL_ACTION_UNSUPPORTED');
        }
        hooks.restoreFlowUpdate(action.targetId, action.beforeSnapshot, action.afterVersion);
      } else {
        throw new HostError('CONTROL_ACTION_UNSUPPORTED');
      }

      const updated = store.put<ControlActionRecord>(CONTROL_ACTIONS_TABLE, {
        ...action,
        version: action.version + 1,
        undone: true,
        undoneAt: Date.now(),
      });
      return { ok: true, action: updated };
    });

    if (scheduleChangedId) {
      hooks?.onScheduleChanged?.(scheduleChangedId);
    }
    return result;
  }

  const handlers: Handlers = {
    'controlActions.list': defineTypedHandler<
      { botId?: string; sessionId?: string; runId?: string },
      ControlActionRecord[]
    >(
      (parsed) => list(parsed),
      (raw) => ({
        botId: optionalText(raw.botId, 'botId', 200),
        sessionId: optionalText(raw.sessionId, 'sessionId', 200),
        runId: optionalText(raw.runId, 'runId', 200),
      }),
    ),
    'controlActions.undo': defineTypedHandler<{ actionId: string }, ControlActionUndoResult>(
      (parsed) => undo(parsed.actionId),
      (raw) => ({ actionId: text(raw.actionId ?? raw.id, 'actionId', 200) }),
    ),
  };

  return { handlers, record, list, undo };
}

export type ControlActions = ReturnType<typeof createControlActions>;
