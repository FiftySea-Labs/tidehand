/**
 * Shared types and pure policy helpers for TideHand Proactive BOT triggers
 * (Heartbeat check-ins, Quiet Hours, Pending Briefings, Workspace Watchers,
 * Event Waits, and Proactive Feedback proposal cards).
 */

export type ProactiveCadence = '1h' | '2h' | '4h' | 'twice_daily';
export type BotNotificationLevel = 'all' | 'needs_me' | 'muted';

export type ProactiveTriggerKind = 'heartbeat' | 'schedule' | 'webhook' | 'watcher' | 'wait_wake' | 'briefing';

export interface ProactiveProposalAction {
  id: string;
  label: string;
  prompt: string;
  style?: 'primary' | 'secondary';
}

export interface ProactiveFeedbackUiBlock {
  id: string;
  kind: 'proactive_feedback';
  sourceKind: ProactiveTriggerKind;
  sourceKey: string;
  sourceLabel: string;
  reason?: string;
  dataSources: string[];
  actions: ProactiveProposalAction[];
  feedbackState?: 'active' | 'acted' | 'dismissed' | 'throttled' | 'paused';
  actedActionId?: string;
  createdAt: number;
}

export interface QuietHoursConfig {
  enabled: boolean;
  /** 24-hour HH:mm local start time (e.g. "22:30"). */
  start: string;
  /** 24-hour HH:mm local end time (e.g. "08:00"). */
  end: string;
  /** Optional IANA timezone override; defaults to local host timezone. */
  timeZone?: string;
  /** When true, urgent alerts and failures bypass Quiet Hours. */
  allowUrgent: boolean;
}

export interface ProactiveChecklistItem {
  id: string;
  text: string;
  enabled: boolean;
  ignoredStreak?: number;
  pausedReason?: string;
  updatedAt: number;
}

export interface ProactiveConfigPublic {
  id: string;
  version: number;
  botId: string;
  enabled: boolean;
  cadence: ProactiveCadence;
  checklistItems: ProactiveChecklistItem[];
  modelOverride?: Record<string, unknown>;
  activeHoursOverride?: QuietHoursConfig;
  dailyNotificationCap: number;
  dailyTokenBudget: number;
  lastCheckAt?: number;
  lastCheckDigest?: string;
  nextCheckAt?: number;
  budgetPausedDate?: string;
  updatedAt: number;
}

export type ProactiveAuditOutcome =
  | 'silent'
  | 'emitted'
  | 'deferred_quiet_hours'
  | 'skipped_guard'
  | 'skipped_budget'
  | 'skipped_cap'
  | 'failed';

export interface ProactiveAuditLogPublic {
  id: string;
  botId: string;
  runId?: string;
  triggerKind: Exclude<ProactiveTriggerKind, 'briefing'>;
  sourceLabel: string;
  outcome: ProactiveAuditOutcome;
  reason?: string;
  toolsUsed: string[];
  dataSources: string[];
  tokensUsed: number;
  createdAt: number;
}

export interface PendingBriefingPublic {
  id: string;
  botId: string;
  sessionId: string;
  sourceKind: Exclude<ProactiveTriggerKind, 'briefing'>;
  sourceKey: string;
  sourceLabel: string;
  title: string;
  summary: string;
  dataSources: string[];
  actions?: ProactiveProposalAction[];
  createdAt: number;
  deliverAfterMs: number;
  deliveredAt?: number;
}

export type WorkspaceWatcherKind = 'file_added' | 'file_changed' | 'git_change';

