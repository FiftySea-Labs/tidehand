/**
 * Strict closed-allowlist schema and runtime validators for TideHand telemetry.
 *
 * Security invariants:
 * - Zero arbitrary `Record<string, unknown>` fields: every event name and property
 *   is validated against closed enums, bounded numbers, or strict regexes.
 * - Any unknown key or out-of-range value is rejected/stripped at construction time,
 *   making accidental leakage of chat text, prompts, file paths, or secrets impossible.
 */

import { isValidInstallId } from './install-id';

export const TELEMETRY_ENVELOPE_VERSION = 1 as const;
export const MAX_EVENTS_PER_BATCH = 20;
export const MAX_BATCH_BYTES = 64 * 1024;

export const SURFACE_SCHEMA_VERSIONS = {
  desktop_main: 1,
  desktop_renderer: 1,
  mobile_ios: 1,
  mobile_android: 1,
} as const;

export type TelemetrySurface = keyof typeof SURFACE_SCHEMA_VERSIONS;
export type TelemetryBuildChannel = 'stable' | 'beta' | 'testflight' | 'apk' | 'dev';
export type TelemetryOs = 'darwin' | 'win32' | 'linux' | 'ios' | 'android';
export type TelemetryArch = 'arm64' | 'x64' | 'unknown';
export type TelemetryLocaleLang = 'en' | 'zh-CN' | 'other';

export const SAFE_ERR_REF_RE = /^[a-z0-9_.-]{1,32}\/[A-Z0-9_.-]{1,48}$/;
const SAFE_VERSION_RE = /^\d{1,4}\.\d{1,4}\.\d{1,6}(?:-[0-9A-Za-z.]{1,24})?$/;
const SAFE_COMMIT_RE = /^(?:[0-9a-f]{7}|unknown)$/;
const SAFE_OS_MAJOR_RE = /^[0-9]{1,3}(?:\.[0-9]{1,2})?$/;
const SAFE_OTA_ID_RE = /^[0-9A-Za-z._-]{1,40}$/;

const SURFACES = new Set<string>(Object.keys(SURFACE_SCHEMA_VERSIONS));
const CHANNELS = new Set<string>(['stable', 'beta', 'testflight', 'apk', 'dev']);
const OSES = new Set<string>(['darwin', 'win32', 'linux', 'ios', 'android']);
const ARCHS = new Set<string>(['arm64', 'x64', 'unknown']);
const LANGS = new Set<string>(['en', 'zh-CN', 'other']);

const ROUTES = new Set<string>(['lan', 'overlay', 'relay', 'none']);
const FAIL_STAGES = new Set<string>(['dns', 'ws', 'auth', 'e2ee', 'timeout', 'unknown']);
const NETWORK_TYPES = new Set<string>(['wifi', 'cellular', 'ethernet', 'offline', 'unknown']);
const PROVIDER_TYPES = new Set<string>([
  'anthropic',
  'openai',
  'google',
  'codex',
  'pi',
  'opencode',
  'antigravity',
  'deepseek',
  'openrouter',
  'custom',
  'other',
]);
const OUTCOMES_RUN = new Set<string>(['succeeded', 'failed', 'cancelled']);
const FLOW_TRIGGERS = new Set<string>(['manual', 'schedule', 'webhook']);
const STEP_KINDS = new Set<string>(['llm', 'agent', 'condition', 'approval', 'tool', 'output', 'other']);
const TOOL_CATEGORIES = new Set<string>(['builtin', 'mcp', 'browser', 'skill']);
const THEME_MODES = new Set<string>(['auto', 'light', 'dark']);
const THEME_PRESETS = new Set<string>(['stone', 'paper', 'slate', 'sage', 'high-contrast', 'custom']);

