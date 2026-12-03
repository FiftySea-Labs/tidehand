/**
 * Zero-dependency Sentry Envelope v4 crash & exception reporter.
 *
 * Compatible with both Sentry Cloud and self-hosted GlitchTip without pulling
 * native C++ addons or third-party black-box SDKs into Desktop or Mobile bundles.
 *
 * Security invariants:
 * - Never sends user IP, OS hostname, device name, environment variables, or
 *   raw file paths containing OS usernames.
 * - Every exception message, stack frame filename, tag, and breadcrumb passes
 *   through TideHand's unified redaction engine before leaving the process.
 * - Enforces per-fingerprint rate limiting (max 5 events per 5-minute window)
 *   so render/retry loops never exhaust Sentry quotas.
 */

import type { ParsedSentryDsn, TelemetryEnvironment } from './config';
import { redactText } from './redact';
import { SAFE_ERR_REF_RE } from './schema';

export const MAX_BREADCRUMBS = 20;
const DEDUP_WINDOW_MS = 5 * 60 * 1_000;
const MAX_EVENTS_PER_FINGERPRINT = 5;
const REQUEST_TIMEOUT_MS = 10_000;

export interface SentryStackFrame {
  filename: string;
  function: string;
  lineno?: number;
  colno?: number;
  in_app: boolean;
}

