/**
 * Shared presentation, localization, partitioning, and same-target chain undo
 * helpers for control-plane applied action receipts across Desktop and Mobile.
 */

import { enControlActions } from './catalogs/en/control-actions';
import { zhCNControlActions } from './catalogs/zh-CN/control-actions';
import type { SupportedLocale } from './locale';
import { createTranslate } from './message';
import { formatScheduleHuman, type ScheduleFrequency, type ScheduleSummaryInput } from './schedule-format';

export type ControlActionDomain = 'schedule' | 'memory' | 'flow' | 'bot' | 'skill' | 'session' | 'settings';

export interface ControlActionSummaryMeta {
  op?: string;
  schedule?: ScheduleSummaryInput;
  fields?: string[];
  secondaryName?: string;
  enabled?: boolean;
}

export interface ControlActionFormattable {
  id: string;
  kind: string;
  targetId: string;
  targetName: string;
  summary: string;
  summaryMeta?: ControlActionSummaryMeta;
  undone: boolean;
  createdAt?: number;
  afterVersion?: number;
}

export type ControlActionUndoState =
  | { status: 'undone' }
  | { status: 'undoable' }
  | { status: 'blocked_by_newer'; blockingActionId: string };

export interface ControlActionGroupSummary {
  title: string;
  totalCount: number;
  activeCount: number;
  undoneCount: number;
  allUndone: boolean;
  domainCounts: Array<{ domain: ControlActionDomain; count: number }>;
}

const VALID_FREQUENCIES = new Set<ScheduleFrequency>([
  'once',
  'hourly',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'interval',
  'cron',
]);

const controlActionTranslators = new Map<
  SupportedLocale,
  ReturnType<typeof createTranslate<typeof enControlActions>>
>();

function controlActionTranslator(locale: SupportedLocale) {
  const cached = controlActionTranslators.get(locale);
  if (cached) return cached;
  const created = createTranslate({
    source: enControlActions,
    translations: { 'zh-CN': zhCNControlActions },
    locale,
  });
  controlActionTranslators.set(locale, created);
  return created;
}

/**
 * Maps any `ControlActionKind` into one of 7 semantic domains used for icons
 * and group summary counts.
 */
export function resolveControlActionDomain(kind: string): ControlActionDomain {
  switch (kind) {
    case 'schedule_create':
    case 'schedule_update':
    case 'schedule_set_enabled':
      return 'schedule';
    case 'save_memory':
    case 'forget_memory':
      return 'memory';
    case 'create_flow':
    case 'flow_update':
    case 'delete_flow':
      return 'flow';
    case 'bot_create':
    case 'bot_update':
    case 'bot_archive':
    case 'bot_group_manage':
    case 'bot_settings_update':
      return 'bot';
    case 'skill_create':
    case 'skill_update':
    case 'skill_settings_update':
      return 'skill';
    case 'session_create':
    case 'session_rename':
    case 'session_archive':
      return 'session';
    default:
      return 'settings';
  }
}

/**
 * Separates collapsible applied changes from `settings_link` navigation/watch
 * entries so actionable settings links and "Ready · Continue" buttons are never
 * hidden inside a collapsed disclosure group.
 */
export function partitionControlActions<T extends { kind: string }>(
  actions: readonly T[],
): { changeActions: T[]; linkActions: T[] } {
  const changeActions: T[] = [];
  const linkActions: T[] = [];
  for (const action of actions) {
    if (action.kind === 'settings_link') {
      linkActions.push(action);
    } else {
      changeActions.push(action);
    }
  }
  return { changeActions, linkActions };
}

