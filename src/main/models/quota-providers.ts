/**
 * Multi-provider read-only quota and balance probes extending beyond Codex
 * to OpenRouter, Kimi Coding, and OpenCode Go connections.
 *
 * Antigravity anti-ban guardrail: TideHand must NEVER call private HTTP quota
 * endpoints (`cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com`)
 * or custom OAuth token refresh APIs for Antigravity. Antigravity subscription
 * quotas are collected exclusively through the official CLI `-p /usage` command
 * in `antigravity-quota.ts`.
 *
 * Uses short timeouts (6s), strict HTTPS validation, and graceful degradation
 * so unreachable endpoints or missing credentials never disrupt model execution.
 */

import type { RateWindow, RouteQuota } from '../../shared/model-routing';
import { supportsQuotaByDescriptor } from '../../shared/runtime-descriptors';
import { getModelNetworkFetch } from './proxy-env';
import type { Connection, Credentials } from './types';

const QUOTA_TIMEOUT_MS = 6_000;

export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits';
export const KIMI_CODE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages';
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function parseEpochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? Math.round(value) : Math.round(value * 1_000);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Returns true if the given connection can report live subscription or credit quota.
 */
export function supportsConnectionQuota(
  connection: Pick<Connection, 'kind' | 'presetId' | 'authMode'> & { secretId?: string; baseUrl?: string },
): boolean {
  return supportsQuotaByDescriptor(connection);
}

export function connectionReportsQuota(
  connection: Pick<Connection, 'kind' | 'presetId' | 'authMode'> & { secretId?: string; baseUrl?: string },
  hasRuntimeQuota: boolean,
): boolean {
  if (connection.kind === 'pi') return supportsConnectionQuota(connection);
  if (connection.kind === 'antigravity') return supportsConnectionQuota(connection) && hasRuntimeQuota;
  return hasRuntimeQuota;
}

/**
 * Parses OpenRouter `/api/v1/credits` response `{ data: { total_credits, total_usage } }`
 * into a unified `RouteQuota` snapshot.
 */
export function parseOpenRouterCredits(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  const data =
    payload && typeof payload === 'object' ? (payload as { data?: Record<string, unknown> }).data : undefined;
  if (!data || typeof data !== 'object') return null;
  const total = typeof data.total_credits === 'number' ? data.total_credits : NaN;
  const used = typeof data.total_usage === 'number' ? data.total_usage : NaN;
  if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(used)) return null;
  const remaining = Math.max(0, total - used);
  const remainingPct = clampPct((remaining / total) * 100);
  return {
    windows: [{ remaining: remainingPct }],
    observedAt,
    credits: remaining > 0,
    blocked: remaining <= 0,
  };
}

/**
 * Parses Kimi Coding `/coding/v1/usages` quota payload.
 */
