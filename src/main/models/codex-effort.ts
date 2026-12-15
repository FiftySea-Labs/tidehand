import type { Data } from '../../shared/host';
import { record, str } from './types';

export const CODEX_PERSISTENT_MIN_VERSION = [0, 177, 0] as const;
export const CODEX_PERSISTENT_IDLE_TIMEOUT_MS = 24 * 60 * 60_000;
export const CODEX_PERSISTENT_TURN_STALL_MS = 25 * 60 * 60_000;

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
}

export function parseSemver(raw: string | undefined): ParsedSemver | undefined {
  if (!raw) return undefined;
  const match = raw.match(
    /(?:^|[^0-9A-Za-z])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?![0-9A-Za-z])/u,
  );
  if (!match) return undefined;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return undefined;
  return { major, minor, patch, ...(match[4] ? { prerelease: match[4] } : {}) };
}

export function parseSemverTriplet(raw: string | undefined): readonly [number, number, number] | undefined {
  const parsed = parseSemver(raw);
  return parsed ? [parsed.major, parsed.minor, parsed.patch] : undefined;
}

export function compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function isSemverBelowMin(parsed: ParsedSemver, minRelease: readonly [number, number, number]): boolean {
  const cmp = compareSemver([parsed.major, parsed.minor, parsed.patch], minRelease);
  if (cmp !== 0) return cmp < 0;
  // Per SemVer 2.0, any prerelease (e.g. `0.177.0-rc.1`) has lower precedence than the release `0.177.0`.
  return Boolean(parsed.prerelease);
}

export function extractCodexServerVersion(initResult: Data | undefined): string | undefined {
  if (!initResult) return undefined;
  const serverInfo = record(initResult.serverInfo);
  return str(serverInfo.version) ?? str(initResult.version) ?? str(initResult.userAgent);
}

/**
 * Clamps Codex `persistent` reasoning effort for non-interactive/automated contexts
 * (Flows, schedules, webhooks, proactive/background runs) down to `ultra`/`xhigh`.
 */
export function clampAutomatedPersistentEffort(
  effort: string | undefined,
  supportedEfforts?: readonly string[],
): string | undefined {
  if (!effort || effort.trim().toLowerCase() !== 'persistent') return effort;
  if (supportedEfforts && supportedEfforts.length > 0) {
    const preferred = ['ultra', 'xhigh', 'high', 'medium'].find((tier) => supportedEfforts.includes(tier));
    if (preferred) return preferred;
    return supportedEfforts.find((tier) => tier.trim().toLowerCase() !== 'persistent') ?? 'xhigh';
  }
  return 'xhigh';
}

/**
 * Resolves the effective Codex `turn/start` reasoning effort, clamping `persistent`
 * to `ultra` when the connected Codex CLI version is known to be older than 0.177.0
 * (including prereleases such as `0.177.0-rc.1` and `v`-prefixed versions).
 */
export function resolveCodexTurnEffort(
  effort: string | undefined,
  serverVersion: string | undefined,
): string | undefined {
  const trimmed = effort?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return undefined;
  if (trimmed.toLowerCase() === 'persistent') {
    const parsed = parseSemver(serverVersion);
    if (parsed && isSemverBelowMin(parsed, CODEX_PERSISTENT_MIN_VERSION)) {
      return 'ultra';
    }
    return 'persistent';
  }
  return trimmed;
}

export function resolveCodexIdleTimeoutMs(effectiveEffort: string | undefined): number | undefined {
  return effectiveEffort?.trim().toLowerCase() === 'persistent' ? CODEX_PERSISTENT_IDLE_TIMEOUT_MS : undefined;
}

const isCodexOptInEffort = (e: string) => e.trim().toLowerCase() === 'persistent';

export function parseCodexSupportedEfforts(model: Data): string[] {
  const levels = Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : [];
  const uniq = levels
    .flatMap((l) => str(record(l).reasoningEffort)?.trim() ?? [])
    .filter((e, i, a) => a.findIndex((x) => x.toLowerCase() === e.toLowerCase()) === i);
  return [...uniq.filter((e) => !isCodexOptInEffort(e)), ...uniq.filter(isCodexOptInEffort)];
}

export function selectDefaultCodexEffort(efforts: readonly string[], reportedDefault?: string): string | undefined {
  const eligible = efforts.filter((t) => !isCodexOptInEffort(t));
  const def = reportedDefault?.trim();
  if (def && eligible.includes(def)) return def;
  return ['medium', 'high', 'low', 'xhigh', 'minimal'].find((t) => eligible.includes(t)) ?? eligible[0];
}

export function resolveTurnStallTimeoutMs(harness: string, effort: string | undefined): number | undefined {
  return harness === 'codex' && effort?.trim().toLowerCase() === 'persistent'
    ? CODEX_PERSISTENT_TURN_STALL_MS
    : undefined;
}
