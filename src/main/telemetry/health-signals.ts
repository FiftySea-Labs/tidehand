/**
 * Pure domain mappers translating Desktop internal diagnostics, run lifecycle,
 * and remote-connection outcomes into strictly allowlisted Layer B telemetry events.
 *
 * Security invariant: NEVER copies free-form text, custom BOT/Flow/MCP names,
 * model URLs, hostnames, or raw error messages into any output field.
 */

import { SAFE_ERR_REF_RE, type TelemetryEvent } from '@tidehand/telemetry';
import type { PreviousExitReport, TraceSummarySnapshot } from '../../shared/diagnostics';
import type { Run, RunStep } from '../../shared/host';

const SLOW_TOOL_THRESHOLD_MS = 5_000;
const MAX_TOOL_EVENTS_PER_RUN = 5;

type ProviderType =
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

function normalizeSafeErrRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (SAFE_ERR_REF_RE.test(trimmed)) return trimmed;
  // Convert plain uppercase error codes like `MODEL_TIMEOUT` into `host/MODEL_TIMEOUT`.
  if (/^[A-Z0-9_.-]{2,48}$/.test(trimmed)) return `host/${trimmed}`;
  return undefined;
}

export function mapProviderType(actualModel?: Record<string, unknown>): ProviderType {
  const candidates = [
    actualModel?.provider,
    actualModel?.providerType,
    actualModel?.vendor,
    actualModel?.engine,
    actualModel?.runtime,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().toLowerCase());

  for (const c of candidates) {
    if (c.includes('anthropic') || c.includes('claude')) return 'anthropic';
    if (c.includes('codex')) return 'codex';
    if (c.includes('openai') || c.includes('gpt')) return 'openai';
    if (c.includes('google') || c.includes('gemini')) return 'google';
    if (c.includes('antigravity')) return 'antigravity';
    if (c.includes('opencode')) return 'opencode';
    if (c === 'pi' || c.includes('pi-')) return 'pi';
    if (c.includes('deepseek')) return 'deepseek';
    if (c.includes('openrouter')) return 'openrouter';
    if (c.includes('custom') || c.includes('compatible') || c.includes('ollama') || c.includes('local')) {
      return 'custom';
    }
  }
  return 'other';
}

function mapRunOutcome(status: Run['status']): 'succeeded' | 'failed' | 'cancelled' {
  if (status === 'succeeded' || status === 'partial') return 'succeeded';
  if (status === 'cancelled') return 'cancelled';
  return 'failed';
}

function mapFlowTrigger(run: Run): 'manual' | 'schedule' | 'webhook' {
  const trigger = String(run.request.trigger);
  if (trigger === 'schedule' || trigger === 'schedule_trial') return 'schedule';
  const originKind = typeof run.request.origin?.kind === 'string' ? run.request.origin.kind.toLowerCase() : '';
  if (trigger === 'webhook' || trigger === 'inbound_webhook' || originKind.includes('webhook')) return 'webhook';
  return 'manual';
}

export function classifyToolCategory(step: RunStep): 'builtin' | 'mcp' | 'browser' | 'skill' {
  const name = (step.name || '').toLowerCase();
  if (name.startsWith('mcp__') || name.startsWith('mcp:') || name.includes('mcp/')) return 'mcp';
  if (name.startsWith('browser_') || name.startsWith('browser.') || name.includes('playwright')) return 'browser';
  if (name.startsWith('skill_') || name.startsWith('skill.') || name.includes('use_skill')) return 'skill';
  return 'builtin';
}

export function buildUncleanExitEvent(
  report: PreviousExitReport | undefined,
  newCrashDumpsCount: number,
  nowMs: number = Date.now(),
): TelemetryEvent | null {
  if (!report) return null;
  if (report.kind !== 'abnormal-crash-or-hang' && report.kind !== 'shutdown-incomplete') {
    return null;
  }
  return {
    name: 'health_unclean_exit',
    ts: nowMs,
    props: {
      exitKind: report.kind,
      newCrashDumpsCount: Math.max(0, Math.min(1_000, Math.round(newCrashDumpsCount))),
      prevVersion: report.version || '0.0.0',
    },
  };
}