export type TelemetryEvent =
  | {
      name: 'health_startup';
      ts: number;
      props: {
        startKind: 'cold' | 'warm';
        readyMs: number;
        dbInitMs?: number;
        workspaceReadyMs?: number;
        rosetta: boolean;
      };
    }
  | {
      name: 'health_unclean_exit';
      ts: number;
      props: {
        exitKind: 'abnormal-crash-or-hang' | 'shutdown-incomplete';
        newCrashDumpsCount: number;
        prevVersion: string;
      };
    }
  | {
      name: 'health_remote_connect';
      ts: number;
      props: {
        route: 'lan' | 'overlay' | 'relay' | 'none';
        outcome: 'connected' | 'failed';
        isReconnect: boolean;
        totalMs: number;
        wsMs?: number;
        handshakeMs?: number;
        failStage?: 'dns' | 'ws' | 'auth' | 'e2ee' | 'timeout' | 'unknown';
        failCode?: string;
        networkType?: 'wifi' | 'cellular' | 'ethernet' | 'offline' | 'unknown';
      };
    }
  | {
      name: 'health_turn_outcome';
      ts: number;
      props: {
        providerType:
          | 'anthropic'
          | 'openai'
          | 'google'
          | 'codex'
          | 'pi'
          | 'opencode'
          | 'antigravity'
          | 'deepseek'
          | 'openrouter'
          | 'custom'
          | 'other';
        outcome: 'succeeded' | 'failed' | 'cancelled';
        ttftMs?: number;
        totalMs: number;
        toolCallsCount: number;
        errRef?: string;
      };
    }
  | {
      name: 'health_flow_run';
      ts: number;
      props: {
        trigger: 'manual' | 'schedule' | 'webhook';
        outcome: 'succeeded' | 'failed' | 'cancelled';
        stepCount: number;
        durationMs: number;
        failedStepKind?: 'llm' | 'agent' | 'condition' | 'approval' | 'tool' | 'output' | 'other';
        errRef?: string;
      };
    }
  | {
      name: 'health_tool_execution';
      ts: number;
      props: {
        toolCategory: 'builtin' | 'mcp' | 'browser' | 'skill';
        outcome: 'failed' | 'slow';
        durationMs: number;
        errRef?: string;
      };
    }
  | {
      name: 'health_daily_runtime';
      ts: number;
      props: {
        mainLoopP95Ms: number;
        rssMbP95: number;
        ipcSlowCount: number;
        ipcErrorRate: number;
        runsCount: number;
      };
    }
  | {
      name: 'app_active';
      ts: number;
      props: {
        trigger: 'launch' | 'interaction' | 'running';
      };
    }
  | {
      name: 'app_upgraded';
      ts: number;
      props: {
        fromVersion: string;
        toVersion: string;
        source: 'native' | 'ota';
      };
    }
  | {
      name: 'onboarding_step';
      ts: number;
      props: {
        step: 'opened' | 'model_configured' | 'first_turn_sent' | 'mobile_paired';
      };
    }
  | {
      name: 'feature_used_daily';
      ts: number;
      props: {
        usedBot: boolean;
        usedFlow: boolean;
        usedGroupChat: boolean;
        usedMcp: boolean;
        usedSkill: boolean;
        usedLibrary: boolean;
        usedRemoteMobile: boolean;
        usedProactiveTrigger: boolean;
        themeMode: 'auto' | 'light' | 'dark';
        themePreset: 'stone' | 'paper' | 'slate' | 'sage' | 'high-contrast' | 'custom';
        language: TelemetryLocaleLang;
      };
    }
  | {
      name: 'pairing_outcome';
      ts: number;
      props: {
        route: 'lan' | 'relay';
        method: 'qr' | 'manual';
        outcome: 'succeeded' | 'failed';
        failCode?: string;
      };
    }
  | {
      name: 'telemetry_preference_changed';
      ts: number;
      props: {
        target: 'diagnostics' | 'crash';
        to: 'on' | 'off';
      };
    };

export interface TelemetryEnvelope {
  schemaVersion: 1;
  surface: TelemetrySurface;
  surfaceSchemaVersion: number;
  installId: string;
  appVersion: string;
  gitCommit: string;
  buildChannel: TelemetryBuildChannel;
  os: TelemetryOs;
  osVersionMajor: string;
  arch: TelemetryArch;
  localeLang: TelemetryLocaleLang;
  otaUpdateId?: string;
  events: TelemetryEvent[];
}

function boundedNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return Math.round(value * 1000) / 1000;
}