function resolveTargetFamily(kind: string): string {
  switch (kind) {
    case 'schedule_create':
    case 'schedule_update':
    case 'schedule_set_enabled':
      return 'schedule';
    case 'save_memory':
    case 'forget_memory':
      return 'memory';
    case 'create_flow':
    case 'flow_update':
    case 'delete_flow':
      return 'flow';
    case 'bot_create':
    case 'bot_update':
    case 'bot_archive':
    case 'bot_settings_update':
      return 'bot';
    case 'bot_group_manage':
      return 'bot_group';
    case 'skill_create':
    case 'skill_update':
    case 'skill_settings_update':
      return 'skill';
    case 'session_create':
    case 'session_rename':
    case 'session_archive':
      return 'session';
    case 'app_settings_update':
    case 'app_settings_reset':
      return 'app_settings';
    case 'mcp_settings_update':
      return 'mcp';
    case 'user_profile_update':
      return 'user_profile';
    default:
      return kind;
  }
}

/**
 * Resolves per-item undo eligibility across a turn's change receipts.
 *
 * When multiple non-undone actions mutate the same entity (for example
 * `schedule_create` v1 followed by `schedule_set_enabled` v2), only the latest
 * non-undone action matches the entity's current optimistic-lock version.
 * Earlier non-undone actions on the same target are marked `blocked_by_newer`
 * until the newer action is undone.
 */
export function resolveControlActionUndoStates(
  changeActions: readonly Pick<ControlActionFormattable, 'id' | 'kind' | 'targetId' | 'undone'>[],
): Map<string, ControlActionUndoState> {
  const result = new Map<string, ControlActionUndoState>();
  const latestActiveByTarget = new Map<string, string>();

  // Scan chronologically so the last non-undone action per target wins.
  for (const action of changeActions) {
    if (action.undone) continue;
    const key = `${resolveTargetFamily(action.kind)}:${action.targetId}`;
    latestActiveByTarget.set(key, action.id);
  }

  for (const action of changeActions) {
    if (action.undone) {
      result.set(action.id, { status: 'undone' });
      continue;
    }
    const key = `${resolveTargetFamily(action.kind)}:${action.targetId}`;
    const latestId = latestActiveByTarget.get(key);
    if (!latestId || latestId === action.id) {
      result.set(action.id, { status: 'undoable' });
    } else {
      result.set(action.id, { status: 'blocked_by_newer', blockingActionId: latestId });
    }
  }
  return result;
}

function formatScheduleTimingCompact(schedule: ScheduleSummaryInput | undefined, locale: SupportedLocale): string {
  if (!schedule) return '';
  const t = controlActionTranslator(locale);
  if (schedule.frequency === 'once' && !schedule.date) {
    return schedule.time ? t('controlActions.timing.onceAt', { time: schedule.time }) : t('controlActions.timing.once');
  }
  return formatScheduleHuman(schedule, locale);
}

function parseLegacyScheduleTiming(summary: string): ScheduleSummaryInput | undefined {
  const match = /\((once|hourly|daily|weekdays|weekly|monthly|interval|cron)(?:\s+([^)]+))?\)\s*$/u.exec(
    summary.trim(),
  );
  if (!match) return undefined;
  const freq = match[1] as ScheduleFrequency;
  if (!VALID_FREQUENCIES.has(freq)) return undefined;
  const detail = match[2]?.trim();
  if (freq === 'once') {
    if (detail && /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}$/u.test(detail)) {
      const [date, time] = detail.split(/\s+/u);
      return { frequency: 'once', date, time };
    }
    return { frequency: 'once', ...(detail ? { time: detail } : {}) };
  }
  if (freq === 'daily' || freq === 'weekdays' || freq === 'weekly' || freq === 'monthly') {
    return { frequency: freq, ...(detail ? { time: detail } : {}) };
  }
  if (freq === 'hourly') {
    const mins = detail && /^\d+$/u.test(detail) ? Number(detail) : 0;
    return { frequency: 'hourly', minute: mins };
  }
  if (freq === 'cron' && detail) {
    return { frequency: 'cron', cronExpr: detail };
  }
  return { frequency: freq };
}

function parseTrailingParens(summary: string): string | undefined {
  const match = /\(([^()]+)\)\s*$/u.exec(summary.trim());
  return match?.[1]?.trim() || undefined;
}

