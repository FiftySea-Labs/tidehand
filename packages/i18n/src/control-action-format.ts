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
  previousText?: string;
  source?: 'auto_chat' | 'auto_review';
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

const SHARED_DESKTOP_SETTINGS_SECTIONS = new Set(['language', 'notifications', 'shortcuts', 'desktop_behavior']);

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
    case 'project_memory_write':
    case 'project_memory_propose':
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

function isBotMembershipGroupMutation(
  action: Pick<ControlActionFormattable, 'kind' | 'summary' | 'summaryMeta'>,
): boolean {
  if (action.kind !== 'bot_group_manage') return false;
  const op = action.summaryMeta?.op;
  if (op === 'move' || op === 'remove') return true;
  if (op === 'create' || op === 'rename' || op === 'delete') return false;
  return /^(?:Moved|Removed|Ungrouped)\b/iu.test((action.summary ?? '').trim());
}

/**
 * Computes the optimistic-lock entity key shared by backend `controlActions.undo`.
 *
 * - `bot_group_manage` (`move` / `remove`) mutates `bots.version` on `targetId`,
 *   so it shares the lock chain with `bot_create` / `bot_update` / `bot_archive` / `bot_settings_update`.
 * - Non-appearance `app_settings_update` / `app_settings_reset` sections
 *   (`language`, `notifications`, `shortcuts`, `desktop_behavior`) share the single
 *   `desktop_settings.version` row on Host.
 */
function resolveUndoTargetKey(
  action: Pick<ControlActionFormattable, 'kind' | 'targetId' | 'summary' | 'summaryMeta'>,
): string {
  switch (action.kind) {
    case 'schedule_create':
    case 'schedule_update':
    case 'schedule_set_enabled':
      return `schedule:${action.targetId}`;
    case 'save_memory':
    case 'forget_memory':
      return `memory:${action.targetId}`;
    case 'create_flow':
    case 'flow_update':
    case 'delete_flow':
      return `flow:${action.targetId}`;
    case 'bot_create':
    case 'bot_update':
    case 'bot_archive':
    case 'bot_settings_update':
      return `bot:${action.targetId}`;
    case 'bot_group_manage':
      return isBotMembershipGroupMutation(action) ? `bot:${action.targetId}` : `bot_group:${action.targetId}`;
    case 'skill_create':
    case 'skill_update':
    case 'skill_settings_update':
      return `skill:${action.targetId}`;
    case 'session_create':
    case 'session_rename':
    case 'session_archive':
      return `session:${action.targetId}`;
    case 'app_settings_update':
    case 'app_settings_reset': {
      const normalizedTarget = action.targetId.trim().toLowerCase();
      if (SHARED_DESKTOP_SETTINGS_SECTIONS.has(normalizedTarget)) {
        return 'desktop_settings:global';
      }
      return `app_settings:${normalizedTarget}`;
    }
    case 'mcp_settings_update':
      return `mcp:${action.targetId}`;
    case 'user_profile_update':
      return `user_profile:${action.targetId}`;
    default:
      return `${action.kind}:${action.targetId}`;
  }
}

/**
 * Resolves per-item undo eligibility across a turn's change receipts.
 *
 * Actions are stably ordered by `createdAt ASC` (preserving original array order
 * on ties) before finding the latest non-undone action per shared entity lock key.
 * Earlier non-undone actions on the same entity lock are marked `blocked_by_newer`
 * until the newer action is undone.
 */
