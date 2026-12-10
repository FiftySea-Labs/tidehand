/**
 * Controlled quota reader for Google Antigravity via the official CLI
 * `antigravity usage --json` subcommand (with automatic legacy fallback to
 * `antigravity -p /usage --output-format json --print-timeout 15s` on CLI < 1.5.22).
 *
 * Security & anti-ban guardrails:
 * - Strictly invokes only the official Antigravity CLI binary; never calls
 *   private HTTP endpoints (`cloudcode-pa.googleapis.com`, `daily-cloudcode-pa.googleapis.com`)
 *   or custom Google OAuth refresh flows.
 * - Resolves OS/Electron proxy settings via `buildModelProxyEnv` so Finder-launched
 *   desktop builds inherit system proxies consistently with other model runtimes.
 * - Enforces strict multi-account isolation so an isolated `subscription`
 *   profile never falls back to the host's global macOS Keychain account.
 * - Deduplicates concurrent probes per profile (single-flight), suppresses
 *   interactive browser popups, aborts immediately on `Authentication required`,
 *   and terminates hung child process groups on timeout or host shutdown.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { HostError } from '../../shared/host';
import type { RateWindow, RouteQuota } from '../../shared/model-routing';
import { createLogger } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import {
  ANTIGRAVITY_TOKEN_FILE,
  linkMacKeychainsForEphemeralHome,
  type antigravityProfiles,
} from './antigravity-profile';
import { processEnv, terminate, type ChildProcesses } from './process';
import { buildModelProxyEnv } from './proxy-env';
import { record, str, type Connection } from './types';

const log = createLogger('models:antigravity-quota', { stream: 'runtime' });

export const ANTIGRAVITY_WSL_ENV_VALUE = 'TideHand';
export const ANTIGRAVITY_PROXY_TARGET_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS = ['usage', '--json'] as const;
export const ANTIGRAVITY_QUOTA_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '15s'] as const;

export const ANTIGRAVITY_QUOTA_TIMEOUT_MS = 18_000;
export const ANTIGRAVITY_QUOTA_CACHE_TTL_MS = 15 * 60_000;
export const ANTIGRAVITY_AUTO_REFRESH_TTL_MS = 10 * 60_000;
export const ANTIGRAVITY_MIN_MANUAL_REFRESH_MS = 60_000;

const MAX_STDOUT_BYTES = 512 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const AUTH_REQUIRED_RE =
  /\b(?:authentication required|please visit the url to log in|you are not logged into antigravity|not signed in|unauthenticated)\b/iu;
const RATE_LIMIT_RE = /\b(?:resource_exhausted|429|rate[ _-]?limit|too many requests)\b/iu;
const UNSUPPORTED_USAGE_SUBCOMMAND_RE = /\b(?:unexpected argument|unknown (?:sub)?command)[:\s]+["']?usage\b/iu;
// Strip ANSI CSI and OSC escape sequences from plain-text CLI outputs.
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/gu;

export type AntigravityProfiles = ReturnType<typeof antigravityProfiles>;

export type AntigravityQuotaTarget =
  | {
      mode: 'file-isolated';
      scopeKey: string;
      appDataSourceDir: string;
    }
  | {
      mode: 'system-default';
      scopeKey: string;
      homeDir: string;
    };

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/**
 * Strips ANSI terminal escape codes so plain-text fallback parsing stays resilient
 * across CLI versions and terminal color settings.
 */
export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '');
}

function parseResetTimeMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 10_000_000_000 ? Math.round(raw) : Math.round(raw * 1_000);
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '-' || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'n/a') {
    return undefined;
  }
  const parsed = Date.parse(trimmed);
  // Antigravity emits 1970-01-01T00:00:00Z (epoch 0) for untouched 100% buckets with no active timer.
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function inferWindowMinutes(hint: string): number | undefined {
  const lower = hint.toLowerCase();
  if (/\b(?:5h|5-hour|5\s*hours?|five\s*hour|rolling)\b/u.test(lower)) return 300;
  if (/\b(?:weekly|week|7d|7-day|7\s*days?)\b/u.test(lower)) return 10_080;
  if (/\b(?:daily|day|24h|1d)\b/u.test(lower)) return 1_440;
  if (/\b(?:monthly|month|30d)\b/u.test(lower)) return 43_200;
  const match = lower.match(/\b(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)\b/u);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2] ?? '';
  if (!Number.isFinite(amount) || amount <= 0) return undefined;
  if (unit.startsWith('d')) return amount * 1_440;
  if (unit.startsWith('h')) return amount * 60;
  return amount;
}