export function buildStartupHealthEvent(
  input: {
    startKind: 'cold' | 'warm';
    readyMs: number;
    dbInitMs?: number;
    workspaceReadyMs?: number;
    rosetta: boolean;
  },
  nowMs: number = Date.now(),
): TelemetryEvent {
  return {
    name: 'health_startup',
    ts: nowMs,
    props: {
      startKind: input.startKind,
      readyMs: Math.max(0, Math.round(input.readyMs)),
      ...(input.dbInitMs !== undefined ? { dbInitMs: Math.max(0, Math.round(input.dbInitMs)) } : {}),
      ...(input.workspaceReadyMs !== undefined
        ? { workspaceReadyMs: Math.max(0, Math.round(input.workspaceReadyMs)) }
        : {}),
      rosetta: input.rosetta,
    },
  };
}

/**
 * Maps a settled BOT or Flow run into 1 primary health event plus up to 5
 * failed/slow tool execution events (closed enums + safe errRefs only).
 */
export function buildRunHealthEvents(run: Run, nowMs: number = Date.now()): TelemetryEvent[] {
  const events: TelemetryEvent[] = [];
  const totalMs = Math.max(
    0,
    Math.round(
      run.timing?.durationMs ??
        (run.startedAt && run.endedAt && run.endedAt >= run.startedAt ? run.endedAt - run.startedAt : 0),
    ),
  );
  const outcome = mapRunOutcome(run.status);
  const errRef = normalizeSafeErrRef(run.errorDetail?.errRef ?? run.error);
  const steps = Array.isArray(run.steps) ? run.steps : [];

  if (run.request.executor.kind === 'flow') {
    const failedStep = steps.find((s) => s.status === 'failed');
    const failedStepKind = failedStep
      ? failedStep.kind === 'tool'
        ? 'tool'
        : failedStep.kind === 'child_run'
          ? 'agent'
          : 'other'
      : undefined;
    events.push({
      name: 'health_flow_run',
      ts: nowMs,
      props: {
        trigger: mapFlowTrigger(run),
        outcome,
        stepCount: steps.length,
        durationMs: totalMs,
        ...(failedStepKind ? { failedStepKind } : {}),
        ...(errRef ? { errRef } : {}),
      },
    });
  } else {
    const toolCallsCount = steps.filter((s) => s.kind === 'tool').length;
    events.push({
      name: 'health_turn_outcome',
      ts: nowMs,
      props: {
        providerType: mapProviderType(run.actualModel),
        outcome,
        ...(run.timing?.ttftMs !== undefined ? { ttftMs: Math.max(0, Math.round(run.timing.ttftMs)) } : {}),
        totalMs,
        toolCallsCount,
        ...(errRef ? { errRef } : {}),
      },
    });
  }

  let toolEventsAdded = 0;
  for (const step of steps) {
    if (toolEventsAdded >= MAX_TOOL_EVENTS_PER_RUN) break;
    if (step.kind !== 'tool') continue;
    const durationMs = step.endedAt && step.endedAt >= step.startedAt ? Math.round(step.endedAt - step.startedAt) : 0;
    const isFailed = step.status === 'failed';
    const isSlow = !isFailed && durationMs >= SLOW_TOOL_THRESHOLD_MS;
    if (!isFailed && !isSlow) continue;
    const stepErrRef = normalizeSafeErrRef(step.error);
    events.push({
      name: 'health_tool_execution',
      ts: nowMs,
      props: {
        toolCategory: classifyToolCategory(step),
        outcome: isFailed ? 'failed' : 'slow',
        durationMs,
        ...(stepErrRef ? { errRef: stepErrRef } : {}),
      },
    });
    toolEventsAdded += 1;
  }

  return events;
}