function localizeSectionLabel(raw: string, locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  const normalized = raw.trim().toLowerCase();
  switch (normalized) {
    case 'appearance':
      return t('controlActions.section.appearance');
    case 'general':
      return t('controlActions.section.general');
    case 'notifications':
      return t('controlActions.section.notifications');
    case 'shortcuts':
      return t('controlActions.section.shortcuts');
    case 'remote':
      return t('controlActions.section.remote');
    case 'privacy':
      return t('controlActions.section.privacy');
    case 'language':
      return t('controlActions.section.language');
    default:
      return raw.trim();
  }
}

/**
 * Formats a single control-action receipt into localized copy.
 *
 * Uses structured `summaryMeta` when available, and gracefully parses legacy
 * English summaries persisted by earlier versions so historical transcripts
 * render consistently without database migration.
 */
export function formatControlActionSummary(action: ControlActionFormattable, locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  const name = (action.targetName || '').trim();
  const raw = (action.summary || '').trim();
  const meta = action.summaryMeta;

  switch (action.kind) {
    case 'schedule_create': {
      const timing = formatScheduleTimingCompact(meta?.schedule ?? parseLegacyScheduleTiming(raw), locale);
      if (timing) return t('controlActions.item.scheduleCreatedWithTiming', { name: name || raw, timing });
      return t('controlActions.item.scheduleCreated', { name: name || raw });
    }
    case 'schedule_update': {
      const timing = formatScheduleTimingCompact(meta?.schedule ?? parseLegacyScheduleTiming(raw), locale);
      if (timing) return t('controlActions.item.scheduleUpdatedWithTiming', { name: name || raw, timing });
      return t('controlActions.item.scheduleUpdated', { name: name || raw });
    }
    case 'schedule_set_enabled': {
      const enabled =
        typeof meta?.enabled === 'boolean'
          ? meta.enabled
          : meta?.op === 'resumed'
            ? true
            : meta?.op === 'paused'
              ? false
              : /^Resumed\b/iu.test(raw);
      return enabled
        ? t('controlActions.item.scheduleResumed', { name: name || raw })
        : t('controlActions.item.schedulePaused', { name: name || raw });
    }
    case 'save_memory': {
      const updated = meta?.op === 'updated' || /^Updated memory\b/iu.test(raw);
      return updated
        ? t('controlActions.item.memoryUpdated', { name: name || raw })
        : t('controlActions.item.memorySaved', { name: name || raw });
    }
    case 'forget_memory':
      return t('controlActions.item.memoryForgotten', { name: name || raw });

    case 'create_flow':
      return t('controlActions.item.flowCreated', { name: name || raw });
    case 'flow_update': {
      const fields = meta?.fields?.length ? meta.fields.join(', ') : parseTrailingParens(raw);
      if (fields) return t('controlActions.item.flowUpdatedFields', { name: name || raw, fields });
      return t('controlActions.item.flowUpdated', { name: name || raw });
    }
    case 'delete_flow':
      return t('controlActions.item.flowDeleted', { name: name || raw });

    case 'bot_create':
      return t('controlActions.item.botCreated', { name: name || raw });
    case 'bot_update': {
      const fields = meta?.fields?.length ? meta.fields.join(', ') : parseTrailingParens(raw);
      if (fields) return t('controlActions.item.botUpdatedFields', { name: name || raw, fields });
      return t('controlActions.item.botUpdated', { name: name || raw });
    }
    case 'bot_archive':
      return t('controlActions.item.botArchived', { name: name || raw });
    case 'bot_group_manage': {
      const op = meta?.op;
      if (op === 'create' || /^Created BOT group\b/iu.test(raw)) {
        return t('controlActions.item.botGroupCreated', { name: name || raw });
      }
      if (op === 'delete' || /^Deleted BOT group\b/iu.test(raw)) {
        return t('controlActions.item.botGroupDeleted', { name: name || raw });
      }
      if (op === 'rename' || /^Renamed BOT group\b/iu.test(raw)) {
        const legacyMatch = /^Renamed BOT group "([^"]+)" to "([^"]+)"/iu.exec(raw);
        const from = meta?.secondaryName || legacyMatch?.[1] || '';
        const to = name || legacyMatch?.[2] || raw;
        if (from) return t('controlActions.item.botGroupRenamed', { from, name: to });
        return t('controlActions.item.botGroupCreated', { name: to });
      }
      if (op === 'move' || /^Moved\b/iu.test(raw)) {
        const legacyMatch = /^Moved "([^"]+)" to group "([^"]+)"/iu.exec(raw);
        const group = meta?.secondaryName || legacyMatch?.[2] || '';
        const item = name || legacyMatch?.[1] || raw;
        if (group) return t('controlActions.item.botGroupMoved', { name: item, group });
      }
      if (op === 'remove' || /^(?:Removed|Ungrouped)\b/iu.test(raw)) {
        return t('controlActions.item.botGroupRemoved', { name: name || raw });
      }
      return raw || name;
    }

    case 'skill_create':
      return t('controlActions.item.skillCreated', { name: name || raw });
    case 'skill_update':
      return t('controlActions.item.skillUpdated', { name: name || raw });
    case 'skill_settings_update': {
      const enabled =
        typeof meta?.enabled === 'boolean'
          ? meta.enabled
          : meta?.op === 'enabled'
            ? true
            : meta?.op === 'disabled'
              ? false
              : /^Enabled\b/iu.test(raw);
      return enabled
        ? t('controlActions.item.skillEnabled', { name: name || raw })
        : t('controlActions.item.skillDisabled', { name: name || raw });
    }

    case 'session_create':
      return t('controlActions.item.sessionCreated', { name: name || raw });
    case 'session_rename':
      return t('controlActions.item.sessionRenamed', { name: name || raw });
    case 'session_archive':
      return t('controlActions.item.sessionArchived', { name: name || raw });

    case 'user_profile_update':
      return t('controlActions.item.userProfileUpdated');
    case 'app_settings_reset': {
      const section = localizeSectionLabel(meta?.secondaryName || name || action.targetId, locale);
      return t('controlActions.item.appSettingsReset', { name: section });
    }
    case 'app_settings_update': {
      const section = localizeSectionLabel(meta?.secondaryName || name || action.targetId, locale);
      return t('controlActions.item.appSettingsUpdated', { name: section });
    }
    case 'bot_settings_update':
      return t('controlActions.item.botSettingsUpdated', { name: name || raw });
    case 'mcp_settings_update': {
      const op = meta?.op;
      if (op === 'bind' || /^Bound MCP server\b/iu.test(raw)) {
        return t('controlActions.item.mcpBound', { name: name || raw });
      }
      if (op === 'unbind' || /^Unbound MCP server\b/iu.test(raw)) {
        return t('controlActions.item.mcpUnbound', { name: name || raw });
      }
      if (op === 'enabled' || meta?.enabled === true || /^Enabled MCP server\b/iu.test(raw)) {
        return t('controlActions.item.mcpEnabled', { name: name || raw });
      }
      if (op === 'disabled' || meta?.enabled === false || /^Disabled MCP server\b/iu.test(raw)) {
        return t('controlActions.item.mcpDisabled', { name: name || raw });
      }
      return t('controlActions.item.mcpUpdated', { name: name || raw });
    }
    case 'proactive_config_update':
      return t('controlActions.item.proactiveUpdated');
    case 'settings_link': {
      if (meta?.secondaryName) {
        return t('controlActions.item.settingsLinkWithReason', {
          name: name || raw,
          reason: meta.secondaryName,
        });
      }
      if (raw && !/^Open Settings\s*·/iu.test(raw)) {
        return raw;
      }
      return t('controlActions.item.settingsLink', { name: name || raw });
    }
    default:
      return raw || name;
  }
}

