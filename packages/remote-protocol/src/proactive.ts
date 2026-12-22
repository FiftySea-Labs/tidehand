/**
 * Shared types and pure policy helpers for TideHand Proactive BOT triggers
 * (Heartbeat check-ins, Quiet Hours, Pending Briefings, Workspace Watchers,
 * Event Waits, and Proactive Feedback proposal cards).
 */

export const PROACTIVE_PRESENCE_CAPABILITY = 'proactive-presence-v1' as const;

export type ProactiveCadence = '1h' | '2h' | '4h' | 'twice_daily';
export type ProactiveRhythm = 'light' | 'balanced' | 'frequent';
export type ProactiveReadinessState =
  | 'off'
  | 'bootstrapping'
  | 'active'
  | 'waiting_for_focus'
  | 'paused_budget'
  | 'paused_cap'
  | 'quiet_hours';
export type ProactiveFocusOrigin = 'user' | 'bootstrap' | 'promoted';
export type ProactiveOpenLoopOrigin = 'conversation' | 'bootstrap' | 'heartbeat' | 'schedule_event';
export type ProactiveOpenLoopStatus = 'open' | 'resolved' | 'dismissed' | 'expired';
export type ProactiveReachOutIntent = 'alert' | 'follow_up' | 'insight' | 'check_in';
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
  intent?: ProactiveReachOutIntent;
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
  origin?: ProactiveFocusOrigin;
  ignoredStreak?: number;
  pausedReason?: string;
  lastMatchedAt?: number;
  createdAt?: number;
  updatedAt: number;
}