export function parseKimiCodeUsage(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const windows: RateWindow[] = [];

  const pushWindow = (item: Record<string, unknown>, fallbackMinutes?: number) => {
    const limit = Number(item.limit ?? item.total ?? 0);
    const remainingRaw = item.remaining !== undefined ? Number(item.remaining) : undefined;
    const usedRaw = item.used !== undefined ? Number(item.used) : undefined;
    let remaining: number | undefined;
    if (limit > 0 && remainingRaw !== undefined && Number.isFinite(remainingRaw)) {
      remaining = clampPct((remainingRaw / limit) * 100);
    } else if (limit > 0 && usedRaw !== undefined && Number.isFinite(usedRaw)) {
      remaining = clampPct(((limit - usedRaw) / limit) * 100);
    } else if (typeof item.usedPercent === 'number' && Number.isFinite(item.usedPercent)) {
      remaining = clampPct(100 - item.usedPercent);
    }
    if (remaining === undefined) return;
    const resetsAt = parseEpochMs(item.resetTime ?? item.resetsAt ?? item.reset_at);
    const durationVal = Number(item.duration ?? item.windowDurationMins ?? 0);
    const unit = typeof item.timeUnit === 'string' ? item.timeUnit.toUpperCase() : '';
    let minutes = fallbackMinutes;
    if (durationVal > 0 && Number.isFinite(durationVal)) {
      if (unit.includes('DAY')) minutes = durationVal * 1_440;
      else if (unit.includes('HOUR')) minutes = durationVal * 60;
      else minutes = durationVal;
    }
    windows.push({
      remaining,
      ...(minutes ? { minutes } : {}),
      ...(resetsAt ? { resetsAt } : {}),
    });
  };

  if (root.usage && typeof root.usage === 'object') {
    pushWindow(root.usage as Record<string, unknown>, 7 * 1_440);
  }
  if (Array.isArray(root.limits)) {
    for (const entry of root.limits) {
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const detail = (rec.detail && typeof rec.detail === 'object' ? rec.detail : rec) as Record<string, unknown>;
        const win = (rec.window && typeof rec.window === 'object' ? rec.window : {}) as Record<string, unknown>;
        pushWindow({ ...win, ...detail });
      }
    }
  }
  if (!windows.length) return null;
  return {
    windows,
    observedAt,
    credits: false,
    blocked: windows.some((w) => w.remaining <= 0),
  };
}

/**
 * Parses OpenCode Go `/zen/go/v1/usage` response `{ rollingUsage, weeklyUsage, monthlyUsage }`.
 */
export function parseOpenCodeGoUsage(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const windows: RateWindow[] = [];
  const specs: Array<[string, number]> = [
    ['rollingUsage', 300],
    ['weeklyUsage', 10_080],
    ['monthlyUsage', 43_200],
  ];
  for (const [key, defaultMins] of specs) {
    const bucket = root[key];
    if (!bucket || typeof bucket !== 'object') continue;
    const rec = bucket as Record<string, unknown>;
    const pct =
      typeof rec.usagePercent === 'number'
        ? rec.usagePercent
        : typeof rec.usedPercent === 'number'
          ? rec.usedPercent
          : NaN;
    if (!Number.isFinite(pct)) continue;
    const resetInSec =
      typeof rec.resetInSec === 'number' && Number.isFinite(rec.resetInSec) ? rec.resetInSec : undefined;
    const resetsAt =
      resetInSec !== undefined ? observedAt + Math.max(0, resetInSec) * 1_000 : parseEpochMs(rec.resetsAt);
    windows.push({
      remaining: clampPct(100 - pct),
      minutes: defaultMins,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (!windows.length) return null;
  return {
    windows,
    observedAt,
    credits: false,
    blocked: windows.some((w) => w.remaining <= 0),
  };
}

export async function readExternalConnectionQuota(
  connection: Connection,
  credentials: Credentials,
  fetchFn?: typeof fetch,
): Promise<RouteQuota | null> {
  // Anti-ban guardrail: never issue any non-ACP HTTP quota request for Antigravity.
  if (connection.kind === 'antigravity') return null;

  const activeFetch = fetchFn ?? getModelNetworkFetch();
  const token = credentials.apiKey?.trim();
  const preset = (connection.presetId ?? '').toLowerCase();

  if (preset === 'openrouter') {
    if (!token) return null;
    const res = await activeFetch(OPENROUTER_CREDITS_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return parseOpenRouterCredits(await res.json());
  }

  if (preset === 'moonshot-kimi-code' || preset === 'kimi' || preset === 'kimi-coding') {
    if (!token) return null;
    const res = await activeFetch(KIMI_CODE_USAGES_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return parseKimiCodeUsage(await res.json());
  }

  if (connection.kind === 'opencode' || preset === 'opencode-go' || preset === 'opencode') {
    if (
      connection.kind === 'opencode' &&
      (connection.baseUrl || (connection.authMode === 'free' && !connection.secretId))
    ) {
      return null;
    }
    if (!token) return null;
    const res = await activeFetch(OPENCODE_GO_USAGE_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return parseOpenCodeGoUsage(await res.json());
  }

  return null;
}