function formatDomainCount(domain: ControlActionDomain, count: number, locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  switch (domain) {
    case 'schedule':
      return t('controlActions.domain.schedule', { count });
    case 'memory':
      return t('controlActions.domain.memory', { count });
    case 'flow':
      return t('controlActions.domain.flow', { count });
    case 'bot':
      return t('controlActions.domain.bot', { count });
    case 'skill':
      return t('controlActions.domain.skill', { count });
    case 'session':
      return t('controlActions.domain.session', { count });
    case 'settings':
      return t('controlActions.domain.settings', { count });
  }
}

function formatSingleDomainChanges(domain: ControlActionDomain, count: number, locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  switch (domain) {
    case 'schedule':
      return t('controlActions.domainChange.schedule', { count });
    case 'memory':
      return t('controlActions.domainChange.memory', { count });
    case 'flow':
      return t('controlActions.domainChange.flow', { count });
    case 'bot':
      return t('controlActions.domainChange.bot', { count });
    case 'skill':
      return t('controlActions.domainChange.skill', { count });
    case 'session':
      return t('controlActions.domainChange.session', { count });
    case 'settings':
      return t('controlActions.domainChange.settings', { count });
  }
}

/**
 * Formats the collapsed group summary header for a turn's change actions.
 */
export function formatControlActionGroupSummary(
  changeActions: readonly Pick<ControlActionFormattable, 'kind' | 'undone'>[],
  locale: SupportedLocale,
): ControlActionGroupSummary {
  const t = controlActionTranslator(locale);
  const totalCount = changeActions.length;
  let undoneCount = 0;
  const countsMap = new Map<ControlActionDomain, number>();

  for (const action of changeActions) {
    if (action.undone) undoneCount += 1;
    const domain = resolveControlActionDomain(action.kind);
    countsMap.set(domain, (countsMap.get(domain) ?? 0) + 1);
  }

  const activeCount = totalCount - undoneCount;
  const allUndone = totalCount > 0 && undoneCount === totalCount;
  const domainCounts = Array.from(countsMap.entries()).map(([domain, count]) => ({ domain, count }));

  if (totalCount === 0) {
    return { title: '', totalCount: 0, activeCount: 0, undoneCount: 0, allUndone: false, domainCounts: [] };
  }

  if (domainCounts.length === 1) {
    const only = domainCounts[0]!;
    const changes = formatSingleDomainChanges(only.domain, totalCount, locale);
    if (allUndone) {
      return {
        title: t('controlActions.group.singleAllUndone', { changes }),
        totalCount,
        activeCount,
        undoneCount,
        allUndone,
        domainCounts,
      };
    }
    if (undoneCount > 0) {
      const fraction = t('controlActions.group.undoneFraction', { undone: undoneCount, total: totalCount });
      return {
        title: `${changes} · ${fraction}`,
        totalCount,
        activeCount,
        undoneCount,
        allUndone,
        domainCounts,
      };
    }
    return {
      title: t('controlActions.group.singleApplied', { changes }),
      totalCount,
      activeCount,
      undoneCount,
      allUndone,
      domainCounts,
    };
  }

  if (allUndone) {
    return {
      title: t('controlActions.group.allUndone', { count: totalCount }),
      totalCount,
      activeCount,
      undoneCount,
      allUndone,
      domainCounts,
    };
  }

  const breakdown = domainCounts.map(({ domain, count }) => formatDomainCount(domain, count, locale));
  if (undoneCount > 0) {
    const head = t('controlActions.group.count', { count: totalCount });
    const fraction = t('controlActions.group.undoneFraction', { undone: undoneCount, total: totalCount });
    return {
      title: [head, ...breakdown, fraction].join(' · '),
      totalCount,
      activeCount,
      undoneCount,
      allUndone,
      domainCounts,
    };
  }

  const head = t('controlActions.group.applied', { count: totalCount });
  return {
    title: [head, ...breakdown].join(' · '),
    totalCount,
    activeCount,
    undoneCount,
    allUndone,
    domainCounts,
  };
}