export interface ProactiveOpenLoop {
  id: string;
  title: string;
  context: string;
  origin: ProactiveOpenLoopOrigin;
  sourceSessionId?: string;
  revisitAt: number;
  expiresAt: number;
  status: ProactiveOpenLoopStatus;
  resolvedReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveConfigPublic {
  id: string;
  version: number;
  botId: string;
  enabled: boolean;
  rhythm?: ProactiveRhythm;
  cadence: ProactiveCadence;
  autoCaptureLoops?: boolean;
  checklistItems: ProactiveChecklistItem[];
  openLoops?: ProactiveOpenLoop[];
  innerJournal?: string;
  modelOverride?: Record<string, unknown>;
  activeHoursOverride?: QuietHoursConfig;
  dailyNotificationCap: number;
  dailyTokenBudget: number;
  chatCooldownMinutes?: number;
  bootstrappedAt?: number;
  bootstrapStatus?: 'idle' | 'running' | 'ready' | 'failed';
  bootstrapError?: string;
  lastCheckAt?: number;
  lastReachOutAt?: number;
  lastCheckDigest?: string;
  nextCheckAt?: number;
  budgetPausedDate?: string;
  consecutiveFailures?: number;
  updatedAt: number;
  /** Derived live state hydrated by proactive.getConfig. */
  readinessState?: ProactiveReadinessState;
  activeFocusCount?: number;
  openLoopCount?: number;
  dailyTokensUsed?: number;
  todayNotificationCount?: number;
  effectiveQuietHours?: QuietHoursConfig;
  bootstrapTriggered?: boolean;
}

export type ProactiveAuditOutcome =
  | 'silent'
  | 'emitted'
  | 'queued_briefing'
  | 'bootstrapped'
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
  intent?: ProactiveReachOutIntent;
  innerNote?: string;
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
  targetKind?: 'bot' | 'flow';
  targetFlowId?: string;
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
export const PROACTIVE_RHYTHM_ORDER: readonly ProactiveRhythm[] = ['frequent', 'balanced', 'light'];

export function cadenceToRhythm(cadence: ProactiveCadence | undefined): ProactiveRhythm {
  switch (cadence) {
    case '1h':
    case '2h':
      return 'frequent';
    case '4h':
      return 'balanced';
    case 'twice_daily':
      return 'light';
    default:
      return 'balanced';
  }
}

export function rhythmToCadence(rhythm: ProactiveRhythm | undefined): ProactiveCadence {
  switch (rhythm) {
    case 'frequent':
      return '2h';
    case 'balanced':
      return '4h';
    case 'light':
      return 'twice_daily';
    default:
      return '4h';
  }
}

export function stepDownRhythm(rhythm: ProactiveRhythm): ProactiveRhythm {
  const idx = PROACTIVE_RHYTHM_ORDER.indexOf(rhythm);
  if (idx < 0 || idx >= PROACTIVE_RHYTHM_ORDER.length - 1) return 'light';
  return PROACTIVE_RHYTHM_ORDER[idx + 1]!;
}

/**
 * Computes a deterministic jitter offset in milliseconds within [-maxJitterMin, +maxJitterMin]
 * derived from an integer seed so repeated wakes avoid robotic top-of-the-hour cadence.
 */
function deterministicJitterMs(seed: number, maxJitterMinutes: number): number {
  if (maxJitterMinutes <= 0) return 0;
  const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453;
  const frac = x - Math.floor(x); // [0, 1)
  return Math.round((frac * 2 - 1) * maxJitterMinutes) * 60_000;
}

/**
 * Computes the next natural wake timestamp (ms) aligned to human rhythm presets,
 * respecting Quiet Hours and pulling forward when an Open Loop revisitAt is due sooner.
 */
export function computeNextRhythmWakeMs(params: {
  nowMs: number;
  rhythm: ProactiveRhythm;
  quietHours?: QuietHoursConfig;
  earliestLoopRevisitAt?: number;
  jitterSeed?: number;
}): number {
  const { nowMs, rhythm, quietHours, earliestLoopRevisitAt } = params;
  const seed = params.jitterSeed ?? Math.floor(nowMs / 60_000);
  const { minutes } = resolveLocalClockMinutes(nowMs, quietHours?.timeZone);
  const baseMinMs = Math.floor(nowMs / 60_000) * 60_000;

  let candidateMs: number;
  if (rhythm === 'frequent') {
    // Every ~1.75h with ±10m natural jitter
    const intervalMs = 105 * 60_000;
    candidateMs = baseMinMs + intervalMs + deterministicJitterMs(seed, 10);
  } else if (rhythm === 'balanced') {
    // Natural human rhythm windows: ~09:00, ~14:00, ~18:30 local time with ±15m jitter
    const windows = [9 * 60, 14 * 60, 18 * 60 + 30];
    const nextWindowMin = windows.find((w) => w > minutes + 25);
    const deltaMin = nextWindowMin !== undefined ? nextWindowMin - minutes : 24 * 60 - minutes + windows[0]!;
    candidateMs = baseMinMs + deltaMin * 60_000 + deterministicJitterMs(seed, 15);
  } else {
    // Light: once daily around 09:00 (or 30m after quiet hours end) with ±15m jitter
    const quietEnd = quietHours?.enabled ? parseClockMinutes(quietHours.end) : undefined;
    const anchorMin = quietEnd !== undefined ? (quietEnd + 30) % (24 * 60) : 9 * 60;
    const deltaMin = anchorMin > minutes + 30 ? anchorMin - minutes : 24 * 60 - minutes + anchorMin;
    candidateMs = baseMinMs + deltaMin * 60_000 + deterministicJitterMs(seed, 15);
  }

  // Pull forward if an open loop wants an earlier future revisit (never re-trigger on already-overdue loops).
  if (
    typeof earliestLoopRevisitAt === 'number' &&
    Number.isFinite(earliestLoopRevisitAt) &&
    earliestLoopRevisitAt > nowMs
  ) {
    const loopTarget = Math.max(nowMs + 5 * 60_000, earliestLoopRevisitAt);
    if (loopTarget < candidateMs) {
      candidateMs = loopTarget;
    }
  }

  // Ensure the scheduled wake never lands inside Quiet Hours.
  if (quietHours?.enabled && isInQuietHours(candidateMs, quietHours)) {
    const endMs = nextQuietWindowEndMs(candidateMs, quietHours);
    const jittered = endMs + Math.abs(deterministicJitterMs(seed + 1, 10));
    candidateMs = isInQuietHours(jittered, quietHours) ? endMs : jittered;
  }

  return Math.max(nowMs + 60_000, candidateMs);
}

/**
 * Computes the first active window on the NEXT local calendar day after `nowMs`,
 * respecting Quiet Hours so daily budget/cap pauses defer cleanly until tomorrow
 * instead of re-firing and logging every few minutes on the same day.
 */
export function nextDayActiveWindowMs(nowMs: number, quietHours?: QuietHoursConfig): number {
  const { minutes, dateKey } = resolveLocalClockMinutes(nowMs, quietHours?.timeZone);
  const baseMinMs = Math.floor(nowMs / 60_000) * 60_000;
  // Jump to local midnight of the next day (at least 1 minute into tomorrow).
  const minsUntilMidnight = Math.max(1, 24 * 60 - minutes);
  let targetMs = baseMinMs + minsUntilMidnight * 60_000;

  // Guard against DST transitions where 24*60 - minutes might still land on the same dateKey.
  for (let i = 0; i < 4; i++) {
    if (resolveLocalClockMinutes(targetMs, quietHours?.timeZone).dateKey !== dateKey) break;
    targetMs += 60 * 60_000;
  }

  if (quietHours?.enabled && isInQuietHours(targetMs, quietHours)) {
    targetMs = nextQuietWindowEndMs(targetMs, quietHours) + 5 * 60_000;
  } else if (!quietHours?.enabled) {
    // Without Quiet Hours configured, defer to a calm morning window (~09:00 local tomorrow).
    const tomorrowClock = resolveLocalClockMinutes(targetMs, quietHours?.timeZone);
    if (tomorrowClock.minutes < 9 * 60) {
      targetMs += (9 * 60 - tomorrowClock.minutes) * 60_000;
    }
  }
  return Math.max(nowMs + 60_000, targetMs);
}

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
  let target = base + Math.max(1, deltaMin) * 60_000;

