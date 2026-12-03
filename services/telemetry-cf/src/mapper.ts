/**
 * Maps strictly validated `@tidehand/telemetry` envelopes into the unified
 * Cloudflare Workers Analytics Engine column schema shared across client
 * telemetry and Relay/Push server SLA metrics.
 *
 * Column layout:
 * - index1: event_name
 * - blob1:  surface
 * - blob2:  app_version
 * - blob3:  build_channel
 * - blob4:  os
 * - blob5:  arch
 * - blob6:  country (2-letter ISO code only; NEVER raw IP)
 * - blob7:  install_id (anonymous UUIDv4 for client events; "" for server)
 * - blob8:  outcome
 * - blob9:  dim1 (route / providerType / trigger / source / target)
 * - blob10: dim2 (failStage / toolCategory / exitKind / step / method / to)
 * - blob11: err_ref (safe domain/CODE or "")
 * - blob12: extra_flags (compact JSON for feature_used_daily or otaUpdateId)
 * - double1: duration_ms (totalMs / readyMs / durationMs)
 * - double2: sub_latency_ms (ttftMs / handshakeMs / dbInitMs / wsMs)
 * - double3: count_metric (toolCallsCount / stepCount / newCrashDumpsCount / ipcSlowCount)
 * - double4: resource_metric (rssMbP95 / mainLoopP95Ms / ipcErrorRate)
 * - double5: sample_weight (1)
 */

import type { TelemetryEnvelope, TelemetryEvent } from '@tidehand/telemetry';
import type { TelemetryAnalyticsPoint } from './types';

const COUNTRY_CODE_RE = /^[A-Z]{2}$/;

export function normalizeCountryCode(raw: unknown): string {
  if (typeof raw !== 'string') return 'XX';
  const upper = raw.trim().toUpperCase();
  return COUNTRY_CODE_RE.test(upper) ? upper : 'XX';
}

export function mapTelemetryEventToDataPoint(
  envelope: TelemetryEnvelope,
  event: TelemetryEvent,
  countryCode: string,
): TelemetryAnalyticsPoint {
  const country = normalizeCountryCode(countryCode);
  let outcome = '';
  let dim1 = '';
  let dim2 = '';
  let errRef = '';
  let extraFlags = envelope.otaUpdateId ? `ota:${envelope.otaUpdateId}` : '';
  let d1 = 0;
  let d2 = 0;
  let d3 = 0;
  let d4 = 0;

  switch (event.name) {
    case 'health_startup':
      outcome = 'succeeded';
      dim1 = event.props.startKind;
      dim2 = event.props.rosetta ? 'rosetta' : 'native';
      d1 = event.props.readyMs;
      d2 = event.props.dbInitMs ?? 0;
      d3 = event.props.workspaceReadyMs ?? 0;
      break;
    case 'health_unclean_exit':
      outcome = 'failed';
      dim1 = event.props.prevVersion;
      dim2 = event.props.exitKind;
      d3 = event.props.newCrashDumpsCount;
      break;
    case 'health_remote_connect':
      outcome = event.props.outcome;
      dim1 = event.props.route;
      dim2 = event.props.failStage ?? (event.props.isReconnect ? 'reconnect' : 'initial');
      errRef = event.props.failCode ?? '';
      if (event.props.networkType) extraFlags = event.props.networkType;
      d1 = event.props.totalMs;
      d2 = event.props.handshakeMs ?? event.props.wsMs ?? 0;
      d3 = event.props.isReconnect ? 1 : 0;
      break;
    case 'health_turn_outcome':
      outcome = event.props.outcome;
      dim1 = event.props.providerType;
      errRef = event.props.errRef ?? '';
      d1 = event.props.totalMs;
      d2 = event.props.ttftMs ?? 0;
      d3 = event.props.toolCallsCount;
      break;
    case 'health_flow_run':
      outcome = event.props.outcome;
      dim1 = event.props.trigger;
      dim2 = event.props.failedStepKind ?? '';
      errRef = event.props.errRef ?? '';
      d1 = event.props.durationMs;
      d3 = event.props.stepCount;
      break;
    case 'health_tool_execution':
      outcome = event.props.outcome;
      dim1 = event.props.toolCategory;
      errRef = event.props.errRef ?? '';
      d1 = event.props.durationMs;
      break;
    case 'health_daily_runtime':
      outcome = 'ok';
      d1 = event.props.mainLoopP95Ms;
      d2 = event.props.ipcErrorRate;
      d3 = event.props.ipcSlowCount;
      d4 = event.props.rssMbP95;
      extraFlags = `runs:${event.props.runsCount}`;
      break;
    case 'app_active':
      outcome = 'ok';
      dim1 = event.props.trigger;
      break;
    case 'app_upgraded':
      outcome = 'ok';
      dim1 = event.props.source;
      dim2 = event.props.fromVersion;
      extraFlags = event.props.toVersion;
      break;
    case 'onboarding_step':
      outcome = 'ok';
      dim1 = event.props.step;
      break;
    case 'feature_used_daily':
      outcome = 'ok';
      dim1 = event.props.themeMode;
      dim2 = event.props.themePreset;
      extraFlags = JSON.stringify({
        b: event.props.usedBot ? 1 : 0,
        f: event.props.usedFlow ? 1 : 0,
        g: event.props.usedGroupChat ? 1 : 0,
        m: event.props.usedMcp ? 1 : 0,
        s: event.props.usedSkill ? 1 : 0,
        l: event.props.usedLibrary ? 1 : 0,
        r: event.props.usedRemoteMobile ? 1 : 0,
        p: event.props.usedProactiveTrigger ? 1 : 0,
        lang: event.props.language,
      });
      break;
    case 'pairing_outcome':
      outcome = event.props.outcome;
      dim1 = event.props.route;
      dim2 = event.props.method;
      errRef = event.props.failCode ?? '';
      break;
    case 'telemetry_preference_changed':
      outcome = event.props.to;
      dim1 = event.props.target;
      dim2 = event.props.to;
      break;
  }

  return {
    indexes: [event.name],
    blobs: [
      envelope.surface,
      envelope.appVersion,
      envelope.buildChannel,
      envelope.os,
      envelope.arch,
      country,
      envelope.installId,
      outcome,
      dim1,
      dim2,
      errRef,
      extraFlags,
    ],
    doubles: [d1, d2, d3, d4, 1],
  };
}