export interface SentryBreadcrumb {
  timestamp: number;
  category: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

export interface SentryEventPayload {
  event_id: string;
  timestamp: number;
  platform: 'javascript' | 'node';
  level: 'fatal' | 'error' | 'warning';
  release: string;
  dist?: string;
  environment: TelemetryEnvironment;
  tags: Record<string, string>;
  fingerprint?: string[];
  exception: {
    values: Array<{
      type: string;
      value: string;
      mechanism: { type: string; handled: boolean };
      stacktrace?: { frames: SentryStackFrame[] };
    }>;
  };
  breadcrumbs?: { values: SentryBreadcrumb[] };
}

export interface CaptureCrashContext {
  mechanism?: string;
  handled?: boolean;
  level?: 'fatal' | 'error' | 'warning';
  errRef?: string;
  tags?: Record<string, string | undefined>;
}

export interface SentryCrashReporterOptions {
  dsn: ParsedSentryDsn;
  platform: 'javascript' | 'node';
  release: string;
  dist?: string;
  environment: TelemetryEnvironment;
  defaultTags?: Record<string, string>;
  homeDir?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  onDispatched?: (event: SentryEventPayload) => void;
}

function generateEventId(): string {
  const g = globalThis as { crypto?: { randomUUID?: () => string } };
  if (typeof g.crypto?.randomUUID === 'function') {
    return g.crypto.randomUUID().replace(/-/g, '').toLowerCase();
  }
  let hex = '';
  for (let i = 0; i < 32; i += 1) {
    hex += Math.floor(Math.random() * 16).toString(16);
  }
  return hex;
}

/**
 * Strips query strings, hashes, and OS user/home prefixes from stack frame paths
 * while normalizing bundle filenames to `app:///...` for Sentry SourceMap matching.
 */
export function normalizeStackFilename(rawFilename: string, homeDir?: string): string {
  const withoutQuery = rawFilename.split(/[?#]/, 1)[0] ?? rawFilename;
  const scrubbed = redactText(withoutQuery, { homeDir, maxLength: 300 });
  const normalized = scrubbed.replace(/\\/g, '/');

  // Map packaged Electron / Vite / Metro paths to `app:///` for clean SourceMap resolution.
  const asarIdx = normalized.indexOf('app.asar/');
  if (asarIdx >= 0) {
    return `app:///${normalized.slice(asarIdx + 'app.asar/'.length)}`;
  }
  const outIdx = normalized.indexOf('/out/');
  if (outIdx >= 0) {
    return `app:///${normalized.slice(outIdx + 1)}`;
  }
  const srcIdx = normalized.indexOf('/src/');
  if (srcIdx >= 0) {
    return `app:///${normalized.slice(srcIdx + 1)}`;
  }
  const pkgIdx = normalized.indexOf('/packages/');
  if (pkgIdx >= 0) {
    return `app:///${normalized.slice(pkgIdx + 1)}`;
  }
  const fileScheme = normalized.replace(/^file:\/\//i, '');
  if (fileScheme.startsWith('/Users/<user>/') || fileScheme.startsWith('/home/<user>/')) {
    const parts = fileScheme.split('/').filter(Boolean);
    return `app:///${parts.slice(-3).join('/')}`;
  }
  return fileScheme || '<unknown>';
}

const V8_FRAME_WITH_FN = /^\s*at\s+(.+?)\s+\((.+?):(\d+):(\d+)\)\s*$/;
const V8_FRAME_ANON = /^\s*at\s+(.+?):(\d+):(\d+)\s*$/;
const HERMES_JSC_FRAME = /^\s*([^@]*)@(.+?):(\d+):(\d+)\s*$/;

/**
 * Parses V8 / Chromium / Node / Hermes stack traces into Sentry's oldest-first frame array.
 */
export function parseStackFrames(stack: string | undefined, homeDir?: string): SentryStackFrame[] {
  if (!stack) return [];
  const lines = stack.split(/\r?\n/).slice(0, 60);
  const frames: SentryStackFrame[] = [];

  for (const line of lines) {
    let fn = '<anonymous>';
    let rawFile = '';
    let lineno: number | undefined;
    let colno: number | undefined;

    const m1 = V8_FRAME_WITH_FN.exec(line);
    if (m1) {
      fn = m1[1]!;
      rawFile = m1[2]!;
      lineno = Number(m1[3]);
      colno = Number(m1[4]);
    } else {
      const m2 = V8_FRAME_ANON.exec(line);
      if (m2) {
        rawFile = m2[1]!;
        lineno = Number(m2[2]);
        colno = Number(m2[3]);
      } else {
        const m3 = HERMES_JSC_FRAME.exec(line);
        if (m3) {
          fn = m3[1] || '<anonymous>';
          rawFile = m3[2]!;
          lineno = Number(m3[3]);
          colno = Number(m3[4]);
        } else {
          continue;
        }
      }
    }

    const filename = normalizeStackFilename(rawFile, homeDir);
    const inApp =
      !filename.startsWith('node:') && !filename.includes('node_modules/') && !filename.startsWith('internal/');

    frames.push({
      filename,
      function: redactText(fn, { homeDir, maxLength: 120 }),
      ...(Number.isFinite(lineno) ? { lineno } : {}),
      ...(Number.isFinite(colno) ? { colno } : {}),
      in_app: inApp,
    });
  }

  // Sentry expects oldest frame first (reverse of JS Error.stack).
  return frames.reverse();
}

/**
 * Scrubs any Sentry event payload using TideHand's unified redaction engine and
 * ensures forbidden PII keys are absent.
 */
export function scrubSentryEvent(event: SentryEventPayload, homeDir?: string): SentryEventPayload {
  const cleanTags: Record<string, string> = {};
  for (const [k, v] of Object.entries(event.tags)) {
    const cleanKey = redactText(k, { homeDir, maxLength: 32 });
    const cleanVal = redactText(v, { homeDir, maxLength: 160 });
    if (cleanKey && cleanVal) cleanTags[cleanKey] = cleanVal;
  }

  const values = event.exception.values.map((ex) => ({
    type: redactText(ex.type, { homeDir, maxLength: 80 }),
    value: redactText(ex.value, { homeDir, maxLength: 1_000 }),
    mechanism: ex.mechanism,
    ...(ex.stacktrace
      ? {
          stacktrace: {
            frames: ex.stacktrace.frames.map((frame) => ({
              ...frame,
              filename: normalizeStackFilename(frame.filename, homeDir),
              function: redactText(frame.function, { homeDir, maxLength: 120 }),
            })),
          },
        }
      : {}),
  }));

  const breadcrumbs = event.breadcrumbs?.values.slice(-MAX_BREADCRUMBS).map((b) => ({
    timestamp: b.timestamp,
    category: redactText(b.category, { homeDir, maxLength: 48 }),
    level: b.level,
    message: redactText(b.message, { homeDir, maxLength: 240 }),
  }));

  return {
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    release: event.release,
    ...(event.dist ? { dist: event.dist } : {}),
    environment: event.environment,
    tags: cleanTags,
    ...(event.fingerprint ? { fingerprint: event.fingerprint } : {}),
    exception: { values },
    ...(breadcrumbs && breadcrumbs.length > 0 ? { breadcrumbs: { values: breadcrumbs } } : {}),
  };
}

/**
 * Encodes a scrubbed event into Sentry's newline-delimited Envelope v4 wire format.
 */
export function encodeSentryEnvelope(dsn: ParsedSentryDsn, event: SentryEventPayload): string {
  const sentAt = new Date(event.timestamp * 1_000).toISOString();
  const envelopeHeader = JSON.stringify({
    event_id: event.event_id,
    sent_at: sentAt,
    dsn: dsn.raw,
  });
  const payload = JSON.stringify(event);
  const itemHeader = JSON.stringify({
    type: 'event',
    content_type: 'application/json',
  });
  return `${envelopeHeader}\n${itemHeader}\n${payload}\n`;
}

export class SentryCrashReporter {
  private readonly options: SentryCrashReporterOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private enabled = false;
  private breadcrumbs: SentryBreadcrumb[] = [];
  private dedupBuckets = new Map<string, number[]>();
  private activeControllers = new Set<AbortController>();

  constructor(options: SentryCrashReporterOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      for (const controller of [...this.activeControllers]) {
        controller.abort();
      }
      this.activeControllers.clear();
      this.breadcrumbs = [];
      this.dedupBuckets.clear();
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  addBreadcrumb(category: string, message: string, level: 'info' | 'warning' | 'error' = 'info'): void {
    if (!this.enabled) return;
    this.breadcrumbs.push({
      timestamp: Math.floor(this.now() / 1_000),
      category: redactText(category, { homeDir: this.options.homeDir, maxLength: 48 }),
      level,
      message: redactText(message, { homeDir: this.options.homeDir, maxLength: 240 }),
    });
    if (this.breadcrumbs.length > MAX_BREADCRUMBS) {
      this.breadcrumbs.splice(0, this.breadcrumbs.length - MAX_BREADCRUMBS);
    }
  }

  async captureException(error: unknown, context: CaptureCrashContext = {}): Promise<boolean> {
    if (!this.enabled) return false;

    const errName = error instanceof Error && error.name ? error.name : 'Error';
    const errMessage =
      error instanceof Error ? error.message || errName : typeof error === 'string' ? error : 'Unexpected error';
    const rawStack = error instanceof Error ? error.stack : undefined;
    const frames = parseStackFrames(rawStack, this.options.homeDir);

    const rawErrRef = typeof context.errRef === 'string' ? context.errRef.trim() : '';
    const safeErrRef = rawErrRef && SAFE_ERR_REF_RE.test(rawErrRef) ? rawErrRef : undefined;

    const topFrame = frames.at(-1);
    const dedupKey = safeErrRef
      ? `ref:${safeErrRef}`
      : `${errName}:${topFrame?.filename ?? 'unknown'}:${topFrame?.lineno ?? 0}`;

    if (this.isRateLimited(dedupKey)) {
      return false;
    }

    const tags: Record<string, string> = {
      ...(this.options.defaultTags ?? {}),
    };
    if (safeErrRef) tags.err_ref = safeErrRef;
    if (context.tags) {
      for (const [k, v] of Object.entries(context.tags)) {
        if (typeof v === 'string' && v.trim()) tags[k] = v.trim();
      }
    }

    const rawEvent: SentryEventPayload = {
      event_id: generateEventId(),
      timestamp: Math.floor(this.now() / 1_000),
      platform: this.options.platform,
      level: context.level ?? 'error',
      release: this.options.release,
      ...(this.options.dist ? { dist: this.options.dist } : {}),
      environment: this.options.environment,
      tags,
      ...(safeErrRef ? { fingerprint: ['{{ default }}', safeErrRef] } : {}),
      exception: {
        values: [
          {
            type: errName,
            value: errMessage,
            mechanism: {
              type: context.mechanism ?? 'generic',
              handled: context.handled ?? true,
            },
            ...(frames.length > 0 ? { stacktrace: { frames } } : {}),
          },
        ],
      },
      ...(this.breadcrumbs.length > 0 ? { breadcrumbs: { values: [...this.breadcrumbs] } } : {}),
    };

    const scrubbed = scrubSentryEvent(rawEvent, this.options.homeDir);
    const body = encodeSentryEnvelope(this.options.dsn, scrubbed);

    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const handle = timer as unknown as { unref?: () => void };
    handle.unref?.();

    try {
      const response = await this.fetchImpl(this.options.dsn.envelopeUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-sentry-envelope',
          'x-sentry-auth': this.options.dsn.authHeader,
        },
        body,
        signal: controller.signal,
      });
      if (this.enabled && response.ok) {
        this.options.onDispatched?.(scrubbed);
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      this.activeControllers.delete(controller);
      clearTimeout(timer);
    }
  }

  private isRateLimited(key: string): boolean {
    const nowMs = this.now();
    const cutoff = nowMs - DEDUP_WINDOW_MS;
    const timestamps = (this.dedupBuckets.get(key) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= MAX_EVENTS_PER_FINGERPRINT) {
      this.dedupBuckets.set(key, timestamps);
      return true;
    }
    timestamps.push(nowMs);
    this.dedupBuckets.set(key, timestamps);
    if (this.dedupBuckets.size > 200) {
      for (const [bucketKey, times] of this.dedupBuckets) {
        if (times.every((t) => t <= cutoff)) this.dedupBuckets.delete(bucketKey);
      }
    }
    return false;
  }
}