  // Adjust for DST transitions (Fall-Back 25h night or Spring-Forward 23h night)
  // so the returned timestamp lands accurately on local `endMin` and never inside Quiet Hours.
  for (let pass = 0; pass < 3; pass++) {
    const clock = resolveLocalClockMinutes(target, config.timeZone);
    let diff = endMin - clock.minutes;
    if (diff > 12 * 60) diff -= 24 * 60;
    else if (diff < -12 * 60) diff += 24 * 60;
    if (diff === 0 && !isInQuietHours(target, config)) break;
    if (diff !== 0) {
      const candidate = target + diff * 60_000;
      if (candidate > nowMs && !isInQuietHours(candidate, config)) {
        target = candidate;
        continue;
      }
      // If `endMin` itself falls inside a Spring-Forward gap or still lands inside Quiet Hours, advance forward.
      if (diff > 0) {
        target = candidate;
        continue;
      }
    }
    if (isInQuietHours(target, config)) {
      target += 60 * 60_000;
    } else {
      break;
    }
  }
  return Math.max(nowMs + 60_000, target);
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
  const intent =
    obj.intent === 'alert' || obj.intent === 'follow_up' || obj.intent === 'insight' || obj.intent === 'check_in'
      ? obj.intent
      : undefined;
  return {
    id,
    kind: 'proactive_feedback',
    sourceKind,
    sourceKey,
    sourceLabel,
    ...(intent ? { intent } : {}),
    ...(typeof obj.reason === 'string' && obj.reason.trim() ? { reason: obj.reason.trim().slice(0, 240) } : {}),
    dataSources,
    actions,
    feedbackState,
    ...(feedbackState === 'acted' && typeof obj.actedActionId === 'string' && obj.actedActionId.trim()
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