function boundedInt(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function safeEnum<T extends string>(value: unknown, set: ReadonlySet<string>): T | null {
  return typeof value === 'string' && set.has(value) ? (value as T) : null;
}

function safeErrRef(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_ERR_REF_RE.test(trimmed) ? trimmed : undefined;
}

function safeVersion(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SAFE_VERSION_RE.test(trimmed) ? trimmed : null;
}

/**
 * Validates and rebuilds a telemetry event from untrusted input, strictly dropping
 * any non-allowlisted property. Returns `null` if required fields fail validation.
 */
export function sanitizeTelemetryEvent(raw: unknown): TelemetryEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const ts = boundedInt(rec.ts, 1_577_836_800_000, 4_102_444_800_000);
  if (ts === null) return null;
  const props = rec.props;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return null;
  const p = props as Record<string, unknown>;

  switch (rec.name) {
    case 'health_startup': {
      const startKind = p.startKind === 'cold' || p.startKind === 'warm' ? p.startKind : null;
      const readyMs = boundedInt(p.readyMs, 0, 3_600_000);
      if (!startKind || readyMs === null || typeof p.rosetta !== 'boolean') return null;
      const dbInitMs = p.dbInitMs !== undefined ? boundedInt(p.dbInitMs, 0, 3_600_000) : null;
      const workspaceReadyMs = p.workspaceReadyMs !== undefined ? boundedInt(p.workspaceReadyMs, 0, 3_600_000) : null;
      return {
        name: 'health_startup',
        ts,
        props: {
          startKind,
          readyMs,
          ...(dbInitMs !== null ? { dbInitMs } : {}),
          ...(workspaceReadyMs !== null ? { workspaceReadyMs } : {}),
          rosetta: p.rosetta,
        },
      };
    }
    case 'health_unclean_exit': {
      const exitKind =
        p.exitKind === 'abnormal-crash-or-hang' || p.exitKind === 'shutdown-incomplete' ? p.exitKind : null;
      const newCrashDumpsCount = boundedInt(p.newCrashDumpsCount, 0, 1_000);
      const prevVersion = safeVersion(p.prevVersion);
      if (!exitKind || newCrashDumpsCount === null || !prevVersion) return null;
      return { name: 'health_unclean_exit', ts, props: { exitKind, newCrashDumpsCount, prevVersion } };
    }
    case 'health_remote_connect': {
      const route = safeEnum<'lan' | 'overlay' | 'relay' | 'none'>(p.route, ROUTES);
      const outcome = p.outcome === 'connected' || p.outcome === 'failed' ? p.outcome : null;
      const totalMs = boundedInt(p.totalMs, 0, 3_600_000);
      if (!route || !outcome || typeof p.isReconnect !== 'boolean' || totalMs === null) return null;
      const wsMs = p.wsMs !== undefined ? boundedInt(p.wsMs, 0, 3_600_000) : null;
      const handshakeMs = p.handshakeMs !== undefined ? boundedInt(p.handshakeMs, 0, 3_600_000) : null;
      const failStage = safeEnum<'dns' | 'ws' | 'auth' | 'e2ee' | 'timeout' | 'unknown'>(p.failStage, FAIL_STAGES);
      const failCode = safeErrRef(p.failCode);
      const networkType = safeEnum<'wifi' | 'cellular' | 'ethernet' | 'offline' | 'unknown'>(
        p.networkType,
        NETWORK_TYPES,
      );
      return {
        name: 'health_remote_connect',
        ts,
        props: {
          route,
          outcome,
          isReconnect: p.isReconnect,
          totalMs,
          ...(wsMs !== null ? { wsMs } : {}),
          ...(handshakeMs !== null ? { handshakeMs } : {}),
          ...(failStage ? { failStage } : {}),
          ...(failCode ? { failCode } : {}),
          ...(networkType ? { networkType } : {}),
        },
      };
    }
    case 'health_turn_outcome': {
      const providerType = safeEnum<
        | 'anthropic'
        | 'openai'
        | 'google'
        | 'codex'
        | 'pi'
        | 'opencode'
        | 'antigravity'
        | 'deepseek'
        | 'openrouter'
        | 'custom'
        | 'other'
      >(p.providerType, PROVIDER_TYPES);
      const outcome = safeEnum<'succeeded' | 'failed' | 'cancelled'>(p.outcome, OUTCOMES_RUN);
      const totalMs = boundedInt(p.totalMs, 0, 86_400_000);
      const toolCallsCount = boundedInt(p.toolCallsCount, 0, 10_000);
      if (!providerType || !outcome || totalMs === null || toolCallsCount === null) return null;
      const ttftMs = p.ttftMs !== undefined ? boundedInt(p.ttftMs, 0, 3_600_000) : null;
      const errRef = safeErrRef(p.errRef);
      return {
        name: 'health_turn_outcome',
        ts,
        props: {
          providerType,
          outcome,
          ...(ttftMs !== null ? { ttftMs } : {}),
          totalMs,
          toolCallsCount,
          ...(errRef ? { errRef } : {}),
        },
      };
    }
    case 'health_flow_run': {
      const trigger = safeEnum<'manual' | 'schedule' | 'webhook'>(p.trigger, FLOW_TRIGGERS);
      const outcome = safeEnum<'succeeded' | 'failed' | 'cancelled'>(p.outcome, OUTCOMES_RUN);
      const stepCount = boundedInt(p.stepCount, 0, 1_000);
      const durationMs = boundedInt(p.durationMs, 0, 86_400_000);
      if (!trigger || !outcome || stepCount === null || durationMs === null) return null;
      const failedStepKind = safeEnum<'llm' | 'agent' | 'condition' | 'approval' | 'tool' | 'output' | 'other'>(
        p.failedStepKind,
        STEP_KINDS,
      );
      const errRef = safeErrRef(p.errRef);
      return {
        name: 'health_flow_run',
        ts,
        props: {
          trigger,
          outcome,
          stepCount,
          durationMs,
          ...(failedStepKind ? { failedStepKind } : {}),
          ...(errRef ? { errRef } : {}),
        },
      };
    }
    case 'health_tool_execution': {
      const toolCategory = safeEnum<'builtin' | 'mcp' | 'browser' | 'skill'>(p.toolCategory, TOOL_CATEGORIES);
      const outcome = p.outcome === 'failed' || p.outcome === 'slow' ? p.outcome : null;
      const durationMs = boundedInt(p.durationMs, 0, 3_600_000);
      if (!toolCategory || !outcome || durationMs === null) return null;
      const errRef = safeErrRef(p.errRef);
      return {
        name: 'health_tool_execution',
        ts,
        props: { toolCategory, outcome, durationMs, ...(errRef ? { errRef } : {}) },
      };
    }
    case 'health_daily_runtime': {
      const mainLoopP95Ms = boundedNumber(p.mainLoopP95Ms, 0, 600_000);
      const rssMbP95 = boundedInt(p.rssMbP95, 0, 1_000_000);
      const ipcSlowCount = boundedInt(p.ipcSlowCount, 0, 1_000_000);
      const ipcErrorRate = boundedNumber(p.ipcErrorRate, 0, 1);
      const runsCount = boundedInt(p.runsCount, 0, 1_000_000);
      if (
        mainLoopP95Ms === null ||
        rssMbP95 === null ||
        ipcSlowCount === null ||
        ipcErrorRate === null ||
        runsCount === null
      ) {
        return null;
      }
      return {
        name: 'health_daily_runtime',
        ts,
        props: { mainLoopP95Ms, rssMbP95, ipcSlowCount, ipcErrorRate, runsCount },
      };
    }
    case 'app_active': {
      const trigger =
        p.trigger === 'launch' || p.trigger === 'interaction' || p.trigger === 'running' ? p.trigger : null;
      if (!trigger) return null;
      return { name: 'app_active', ts, props: { trigger } };
    }
    case 'app_upgraded': {
      const fromVersion = safeVersion(p.fromVersion);
      const toVersion = safeVersion(p.toVersion);
      const source = p.source === 'native' || p.source === 'ota' ? p.source : null;
      if (!fromVersion || !toVersion || !source) return null;
      return { name: 'app_upgraded', ts, props: { fromVersion, toVersion, source } };
    }
    case 'onboarding_step': {
      const step =
        p.step === 'opened' ||
        p.step === 'model_configured' ||
        p.step === 'first_turn_sent' ||
        p.step === 'mobile_paired'
          ? p.step
          : null;
      if (!step) return null;
      return { name: 'onboarding_step', ts, props: { step } };
    }
    case 'feature_used_daily': {
      const boolKeys = [
        'usedBot',
        'usedFlow',
        'usedGroupChat',
        'usedMcp',
        'usedSkill',
        'usedLibrary',
        'usedRemoteMobile',
        'usedProactiveTrigger',
      ] as const;
      for (const k of boolKeys) {
        if (typeof p[k] !== 'boolean') return null;
      }
      const themeMode = safeEnum<'auto' | 'light' | 'dark'>(p.themeMode, THEME_MODES);
      const themePreset = safeEnum<'stone' | 'paper' | 'slate' | 'sage' | 'high-contrast' | 'custom'>(
        p.themePreset,
        THEME_PRESETS,
      );
      const language = safeEnum<TelemetryLocaleLang>(p.language, LANGS);
      if (!themeMode || !themePreset || !language) return null;
      return {
        name: 'feature_used_daily',
        ts,
        props: {
          usedBot: p.usedBot as boolean,
          usedFlow: p.usedFlow as boolean,
          usedGroupChat: p.usedGroupChat as boolean,
          usedMcp: p.usedMcp as boolean,
          usedSkill: p.usedSkill as boolean,
          usedLibrary: p.usedLibrary as boolean,
          usedRemoteMobile: p.usedRemoteMobile as boolean,
          usedProactiveTrigger: p.usedProactiveTrigger as boolean,
          themeMode,
          themePreset,
          language,
        },
      };
    }
    case 'pairing_outcome': {
      const route = p.route === 'lan' || p.route === 'relay' ? p.route : null;
      const method = p.method === 'qr' || p.method === 'manual' ? p.method : null;
      const outcome = p.outcome === 'succeeded' || p.outcome === 'failed' ? p.outcome : null;
      if (!route || !method || !outcome) return null;
      const failCode = safeErrRef(p.failCode);
      return { name: 'pairing_outcome', ts, props: { route, method, outcome, ...(failCode ? { failCode } : {}) } };
    }
    case 'telemetry_preference_changed': {
      const target = p.target === 'diagnostics' || p.target === 'crash' ? p.target : null;
      const to = p.to === 'on' || p.to === 'off' ? p.to : null;
      if (!target || !to) return null;
      return { name: 'telemetry_preference_changed', ts, props: { target, to } };
    }
    default:
      return null;
  }
}