export function classifyRemoteConnectError(error: unknown): {
  failStage: 'dns' | 'ws' | 'auth' | 'e2ee' | 'timeout' | 'unknown';
  failCode: string;
} {
  const raw = error instanceof Error ? `${error.name} ${error.message}` : typeof error === 'string' ? error : '';
  const upper = raw.toUpperCase();
  if (upper.includes('ENOTFOUND') || upper.includes('EAI_AGAIN') || upper.includes('DNS')) {
    return { failStage: 'dns', failCode: 'remote/DNS_FAILED' };
  }
  if (upper.includes('TIMEOUT') || upper.includes('TIMEDOUT') || upper.includes('ABORT')) {
    return { failStage: 'timeout', failCode: 'remote/CONNECT_TIMEOUT' };
  }
  if (upper.includes('401') || upper.includes('403') || upper.includes('UNAUTHORIZED') || upper.includes('REVOKED')) {
    return { failStage: 'auth', failCode: 'remote/AUTH_REJECTED' };
  }
  if (
    upper.includes('HANDSHAKE') ||
    upper.includes('DECRYPT') ||
    upper.includes('SIGNATURE') ||
    upper.includes('E2EE')
  ) {
    return { failStage: 'e2ee', failCode: 'remote/E2EE_HANDSHAKE_FAILED' };
  }
  if (
    upper.includes('WS') ||
    upper.includes('SOCKET') ||
    upper.includes('ECONNREFUSED') ||
    upper.includes('ECONNRESET')
  ) {
    return { failStage: 'ws', failCode: 'remote/WS_FAILED' };
  }
  return { failStage: 'unknown', failCode: 'remote/CONNECT_FAILED' };
}

export function buildRemoteConnectHealthEvent(
  input: {
    route: 'lan' | 'overlay' | 'relay' | 'none';
    outcome: 'connected' | 'failed';
    isReconnect: boolean;
    totalMs: number;
    wsMs?: number;
    handshakeMs?: number;
    error?: unknown;
    networkType?: 'wifi' | 'cellular' | 'ethernet' | 'offline' | 'unknown';
  },
  nowMs: number = Date.now(),
): TelemetryEvent {
  const failure = input.outcome === 'failed' ? classifyRemoteConnectError(input.error) : undefined;
  return {
    name: 'health_remote_connect',
    ts: nowMs,
    props: {
      route: input.route,
      outcome: input.outcome,
      isReconnect: input.isReconnect,
      totalMs: Math.max(0, Math.round(input.totalMs)),
      ...(input.wsMs !== undefined ? { wsMs: Math.max(0, Math.round(input.wsMs)) } : {}),
      ...(input.handshakeMs !== undefined ? { handshakeMs: Math.max(0, Math.round(input.handshakeMs)) } : {}),
      ...(failure ? { failStage: failure.failStage, failCode: failure.failCode } : {}),
      ...(input.networkType ? { networkType: input.networkType } : {}),
    },
  };
}

export function buildDailyRuntimeHealthEvent(
  traceSummary: TraceSummarySnapshot,
  mainLoopP95Ms: number,
  rssMbP95: number,
  runsCount: number,
  nowMs: number = Date.now(),
): TelemetryEvent {
  const ipcEntries = traceSummary.entries.filter((e) => e.category === 'ipc');
  const ipcTotal = ipcEntries.reduce((sum, e) => sum + e.count, 0);
  const ipcErrors = ipcEntries.reduce((sum, e) => sum + e.errorCount, 0);
  const ipcSlowCount = traceSummary.entries
    .filter((e) => e.category === 'slow_op' || (e.category === 'ipc' && e.p95Ms >= 500))
    .reduce((sum, e) => sum + e.count, 0);

  return {
    name: 'health_daily_runtime',
    ts: nowMs,
    props: {
      mainLoopP95Ms: Math.max(0, Math.round(mainLoopP95Ms * 10) / 10),
      rssMbP95: Math.max(0, Math.round(rssMbP95)),
      ipcSlowCount,
      ipcErrorRate: ipcTotal > 0 ? Math.round((ipcErrors / ipcTotal) * 1000) / 1000 : 0,
      runsCount: Math.max(0, Math.round(runsCount)),
    },
  };
}