export interface WorkspaceWatcherPublic {
  id: string;
  version: number;
  botId: string;
  name: string;
  enabled: boolean;
  kind: WorkspaceWatcherKind;
  relativePath: string;
  glob?: string;
  instruction: string;
  sessionId?: string;
  silentByDefault: boolean;
  cooldownSeconds: number;
  maxRuns: number;
  runCount: number;
  lastTriggeredAt?: number;
  pausedReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BotEventWaitPublic {
  id: string;
  version: number;
  botId: string;
  sessionId: string;
  label: string;
  note: string;
  sourceKind: 'local_api' | 'webhook' | 'schedule';
  sourceId?: string;
  status: 'waiting' | 'woken' | 'closed' | 'expired';
  wokenRunId?: string;
  payloadPreview?: string;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export const DEFAULT_QUIET_HOURS: Readonly<QuietHoursConfig> = {
  enabled: false,
  start: '22:30',
  end: '08:00',
  allowUrgent: true,
};

export const PROACTIVE_CADENCE_ORDER: readonly ProactiveCadence[] = ['1h', '2h', '4h', 'twice_daily'];

const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseClockMinutes(clock: string | undefined): number | undefined {
  if (typeof clock !== 'string') return undefined;
  const match = CLOCK_RE.exec(clock.trim());
  if (!match) return undefined;
  return Number.parseInt(match[1]!, 10) * 60 + Number.parseInt(match[2]!, 10);
}

export function normalizeQuietHours(raw: unknown, fallback: QuietHoursConfig = DEFAULT_QUIET_HOURS): QuietHoursConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...fallback };
  }
  const obj = raw as Record<string, unknown>;
  const start =
    parseClockMinutes(typeof obj.start === 'string' ? obj.start : undefined) !== undefined
      ? String(obj.start).trim()
      : fallback.start;
  const end =
    parseClockMinutes(typeof obj.end === 'string' ? obj.end : undefined) !== undefined
      ? String(obj.end).trim()
      : fallback.end;
  const tzRaw = typeof obj.timeZone === 'string' ? obj.timeZone.trim() : '';
  let timeZone: string | undefined;
  if (tzRaw) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tzRaw });
      timeZone = tzRaw;
    } catch {
      timeZone = fallback.timeZone;
    }
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled,
    start,
    end,
    ...(timeZone ? { timeZone } : {}),
    allowUrgent: typeof obj.allowUrgent === 'boolean' ? obj.allowUrgent : fallback.allowUrgent,
  };
}

export function resolveLocalClockMinutes(nowMs: number, timeZone?: string): { minutes: number; dateKey: string } {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(nowMs));
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  const hour = Number.parseInt(map.hour ?? '0', 10) % 24;
  const minute = Number.parseInt(map.minute ?? '0', 10);
  const dateKey = `${map.year ?? '1970'}-${map.month ?? '01'}-${map.day ?? '01'}`;
  return { minutes: hour * 60 + minute, dateKey };
}

/**
 * Pure deterministic check for whether `nowMs` falls within configured Quiet Hours
 * (handles overnight windows such as 22:30 -> 08:00 as well as daytime windows).
 */
export function isInQuietHours(nowMs: number, config: QuietHoursConfig | undefined): boolean {
  if (!config?.enabled) return false;
  const startMin = parseClockMinutes(config.start);
  const endMin = parseClockMinutes(config.end);
  if (startMin === undefined || endMin === undefined || startMin === endMin) return false;
  const { minutes } = resolveLocalClockMinutes(nowMs, config.timeZone);
  if (startMin < endMin) {
    return minutes >= startMin && minutes < endMin;
  }
  // Overnight window (e.g., 22:30 to 08:00 next morning)
  return minutes >= startMin || minutes < endMin;
}

/**
 * Computes the next epoch timestamp (ms) when Quiet Hours end after `nowMs`.
 * Returns `nowMs` immediately if not currently in Quiet Hours.
 */
export function nextQuietWindowEndMs(nowMs: number, config: QuietHoursConfig | undefined): number {
  if (!config?.enabled || !isInQuietHours(nowMs, config)) return nowMs;
  const endMin = parseClockMinutes(config.end);
  if (endMin === undefined) return nowMs;
  const { minutes } = resolveLocalClockMinutes(nowMs, config.timeZone);
  const deltaMin = endMin > minutes ? endMin - minutes : 24 * 60 - minutes + endMin;
  // Round to the start of that target minute to keep morning delivery crisp.
  const base = Math.floor(nowMs / 60_000) * 60_000;
  return base + Math.max(1, deltaMin) * 60_000;
}