/**
 * Validates and rebuilds an entire telemetry batch envelope.
 */
export function sanitizeTelemetryEnvelope(raw: unknown): TelemetryEnvelope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec.schemaVersion !== TELEMETRY_ENVELOPE_VERSION) return null;
  const surface = safeEnum<TelemetrySurface>(rec.surface, SURFACES);
  const surfaceSchemaVersion = boundedInt(rec.surfaceSchemaVersion, 1, 1_000);
  const appVersion = safeVersion(rec.appVersion);
  const gitCommit = typeof rec.gitCommit === 'string' && SAFE_COMMIT_RE.test(rec.gitCommit) ? rec.gitCommit : null;
  const buildChannel = safeEnum<TelemetryBuildChannel>(rec.buildChannel, CHANNELS);
  const os = safeEnum<TelemetryOs>(rec.os, OSES);
  const osVersionMajor =
    typeof rec.osVersionMajor === 'string' && SAFE_OS_MAJOR_RE.test(rec.osVersionMajor) ? rec.osVersionMajor : null;
  const arch = safeEnum<TelemetryArch>(rec.arch, ARCHS);
  const localeLang = safeEnum<TelemetryLocaleLang>(rec.localeLang, LANGS);
  const otaUpdateId =
    rec.otaUpdateId === undefined
      ? undefined
      : typeof rec.otaUpdateId === 'string' && SAFE_OTA_ID_RE.test(rec.otaUpdateId)
        ? rec.otaUpdateId
        : null;

  if (
    !surface ||
    surfaceSchemaVersion === null ||
    !isValidInstallId(rec.installId) ||
    !appVersion ||
    !gitCommit ||
    !buildChannel ||
    !os ||
    !osVersionMajor ||
    !arch ||
    !localeLang ||
    otaUpdateId === null ||
    !Array.isArray(rec.events) ||
    rec.events.length === 0 ||
    rec.events.length > MAX_EVENTS_PER_BATCH
  ) {
    return null;
  }

  const events: TelemetryEvent[] = [];
  for (const item of rec.events) {
    const clean = sanitizeTelemetryEvent(item);
    if (!clean) return null;
    events.push(clean);
  }

  const envelope: TelemetryEnvelope = {
    schemaVersion: 1,
    surface,
    surfaceSchemaVersion,
    installId: rec.installId,
    appVersion,
    gitCommit,
    buildChannel,
    os,
    osVersionMajor,
    arch,
    localeLang,
    ...(otaUpdateId !== undefined ? { otaUpdateId } : {}),
    events,
  };

  if (JSON.stringify(envelope).length > MAX_BATCH_BYTES) return null;
  return envelope;
}