function shortWindowLabel(minutes?: number): string {
  if (!minutes) return 'Limit';
  if (minutes < 120) return `${minutes}m`;
  if (minutes < 1_440) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / 1_440)}d`;
}

export type AntigravityQuotaPool = 'gemini' | 'claude_gpt';

export type ScopedRateWindow = RateWindow & {
  pool?: AntigravityQuotaPool;
  models?: string[];
};

function inferPoolFromGroupName(groupName?: string): AntigravityQuotaPool | undefined {
  const lower = groupName?.trim().toLowerCase();
  if (!lower) return undefined;
  if (lower.includes('gemini')) return 'gemini';
  if (
    lower.includes('claude') ||
    lower.includes('gpt') ||
    lower.includes('openai') ||
    lower.includes('anthropic') ||
    lower.includes('3p') ||
    lower.includes('third-party') ||
    lower.includes('third party')
  ) {
    return 'claude_gpt';
  }
  return undefined;
}

function sanitizeWindowModels(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const dedup = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) dedup.add(trimmed);
  }
  return dedup.size > 0 ? [...dedup] : undefined;
}

function normalizeGroupPrefix(groupName?: string): string | undefined {
  const trimmed = groupName?.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('claude') && lower.includes('gpt')) return 'Claude/GPT';
  if (lower.includes('claude')) return 'Claude';
  if (lower.includes('gpt')) return 'GPT';
  if (lower.includes('3p') || lower.includes('third-party') || lower.includes('third party')) return 'Claude/GPT';
  return trimmed.length <= 18 ? trimmed : `${trimmed.slice(0, 17)}…`;
}

type ParsedBucket = {
  groupOrder: number;
  groupPrefix?: string;
  pool?: AntigravityQuotaPool;
  window: ScopedRateWindow;
};

function finalizeBuckets(buckets: ParsedBucket[], observedAt: number): RouteQuota | null {
  if (buckets.length === 0) return null;
  const distinctGroups = new Set(buckets.map((b) => b.groupPrefix).filter(Boolean));
  const includePrefix = distinctGroups.size > 1;
  buckets.sort(
    (a, b) =>
      a.groupOrder - b.groupOrder ||
      (a.window.minutes ?? Number.MAX_SAFE_INTEGER) - (b.window.minutes ?? Number.MAX_SAFE_INTEGER),
  );

  const windows: ScopedRateWindow[] = buckets.map(({ groupPrefix, pool, window }) => {
    const duration = shortWindowLabel(window.minutes);
    const label = includePrefix && groupPrefix ? `${groupPrefix} ${duration}` : duration;
    return {
      ...window,
      label,
      ...(pool ? { pool } : {}),
    };
  });

  // For multi-pool accounts (e.g. Gemini + Claude/GPT), only mark the whole connection
  // blocked when EVERY distinct pool is exhausted so exhausting one pool never blocks
  // healthy models in another pool.
  const distinctPools = new Set(buckets.map((b) => b.pool).filter((p): p is AntigravityQuotaPool => Boolean(p)));
  const blocked =
    distinctPools.size > 1
      ? [...distinctPools].every((pool) => buckets.filter((b) => b.pool === pool).some((b) => b.window.remaining <= 0))
      : windows.some((w) => w.remaining <= 0);

  return {
    windows,
    observedAt,
    credits: false,
    blocked,
  };
}

/**
 * Parses plain-text or TSV output from `antigravity usage` / `-p /usage` (including ANSI-colored output).
 * Expected TSV format: `<group>\t<bucketName>\t<pct>%\t<isoResetTime?>`
 */
export function parseAntigravityUsageText(rawText: string, observedAt = Date.now()): RouteQuota | null {
  const cleaned = stripAnsi(rawText).replace(/\r\n/gu, '\n');
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;

  const groupIndex = new Map<string, number>();
  const buckets: ParsedBucket[] = [];

  for (const line of lines) {
    let cols = line
      .split('\t')
      .map((part) => part.trim())
      .filter(Boolean);
    if (cols.length < 2) {
      cols = line
        .split(/\s{2,}/u)
        .map((part) => part.trim())
        .filter(Boolean);
    }
    if (cols.length < 2) continue;

    const pctIdx = cols.findIndex((col) => /\b\d+(?:\.\d+)?%/u.test(col) || /^\d+(?:\.\d+)?%$/u.test(col));
    if (pctIdx < 0) continue;
    const pctMatch = cols[pctIdx]!.match(/(\d+(?:\.\d+)?)%/u);
    if (!pctMatch) continue;
    const rawPct = Number(pctMatch[1]);
    if (!Number.isFinite(rawPct)) continue;

    let groupName: string | undefined;
    let bucketHint: string;
    if (pctIdx >= 2) {
      groupName = cols[0];
      bucketHint = cols.slice(1, pctIdx).join(' ');
    } else {
      bucketHint = cols[0] ?? '';
    }

    const hintLower = bucketHint.toLowerCase();
    const isUsedOnly = /\bused\b/u.test(hintLower) && !/\bremaining\b/u.test(hintLower);
    const remaining = clampPct(isUsedOnly ? 100 - rawPct : rawPct);
    const minutes = inferWindowMinutes(bucketHint);
    const resetsAt = cols
      .slice(pctIdx + 1)
      .map(parseResetTimeMs)
      .find((v) => v !== undefined);

    const groupPrefix = normalizeGroupPrefix(groupName);
    const pool = inferPoolFromGroupName(groupName);
    const groupKey = groupPrefix ?? '__default__';
    if (!groupIndex.has(groupKey)) groupIndex.set(groupKey, groupIndex.size);

    buckets.push({
      groupOrder: groupIndex.get(groupKey)!,
      groupPrefix,
      pool,
      window: {
        remaining,
        ...(minutes ? { minutes } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      },
    });
  }

  return finalizeBuckets(buckets, observedAt);
}

function tryParseJsonPayload(raw: string): Record<string, unknown> | null {
  const trimmed = stripAnsi(raw).trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to scan for a trailing JSON line if stdout included warnings.
  }
  const lines = trimmed
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

/**
 * Parses output from `antigravity usage --json` (or legacy `-p /usage --output-format json`)
 * with automatic fallback to `response` text or raw TSV/plain-text output.
 */
export function parseAntigravityUsageOutput(stdout: string, observedAt = Date.now()): RouteQuota | null {
  const json = tryParseJsonPayload(stdout);
  if (json) {
    const status = str(json.status)?.toUpperCase();
    if (status && status !== 'SUCCESS' && status !== 'OK') {
      return null;
    }

    const command = record(json.command);
    const data = record(command.data);
    const groups = Array.isArray(data.groups) ? data.groups : [];
    if (groups.length > 0) {
      const buckets: ParsedBucket[] = [];
      groups.forEach((rawGroup, groupOrder) => {
        const group = record(rawGroup);
        const rawGroupName = str(group.name);
        const groupPrefix = normalizeGroupPrefix(rawGroupName);
        const pool = inferPoolFromGroupName(rawGroupName);
        const groupModels = sanitizeWindowModels(group.models);
        const rawBuckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const rawBucket of rawBuckets) {
          const bucket = record(rawBucket);
          let remaining: number | undefined;
          if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)) {
            remaining = clampPct(bucket.remaining_fraction * 100);
          } else if (typeof bucket.remaining_percent === 'number' && Number.isFinite(bucket.remaining_percent)) {
            remaining = clampPct(bucket.remaining_percent);
          } else if (typeof bucket.used_fraction === 'number' && Number.isFinite(bucket.used_fraction)) {
            remaining = clampPct((1 - bucket.used_fraction) * 100);
          } else if (typeof bucket.used_percent === 'number' && Number.isFinite(bucket.used_percent)) {
            remaining = clampPct(100 - bucket.used_percent);
          }
          if (remaining === undefined) continue;

          const hint = [str(bucket.window), str(bucket.id), str(bucket.name)].filter(Boolean).join(' ');
          const minutes = inferWindowMinutes(hint);
          const resetsAt = parseResetTimeMs(bucket.reset_time ?? bucket.resets_at ?? bucket.resetsAt);
          const bucketModels = sanitizeWindowModels(bucket.models) ?? groupModels;
          buckets.push({
            groupOrder,
            groupPrefix,
            pool,
            window: {
              remaining,
              ...(minutes ? { minutes } : {}),
              ...(resetsAt ? { resetsAt } : {}),
              ...(bucketModels ? { models: bucketModels } : {}),
            },
          });
        }
      });

      const parsed = finalizeBuckets(buckets, observedAt);
      if (parsed) return parsed;
    }

    const responseText = str(json.response);
    if (responseText) {
      return parseAntigravityUsageText(responseText, observedAt);
    }
    return null;
  }

  return parseAntigravityUsageText(stdout, observedAt);
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves how `antigravity usage --json` should locate credentials for a connection while
 * guaranteeing zero cross-account leakage onto the global Keychain.
 */
export async function resolveAntigravityQuotaTarget(
  connection: Connection,
  profiles: AntigravityProfiles,
  localHomeOverride?: string,
): Promise<AntigravityQuotaTarget> {
  if (connection.kind !== 'antigravity' || connection.authMode === 'api-key') {
    throw new HostError('MODEL_QUOTA_UNAVAILABLE');
  }

  if (connection.authMode === 'local') {
    const geminiHome = profiles.localGeminiHome();
    const token = await profiles.detectLocalToken();
    if (token.found && !token.legacy && token.tokenPath) {
      const sourceDir = join(geminiHome, token.appDataDir);
      return {
        mode: 'file-isolated',
        scopeKey: `local-file:${sourceDir}`,
        appDataSourceDir: sourceDir,
      };
    }

    // Allow system-default Keychain lookup only when pointing at the host's default ~/.gemini.
    const defaultGeminiHome = resolve(homedir(), '.gemini');
    const isDefaultHostHome = !localHomeOverride && resolve(geminiHome) === defaultGeminiHome;
    if (!isDefaultHostHome) {
      throw new HostError('MODEL_QUOTA_UNAVAILABLE');
    }
    return {
      mode: 'system-default',
      scopeKey: `local-default:${homedir()}`,
      homeDir: homedir(),
    };
  }

  // Isolated subscription profile: require an on-disk token file inside the profile's
  // `antigravity-acp` folder so we never fall back to the host's global Keychain.
  const state = await profiles.prepare(connection);
  const sourceDir = join(state.geminiDir, state.appDataDir);
  const tokenFile = join(sourceDir, ANTIGRAVITY_TOKEN_FILE);
  if (!(await fileExists(tokenFile))) {
    throw new HostError('MODEL_QUOTA_UNAVAILABLE');
  }
  return {
    mode: 'file-isolated',
    scopeKey: `subscription:${sourceDir}`,
    appDataSourceDir: sourceDir,
  };
}

export function sanitizeAntigravityStderrHint(raw: string): string | undefined {
  const stripped = stripAnsi(raw)
    .replace(/https?:\/\/\S+/giu, '[redacted-url]')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!stripped) return undefined;
  return redactText(stripped, { maxLength: 160 });
}

async function resolveBinaryFingerprint(binary: string): Promise<string> {
  try {
    const info = await stat(binary);
    return `${binary}:${info.mtimeMs}:${info.size}`;
  } catch {
    return binary;
  }
}

export interface AntigravityQuotaReaderOptions {
  processes: ChildProcesses;
  profiles: AntigravityProfiles;
  resolveBinary: (connection: Connection, signal?: AbortSignal) => Promise<string>;
  localHome?: string;
  timeoutMs?: number;
  /** Override proxy environment resolution (for deterministic unit tests). */
  buildProxyEnv?: typeof buildModelProxyEnv;
  /** Override host home directory used when symlinking macOS Keychains (for deterministic unit tests). */
  hostHomeDir?: string;
  /** Override platform check for macOS Keychain symlinking (for deterministic unit tests). */
  platform?: NodeJS.Platform;
}

/**
 * Creates a single-flight, isolated CLI quota reader for Antigravity connections.
 */
export function createAntigravityQuotaReader(options: AntigravityQuotaReaderOptions) {
  const timeoutMs = options.timeoutMs ?? ANTIGRAVITY_QUOTA_TIMEOUT_MS;
  const resolveProxyEnv = options.buildProxyEnv ?? buildModelProxyEnv;
  const inFlight = new Map<string, Promise<RouteQuota>>();
  const activeChildren = new Set<ChildProcessWithoutNullStreams>();
  const legacyPrintFallbackFingerprints = new Map<string, string>();

  async function runCliCommand(
    binary: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    mode: AntigravityQuotaTarget['mode'],
    allowLegacyFallback: boolean,
  ): Promise<{ quota?: RouteQuota; unsupportedSubcommand?: boolean }> {
    const startedAt = Date.now();
    return await new Promise<{ quota?: RouteQuota; unsupportedSubcommand?: boolean }>((resolveStep, rejectStep) => {
      let child: ChildProcessWithoutNullStreams;
      try {
        child = options.processes.start(binary, [...args], cwd, env);
      } catch (error) {
        rejectStep(error);
        return;
      }

      activeChildren.add(child);
      child.stdin.end();

      let settled = false;
      let authRequired = false;
      let timedOut = false;
      let stdout = '';
      let stderr = '';

      const finish = (err?: unknown, result?: { quota?: RouteQuota; unsupportedSubcommand?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        if (err) rejectStep(err);
        else if (result) resolveStep(result);
        else rejectStep(new HostError('MODEL_QUOTA_UNAVAILABLE'));
      };

      const timer = setTimeout(() => {
        timedOut = true;
        terminate(child);
        log.warn('Antigravity quota probe timed out', {
          mode,
          command: args[0],
          timeoutMs,
          durationMs: Date.now() - startedAt,
          stderrHint: sanitizeAntigravityStderrHint(stderr),
        });
        finish(new HostError('MODEL_QUOTA_TIMEOUT'));
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer | string) => {
        if (stdout.length >= MAX_STDOUT_BYTES) return;
        stdout += chunk.toString('utf8').slice(0, MAX_STDOUT_BYTES - stdout.length);
      });

      child.stderr.on('data', (chunk: Buffer | string) => {
        if (stderr.length < MAX_STDERR_BYTES) {
          stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length);
        }
        if (!authRequired && AUTH_REQUIRED_RE.test(stderr)) {
          authRequired = true;
          terminate(child);
        }
      });

      child.once('error', () => {
        log.warn('Antigravity quota CLI binary failed to spawn', {
          mode,
          command: args[0],
        });
        finish(new HostError('MODEL_RUNTIME_MISSING'));
      });

      child.once('close', (code) => {
        if (settled) return;
        const durationMs = Date.now() - startedAt;
        if (authRequired || AUTH_REQUIRED_RE.test(stderr)) {
          log.warn('Antigravity quota probe requires sign-in', {
            mode,
            command: args[0],
            exitCode: code,
            durationMs,
          });
          finish(new HostError('MODEL_AUTH_REQUIRED'));
          return;
        }
        if (timedOut) {
          finish(new HostError('MODEL_QUOTA_TIMEOUT'));
          return;
        }
        const parsed = parseAntigravityUsageOutput(stdout);
        if (parsed) {
          finish(undefined, { quota: parsed });
          return;
        }
        const combinedOutput = `${stderr}\n${stdout}`;
        if (AUTH_REQUIRED_RE.test(combinedOutput)) {
          log.warn('Antigravity quota probe requires sign-in', {
            mode,
            command: args[0],
            exitCode: code,
            durationMs,
          });
          finish(new HostError('MODEL_AUTH_REQUIRED'));
          return;
        }
        if (RATE_LIMIT_RE.test(combinedOutput)) {
          log.warn('Antigravity quota probe rate-limited', {
            mode,
            command: args[0],
            exitCode: code,
            durationMs,
          });
          finish(new HostError('MODEL_RATE_LIMITED'));
          return;
        }
        if (allowLegacyFallback && code !== 0 && UNSUPPORTED_USAGE_SUBCOMMAND_RE.test(combinedOutput)) {
          log.warn('Antigravity CLI does not support `usage` subcommand; falling back to `-p /usage`', {
            mode,
            exitCode: code,
            durationMs,
          });
          finish(undefined, { unsupportedSubcommand: true });
          return;
        }
        log.warn('Antigravity quota probe returned unusable output', {
          mode,
          command: args[0],
          exitCode: code,
          durationMs,
          stdoutBytes: stdout.length,
          stderrHint: sanitizeAntigravityStderrHint(stderr),
        });
        finish(new HostError('MODEL_QUOTA_UNAVAILABLE'));
      });
    });
  }

  async function executeProbe(connection: Connection, target: AntigravityQuotaTarget): Promise<RouteQuota> {
    const binary = await options.resolveBinary(connection);
    const binaryFingerprint = await resolveBinaryFingerprint(binary);
    const proxyEnv = await resolveProxyEnv({ targetUrl: ANTIGRAVITY_PROXY_TARGET_URL });
    const scratchDir = await mkdtemp(join(tmpdir(), 'tidehand-agy-quota-'));
    const cwd = join(scratchDir, 'work');
    const noopBin = join(scratchDir, 'noop-bin');

    try {
      await mkdir(cwd, { recursive: true, mode: 0o700 });
      await mkdir(noopBin, { recursive: true, mode: 0o700 });
      // Block any interactive browser popup if the CLI decides auth has expired.
      const noopScript = '#!/bin/sh\nexit 1\n';
      await writeFile(join(noopBin, 'open'), noopScript, { mode: 0o700 });
      await writeFile(join(noopBin, 'xdg-open'), noopScript, { mode: 0o700 });

      let homeDir: string;
      const extraEnv: NodeJS.ProcessEnv = {
        ...proxyEnv,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      };

      if (target.mode === 'file-isolated') {
        homeDir = join(scratchDir, 'home');
        const geminiDir = join(homeDir, '.gemini');
        await mkdir(geminiDir, { recursive: true, mode: 0o700 });
        await writeFile(join(geminiDir, 'settings.json'), '{}\n', { mode: 0o600 });
        await symlink(target.appDataSourceDir, join(geminiDir, 'antigravity-cli'), 'dir');
        extraEnv.HOME = homeDir;
        extraEnv.GEMINI_HOME = geminiDir;
        extraEnv.WSL_DISTRO_NAME = ANTIGRAVITY_WSL_ENV_VALUE;
      } else {
        // Isolate HOME and GEMINI_HOME in a clean temp directory while symlinking only
        // macOS `Library/Keychains` so local Keychain lookup works without inheriting
        // `~/.gemini/skills`, hooks, extensions, or arbitrary `settings.json` entries.
        homeDir = join(scratchDir, 'home');
        const geminiDir = join(homeDir, '.gemini');
        await mkdir(geminiDir, { recursive: true, mode: 0o700 });
        await writeFile(join(geminiDir, 'settings.json'), '{}\n', { mode: 0o600 });
        linkMacKeychainsForEphemeralHome(homeDir, options.hostHomeDir ?? target.homeDir, options.platform);
        extraEnv.HOME = homeDir;
        extraEnv.GEMINI_HOME = geminiDir;
        // Explicitly clear WSL_DISTRO_NAME so macOS default local accounts can read Keychain.
        delete extraEnv.WSL_DISTRO_NAME;
      }

      const baseEnv = processEnv(homeDir, binary, extraEnv);
      const pathValue = [noopBin, baseEnv.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
      const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: pathValue };
      if (target.mode === 'system-default') {
        delete env.WSL_DISTRO_NAME;
      }

      const useLegacyDirectly = legacyPrintFallbackFingerprints.get(binary) === binaryFingerprint;
      if (!useLegacyDirectly) {
        const primary = await runCliCommand(binary, ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS, cwd, env, target.mode, true);
        if (primary.quota) {
          legacyPrintFallbackFingerprints.delete(binary);
          return primary.quota;
        }
        if (primary.unsupportedSubcommand) {
          legacyPrintFallbackFingerprints.set(binary, binaryFingerprint);
        }
      }

      const fallback = await runCliCommand(binary, ANTIGRAVITY_QUOTA_ARGS, cwd, env, target.mode, false);
      if (fallback.quota) return fallback.quota;
      throw new HostError('MODEL_QUOTA_UNAVAILABLE');
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function read(connection: Connection): Promise<RouteQuota> {
    const target = await resolveAntigravityQuotaTarget(connection, options.profiles, options.localHome);
    const existing = inFlight.get(target.scopeKey);
    if (existing) return existing;

    const promise = executeProbe(connection, target).finally(() => {
      if (inFlight.get(target.scopeKey) === promise) {
        inFlight.delete(target.scopeKey);
      }
    });
    inFlight.set(target.scopeKey, promise);
    return promise;
  }

  function close(): void {
    for (const child of activeChildren) {
      terminate(child);
    }
    activeChildren.clear();
  }

  return { read, close };
}