export function resolveControlActionUndoStates(
  changeActions: readonly (Pick<ControlActionFormattable, 'id' | 'kind' | 'targetId' | 'undone'> &
    Partial<Pick<ControlActionFormattable, 'summary' | 'summaryMeta' | 'createdAt'>>)[],
): Map<string, ControlActionUndoState> {
  const result = new Map<string, ControlActionUndoState>();
  const latestActiveByTarget = new Map<string, string>();

  const ordered = changeActions
    .map((action, index) => ({ action, index }))
    .sort((a, b) => (a.action.createdAt ?? 0) - (b.action.createdAt ?? 0) || a.index - b.index);

  for (const { action } of ordered) {
    if (action.undone) continue;
    const key = resolveUndoTargetKey({
      kind: action.kind,
      targetId: action.targetId,
      summary: action.summary ?? '',
      summaryMeta: action.summaryMeta,
    });
    latestActiveByTarget.set(key, action.id);
  }

  for (const action of changeActions) {
    if (action.undone) {
      result.set(action.id, { status: 'undone' });
      continue;
    }
    const key = resolveUndoTargetKey({
      kind: action.kind,
      targetId: action.targetId,
      summary: action.summary ?? '',
      summaryMeta: action.summaryMeta,
    });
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
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');
  switch (normalized) {
    case 'appearance':
      return t('controlActions.section.appearance');
    case 'general':
      return t('controlActions.section.general');
    case 'desktop_behavior':
      return t('controlActions.section.desktopBehavior');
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
    case 'browser':
      return t('controlActions.section.browser');
    case 'models':
      return t('controlActions.section.models');
    case 'mcp':
    case 'mcp_servers':
      return t('controlActions.section.mcp');
    case 'skills':
      return t('controlActions.section.skills');
    case 'permissions':
    case 'permissions_&_safety':
    case 'permissions_and_safety':
      return t('controlActions.section.permissions');
    case 'channels':
      return t('controlActions.section.channels');
    case 'computer_use':
    case 'local.computeruse':
      return t('controlActions.section.computerUse');
    case 'workspace':
    case 'workspace_&_folders':
    case 'workspace_and_folders':
      return t('controlActions.section.workspace');
    case 'capabilities':
    case 'apps_&_skills':
    case 'apps_and_skills':
      return t('controlActions.section.capabilities');
    case 'shell':
    case 'shell_access':
      return t('controlActions.section.shell');
    case 'automation':
      return t('controlActions.section.automation');
    case 'overview':
      return t('controlActions.section.overview');
    case 'memory':
      return t('controlActions.section.memory');
    default:
      return raw.trim();
  }
}

function localizePatchField(raw: string, locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  const key = raw.trim();
  switch (key) {
    case 'name':
      return t('controlActions.field.name');
    case 'role':
      return t('controlActions.field.role');
    case 'summary':
      return t('controlActions.field.summary');
    case 'instructions':
      return t('controlActions.field.instructions');
    case 'model':
    case 'selection':
      return t('controlActions.field.model');
    case 'permissionPolicy':
      return t('controlActions.field.permissionPolicy');
    case 'allowShell':
      return t('controlActions.field.allowShell');
    case 'workspacePath':
      return t('controlActions.field.workspacePath');
    case 'skills':
      return t('controlActions.field.skills');
    case 'steps':
      return t('controlActions.field.steps');
    case 'triggers':
      return t('controlActions.field.triggers');
    case 'avatar':
      return t('controlActions.field.avatar');
    case 'autoCompactThreshold':
      return t('controlActions.field.autoCompactThreshold');
    default:
      return key;
  }
}

function localizePatchFieldList(fields: readonly string[], locale: SupportedLocale): string {
  const t = controlActionTranslator(locale);
  const localized = fields.map((field) => localizePatchField(field, locale)).filter(Boolean);
  return localized.join(t('controlActions.fieldSeparator'));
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
    case 'project_memory_write':
      return t('controlActions.item.projectMemoryUpdated', { name: name || 'MEMORY.md' });
    case 'project_memory_propose':
      return t('controlActions.item.projectMemoryProposed', { name: name || 'MEMORY.md' });

    case 'create_flow':
      return t('controlActions.item.flowCreated', { name: name || raw });
    case 'flow_update': {
      const rawFields = meta?.fields?.length
        ? meta.fields
        : (parseTrailingParens(raw)
            ?.split(',')
            .map((s) => s.trim())
            .filter(Boolean) ?? []);
      const fields = localizePatchFieldList(rawFields, locale);
      if (fields) return t('controlActions.item.flowUpdatedFields', { name: name || raw, fields });
      return t('controlActions.item.flowUpdated', { name: name || raw });
    }
    case 'delete_flow':
      return t('controlActions.item.flowDeleted', { name: name || raw });

    case 'bot_create':
      return t('controlActions.item.botCreated', { name: name || raw });
    case 'bot_update': {
      const rawFields = meta?.fields?.length
        ? meta.fields
        : (parseTrailingParens(raw)
            ?.split(',')
            .map((s) => s.trim())
            .filter(Boolean) ?? []);
      const fields = localizePatchFieldList(rawFields, locale);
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
        return t('controlActions.item.botGroupRenamedTo', { name: to });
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
      if (meta?.op === 'bind' || /^Bound skill\b/iu.test(raw)) {
        const legacyTarget = /^Bound skill "[^"]+" to (?:BOT|Flow) "([^"]+)"/iu.exec(raw)?.[1];
        const target = meta?.secondaryName || legacyTarget;
        return target
          ? t('controlActions.item.skillBoundTo', { name: name || raw, target })
          : t('controlActions.item.skillBound', { name: name || raw });
      }
      if (meta?.op === 'unbind' || /^Unbound skill\b/iu.test(raw)) {
        const legacyTarget = /^Unbound skill "[^"]+" from (?:BOT|Flow) "([^"]+)"/iu.exec(raw)?.[1];
        const target = meta?.secondaryName || legacyTarget;
        return target
          ? t('controlActions.item.skillUnboundFrom', { name: name || raw, target })
          : t('controlActions.item.skillUnbound', { name: name || raw });
      }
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
      const section = localizeSectionLabel(meta?.secondaryName || action.targetId || name, locale);
      return t('controlActions.item.appSettingsReset', { name: section });
    }
    case 'app_settings_update': {
      const section = localizeSectionLabel(meta?.secondaryName || action.targetId || name, locale);
      return t('controlActions.item.appSettingsUpdated', { name: section });
    }
    case 'bot_settings_update':
      return t('controlActions.item.botSettingsUpdated', { name: name || raw });
    case 'mcp_settings_update': {
      const op = meta?.op;
      if (op === 'tool_enabled' || /^Enabled MCP tool\b/iu.test(raw)) {
        return t('controlActions.item.mcpToolEnabled', { name: name || raw });
      }
      if (op === 'tool_disabled' || /^Disabled MCP tool\b/iu.test(raw)) {
        return t('controlActions.item.mcpToolDisabled', { name: name || raw });
      }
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
      if (meta?.op === 'executor_inspector') {
        const execKind = meta.fields?.[0] === 'flow' ? 'flow' : 'bot';
        const executor = execKind === 'flow' ? t('controlActions.executor.flow') : t('controlActions.executor.bot');
        const sectionKey = meta.fields?.[1] || action.targetId.replace(/^inspector:/u, '');
        const section = localizeSectionLabel(sectionKey, locale);
        const base = t('controlActions.item.settingsLinkInspector', { executor, section });
        return meta.secondaryName
          ? t('controlActions.item.settingsLinkWithReason', { name: base, reason: meta.secondaryName })
          : base;
      }
      if (meta?.op === 'settings_page') {
        const placeLabel = localizeSectionLabel(meta.fields?.[0] || action.targetId || name, locale);
        return meta.secondaryName
          ? t('controlActions.item.settingsLinkWithReason', { name: placeLabel, reason: meta.secondaryName })
          : t('controlActions.item.settingsLink', { name: placeLabel });
      }
      const legacyInspectorMatch = /^Open (BOT|Flow) (?:Inspector|Settings)\s*·\s*([^—]+?)(?:\s*—\s*(.+))?$/iu.exec(
        raw,
      );
      if (legacyInspectorMatch) {
        const execKind = legacyInspectorMatch[1]?.toLowerCase() === 'flow' ? 'flow' : 'bot';
        const executor = execKind === 'flow' ? t('controlActions.executor.flow') : t('controlActions.executor.bot');
        const section = localizeSectionLabel(legacyInspectorMatch[2] ?? '', locale);
        const reason = legacyInspectorMatch[3]?.trim();
        const base = t('controlActions.item.settingsLinkInspector', { executor, section });
        return reason ? t('controlActions.item.settingsLinkWithReason', { name: base, reason }) : base;
      }
      const legacyOpenSettingsMatch = /^Open Settings\s*·\s*(.+)$/iu.exec(raw);
      if (legacyOpenSettingsMatch) {
        const placeLabel = localizeSectionLabel(action.targetId || legacyOpenSettingsMatch[1] || name, locale);
        return t('controlActions.item.settingsLink', { name: placeLabel });
      }
      const legacyReasonMatch = /^([^—]+?)\s*—\s*(.+)$/u.exec(raw);
      if (legacyReasonMatch && action.targetId) {
        const placeLabel = localizeSectionLabel(action.targetId, locale);
        return t('controlActions.item.settingsLinkWithReason', {
          name: placeLabel,
          reason: legacyReasonMatch[2]!.trim(),
        });
      }
      if (raw) return raw;
      return t('controlActions.item.settingsLink', { name: localizeSectionLabel(action.targetId || name, locale) });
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
