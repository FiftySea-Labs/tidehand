import { HostError, type Item, type Store } from '../../../shared/host';
import type {
  ProjectAutomationScheduleSpec,
  ProjectAutomationStatusItem,
  ProjectAutomationWatcherSpec,
  ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { normalizeProjectRelPath } from '../../policy/project-scope';
import { nextPoint, parseCron } from '../../schedules/calendar';
import { sha256Utf8 } from './manifest';

export interface ProjectAutomationMaterializerDeps {
  store: Store;
  now: () => number;
  onScheduleChanged?: (scheduleId: string) => void;
  onWatcherChanged?: (watcherId: string) => void;
}

/**
 * Fail-closed whitelist: ANY materialized schedule or watcher for this project whose
 * `automationKey` is no longer in the currently-approved set (drifted, removed, or corrupt manifest)
 * is paused immediately.
 */
export function pauseUnapprovedMaterializedAutomations(
  deps: ProjectAutomationMaterializerDeps,
  project: ProjectRecord,
  items: readonly ProjectAutomationStatusItem[],
): void {
  const approvedScheduleKeys = new Set(
    items.filter((i) => i.kind === 'schedule' && i.status === 'approved').map((i) => i.key),
  );
  const approvedWatcherKeys = new Set(
    items.filter((i) => i.kind === 'watcher' && i.status === 'approved').map((i) => i.key),
  );
  const now = deps.now();
  for (const row of deps.store.list<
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
      deps.store.put(STORE_TABLES.schedules, {
        ...row,
        enabled: false,
        autoPausedReason: 'AUTOMATION_CONSENT_REQUIRED',
        version: (row.version ?? 0) + 1,
        updatedAt: now,
      });
      deps.onScheduleChanged?.(row.id);
    }
  }
  for (const row of deps.store.list<
    Item & {
      projectId?: string;
      automationKey?: string;
      enabled?: boolean;
      version?: number;
    }
  >(STORE_TABLES.workspace_watchers)) {
    if (!row.enabled) continue;
    if (row.projectId === project.id && row.automationKey && !approvedWatcherKeys.has(row.automationKey)) {
      deps.store.put(STORE_TABLES.workspace_watchers, {
        ...row,
        enabled: false,
        pausedReason: 'AUTOMATION_CONSENT_REQUIRED',
        version: (row.version ?? 0) + 1,
        updatedAt: now,
      });
      deps.onWatcherChanged?.(row.id);
    }
  }
}

export function materializeApprovedAutomation(
  deps: ProjectAutomationMaterializerDeps,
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
            const f = deps.store.get<Item & { name?: string }>(STORE_TABLES.flows, fid);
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

    const existing = deps.store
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

    deps.store.put(STORE_TABLES.schedules, {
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
    deps.onScheduleChanged?.(scheduleId);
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
  const existing = deps.store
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

  let targetKind: 'bot' | 'flow' = 'bot';
  let targetFlowId: string | undefined;
  if (spec.targetKind === 'flow') {
    const flowIds = project.flowIds ?? [];
    const matchedFlow = spec.targetKey
      ? flowIds.find((fid) => {
          if (fid === spec.targetKey) return true;
          const f = deps.store.get<Item & { name?: string; packFlowKey?: string; automationKey?: string }>(
            STORE_TABLES.flows,
            fid,
          );
          return f?.packFlowKey === spec.targetKey || f?.automationKey === spec.targetKey || f?.name === spec.targetKey;
        })
      : flowIds[0];
    if (!matchedFlow) {
      throw new HostError('WATCHER_TARGET_UNAVAILABLE', {
        projectId: project.id,
        automationKey: match.key,
        targetKey: spec.targetKey,
      });
    }
    targetKind = 'flow';
    targetFlowId = matchedFlow;
  }

  deps.store.put(STORE_TABLES.workspace_watchers, {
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
    targetKind,
    ...(targetFlowId ? { targetFlowId } : { targetFlowId: undefined }),
    silentByDefault: spec.silentByDefault !== false,
    cooldownSeconds,
    maxRuns: existing?.maxRuns ?? 100,
    runCount: existing?.runCount ?? 0,
    projectId: project.id,
    automationKey: match.key,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  });
  deps.onWatcherChanged?.(watcherId);
  return { id: watcherId, kind: 'watcher' };
}
