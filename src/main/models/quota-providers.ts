/**
 * Multi-provider read-only quota and balance probes across official subscription
 * and token-plan providers.
 *
 * Security guardrails:
 * - Official origins are pinned strictly inside the main process so credentials are
 *   never sent to custom or third-party proxy URLs.
 * - Antigravity anti-ban guardrail: TideHand must NEVER call private HTTP quota
 *   endpoints (`cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com`)
 *   or custom OAuth token refresh APIs for Antigravity. Antigravity subscription
 *   quotas are collected exclusively through the official CLI `usage --json` command
 *   (with legacy `-p /usage` fallback) in `antigravity-quota.ts`.
 * - Short timeouts (6s), strict HTTPS validation, and graceful degradation ensure
 *   unreachable endpoints or missing credentials never disrupt model execution.
 */

import { HostError } from '../../shared/host';
import type { QuotaBalance, RateWindow, RouteQuota } from '../../shared/model-routing';
import { supportsQuotaByDescriptor } from '../../shared/runtime-descriptors';
import { createLogger } from '../diagnostics/logger';
import { redactText } from '../diagnostics/redact';
import { COPILOT_CLIENT_HEADERS } from './network';
import { getModelNetworkFetch } from './proxy-env';
import type { Connection, Credentials, Runtime } from './types';

const log = createLogger('models:quota', { stream: 'runtime' });
const QUOTA_TIMEOUT_MS = 6_000;

export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits';
export const KIMI_CODE_USAGES_URL = 'https://api.kimi.com/coding/v1/usages';
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/zen/go/v1/usage';
export const CLAUDE_OAUTH_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const XAI_SUPERGROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
export const XAI_SUPERGROK_CLIENT_HEADERS = {
  'x-xai-token-auth': 'xai-grok-cli',
  'x-grok-client-identifier': 'grok-shell',
  'x-grok-client-version': '1.0.106',
  'user-agent': 'xai-grok-cli',
} as const;
export const COPILOT_INTERNAL_USER_URL = 'https://api.github.com/copilot_internal/user';
export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance';
export const ZHIPU_CODING_QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit';
export const ZAI_CODING_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit';
export const STEPFUN_PLAN_USAGE_URL = 'https://api.stepfun.com/step_plan/v1/usage';
export const COMMAND_CODE_CREDITS_URL = 'https://api.commandcode.ai/alpha/billing/credits';

const MIMO_TOKEN_PLAN_ORIGINS = new Set([
  'https://token-plan-cn.xiaomimimo.com',
  'https://token-plan-sgp.xiaomimimo.com',
  'https://token-plan-ams.xiaomimimo.com',
]);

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

function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function originOf(rawUrl?: string): string | undefined {
  if (!rawUrl) return undefined;
  try {
    return new URL(rawUrl).origin.toLowerCase();
  } catch {
    return undefined;
  }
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
  if (connection.kind === 'antigravity' || connection.kind === 'claude') {
    return supportsConnectionQuota(connection) && hasRuntimeQuota;
  }
  return hasRuntimeQuota;
}

/**
 * Parses OpenRouter `/api/v1/credits` response `{ data: { total_credits, total_usage } }`.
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
  const accountBlocked = remaining <= 0;
  return {
    windows: [{ remaining: remainingPct }],
    balances: [
      {
        currency: 'USD',
        amount: Math.round(remaining * 10_000) / 10_000,
        total: Math.round(total * 10_000) / 10_000,
      },
    ],
    observedAt,
    credits: remaining > 0,
    blocked: accountBlocked,
    ...(accountBlocked ? { accountBlocked: true } : {}),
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

/**
 * Parses Anthropic Claude OAuth `/api/oauth/usage` response `{ five_hour, seven_day }`.
 */