export function cadenceToIntervalMs(cadence: ProactiveCadence): number {
  switch (cadence) {
    case '1h':
      return 60 * 60_000;
    case '2h':
      return 2 * 60 * 60_000;
    case '4h':
      return 4 * 60 * 60_000;
    case 'twice_daily':
      return 12 * 60 * 60_000;
  }
}

export function stepDownCadence(cadence: ProactiveCadence): ProactiveCadence {
  const idx = PROACTIVE_CADENCE_ORDER.indexOf(cadence);
  if (idx < 0 || idx >= PROACTIVE_CADENCE_ORDER.length - 1) return 'twice_daily';
  return PROACTIVE_CADENCE_ORDER[idx + 1]!;
}

export function normalizeProactiveFeedbackBlock(raw: unknown): ProactiveFeedbackUiBlock | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== 'proactive_feedback') return undefined;
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : '';
  const sourceKey = typeof obj.sourceKey === 'string' && obj.sourceKey.trim() ? obj.sourceKey.trim() : '';
  const sourceLabel = typeof obj.sourceLabel === 'string' && obj.sourceLabel.trim() ? obj.sourceLabel.trim() : '';
  const sourceKind = obj.sourceKind;
  if (
    !id ||
    !sourceKey ||
    !sourceLabel ||
    (sourceKind !== 'heartbeat' &&
      sourceKind !== 'schedule' &&
      sourceKind !== 'webhook' &&
      sourceKind !== 'watcher' &&
      sourceKind !== 'wait_wake' &&
      sourceKind !== 'briefing')
  ) {
    return undefined;
  }
  const dataSources = Array.isArray(obj.dataSources)
    ? obj.dataSources
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => s.trim().slice(0, 60))
        .slice(0, 8)
    : [];
  const actions: ProactiveProposalAction[] = [];
  if (Array.isArray(obj.actions)) {
    for (const item of obj.actions.slice(0, 4)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const actionId = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 64) : '';
      const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 80) : '';
      const prompt = typeof rec.prompt === 'string' && rec.prompt.trim() ? rec.prompt.trim().slice(0, 2000) : '';
      if (!actionId || !label || !prompt) continue;
      actions.push({
        id: actionId,
        label,
        prompt,
        style: rec.style === 'primary' ? 'primary' : 'secondary',
      });
    }
  }
  const feedbackState =
    obj.feedbackState === 'acted' ||
    obj.feedbackState === 'dismissed' ||
    obj.feedbackState === 'throttled' ||
    obj.feedbackState === 'paused'
      ? obj.feedbackState
      : 'active';
  return {
    id,
    kind: 'proactive_feedback',
    sourceKind,
    sourceKey,
    sourceLabel,
    ...(typeof obj.reason === 'string' && obj.reason.trim() ? { reason: obj.reason.trim().slice(0, 240) } : {}),
    dataSources,
    actions,
    feedbackState,
    ...(typeof obj.actedActionId === 'string' && obj.actedActionId.trim()
      ? { actedActionId: obj.actedActionId.trim() }
      : {}),
    createdAt: typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) ? obj.createdAt : Date.now(),
  };
}

/**
 * Unwraps either `{ quietHours, version }` (current host RPC envelope) or a bare
 * `QuietHoursConfig` object into a normalized payload for desktop/mobile clients.
 */
export function unwrapQuietHoursResponse(raw: unknown): { quietHours: QuietHoursConfig; version?: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.quietHours && typeof obj.quietHours === 'object') {
    return {
      quietHours: normalizeQuietHours(obj.quietHours),
      ...(typeof obj.version === 'number' ? { version: obj.version } : {}),
    };
  }
  if (typeof obj.start === 'string' && typeof obj.end === 'string') {
    return { quietHours: normalizeQuietHours(obj) };
  }
  return null;
}
