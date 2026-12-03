/**
 * Layer C lightweight product analytics trackers for TideHand.
 *
 * Privacy & deduplication invariants:
 * - Zero background idle timers: `ActivityTracker` only emits when real user
 *   launch/interaction or active runs occur, throttled to 30 minutes with
 *   local-midnight rollover.
 * - `DailyFeatureTracker` emits at most 1 deduplicated `feature_used_daily`
 *   boolean bitmap per local calendar day.
 * - `OnboardingTracker` emits each milestone at most once per anonymous install.
 * - `detectAppUpgrade` emits only on genuine version/OTA transitions, never on
 *   initial fresh install.
 */

import { sanitizeTelemetryEvent, type TelemetryEvent, type TelemetryLocaleLang } from './schema';

export const ACTIVITY_THROTTLE_MS = 30 * 60 * 1000;

export type AppActiveTrigger = 'launch' | 'interaction' | 'running';
export type OnboardingStepName = 'opened' | 'model_configured' | 'first_turn_sent' | 'mobile_paired';
export type DailyFeatureKey =
  | 'bot'
  | 'flow'
  | 'groupChat'
  | 'mcp'
  | 'skill'
  | 'library'
  | 'remoteMobile'
  | 'proactiveTrigger';

export type TelemetryThemeMode = 'auto' | 'light' | 'dark';
export type TelemetryThemePreset = 'stone' | 'paper' | 'slate' | 'sage' | 'high-contrast' | 'custom';

export interface DailyFeatureAppearance {
  themeMode: TelemetryThemeMode;
  themePreset: TelemetryThemePreset;
  language: TelemetryLocaleLang;
}

export interface DailyFeatureFlags {
  usedBot: boolean;
  usedFlow: boolean;
  usedGroupChat: boolean;
  usedMcp: boolean;
  usedSkill: boolean;
  usedLibrary: boolean;
  usedRemoteMobile: boolean;
  usedProactiveTrigger: boolean;
}

const VALID_ONBOARDING_STEPS = new Set<OnboardingStepName>([
  'opened',
  'model_configured',
  'first_turn_sent',
  'mobile_paired',
]);

/**
 * Formats an epoch timestamp as a local calendar date (`YYYY-MM-DD`).
 */