export function parseClaudeOAuthUsage(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const windows: RateWindow[] = [];
  const specs: Array<[string, number]> = [
    ['five_hour', 300],
    ['seven_day', 10_080],
    ['seven_day_sonnet', 10_080],
  ];
  for (const [key, minutes] of specs) {
    const bucket = root[key];
    if (!bucket || typeof bucket !== 'object') continue;
    const rec = bucket as Record<string, unknown>;
    const utilization = toFiniteNumber(rec.utilization);
    if (utilization === undefined) continue;
    const resetsAt = parseEpochMs(rec.resets_at ?? rec.resetsAt);
    windows.push({
      remaining: clampPct(100 - utilization),
      minutes,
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

function readNestedAmount(value: unknown): number | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    // Proto3 JSON omits zero-valued fields, serializing zero amounts as empty `{}`.
    if (Object.keys(rec).length === 0) return 0;
    return toFiniteNumber(rec.val ?? rec.amount ?? rec.cents ?? rec.value);
  }
  return toFiniteNumber(value);
}

/**
 * Parses xAI SuperGrok `/v1/billing?format=credits` allowance and Unified Billing payloads.
 */
export function parseXaiSuperGrokBilling(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const currentPeriod =
    root.currentPeriod && typeof root.currentPeriod === 'object'
      ? (root.currentPeriod as Record<string, unknown>)
      : root.billingPeriod && typeof root.billingPeriod === 'object'
        ? (root.billingPeriod as Record<string, unknown>)
        : undefined;
  const resetsAt = parseEpochMs(
    currentPeriod?.endTime ?? currentPeriod?.endAt ?? root.billingPeriodEnd ?? root.resetsAt,
  );
  const prepaidVal = readNestedAmount(root.prepaidBalance) ?? toFiniteNumber(root.prepaidBalanceCents);
  const hasCredits = prepaidVal !== undefined && prepaidVal > 0;
  const periodType = typeof currentPeriod?.type === 'string' ? currentPeriod.type.toUpperCase() : '';
  const windowMinutes = periodType.includes('MONTHLY') ? 43_200 : 10_080;

  let usedPct = toFiniteNumber(root.creditUsagePercent ?? currentPeriod?.creditUsagePercent);
  if (usedPct === undefined) {
    const onDemandUsed = readNestedAmount(root.onDemandUsed ?? currentPeriod?.onDemandUsed);
    const onDemandCap = readNestedAmount(root.onDemandCap ?? currentPeriod?.onDemandCap);
    if (onDemandUsed !== undefined && onDemandCap !== undefined && onDemandCap > 0) {
      usedPct = (Math.max(0, onDemandUsed) / onDemandCap) * 100;
    }
  }
  if (usedPct === undefined) {
    const creditsUsed = readNestedAmount(
      root.creditsUsed ?? root.usedCredits ?? currentPeriod?.creditsUsed ?? currentPeriod?.usedCredits,
    );
    const creditsLimit = readNestedAmount(
      root.creditsLimit ??
        root.totalCredits ??
        root.monthlyCreditLimit ??
        currentPeriod?.creditsLimit ??
        currentPeriod?.totalCredits,
    );
    if (creditsUsed !== undefined && creditsLimit !== undefined && creditsLimit > 0) {
      usedPct = (Math.max(0, creditsUsed) / creditsLimit) * 100;
    }
  }
  if (
    usedPct === undefined &&
    periodType === 'USAGE_PERIOD_TYPE_WEEKLY' &&
    resetsAt !== undefined &&
    resetsAt > observedAt &&
    !('creditUsagePercent' in root) &&
    currentPeriod &&
    !('creditUsagePercent' in currentPeriod)
  ) {
    usedPct = 0;
  }
  if (usedPct === undefined && root.isUnifiedBillingUser === true) {
    if (prepaidVal !== undefined) {
      return {
        windows: [{ remaining: hasCredits ? 100 : 0, ...(resetsAt ? { resetsAt } : {}) }],
        observedAt,
        credits: hasCredits,
        blocked: !hasCredits,
        ...(!hasCredits ? { accountBlocked: true } : {}),
      };
    }
    if (
      resetsAt !== undefined &&
      resetsAt > observedAt &&
      !('prepaidBalance' in root) &&
      !('prepaidBalanceCents' in root)
    ) {
      usedPct = 0;
    }
  }
  if (usedPct === undefined) return null;
  const remaining = clampPct(100 - usedPct);
  return {
    windows: [{ remaining, minutes: windowMinutes, ...(resetsAt ? { resetsAt } : {}) }],
    observedAt,
    credits: hasCredits,
    blocked: remaining <= 0 && !hasCredits,
  };
}

/**
 * Parses GitHub Copilot `/copilot_internal/user` quota snapshots.
 */
export function parseGitHubCopilotQuota(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const snapshots =
    root.quota_snapshots && typeof root.quota_snapshots === 'object'
      ? (root.quota_snapshots as Record<string, unknown>)
      : undefined;
  if (!snapshots) return null;
  const preferred = snapshots.premium_interactions ?? snapshots.chat ?? snapshots.completions;
  if (!preferred || typeof preferred !== 'object') return null;
  const quota = preferred as Record<string, unknown>;
  const resetsAt = parseEpochMs(root.quota_reset_date_utc ?? root.quota_reset_date ?? quota.quota_reset_at);
  if (quota.unlimited === true) {
    return {
      windows: [{ remaining: 100, minutes: 43_200, ...(resetsAt ? { resetsAt } : {}) }],
      observedAt,
      credits: true,
      blocked: false,
    };
  }
  const pctRemaining = toFiniteNumber(quota.percent_remaining);
  const entitlement = toFiniteNumber(quota.entitlement);
  const remainingCount = toFiniteNumber(quota.quota_remaining ?? quota.remaining);
  let remaining: number | undefined = pctRemaining !== undefined ? clampPct(pctRemaining) : undefined;
  if (remaining === undefined && entitlement && entitlement > 0 && remainingCount !== undefined) {
    remaining = clampPct((remainingCount / entitlement) * 100);
  }
  if (remaining === undefined) return null;
  return {
    windows: [{ remaining, minutes: 43_200, ...(resetsAt ? { resetsAt } : {}) }],
    observedAt,
    credits: false,
    blocked: remaining <= 0,
  };
}

/**
 * Parses DeepSeek `/user/balance` account balance response.
 * DeepSeek reports absolute monetary balances without a percentage cap, so we
 * persist structured `balances` instead of synthesizing a misleading 100% window.
 */
export function parseDeepSeekBalance(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  if (typeof root.is_available !== 'boolean') return null;
  const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
  const balances: QuotaBalance[] = [];
  for (const item of infos) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const granted = toFiniteNumber(rec.granted_balance);
    const toppedUp = toFiniteNumber(rec.topped_up_balance);
    const total =
      toFiniteNumber(rec.total_balance) ??
      (granted !== undefined || toppedUp !== undefined ? (granted ?? 0) + (toppedUp ?? 0) : undefined);
    if (total === undefined) continue;
    const rawCurrency = typeof rec.currency === 'string' ? rec.currency.trim().toUpperCase() : '';
    balances.push({
      currency: rawCurrency || 'USD',
      amount: total,
      ...(granted !== undefined ? { granted } : {}),
      ...(toppedUp !== undefined ? { toppedUp } : {}),
    });
  }
  const available = root.is_available && (balances.length === 0 || balances.some((entry) => entry.amount > 0));
  return {
    windows: [],
    ...(balances.length > 0 ? { balances } : {}),
    observedAt,
    credits: available,
    blocked: !available,
    ...(!available ? { accountBlocked: true } : {}),
  };
}

/**
 * Parses Zhipu / Z.AI Coding Plan `/api/monitor/usage/quota/limit` payload.
 */
export function parseZhipuCodingQuota(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const data = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : root;
  const limits = Array.isArray(data.limits) ? data.limits : [];
  const windows: RateWindow[] = [];
  for (const entry of limits) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const usedPct = toFiniteNumber(rec.percentage ?? rec.usedPercent);
    if (usedPct === undefined) continue;
    const resetsAt = parseEpochMs(rec.nextResetTime ?? rec.resetsAt);
    const type = typeof rec.type === 'string' ? rec.type.toUpperCase() : '';
    const minutes = type.includes('TOKENS') ? 300 : type.includes('TIME') ? 43_200 : undefined;
    windows.push({
      remaining: clampPct(100 - usedPct),
      ...(minutes ? { minutes } : {}),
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

/**
 * Parses Xiaomi MiMo Token Plan `/v1/platform/token_plan` response.
 */
export function parseMimoTokenPlanQuota(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const quota = root.quota && typeof root.quota === 'object' ? (root.quota as Record<string, unknown>) : undefined;
  if (!quota) return null;
  const total = toFiniteNumber(quota.total_credits);
  const used = toFiniteNumber(quota.used_credits);
  const remainingCredits = toFiniteNumber(quota.remaining_credits);
  if (total === undefined || total <= 0 || (used === undefined && remainingCredits === undefined)) return null;
  const remainingPct =
    remainingCredits !== undefined
      ? clampPct((remainingCredits / total) * 100)
      : clampPct(((total - used!) / total) * 100);
  const period = root.period && typeof root.period === 'object' ? (root.period as Record<string, unknown>) : undefined;
  const resetsAt = parseEpochMs(period?.end_at ?? period?.endAt);
  return {
    windows: [{ remaining: remainingPct, minutes: 43_200, ...(resetsAt ? { resetsAt } : {}) }],
    observedAt,
    credits: remainingPct > 0,
    blocked: remainingPct <= 0,
  };
}

/**
 * Parses StepFun Step Plan `/step_plan/v1/usage` bucket payload.
 */
export function parseStepFunPlanQuota(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const buckets = Array.isArray(root.buckets) ? root.buckets : [];
  const windows: RateWindow[] = [];
  for (const raw of buckets) {
    if (!raw || typeof raw !== 'object') continue;
    const bucket = raw as Record<string, unknown>;
    const expiresAt = parseEpochMs(bucket.expires_at_ms);
    if (expiresAt !== undefined && expiresAt <= observedAt) continue;
    const usedPct = toFiniteNumber(bucket.used_percent);
    if (usedPct === undefined) continue;
    const resetsAt = parseEpochMs(bucket.resets_at_ms);
    windows.push({
      remaining: clampPct(100 - usedPct),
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

/**
 * Parses Command Code `/alpha/billing/credits` response.
 */
export function parseCommandCodeCredits(payload: unknown, observedAt = Date.now()): RouteQuota | null {
  if (!payload || typeof payload !== 'object') return null;
  const root = payload as Record<string, unknown>;
  const credits =
    root.credits && typeof root.credits === 'object' ? (root.credits as Record<string, unknown>) : undefined;
  if (!credits) return null;
  const windows: RateWindow[] = [];
  const windowLimits =
    root.windowLimits && typeof root.windowLimits === 'object'
      ? (root.windowLimits as Record<string, unknown>)
      : credits.windowLimits && typeof credits.windowLimits === 'object'
        ? (credits.windowLimits as Record<string, unknown>)
        : undefined;
  if (windowLimits) {
    const specs: Array<[string, number]> = [
      ['fiveHour', 300],
      ['weekly', 10_080],
      ['monthly', 43_200],
    ];
    for (const [key, minutes] of specs) {
      const bucket = windowLimits[key];
      if (!bucket || typeof bucket !== 'object') continue;
      const rec = bucket as Record<string, unknown>;
      const cap = toFiniteNumber(rec.cap ?? rec.limit);
      const used = toFiniteNumber(rec.used);
      if (cap === undefined || cap <= 0 || used === undefined) continue;
      const resetsAt = parseEpochMs(rec.resetAt ?? rec.resetsAt);
      windows.push({
        remaining: clampPct(((cap - used) / cap) * 100),
        minutes,
        ...(resetsAt ? { resetsAt } : {}),
      });
    }
  }
  if (windows.length === 0) {
    const monthlyRemaining = toFiniteNumber(credits.monthlyCredits);
    const monthlyGranted = toFiniteNumber(credits.monthlyCreditsGranted);
    if (monthlyRemaining !== undefined && monthlyGranted !== undefined && monthlyGranted > 0) {
      windows.push({ remaining: clampPct((monthlyRemaining / monthlyGranted) * 100), minutes: 43_200 });
    }
  }
  if (!windows.length) return null;
  return {
    windows,
    observedAt,
    credits: windows.some((w) => w.remaining > 0),
    blocked: windows.some((w) => w.remaining <= 0),
  };
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: unknown }).name) : '';
  return name === 'TimeoutError' || name === 'AbortError';
}

async function fetchAndParseExternalQuota(
  activeFetch: typeof fetch,
  provider: string,
  url: string,
  headers: Record<string, string>,
  parse: (payload: unknown) => RouteQuota | null,
): Promise<RouteQuota | null> {
  let res: Response;
  try {
    res = await activeFetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
  } catch (error) {
    if (isAbortOrTimeoutError(error)) {
      log.warn('External quota request timed out', {
        provider,
        timeoutMs: QUOTA_TIMEOUT_MS,
      });
      throw new HostError('MODEL_QUOTA_TIMEOUT');
    }
    log.warn('External quota request failed', {
      provider,
      error: error instanceof Error ? error.name : 'unknown',
    });
    throw new HostError('MODEL_QUOTA_UNAVAILABLE');
  }

  if (!res.ok) {
    const rawAuthHeader = res.headers.get('www-authenticate')?.trim();
    const authHint = rawAuthHeader ? redactText(rawAuthHeader, { maxLength: 160 }) : undefined;
    void res.body?.cancel();
    log.warn('External quota endpoint returned non-OK status', {
      provider,
      httpStatus: res.status,
      ...(authHint ? { authHint } : {}),
    });
    if (res.status === 401 || res.status === 403) {
      throw new HostError('MODEL_AUTH_REQUIRED');
    }
    if (res.status === 429) {
      throw new HostError('MODEL_RATE_LIMITED');
    }
    throw new HostError('MODEL_QUOTA_UNAVAILABLE');
  }

  let payload: unknown;
  try {
    payload = await res.json();
  } catch (error) {
    if (isAbortOrTimeoutError(error)) {
      log.warn('External quota response body timed out', {
        provider,
        timeoutMs: QUOTA_TIMEOUT_MS,
      });
      throw new HostError('MODEL_QUOTA_TIMEOUT');
    }
    log.warn('External quota endpoint returned invalid JSON', { provider });
    throw new HostError('MODEL_QUOTA_UNAVAILABLE');
  }

  const parsed = parse(payload);
  if (!parsed) {
    const topLevelKeys =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? Object.keys(payload as Record<string, unknown>).slice(0, 12)
        : [];
    log.warn('External quota payload did not match expected schema', {
      provider,
      topLevelKeys,
    });
  }
  return parsed;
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
  const baseOrigin = originOf(connection.baseUrl);

  if (preset === 'openrouter') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://openrouter.ai') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'openrouter',
      OPENROUTER_CREDITS_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseOpenRouterCredits,
    );
  }

  if (preset === 'moonshot-kimi-code' || preset === 'kimi' || preset === 'kimi-coding') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://api.kimi.com') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'kimi-coding',
      KIMI_CODE_USAGES_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseKimiCodeUsage,
    );
  }

  if (connection.kind === 'opencode' || preset === 'opencode-go' || preset === 'opencode') {
    if (
      connection.kind === 'opencode' &&
      (connection.baseUrl || (connection.authMode === 'free' && !connection.secretId))
    ) {
      return null;
    }
    if (baseOrigin && baseOrigin !== 'https://opencode.ai') return null;
    if (!token) return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'opencode-go',
      OPENCODE_GO_USAGE_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseOpenCodeGoUsage,
    );
  }

  if (preset === 'xai-api' && connection.authMode === 'oauth') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://api.x.ai') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'xai-api',
      XAI_SUPERGROK_BILLING_URL,
      {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...XAI_SUPERGROK_CLIENT_HEADERS,
      },
      parseXaiSuperGrokBilling,
    );
  }

  if (preset === 'github-copilot' || preset === 'github-copilot-enterprise') {
    if (!token) return null;
    let copilotUrl = COPILOT_INTERNAL_USER_URL;
    if (connection.baseUrl) {
      let parsedBase: URL;
      try {
        parsedBase = new URL(connection.baseUrl);
      } catch {
        return null;
      }
      const host = parsedBase.hostname.toLowerCase();
      if (parsedBase.protocol !== 'https:' || parsedBase.port) return null;
      const gheMatch = /^copilot-api\.([a-z0-9-]+)\.ghe\.com$/u.exec(host);
      if (gheMatch) {
        copilotUrl = `https://api.${gheMatch[1]}.ghe.com/copilot_internal/user`;
      } else if (!host.endsWith('.githubcopilot.com')) {
        return null;
      }
    }
    return fetchAndParseExternalQuota(
      activeFetch,
      preset,
      copilotUrl,
      {
        authorization: `token ${token}`,
        accept: 'application/json',
        ...COPILOT_CLIENT_HEADERS,
      },
      parseGitHubCopilotQuota,
    );
  }

  if (preset === 'deepseek') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://api.deepseek.com') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'deepseek',
      DEEPSEEK_BALANCE_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseDeepSeekBalance,
    );
  }

  if (preset === 'zhipu-coding-plan-cn' || preset === 'zai-coding-plan-global') {
    if (!token) return null;
    const url =
      preset === 'zai-coding-plan-global' || baseOrigin === 'https://api.z.ai'
        ? ZAI_CODING_QUOTA_URL
        : ZHIPU_CODING_QUOTA_URL;
    if (baseOrigin && baseOrigin !== 'https://open.bigmodel.cn' && baseOrigin !== 'https://api.z.ai') return null;
    // Zhipu / Z.AI Coding Plan quota endpoint authenticates with a bare API key header.
    return fetchAndParseExternalQuota(
      activeFetch,
      preset,
      url,
      { authorization: token, accept: 'application/json' },
      parseZhipuCodingQuota,
    );
  }

  if (
    preset === 'xiaomi-mimo-token-plan-cn' ||
    preset === 'xiaomi-token-plan-sgp' ||
    preset === 'xiaomi-token-plan-ams'
  ) {
    if (!token) return null;
    const defaultOrigin =
      preset === 'xiaomi-token-plan-sgp'
        ? 'https://token-plan-sgp.xiaomimimo.com'
        : preset === 'xiaomi-token-plan-ams'
          ? 'https://token-plan-ams.xiaomimimo.com'
          : 'https://token-plan-cn.xiaomimimo.com';
    const effectiveOrigin = baseOrigin && MIMO_TOKEN_PLAN_ORIGINS.has(baseOrigin) ? baseOrigin : defaultOrigin;
    if (baseOrigin && !MIMO_TOKEN_PLAN_ORIGINS.has(baseOrigin)) return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      preset,
      `${effectiveOrigin}/v1/platform/token_plan`,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseMimoTokenPlanQuota,
    );
  }

  if (preset === 'stepfun-plan-cn') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://api.stepfun.com') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'stepfun-plan-cn',
      STEPFUN_PLAN_USAGE_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseStepFunPlanQuota,
    );
  }

  if (preset === 'command-code') {
    if (!token) return null;
    if (baseOrigin && baseOrigin !== 'https://api.commandcode.ai') return null;
    return fetchAndParseExternalQuota(
      activeFetch,
      'command-code',
      COMMAND_CODE_CREDITS_URL,
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      parseCommandCodeCredits,
    );
  }

  return null;
}

