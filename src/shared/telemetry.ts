/**
 * Shared IPC contracts between Desktop Main and Renderer for telemetry & crash reporting.
 */

import type { DispatchedTelemetryRecord } from '@tidehand/telemetry';

export interface TelemetryPublicState {
  /** Whether the Layer B+C telemetry ingest endpoint is configured for this build. */
  configured: boolean;
  /** Whether the Layer A Sentry DSN is configured for this build. */
  sentryConfigured: boolean;
  /** True when at least one remote channel is configured in this build. */
  anyConfigured: boolean;
  /** True when `DO_NOT_TRACK=1` or `TIDEHAND_TELEMETRY_DISABLED=1` overrides all toggles. */
  envDisabled: boolean;
  /** True when the device is detected in EEA/UK/CH (offline timezone/locale check). */
  regionRestricted: boolean;
  /** Effective Layer B+C toggle state (anonymous diagnostics & usage). */
  diagnosticsEnabled: boolean;
  /** Whether the user has explicitly customized Layer B+C toggle. */
  diagnosticsCustomized: boolean;
  /** Effective Layer A toggle state (crash reports, opt-in by default). */
  crashReportsEnabled: boolean;
  /** Whether the user has explicitly customized Layer A toggle. */
  crashReportsCustomized: boolean;
  /** Whether the user has dismissed the one-time non-blocking onboarding notice. */
  noticeAcknowledged: boolean;
  /** Short non-identifying preview prefix of the current anonymous install ID. */
  installIdPreview: string;
  /** Last up to 20 actually dispatched payloads for user transparency inspection. */
  recentDispatched: DispatchedTelemetryRecord[];
}

export interface TelemetryUpdatePatch {
  diagnosticsEnabled?: boolean;
  crashReportsEnabled?: boolean;
  noticeAcknowledged?: boolean;
}

export interface RendererCrashReportInput {
  name?: string;
  message: string;
  stack?: string;
  mechanism?: string;
  errRef?: string;
}

export const TELEMETRY_POLICY_URL = 'https://github.com/FiftySea-Labs/tidehand/blob/main/TELEMETRY.md';