export function formatLocalDateKey(nowMs: number): string {
  const d = new Date(nowMs);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function normalizeTelemetryThemeMode(raw: string | undefined): TelemetryThemeMode {
  if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw;
  return 'auto';
}

export function normalizeTelemetryThemePreset(raw: string | undefined): TelemetryThemePreset {
  if (
    raw === 'stone' ||
    raw === 'paper' ||
    raw === 'slate' ||
    raw === 'sage' ||
    raw === 'high-contrast' ||
    raw === 'custom'
  ) {
    return raw;
  }
  return 'stone';
}

export function normalizeTelemetryLanguage(raw: string | undefined): TelemetryLocaleLang {
  if (raw === 'en' || raw === 'zh-CN') return raw;
  return 'other';
}

/**
 * 30-minute real-interaction / active-run throttled `app_active` tracker with
 * local-midnight rollover. Contains zero timers so overnight idle sessions emit
 * zero activity pulses.
 */
export class ActivityTracker {
  private lastEmittedAtMs: number | null = null;
  private lastEmittedDateKey: string | null = null;
  private readonly throttleMs: number;
  private readonly formatDate: (ms: number) => string;

  constructor(options: { throttleMs?: number; formatDate?: (ms: number) => string } = {}) {
    this.throttleMs = options.throttleMs ?? ACTIVITY_THROTTLE_MS;
    this.formatDate = options.formatDate ?? formatLocalDateKey;
  }

  record(trigger: AppActiveTrigger, nowMs: number = Date.now()): TelemetryEvent | null {
    const dateKey = this.formatDate(nowMs);
    const rolledOver = this.lastEmittedDateKey !== null && this.lastEmittedDateKey !== dateKey;
    const withinThrottle =
      this.lastEmittedAtMs !== null && !rolledOver && nowMs - this.lastEmittedAtMs < this.throttleMs;
    if (withinThrottle) return null;

    const event = sanitizeTelemetryEvent({
      name: 'app_active',
      ts: nowMs,
      props: { trigger },
    });
    if (!event) return null;

    this.lastEmittedAtMs = nowMs;
    this.lastEmittedDateKey = dateKey;
    return event;
  }

  reset(): void {
    this.lastEmittedAtMs = null;
    this.lastEmittedDateKey = null;
  }
}

function emptyFeatureFlags(): DailyFeatureFlags {
  return {
    usedBot: false,
    usedFlow: false,
    usedGroupChat: false,
    usedMcp: false,
    usedSkill: false,
    usedLibrary: false,
    usedRemoteMobile: false,
    usedProactiveTrigger: false,
  };
}

/**
 * Tracks deduplicated per-local-day feature adoption booleans and emits at most
 * one `feature_used_daily` event per local calendar day.
 */
export class DailyFeatureTracker {
  private flags: DailyFeatureFlags = emptyFeatureFlags();
  private currentDateKey: string | null = null;
  private lastEmittedDateKey: string | null;
  private hasActivity = false;
  private readonly formatDate: (ms: number) => string;

  constructor(options: { lastEmittedDateKey?: string | null; formatDate?: (ms: number) => string } = {}) {
    this.lastEmittedDateKey = options.lastEmittedDateKey ?? null;
    this.formatDate = options.formatDate ?? formatLocalDateKey;
  }

  setLastEmittedDateKey(dateKey: string | null): void {
    this.lastEmittedDateKey = dateKey;
  }

  /**
   * Marks a feature as used today. If the local calendar date rolled over since
   * the previous mark, returns the finalized event for the prior day so callers
   * can enqueue it immediately.
   */
  mark(
    feature: DailyFeatureKey,
    appearance: DailyFeatureAppearance,
    nowMs: number = Date.now(),
  ): { event: TelemetryEvent; dateKey: string } | null {
    const today = this.formatDate(nowMs);
    let rolloverEmission: { event: TelemetryEvent; dateKey: string } | null = null;

    if (this.currentDateKey !== null && this.currentDateKey !== today) {
      rolloverEmission = this.flushForDate(this.currentDateKey, appearance, nowMs);
      this.flags = emptyFeatureFlags();
      this.hasActivity = false;
    }

    this.currentDateKey = today;
    this.hasActivity = true;
    switch (feature) {
      case 'bot':
        this.flags.usedBot = true;
        break;
      case 'flow':
        this.flags.usedFlow = true;
        break;
      case 'groupChat':
        this.flags.usedGroupChat = true;
        break;
      case 'mcp':
        this.flags.usedMcp = true;
        break;
      case 'skill':
        this.flags.usedSkill = true;
        break;
      case 'library':
        this.flags.usedLibrary = true;
        break;
      case 'remoteMobile':
        this.flags.usedRemoteMobile = true;
        break;
      case 'proactiveTrigger':
        this.flags.usedProactiveTrigger = true;
        break;
    }
    return rolloverEmission;
  }

  /**
   * Flushes today's deduplicated feature bitmap if any activity was recorded
   * and today has not already been emitted.
   */
  flush(
    appearance: DailyFeatureAppearance,
    nowMs: number = Date.now(),
  ): { event: TelemetryEvent; dateKey: string } | null {
    const dateKey = this.currentDateKey ?? this.formatDate(nowMs);
    return this.flushForDate(dateKey, appearance, nowMs);
  }

  private flushForDate(
    dateKey: string,
    appearance: DailyFeatureAppearance,
    nowMs: number,
  ): { event: TelemetryEvent; dateKey: string } | null {
    if (!this.hasActivity) return null;
    if (this.lastEmittedDateKey === dateKey) return null;

    const event = sanitizeTelemetryEvent({
      name: 'feature_used_daily',
      ts: nowMs,
      props: {
        ...this.flags,
        themeMode: appearance.themeMode,
        themePreset: appearance.themePreset,
        language: appearance.language,
      },
    });
    if (!event) return null;

    this.lastEmittedDateKey = dateKey;
    return { event, dateKey };
  }
}

/**
 * Deduplicates onboarding funnel steps so each milestone is emitted at most
 * once per anonymous install.
 */
export class OnboardingTracker {
  private readonly completed = new Set<OnboardingStepName>();

  constructor(initialSteps: readonly string[] = []) {
    this.hydrate(initialSteps);
  }

  hydrate(steps: readonly string[]): void {
    this.completed.clear();
    for (const s of steps) {
      if (VALID_ONBOARDING_STEPS.has(s as OnboardingStepName)) {
        this.completed.add(s as OnboardingStepName);
      }
    }
  }

  has(step: OnboardingStepName): boolean {
    return this.completed.has(step);
  }

  mark(
    step: OnboardingStepName,
    nowMs: number = Date.now(),
  ): { event: TelemetryEvent; completedSteps: OnboardingStepName[] } | null {
    if (!VALID_ONBOARDING_STEPS.has(step) || this.completed.has(step)) return null;
    const event = sanitizeTelemetryEvent({
      name: 'onboarding_step',
      ts: nowMs,
      props: { step },
    });
    if (!event) return null;
    this.completed.add(step);
    return {
      event,
      completedSteps: [...this.completed],
    };
  }
}

/**
 * Emits an `app_upgraded` event only when a genuine native version or OTA
 * update transition occurs (never on initial install when `prevVersion` is absent).
 */
export function detectAppUpgrade(input: {
  prevVersion?: string;
  currentVersion: string;
  source: 'native' | 'ota';
  prevOtaId?: string;
  currentOtaId?: string;
  nowMs?: number;
}): TelemetryEvent | null {
  const prev = input.prevVersion?.trim();
  const curr = input.currentVersion.trim();
  if (!curr) return null;
  if (input.source === 'ota') {
    const prevOta = input.prevOtaId?.trim();
    const currOta = input.currentOtaId?.trim();
    if (!prevOta || !currOta || prevOta === currOta) return null;
    return sanitizeTelemetryEvent({
      name: 'app_upgraded',
      ts: input.nowMs ?? Date.now(),
      props: {
        fromVersion: prev || curr,
        toVersion: curr,
        source: 'ota',
      },
    });
  }
  if (!prev || prev === curr) return null;
  return sanitizeTelemetryEvent({
    name: 'app_upgraded',
    ts: input.nowMs ?? Date.now(),
    props: {
      fromVersion: prev,
      toVersion: curr,
      source: 'native',
    },
  });
}

/**
 * Builds a strictly sanitized `pairing_outcome` event.
 */
export function buildPairingOutcomeEvent(input: {
  route: 'lan' | 'relay';
  method: 'qr' | 'manual';
  outcome: 'succeeded' | 'failed';
  failCode?: string;
  nowMs?: number;
}): TelemetryEvent | null {
  return sanitizeTelemetryEvent({
    name: 'pairing_outcome',
    ts: input.nowMs ?? Date.now(),
    props: {
      route: input.route,
      method: input.method,
      outcome: input.outcome,
      ...(input.failCode ? { failCode: input.failCode } : {}),
    },
  });
}