export function createExternalQuotaRuntime(
  nativeRuntime: Runtime,
  resolveCredentials: (connection: Connection, options?: { forceRefresh?: boolean }) => Promise<Credentials>,
  resolveRawOAuthToken?: (secretId: string) => Promise<string | undefined>,
  fetchFn?: typeof fetch,
): Runtime {
  return {
    tools: false,
    run: nativeRuntime.run.bind(nativeRuntime),
    async quota(conn) {
      const isCopilot = conn.presetId === 'github-copilot' || conn.presetId === 'github-copilot-enterprise';
      const rawToken =
        isCopilot && conn.secretId && resolveRawOAuthToken ? await resolveRawOAuthToken(conn.secretId) : undefined;
      const creds = rawToken ? { apiKey: rawToken } : await resolveCredentials(conn);
      let resolved: RouteQuota | null;
      try {
        resolved = await readExternalConnectionQuota(conn, creds, fetchFn);
      } catch (error) {
        if (
          !rawToken &&
          conn.authMode === 'oauth' &&
          error instanceof HostError &&
          error.code === 'MODEL_AUTH_REQUIRED'
        ) {
          const refreshed = await resolveCredentials(conn, { forceRefresh: true });
          if (refreshed.apiKey?.trim() && refreshed.apiKey.trim() !== creds.apiKey?.trim()) {
            resolved = await readExternalConnectionQuota(conn, refreshed, fetchFn);
          } else {
            throw error;
          }
        } else {
          throw error;
        }
      }
      if (!resolved) throw new HostError('MODEL_QUOTA_UNAVAILABLE');
      return resolved;
    },
  };
}
